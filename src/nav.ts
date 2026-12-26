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
 * within reach it throws `UnreachableError`. Flying to a POI on arrival takes
 * fuel too, so it refuels on the way rather than arrive with less than
 * `arrivalFuel`; when it can't, it goes anyway (`goToPoi` calls a tow).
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
	for (
		let stops = 0;
		plan.estimated_fuel + arrivalFuel(plan) > plan.fuel_available;
		stops++
	) {
		const here = account.location?.system_id;
		// Enough for the jumps, only short of the reserve?
		const tight = plan.estimated_fuel <= plan.fuel_available;
		const full = plan.fuel_available >= (account.ship?.max_fuel ?? 0);
		const stop = fuelStop(memory, plan, systemId, tight);
		const stationHere = here ? memory.stationsIn(here)[0] : undefined;
		if (tight && (stops >= MAX_FUEL_STOPS || (!stop && (full || !stationHere))))
			break;
		if (stops >= MAX_FUEL_STOPS || (full && !stop))
			throw new UnreachableError(
				`not enough fuel to reach ${systemId}: it takes ${plan.estimated_fuel}, the ship has ${plan.fuel_available}, and no known station on the way is in reach`,
			);
		if (!full && (stationHere || !stop)) {
			// Short of fuel: refuel here if there is a station, else get towed.
			try {
				await refuelOrTow(account, memory);
			} catch (err) {
				// E.g. a station that sells no fuel: the jumps are covered.
				if (!tight) throw err;
				log.info(`no refuel before leaving (${errMsg(err)}); going anyway`);
				await ensureUndocked(account);
				break;
			}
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

/** Fuel to have left on arrival, for the flight to a station there. */
const arrivalFuel = (plan: { fuel_per_jump: number }): number =>
	config.arrivalFuelJumps * plan.fuel_per_jump;

/**
 * Where to refuel on a route longer than the fuel lasts: of the charted
 * stations within reach (on the route, or a detour off it), the one that
 * leaves the fewest jumps to go. Never one that gets the ship no closer.
 * One reached with `arrivalFuel` to spare is preferred to any other
 * (`safeOnly`: is the only kind that counts), and of those a station sure to
 * serve the ship (`servesFuel`; `sureOnly`: only those count).
 */
export function fuelStop(
	memory: Memory,
	plan: {
		route: { system_id: string }[];
		fuel_per_jump: number;
		fuel_available: number;
	},
	systemId: string,
	safeOnly = false,
	sureOnly = false,
): PoiInfo | undefined {
	const total = plan.route.length - 1;
	const start = plan.route[0]?.system_id;
	if (!start || total < 1) return undefined;
	const jumps = (fuel: number) =>
		Math.floor(fuel / Math.max(plan.fuel_per_jump, 1));
	const reach = jumps(plan.fuel_available);
	const safe = jumps(plan.fuel_available - arrivalFuel(plan));
	const away = memory.distances(start, reach);
	const toGo = memory.distances(systemId);
	for (const [i, hop] of plan.route.entries()) {
		away.set(hop.system_id, i);
		toGo.set(hop.system_id, total - i);
	}
	type Stop = { poi: PoiInfo; left: number; n: number };
	let best: Stop | undefined;
	let bestSafe: Stop | undefined;
	let bestSure: Stop | undefined;
	const better = (left: number, n: number, than?: Stop) =>
		!than || left < than.left || (left === than.left && n < than.n);
	for (const [id, n] of away) {
		const left = toGo.get(id);
		if (n < 1 || n > reach || left === undefined || left >= total) continue;
		const stations = memory.stationsIn(id);
		const sure = stations.find((p) => servesFuel(memory, p));
		if (sure && n <= safe && better(left, n, bestSure))
			bestSure = { poi: sure, left, n };
		const poi = sure ?? stations[0];
		if (!poi) continue;
		if (better(left, n, best)) best = { poi, left, n };
		if (n <= safe && better(left, n, bestSafe)) bestSafe = { poi, left, n };
	}
	if (sureOnly) return bestSure?.poi;
	return (bestSure ?? (safeOnly ? bestSafe : (bestSafe ?? best)))?.poi;
}

/**
 * Is a station sure to dock and refuel anyone? Those of the empires are;
 * one in lawless space may turn the ship away (on 2026-12-25 Hive Antares
 * did, with Cutt's tank empty: it took a tow), unless a player refuelled there.
 */
function servesFuel(memory: Memory, poi: PoiInfo): boolean {
	return (
		(memory.empire(poi.systemId) ?? memory.system(poi.systemId)?.empire) !==
			"" ||
		(!!poi.baseId && memory.fuelPrice(poi.baseId) !== undefined)
	);
}

/**
 * Fuel left after flying from one system to another as `goToSystem` would,
 * refuelling on the way only at stations sure to serve it, or undefined when
 * the ship can't make it. A system the chart and `links` don't lead to counts as
 * reachable: only the server knows.
 */
export function fuelAfter(
	memory: Memory,
	from: string,
	to: string,
	tank: { fuel: number; max: number; perJump: number },
	links?: Links,
): number | undefined {
	let at = from;
	let fuel = tank.fuel;
	for (let stops = 0; stops <= 2 * MAX_FUEL_STOPS; stops++) {
		const route = knownRoute(memory, at, to, links);
		if (!route) return tank.max;
		const need = (route.length - 1) * tank.perJump;
		if (need === 0) return fuel;
		if (need + arrivalFuel({ fuel_per_jump: tank.perJump }) <= fuel)
			return fuel - need;
		if (
			fuel < tank.max &&
			memory.stationsIn(at).some((p) => servesFuel(memory, p))
		) {
			fuel = tank.max;
			continue;
		}
		const stop = fuelStop(
			memory,
			{ route, fuel_per_jump: tank.perJump, fuel_available: fuel },
			to,
			true,
			true,
		);
		if (!stop) return need <= fuel ? fuel - need : undefined;
		at = stop.systemId;
		fuel = tank.max;
	}
	return undefined;
}

/** Connections between systems that aren't on the chart, both ways. */
export type Links = Map<string, Set<string>>;

/** Note the connections a route from the server goes over. */
export function addLinks(links: Links, route: { system_id: string }[]): void {
	for (const [i, hop] of route.entries()) {
		const next = route[i + 1]?.system_id;
		if (!next) continue;
		for (const [a, b] of [
			[hop.system_id, next],
			[next, hop.system_id],
		] as const) {
			const known = links.get(a);
			if (known) known.add(b);
			else links.set(a, new Set([b]));
		}
	}
}

/** Shortest route over the chart and `links`, both ends included. */
function knownRoute(
	memory: Memory,
	from: string,
	to: string,
	links?: Links,
): { system_id: string }[] | undefined {
	const cameFrom = new Map<string, string | undefined>([[from, undefined]]);
	const queue = [from];
	for (let i = 0; i < queue.length && !cameFrom.has(to); i++) {
		const id = queue[i] as string;
		const next = [
			...(memory.system(id)?.connections ?? []),
			...(links?.get(id) ?? []),
		];
		for (const n of next)
			if (!cameFrom.has(n)) {
				cameFrom.set(n, id);
				queue.push(n);
			}
	}
	if (!cameFrom.has(to)) return undefined;
	const route: { system_id: string }[] = [];
	for (let at: string | undefined = to; at; at = cameFrom.get(at))
		route.unshift({ system_id: at });
	return route;
}

/**
 * Out of fuel for the next jump: dock at a station in this system and
 * refuel, or, with none here or no fuel left to fly to it, get towed.
 */
async function refuelOrTow(account: Account, memory: Memory): Promise<void> {
	const s = account.commands.spacemolt;
	const here = account.location?.system_id;
	const station = here ? memory.stationsIn(here)[0] : undefined;
	if (station && !account.location?.docked_at) {
		log.warn(`low on fuel: refuelling at ${station.name}`);
		if (account.location?.poi_id !== station.id) {
			log.info(`travelling to ${station.name}`);
			try {
				await s.travel({ id: station.id });
			} catch (err) {
				if (outOfFuel(err)) return towAndRefuel(account, memory);
				if (!(await alreadyThere(account, err))) throw err;
			}
		}
		await dockAt(account, memory, station);
	} else if (!account.location?.docked_at) {
		return towAndRefuel(account, memory);
	}
	await refuel(account, memory);
}

const outOfFuel = (err: unknown): boolean =>
	(err as { code?: string }).code === "no_fuel";

/**
 * Call a Salvage Authority tow (a fee; the tug docks the ship at the nearest
 * public station selling fuel after about 5 minutes, provided it stays put)
 * and refuel there.
 */
async function towAndRefuel(account: Account, memory: Memory): Promise<void> {
	const r = (
		await account.commands.spacemolt.distress_signal({ distress_type: "tow" })
	).delta?.details;
	const wait = (r?.tow_arrives_seconds ?? 300) + 20;
	log.warn(
		`out of fuel: called a tow (${r?.message ?? "no reply"}); waiting ${wait}s`,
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

/**
 * Travel to a POI (jumping systems first when needed). Without the fuel for
 * the last flight it is towed to a station, refuels and sets off again, once.
 */
export async function goToPoi(
	account: Account,
	memory: Memory,
	poiId: string,
	towed = false,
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
		if (outOfFuel(err) && !towed) {
			await towAndRefuel(account, memory);
			return goToPoi(account, memory, poiId, true);
		}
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
 * (a faction outpost, say: "Access denied") is remembered and not picked
 * again for `noDockMs`, so the next step chooses another instead.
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
