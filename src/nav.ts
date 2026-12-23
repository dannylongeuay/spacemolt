import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log, sleep } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";

/** Chart the current system into memory (POIs, stations, connections). */
export async function chartCurrentSystem(
	account: Account,
	memory: Memory,
): Promise<void> {
	const sc = (await account.commands.spacemolt.get_system()).structuredContent;
	const sys = sc?.kind === "normal" ? sc.system : undefined;
	if (!sys) return;
	const pois = (sys.pois ?? []).map((p) => ({
		id: p.id,
		systemId: sys.id,
		type: p.type,
		name: p.name,
		baseId: p.has_base ? p.base_id : undefined,
	}));
	memory.recordSystem(
		{
			id: sys.id,
			connections: account.location?.connections ?? [],
			empire: account.location?.empire ?? undefined,
			pois: pois.map((p) => p.id),
			chartedAt: Date.now(),
		},
		pois,
	);
	log.info(`charted ${sys.name}: ${pois.length} POIs`);
}

/** Record whatever deposits are visible at the current POI. */
export function observeDeposits(account: Account, memory: Memory): void {
	const loc = account.location;
	if (!loc?.poi_id || !loc.resources) return;
	memory.recordDeposits(loc.poi_id, loc.resources);
}

async function ensureUndocked(account: Account): Promise<void> {
	if (account.location?.docked_at) await account.commands.spacemolt.undock();
}

/** The ship can't get there: no route, or no way to refuel along it. */
export class UnreachableError extends Error {}

/** Most refuelling stops on one trip. */
const MAX_FUEL_STOPS = 6;

/**
 * Jump (possibly multi-hop) to a system. A route longer than the tank lasts
 * is flown in legs, refuelling at charted stations on the way; with none
 * within reach it throws `UnreachableError`.
 */
export async function goToSystem(
	account: Account,
	memory: Memory,
	systemId: string,
): Promise<void> {
	if (account.location?.system_id === systemId) return;
	await ensureUndocked(account);
	const route = async (to: string) => {
		const plan = (await account.commands.spacemolt.find_route({ id: to }))
			.structuredContent;
		if (!plan?.found) throw new UnreachableError(`no route to ${to}`);
		return plan;
	};
	let plan = await route(systemId);
	for (let stops = 0; plan.estimated_fuel > plan.fuel_available; stops++) {
		const here = account.location?.system_id;
		const full = plan.fuel_available >= (account.ship?.max_fuel ?? 0);
		const stop = fuelStop(memory, plan, systemId);
		if (stops >= MAX_FUEL_STOPS || (full && !stop))
			throw new UnreachableError(
				`not enough fuel to reach ${systemId}: it takes ${plan.estimated_fuel}, the ship has ${plan.fuel_available}, and no known station on the way is in reach`,
			);
		if (!full && ((here && memory.stationsIn(here)[0]) || !stop)) {
			// Short of fuel: refuel here if there is a station, else get towed.
			await refuelOrTow(account, memory);
		} else if (stop) {
			log.info(
				`${systemId} takes ${plan.estimated_fuel} fuel (have ${plan.fuel_available}): refuelling at ${stop.name} on the way`,
			);
			await jumpAlong(account, (await route(stop.systemId)).route);
			await goToPoi(account, memory, stop.id);
			await dockAt(account, memory, stop);
			await refuel(account, memory);
		}
		await ensureUndocked(account);
		if (account.location?.system_id === systemId) return;
		plan = await route(systemId);
	}
	await jumpAlong(account, plan.route);
	if (!memory.system(systemId)) await chartCurrentSystem(account, memory);
}

async function jumpAlong(
	account: Account,
	route: { system_id: string; name: string }[],
): Promise<void> {
	for (const hop of route) {
		if (hop.system_id === account.location?.system_id) continue;
		log.info(`jumping to ${hop.name}`);
		try {
			await account.commands.spacemolt.jump({ id: hop.system_id });
		} catch (err) {
			if (!(await alreadyThere(account, err))) throw err;
		}
	}
}

