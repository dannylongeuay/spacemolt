import { config } from "./config.ts";
import {
	type Active,
	freeSlots,
	isDone,
	isMining,
	type MissionDesk,
	type Offer,
	skipKey,
	Tally,
} from "./desk.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import type { Pilot } from "./pilot.ts";

export { isMining } from "./desk.ts";

/**
 * Mining contracts for a miner: at each dock, turns in finished ones and
 * accepts new ones for ores it can mine in range. Progress counts ore as it
 * is mined, so the ore can still be sold. While a contract is open, its ore
 * is worth its reward per unit on top of the market price (see `bonus`), so
 * the miner prefers belts that yield it.
 */
export class MiningContracts {
	private active: Active[] = [];
	private maxMissions = 5;
	/** When the miner last set out to read each station's board, by base id. */
	private readonly tourAt = new Map<string, number>();
	/** Contracts (template or mission ids) given up on. */
	private readonly skip = new Set<string>();
	/**
	 * Mission slots never filled with contracts: a non-miner keeps some free
	 * for its role's work (see index.ts).
	 */
	keepFree: () => number = () => 0;
	private readonly memory: Memory;
	private readonly desk: MissionDesk;

	constructor(
		private readonly pilot: Pilot,
		/** Ores still to be had at belts in range. */
		private readonly minableOres: () => Set<string>,
	) {
		this.memory = pilot.memory;
		this.desk = pilot.desk;
	}

	/**
	 * When a station's board was last read for contracts. Kept in Memory (and
	 * the store), so a restart doesn't send the miner round every board again.
	 */
	private readAt(baseId: string): number | undefined {
		return this.memory.boardReadAt(`contracts:${baseId}`);
	}

	/**
	 * A station in `stations` (nearest first) whose board hasn't been read for
	 * `contractTourMs`, when contract slots are free; else undefined.
	 */
	boardToCheck(stations: PoiInfo[]): PoiInfo | undefined {
		if (this.active.length >= this.maxMissions - this.keepFree())
			return undefined;
		const now = Date.now();
		const stale = (at: number | undefined) =>
			now - (at ?? 0) >= config.contractTourMs;
		const pick = stations.find(
			(p) =>
				p.baseId &&
				p.baseId !== this.pilot.dockedBase &&
				stale(this.readAt(p.baseId)) &&
				// Don't retry a station we couldn't reach until the next tour.
				stale(this.tourAt.get(p.baseId)),
		);
		if (pick?.baseId) this.tourAt.set(pick.baseId, now);
		return pick;
	}

	/** Extra credits per unit of an ore that open contracts still need. */
	bonus(itemId: string): number {
		let extra = 0;
		for (const m of this.active) {
			if (!isMining(m.type)) continue;
			const open = (m.objectives ?? []).filter((o) => !o.completed);
			const left = open.reduce((n, o) => n + (o.required - o.current), 0);
			if (left > 0 && open.some((o) => o.item_id === itemId))
				extra += m.rewards.credits / left;
		}
		return extra;
	}

	private async refresh(): Promise<void> {
		const m = await this.desk.missions();
		this.active = m.active;
		this.maxMissions = m.max_missions;
	}

	/**
	 * Turn in, then take new contracts. Assumes docked. Returns a station to
	 * fly to when a finished contract must be handed in where it was issued.
	 */
	async service(): Promise<PoiInfo | undefined> {
		await this.refresh();
		const detour = await this.turnIn();
		await this.dropUnminable();
		await this.take();
		return detour;
	}

	/**
	 * Abandon open contracts for ore no belt in range has any more: they have
	 * no deadline and would hold a slot forever. Nothing was provided, so
	 * abandoning costs nothing.
	 */
	private async dropUnminable(): Promise<void> {
		const ores = this.minableOres();
		let dropped = false;
		for (const m of this.active) {
			if (!isMining(m.type)) continue;
			const missing = (m.objectives ?? []).find(
				(o) => !o.completed && o.item_id && !ores.has(o.item_id),
			);
			if (!missing) continue;
			this.skip.add(skipKey(m));
			if (await this.desk.abandon(m, `no ${missing.item_id} at belts in range`))
				dropped = true;
		}
		if (dropped) await this.refresh();
	}

	private async turnIn(): Promise<PoiInfo | undefined> {
		let detour: PoiInfo | undefined;
		let done = false;
		for (const m of this.active) {
			if (!isMining(m.type) || !isDone(m)) continue;
			if (await this.desk.complete(m)) {
				done = true;
				continue;
			}
			// Probably has to be handed in where it was issued.
			const issuer = m.issuing_base_id
				? this.memory.stationOfBase(m.issuing_base_id)
				: undefined;
			if (issuer && issuer.baseId !== this.pilot.dockedBase) detour ??= issuer;
		}
		if (done) await this.refresh();
		return detour;
	}

	private baseName(baseId: string): string {
		return this.memory.stationOfBase(baseId)?.name ?? baseId;
	}

	private async take(): Promise<void> {
		const baseId = this.pilot.dockedBase;
		if (!baseId) return;
		const free =
			freeSlots({ active: this.active, max_missions: this.maxMissions }) -
			this.keepFree();
		if (free <= 0) return;
		if (Date.now() - (this.readAt(baseId) ?? 0) < config.boardRefreshMs) return;
		this.memory.recordBoardRead(`contracts:${baseId}`);

		const board = await this.desk.readBoard();
		if (!board) return;
		const { offers } = board;
		const ores = this.minableOres();
		/** Why a contract won't do, or undefined if it will. */
		const reject = (o: Offer): string | undefined => {
			if (this.skip.has(skipKey(o))) return "given up";
			if (o.community) return "community";
			if (o.cargo_liability) return "cargo liability";
			if (o.required_modules?.length) return "needs modules";
			if (o.rewards.credits < config.missionMinCredits) return "low pay";
			const objs = o.objectives ?? [];
			if (!objs.length) return "no objectives";
			const ore = objs.find((x) => !x.item_id || !ores.has(x.item_id));
			if (ore) return `no ${ore.item_id ?? "ore"} in range`;
			return undefined;
		};
		const mining = offers.filter((o) => isMining(o.type));
		const skipped = new Tally();
		const doable: Offer[] = [];
		for (const o of mining) {
			const why = reject(o);
			if (why) skipped.add(why);
			else doable.push(o);
		}
		const picks = doable
			.sort((a, b) => b.rewards.credits - a.rewards.credits)
			.slice(0, free);
		this.desk.logBoard(
			"mining",
			offers.length,
			doable.length,
			free,
			skipped,
			this.baseName(baseId),
		);
		for (const o of picks) {
			const what = (o.objectives ?? [])
				.map((x) => `${x.quantity ?? "?"} ${x.item_id}`)
				.join(", ");
			const r = await this.desk.accept(
				o,
				`mine ${what} for ${o.rewards.credits}cr, ${o.expires_in_ticks} ticks`,
			);
			if ("error" in r) this.skip.add(skipKey(o));
		}
		if (picks.length) await this.refresh();
	}
}
