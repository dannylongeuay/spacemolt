import { log } from "./log.ts";
import type { Persistence, WorldSnapshot } from "./store.ts";

/** One deposit at a mining POI, as last observed. */
export interface Deposit {
	item_id: string;
	richness?: number;
	/** -1 = unlimited. */
	remaining?: number;
}

export interface PoiInfo {
	id: string;
	systemId: string;
	type: string;
	name: string;
	baseId?: string;
	deposits?: Deposit[];
	/** Epoch ms when deposits were last observed. */
	seenAt?: number;
	/**
	 * Ore mix actually mined here, per set of fitted extraction filters (see
	 * filterKey): units per resource, with older runs decayed.
	 */
	yields?: Record<string, Record<string, number>>;
}

export interface SystemInfo {
	id: string;
	empire?: string;
	connections: string[];
	pois: string[];
	chartedAt: number;
}

interface MemoryData {
	systems: Record<string, SystemInfo>;
	pois: Record<string, PoiInfo>;
	/** Last seen reference (ask) price per item, used to value ore. */
	prices: Record<string, { price: number; at: number }>;
	/** Owning empire per system, from the galaxy map ("" = unclaimed). */
	empires: Record<string, string>;
}

/** Key for a set of filtered resources: sorted ids joined by ",". */
export const filterKey = (filters: Iterable<string>): string =>
	[...filters].sort().join(",");

/**
 * Knowledge base: belts, stations, prices and ore mixes. The bot reads it
 * synchronously; when a store is attached, every change is also written to it
 * in the background (in order), and `load` restores it after a restart.
 */
export class Memory {
	private readonly data: MemoryData = {
		systems: {},
		pois: {},
		prices: {},
		empires: {},
	};
	/** When this player last read each mission board, by key (e.g. "contracts:<base_id>"). */
	private readonly boardReads = new Map<string, number>();
	/** Stations that refused this player docking (e.g. faction outposts). */
	private readonly noDock = new Set<string>();
	/** POIs found missing from where they were charted, until when. */
	private readonly gone = new Map<string, number>();
	/** Best bid per item at each station, as last seen there (this run). */
	private readonly bids = new Map<
		string,
		Map<string, { price: number; quantity: number; at: number }>
	>();
	private store?: Persistence;
	/** Pending background writes, chained so they apply in order. */
	private writes: Promise<void> = Promise.resolve();
	private lastWriteError = "";

	/** Persist every change to `store` from now on. */
	attach(store: Persistence): void {
		this.store = store;
	}

	/** Restore what a previous run (or another player) learned. */
	load(world: WorldSnapshot): void {
		for (const s of world.systems) this.data.systems[s.id] = s;
		for (const p of world.pois) this.data.pois[p.id] = p;
		for (const p of world.prices)
			this.data.prices[p.itemId] = { price: p.price, at: p.at };
		Object.assign(this.data.empires, world.empires);
	}

	/** Restore this player's board-read times from a previous run. */
	loadBoardReads(reads: Map<string, number>): void {
		for (const [k, at] of reads) this.boardReads.set(k, at);
	}

	/** When a board was last read for a purpose (epoch ms), if ever. */
	boardReadAt(key: string): number | undefined {
		return this.boardReads.get(key);
	}

	recordBoardRead(key: string, at = Date.now()): void {
		this.boardReads.set(key, at);
		this.enqueue((s) => s.saveBoardRead(key, at));
	}

	/** Wait for background writes to finish (on shutdown). */
	async flush(): Promise<void> {
		await this.writes;
	}