/**
 * Where to refuel on a route longer than the fuel lasts: of the charted
 * stations within reach (on the route, or a detour off it), the one that
 * leaves the fewest jumps to go. Never one that gets the ship no closer.
 */
export function fuelStop(
	memory: Memory,
	plan: {
		route: { system_id: string }[];
		fuel_per_jump: number;
		fuel_available: number;
	},
	systemId: string,
): PoiInfo | undefined {
	const total = plan.route.length - 1;
	const start = plan.route[0]?.system_id;
	if (!start || total < 1) return undefined;
	const reach = Math.floor(
		plan.fuel_available / Math.max(plan.fuel_per_jump, 1),
	);
	const away = memory.distances(start, reach);
	const toGo = memory.distances(systemId);
	for (const [i, hop] of plan.route.entries()) {
		away.set(hop.system_id, i);
		toGo.set(hop.system_id, total - i);
	}
	let best: { poi: PoiInfo; left: number; n: number } | undefined;
	for (const [id, n] of away) {
		const left = toGo.get(id);
		if (n < 1 || n > reach || left === undefined || left >= total) continue;
		if (best && (left > best.left || (left === best.left && n >= best.n)))
			continue;
		const poi = memory.stationsIn(id)[0];
		if (poi) best = { poi, left, n };
	}
	return best?.poi;
}

/**
 * Out of fuel for the next jump: dock at a station in this system and
 * refuel, or, with none here, call a Salvage Authority tow (a fee; the tug
 * docks the ship at the nearest station selling fuel after about 5
 * minutes, provided it stays put) and refuel there.
 */
async function refuelOrTow(account: Account, memory: Memory): Promise<void> {
	const s = account.commands.spacemolt;
	const here = account.location?.system_id;
	const station = here ? memory.stationsIn(here)[0] : undefined;
	if (station && !account.location?.docked_at) {
		log.warn(`low on fuel: refuelling at ${station.name}`);
		if (account.location?.poi_id !== station.id) {
			log.info(`travelling to ${station.name}`);
			await s.travel({ id: station.id }).catch(async (err) => {
				if (!(await alreadyThere(account, err))) throw err;
			});
		}
		await dockAt(account, memory, station);
	} else if (!account.location?.docked_at) {
		const r = (await s.distress_signal({ distress_type: "tow" })).delta
			?.details;
		const wait = (r?.tow_arrives_seconds ?? 300) + 20;
		log.warn(
			`out of fuel with no station here: called a tow (${r?.message ?? "no reply"}); waiting ${wait}s`,
		);
		await sleep(wait * 1000);
		// The tow moves the ship without updating the cached state: re-read
		// it (a few times, in case the tug is late).
		for (let i = 0; i < 6 && !account.location?.docked_at; i++) {
			if (i) await sleep(15_000);
			await account.refresh().catch(() => {});
		}
		if (!account.location?.docked_at)
			throw new Error("the tow didn't arrive; still stranded");
		log.info(`towed to ${account.location.docked_at}`);
	}
	await refuel(account, memory);
}

/**
 * Refuel at the docked station (`quantity` units, else a full tank), and
 * remember what a unit cost there, tax included: fuel tax differs a lot by
 * station (from half to more than the fuel itself), see `Pilot.refuelHere`.
 */
export async function refuel(
	account: Account,
	memory: Memory,
	quantity?: number,
): Promise<void> {
	const before = account.ship?.fuel ?? 0;
	const r = await account.commands.spacemolt
		.refuel(quantity ? { quantity } : {})
		.catch(async (err) => {
			// Full already: the cached state missed it.
			if ((err as { code?: string }).code !== "tank_full") throw err;
			await account.refresh().catch(() => {});
		});
	if (!r) return;
	const d = r.delta?.details as
		| {
				cost?: number;
				market_cost?: number;
				tax_amount?: number;
				fuel?: number;
				fuel_now?: number;
		  }
		| undefined;
	const units =
		d?.fuel_now !== undefined ? d.fuel_now - before : (d?.fuel ?? 0);
	const cost = d?.cost ?? (d?.market_cost ?? 0) + (d?.tax_amount ?? 0);
	const base = account.location?.docked_at;
	if (base && units > 0 && cost > 0) memory.recordFuelPrice(base, cost / units);
	const where = base ? (memory.stationOfBase(base)?.name ?? base) : undefined;
	const each =
		units > 0 && cost > 0 ? `, ${(cost / units).toFixed(1)}cr/unit` : "";
	log.info(
		`refuelled${units > 0 ? ` ${units} units` : ""}${where ? ` at ${where}` : ""} (${cost || "?"}cr${d?.tax_amount ? `, ${d.tax_amount}cr of it tax` : ""}${each})`,
	);
}

