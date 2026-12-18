import type { Account } from "@spacemolt/lib";
import { log } from "./log.ts";
import type { Memory } from "./memory.ts";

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

/** Jump (possibly multi-hop) to a system. */
export async function goToSystem(
	account: Account,
	memory: Memory,
	systemId: string,
): Promise<void> {
	if (account.location?.system_id === systemId) return;
	await ensureUndocked(account);
	const plan = (await account.commands.spacemolt.find_route({ id: systemId }))
		.structuredContent;
	if (!plan?.found) throw new Error(`no route to ${systemId}`);
	if (plan.estimated_fuel > plan.fuel_available)
		throw new Error(`not enough fuel to reach ${systemId}`);
	for (const hop of plan.route) {
		if (hop.system_id === account.location?.system_id) continue;
		log.info(`jumping to ${hop.name}`);
		await account.commands.spacemolt.jump({ id: hop.system_id });
	}
	if (!memory.system(systemId)) await chartCurrentSystem(account, memory);
}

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
	await account.commands.spacemolt.travel({ id: poiId });
}

/** Dock at a station: in the current system if there is one, else at home. */
export async function dockAtNearestStation(
	account: Account,
	memory: Memory,
	homeSystem: string,
): Promise<void> {
	if (account.location?.docked_at) return;
	const here = account.location?.system_id;
	const station =
		(here && memory.stationsIn(here)[0]) || memory.stationsIn(homeSystem)[0];
	if (!station) throw new Error("no known station");
	await goToPoi(account, memory, station.id);
	log.info(`docking at ${station.name}`);
	await account.commands.spacemolt.dock();
}