	/** Queue a background write (in order); failures are logged, never thrown. */
	enqueue(write: (s: Persistence) => Promise<void>): void {
		const store = this.store;
		if (!store) return;
		this.writes = this.writes.then(() =>
			write(store).catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				if (msg !== this.lastWriteError) log.warn(`store write failed: ${msg}`);
				this.lastWriteError = msg;
			}),
		);
	}

	system(id: string): SystemInfo | undefined {
		return this.data.systems[id];
	}

	poi(id: string): PoiInfo | undefined {
		return this.data.pois[id];
	}

	/** Known POIs, less ones found missing lately (see `markGone`). */
	pois(): PoiInfo[] {
		const now = Date.now();
		return Object.values(this.data.pois).filter(
			(p) => (this.gone.get(p.id) ?? 0) <= now,
		);
	}

	/**
	 * A POI wasn't where it was charted (a mobile station that moved on):
	 * leave it out for `ms`, or until a system chart shows it again.
	 */
	markGone(poiId: string, ms: number): void {
		this.gone.set(poiId, Date.now() + ms);
	}

	recordSystem(
		sys: SystemInfo,
		pois: Omit<PoiInfo, "deposits" | "seenAt" | "yields">[],
	): void {
		this.data.systems[sys.id] = sys;
		for (const p of pois) {
			this.data.pois[p.id] = { ...this.data.pois[p.id], ...p };
			this.gone.delete(p.id);
		}
		this.enqueue(async (s) => {
			for (const p of pois) await s.savePoiMeta(p);
			await s.saveSystem(sys);
		});
	}

	recordDeposits(poiId: string, deposits: Deposit[]): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		poi.deposits = deposits.map((d) => ({
			item_id: d.item_id,
			richness: d.richness,
			remaining: d.remaining,
		}));
		poi.seenAt = Date.now();
		const saved = { deposits: poi.deposits, seenAt: poi.seenAt };
		this.enqueue((s) => s.saveDeposits(poiId, saved.deposits, saved.seenAt));
	}

	/**
	 * Add a mining run's output to the POI's ore mix for this filter set,
	 * halving older runs.
	 */
	recordYield(poiId: string, key: string, mined: Record<string, number>): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		const mix: Record<string, number> = {};
		for (const [id, n] of Object.entries(poi.yields?.[key] ?? {}))
			mix[id] = n / 2;
		for (const [id, n] of Object.entries(mined)) mix[id] = (mix[id] ?? 0) + n;
		poi.yields = { ...poi.yields, [key]: mix };
		this.enqueue((s) => s.addYield(poiId, key, mined));
	}

	/** Mark a POI as currently not worth mining (depleted / too sparse). */
	markExhausted(poiId: string): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		poi.deposits = (poi.deposits ?? []).map((d) => ({ ...d, remaining: 0 }));
		poi.seenAt = Date.now();
		const saved = { deposits: poi.deposits, seenAt: poi.seenAt };
		this.enqueue((s) => s.saveDeposits(poiId, saved.deposits, saved.seenAt));
	}

	recordEmpire(systemId: string, empire: string): void {
		this.data.empires[systemId] = empire;
		this.enqueue((s) => s.saveEmpire(systemId, empire));
	}

	empire(systemId: string): string | undefined {
		return this.data.empires[systemId];
	}

	recordPrice(itemId: string, price: number): void {
		if (price <= 0) return;
		const at = Date.now();
		const prev = this.data.prices[itemId];
		this.data.prices[itemId] = { price, at };
		// Every dock re-reads the whole market: only write prices that changed.
		if (prev?.price !== price)
			this.enqueue((s) => s.savePrice(itemId, price, at));
	}

	price(itemId: string): number | undefined {
		return this.data.prices[itemId]?.price;
	}

	/** Replace what a station was seen bidding (items with a buy order). */
	recordBids(
		baseId: string,
		bids: { itemId: string; price: number; quantity: number }[],
	): void {
		const at = Date.now();
		this.bids.set(baseId, new Map(bids.map((b) => [b.itemId, { ...b, at }])));
	}

	/** A station's bid for an item, if seen within `maxAgeMs`. */
	bid(
		baseId: string,
		itemId: string,
		maxAgeMs: number,
	): { price: number; quantity: number } | undefined {
		const b = this.bids.get(baseId)?.get(itemId);
		return b && Date.now() - b.at <= maxAgeMs ? b : undefined;
	}

	/** Stations in a system (POIs with a base). */
	/** Stations in a system this player may dock at. */
	stationsIn(systemId: string): PoiInfo[] {
		return this.pois().filter(
			(p) => p.systemId === systemId && p.baseId && this.canDock(p.baseId),
		);
	}

	/** Never pick this station again this run: it refused docking. */
	markNoDock(baseId: string): void {
		this.noDock.add(baseId);
	}

	canDock(baseId: string): boolean {
		return !this.noDock.has(baseId);
	}
}