/**
 * The server says the ship is already where it was sent: the cached state
 * missed a move (e.g. a jump that landed just as the bot restarted, or a
 * reply that timed out). Re-read the state and carry on.
 */
async function alreadyThere(account: Account, err: unknown): Promise<boolean> {
	if ((err as { code?: string }).code !== "already_here") return false;
	await account.refresh().catch(() => {});
	return true;
}

/** A POI wasn't where it was charted (a mobile station that moved on). */
export class PoiGoneError extends Error {}

/** Travel to a POI (jumping systems first when needed). */
export async function goToPoi(
	account: Account,
	memory: Memory,
	poiId: string,
): Promise<void> {
	const poi = memory.poi(poiId);
	if (poi && poi.systemId !== account.location?.system_id)
		await goToSystem(account, memory, poi.systemId);
	if (account.location?.poi_id === poiId) return;
	await ensureUndocked(account);
	log.info(`travelling to ${poi?.name ?? poiId}`);
	try {
		await account.commands.spacemolt.travel({ id: poiId });
	} catch (err) {
		if (await alreadyThere(account, err)) return;
		// A mobile station moves between systems: stop picking it here until
		// a chart shows where it went.
		if ((err as { code?: string }).code === "invalid_poi") {
			const msg = errMsg(err);
			// "... Jump to Frontier to find it.": then it is known to be there.
			const to = /jump to (.+?) to find it/i.exec(msg)?.[1];
			const system = to
				?.trim()
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "_");
			if (poi && system && memory.system(system)) {
				memory.movePoi(poiId, system);
				throw new PoiGoneError(`${poi.name} has moved to ${to}`);
			}
			memory.markGone(poiId, config.poiGoneMs);
			throw new PoiGoneError(
				`${poi?.name ?? poiId} isn't here (${msg}); leaving it out for now`,
			);
		}
		throw err;
	}
}

/**
 * Dock at a station (the ship must be at its POI). A station that refuses
 * (a faction outpost, say: "Access denied") is remembered and never picked
 * again this run, so the next step chooses another instead of retrying it.
 */
export async function dockAt(
	account: Account,
	memory: Memory,
	station: PoiInfo,
): Promise<void> {
	log.info(`docking at ${station.name}`);
	try {
		await account.commands.spacemolt.dock();
	} catch (err) {
		const msg = errMsg(err);
		const code = (err as { code?: string }).code;
		// Docked already (the cached state missed it, e.g. after a tow).
		if (code === "already_docked") {
			await account.refresh().catch(() => {});
			return;
		}
		if (
			station.baseId &&
			(code === "access_denied" || /access denied/i.test(msg))
		) {
			memory.markNoDock(station.baseId);
			throw new Error(
				`${station.name} refused docking (${msg}); choosing another station`,
			);
		}
		throw err;
	}
}

/**
 * Owning empire of a system ("" = unclaimed, lawless): as known, else read
 * from the galaxy map and remembered. A failed read counts as lawless this
 * time, but isn't remembered.
 */
export async function systemEmpire(
	account: Account,
	memory: Memory,
	systemId: string,
): Promise<string> {
	const known = memory.empire(systemId) ?? memory.system(systemId)?.empire;
	if (known !== undefined) return known;
	const sc = (
		await account.commands.spacemolt
			.inspect({ id: systemId })
			.catch(() => undefined)
	)?.structuredContent as { system?: { empire?: string } } | undefined;
	if (!sc) return "";
	const empire = sc.system?.empire ?? "";
	memory.recordEmpire(systemId, empire);
	return empire;
}
