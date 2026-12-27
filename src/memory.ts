import { config } from "./config.ts";
import type { Offer } from "./desk.ts";
import { errMsg, log } from "./log.ts";
import type {
	PlayerPersistence,
	WorldPersistence,
	WorldSnapshot,
} from "./store.ts";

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

interface WorldData {
	systems: Record<string, SystemInfo>;
	pois: Record<string, PoiInfo>;
	/** Last seen reference (ask) price per item, used to value ore. */
	prices: Record<string, { price: number; at: number }>;
	/** Owning empire per system, from the galaxy map ("" = unclaimed). */
	empires: Record<string, string>;
}

/**
 * An item on a station's market: the lowest ask and highest bid, with the
 * quantity offered at that price (0 when there is none).
 */
export interface Quote {
	itemId: string;
	ask: number;
	askQty: number;
	bid: number;
	bidQty: number;
}

/** Where a player last met pirates. */
export interface PirateSighting {
	systemId: string;
	/** The POI, if known. */
	poiId?: string;
	at: number;
}

/** Key for a set of filtered resources: sorted ids joined by ",". */
export const filterKey = (filters: Iterable<string>): string =>
	[...filters].sort().join(",");

/**
 * Background writes to a store, applied in order; failures are logged (once
 * per distinct message), never thrown.
 */
class WriteQueue<S> {
	private store?: S;
	private writes: Promise<void> = Promise.resolve();
	private lastError = "";

	attach(store: S): void {
		this.store = store;
	}

	enqueue(write: (s: S) => Promise<void>): void {
		const store = this.store;
		if (!store) return;
		this.writes = this.writes.then(() =>
			write(store).catch((err) => {
				const msg = errMsg(err);
				if (msg !== this.lastError) log.warn(`store write failed: ${msg}`);
				this.lastError = msg;
			}),
		);
	}

	/** Wait for pending writes (on shutdown). */
	flush(): Promise<void> {
		return this.writes;
	}
}

/**
 * What every player knows about the world: systems, belts, stations, prices,
 * ore mixes and bids. One instance is shared by all players in the process,
 * so what one charts or prices the others use at once. Read synchronously;
 * when a store is attached, every change is also written to it in the
 * background (in order), and `load` restores it after a restart.
 */
export class World {
	private readonly data: WorldData = {
		systems: {},
		pois: {},
		prices: {},
		empires: {},
	};
	/** POIs found missing from where they were charted, until when. */
	private readonly gone = new Map<string, number>();
	/** Fuel per unit at each station, tax included, from the last refuel there (persisted). */
	private readonly fuelPrices = new Map<string, number>();
	/** Each station's market (best ask and bid per item), as last read (persisted). */
	private readonly markets = new Map<
		string,
		{ at: number; items: Map<string, Quote> }
	>();
	/** Mission boards as last read by any player (not persisted). */
	private readonly boards = new Map<string, { at: number; offers: Offer[] }>();
	private readonly charges = new Map<string, number>();
	private readonly jobs = new Map<string, number>();
	/** Who last set out to read a board, and until when it counts, by base id. */
	private readonly boardClaims = new Map<
		string,
		{ by: string; until: number }
	>();
	/** Units players are bringing to a bid, by station and item, then player. */
	private readonly buyerClaims = new Map<
		string,
		Map<string, { qty: number; until: number }>
	>();
	/** Latest pirates met, by system id (kept in the players' action logs). */
	private readonly pirates = new Map<string, PirateSighting>();
	private readonly queue = new WriteQueue<WorldPersistence>();

	/** Persist every change to `store` from now on. */
	attach(store: WorldPersistence): void {
		this.queue.attach(store);
	}

	/** Restore what earlier runs learned. */
	load(world: WorldSnapshot): void {
		for (const s of world.systems) this.data.systems[s.id] = s;
		for (const p of world.pois) this.data.pois[p.id] = p;
		for (const p of world.prices)
			this.data.prices[p.itemId] = { price: p.price, at: p.at };
		Object.assign(this.data.empires, world.empires);
		for (const m of world.markets ?? [])
			this.markets.set(m.baseId, {
				at: m.at,
				items: new Map(m.quotes.map((q) => [q.itemId, q])),
			});
		for (const f of world.fuelPrices ?? [])
			this.fuelPrices.set(f.baseId, f.perUnit);
		for (const p of world.pirates ?? []) this.recordPirates(p);
	}

	/** A player met pirates. */
	recordPirates(seen: PirateSighting): void {
		const old = this.pirates.get(seen.systemId);
		if (!old || old.at <= seen.at) this.pirates.set(seen.systemId, seen);
	}

	/** Pirates met in a system within `maxAgeMs`, if any. */
	piratesIn(
		systemId: string,
		maxAgeMs: number = config.pirateSeenMs,
	): PirateSighting | undefined {
		const p = this.pirates.get(systemId);
		return p && Date.now() - p.at <= maxAgeMs ? p : undefined;
	}

	flush(): Promise<void> {
		return this.queue.flush();
	}

	private enqueue(write: (s: WorldPersistence) => Promise<void>): void {
		this.queue.enqueue(write);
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

	/** A mobile station is now in another system. */
	movePoi(poiId: string, systemId: string): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		poi.systemId = systemId;
		this.gone.delete(poiId);
		const { id, type, name, baseId } = poi;
		this.enqueue((s) => s.savePoiMeta({ id, systemId, type, name, baseId }));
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

	/** Replace what a station's market was seen offering and bidding. */
	recordMarket(baseId: string, quotes: Quote[]): void {
		const at = Date.now();
		this.markets.set(baseId, {
			at,
			items: new Map(quotes.map((q) => [q.itemId, q])),
		});
		this.enqueue((s) => s.saveMarket(baseId, at, quotes));
	}

	recordBoard(baseId: string, offers: Offer[]): void {
		this.boards.set(baseId, { at: Date.now(), offers });
	}

	/** Accepting a mission cost this much: what the players expect it to. */
	recordCharge(template: string, credits: number): void {
		this.charges.set(template, Math.max(credits, this.charge(template)));
	}

	/** What accepting a mission is known to cost, by template id. */
	charge(template?: string): number {
		if (!template) return 0;
		return this.charges.get(template) ?? config.missionCharges[template] ?? 0;
	}

	/** A player took a job from this board. */
	recordJob(baseId: string): void {
		this.jobs.set(baseId, this.jobsAt(baseId) + 1);
	}

	/** Jobs players took from this board since the start. */
	jobsAt(baseId: string): number {
		return this.jobs.get(baseId) ?? 0;
	}

	/** A player took a one-off offer: it is off the board for the others. */
	takeOffer(baseId: string, missionId: string): void {
		const b = this.boards.get(baseId);
		if (b) b.offers = b.offers.filter((o) => o.mission_id !== missionId);
	}

	/** A station's board as last read by any player, if within `maxAgeMs`. */
	board(
		baseId: string,
		maxAgeMs: number,
	): { at: number; offers: Offer[] } | undefined {
		const b = this.boards.get(baseId);
		return b && Date.now() - b.at <= maxAgeMs ? b : undefined;
	}

	/** A player sets out to read a board: the others look elsewhere first. */
	claimBoard(baseId: string, by: string, jumps = 0): void {
		// Whoever set out first keeps it.
		if (this.boardClaimed(baseId, by)) return;
		const ms = config.boardClaimMs + jumps * config.boardClaimJumpMs;
		this.boardClaims.set(baseId, { by, until: Date.now() + ms });
	}

	/** Is a player other than `me` on its way to this board? */
	boardClaimed(baseId: string, me: string): boolean {
		const c = this.boardClaims.get(baseId);
		return !!c && c.by !== me && Date.now() <= c.until;
	}

	/** `by` has read the board it set out for: what is left is anyone's. */
	releaseBoard(baseId: string, by: string): void {
		if (this.boardClaims.get(baseId)?.by === by)
			this.boardClaims.delete(baseId);
	}

	/** `by` is bringing `qty` of an item to a station's bid, `jumps` away. */
	claimBuyer(
		baseId: string,
		itemId: string,
		by: string,
		qty: number,
		jumps = 0,
	): void {
		const key = `${baseId}:${itemId}`;
		const claims = this.buyerClaims.get(key) ?? new Map();
		const ms = config.buyerClaimMs + jumps * config.buyerClaimJumpMs;
		claims.set(by, { qty, until: Date.now() + ms });
		this.buyerClaims.set(key, claims);
	}

	/** Units players other than `me` are bringing to a station's bid. */
	buyerClaimed(baseId: string, itemId: string, me: string): number {
		let n = 0;
		for (const [by, c] of this.buyerClaims.get(`${baseId}:${itemId}`) ?? [])
			if (by !== me && Date.now() <= c.until) n += c.qty;
		return n;
	}

	/** `by` sold there, or gave the run up. */
	releaseBuyer(baseId: string, itemId: string, by: string): void {
		this.buyerClaims.get(`${baseId}:${itemId}`)?.delete(by);
	}

	/**
	 * The usual ask for an item elsewhere: the median over the other stations
	 * whose markets were read lately, or undefined with too few of them.
	 */
	fairAsk(itemId: string, exceptBase?: string): number | undefined {
		const asks: number[] = [];
		for (const [baseId, m] of this.markets) {
			if (baseId === exceptBase) continue;
			if (Date.now() - m.at > config.fairAskMaxAgeMs) continue;
			const ask = m.items.get(itemId)?.ask ?? 0;
			if (ask > 0) asks.push(ask);
		}
		if (asks.length < config.fairAskStations) return undefined;
		asks.sort((a, b) => a - b);
		return asks[Math.floor((asks.length - 1) / 2)];
	}

	/** When a station's market was last read (0 if never). */
	marketReadAt(baseId: string): number {
		return this.markets.get(baseId)?.at ?? 0;
	}

	/** What a unit of fuel cost at a station, tax included (last refuel there). */
	recordFuelPrice(baseId: string, perUnit: number): void {
		if (!(perUnit > 0)) return;
		const prev = this.fuelPrices.get(baseId);
		this.fuelPrices.set(baseId, perUnit);
		if (prev === undefined || Math.abs(prev - perUnit) > 0.005) {
			const at = Date.now();
			this.enqueue((s) => s.saveFuelPrice(baseId, perUnit, at));
		}
	}

	fuelPrice(baseId: string): number | undefined {
		return this.fuelPrices.get(baseId);
	}

	/** A station's market, if read within `maxAgeMs`. */
	market(
		baseId: string,
		maxAgeMs: number,
	): ReadonlyMap<string, Quote> | undefined {
		const m = this.markets.get(baseId);
		return m && Date.now() - m.at <= maxAgeMs ? m.items : undefined;
	}

	/** A station's best bid for an item, if seen within `maxAgeMs`. */
	bid(
		baseId: string,
		itemId: string,
		maxAgeMs: number,
	): { price: number; quantity: number } | undefined {
		const q = this.market(baseId, maxAgeMs)?.get(itemId);
		return q && q.bid > 0 && q.bidQty > 0
			? { price: q.bid, quantity: q.bidQty }
			: undefined;
	}

	/**
	 * Jumps from `start` to every system reachable over charted connections,
	 * up to `limit`. Uncharted systems are included (their connections are
	 * unknown, so the search stops there).
	 */
	distances(
		start: string,
		limit = Number.POSITIVE_INFINITY,
	): Map<string, number> {
		const dist = new Map([[start, 0]]);
		const queue = [start];
		for (let i = 0; i < queue.length; i++) {
			const id = queue[i] as string;
			const d = dist.get(id) as number;
			if (d >= limit) continue;
			for (const next of this.data.systems[id]?.connections ?? []) {
				if (dist.has(next)) continue;
				dist.set(next, d + 1);
				queue.push(next);
			}
		}
		return dist;
	}
}

/** A bit of a player's state that outlives a restart; see `Memory.kept`. */
export interface Kept<T extends object> {
	get(): Partial<T> | undefined;
	set(value: T): void;
}

/**
 * One player's view: the shared `World`, plus what is the player's own
 * (board reads, stations that refused it docking) and a queue for its own
 * writes (mining speed, runs, board reads, kept state).
 */
export class Memory {
	/** When this player last read each mission board, by key (e.g. "contracts:<base_id>"). */
	private readonly boardReads = new Map<string, number>();
	/** State kept across restarts, by key (see `kept`). */
	private readonly state = new Map<string, object>();
	private readonly queue = new WriteQueue<PlayerPersistence>();

	constructor(readonly world: World) {}

	/** Persist this player's changes to `store` from now on. */
	attach(store: PlayerPersistence): void {
		this.queue.attach(store);
	}

	/** Queue a background write of this player's own state. */
	enqueue(write: (s: PlayerPersistence) => Promise<void>): void {
		this.queue.enqueue(write);
	}

	/** Wait for this player's background writes to finish (on shutdown). */
	flush(): Promise<void> {
		return this.queue.flush();
	}

	/** Restore this player's board-read times from a previous run. */
	loadBoardReads(reads: Map<string, number>): void {
		for (const [k, at] of reads) this.boardReads.set(k, at);
	}

	/** Restore this player's state from a previous run. */
	loadState(state: Map<string, object>): void {
		for (const [k, v] of state) this.state.set(k, v);
		for (const [id, n] of Object.entries(this.charges.get() ?? {}))
			if (typeof n === "number") this.world.recordCharge(id, n);
	}

	private get charges(): Kept<Record<string, number>> {
		return this.kept("charges");
	}

	/** This player paid to accept a mission: remember it, for all players. */
	recordCharge(template: string, credits: number): void {
		this.world.recordCharge(template, credits);
		this.charges.set({
			...(this.charges.get() as Record<string, number> | undefined),
			[template]: this.world.charge(template),
		});
	}

	private get costs(): Kept<Record<string, { each: number; at: number }>> {
		return this.kept("costs");
	}

	/** This player bought goods to trade, at this price each. */
	recordCost(itemId: string, each: number): void {
		const now = Date.now();
		const recent = Object.entries(this.costs.get() ?? {}).filter(
			(e): e is [string, { each: number; at: number }] =>
				!!e[1] && now - e[1].at < config.costFloorMs,
		);
		this.costs.set({
			...Object.fromEntries(recent),
			[itemId]: { each, at: now },
		});
	}

	/** Least to sell an item for: near what it cost, if bought to trade lately. */
	costFloor(itemId: string): number {
		const c = this.costs.get()?.[itemId];
		return c && Date.now() - c.at < config.costFloorMs
			? c.each * config.costFloorShare
			: 0;
	}

	/** State under `key` that a restart restores. Write it when it changes. */
	kept<T extends object>(key: string): Kept<T> {
		return {
			get: () => this.state.get(key) as Partial<T> | undefined,
			set: (value) => {
				this.state.set(key, value);
				this.enqueue((s) => s.saveState(key, value));
			},
		};
	}

	/** When a board was last read for a purpose (epoch ms), if ever. */
	boardReadAt(key: string): number | undefined {
		return this.boardReads.get(key);
	}

	recordBoardRead(key: string, at = Date.now()): void {
		this.boardReads.set(key, at);
		this.enqueue((s) => s.saveBoardRead(key, at));
	}

	// ---- the shared world ------------------------------------------------

	system(id: string): SystemInfo | undefined {
		return this.world.system(id);
	}

	poi(id: string): PoiInfo | undefined {
		return this.world.poi(id);
	}

	pois(): PoiInfo[] {
		return this.world.pois();
	}

	markGone(poiId: string, ms: number): void {
		this.world.markGone(poiId, ms);
	}

	movePoi(poiId: string, systemId: string): void {
		this.world.movePoi(poiId, systemId);
	}

	recordSystem(
		sys: SystemInfo,
		pois: Omit<PoiInfo, "deposits" | "seenAt" | "yields">[],
	): void {
		this.world.recordSystem(sys, pois);
	}

	recordDeposits(poiId: string, deposits: Deposit[]): void {
		this.world.recordDeposits(poiId, deposits);
	}

	recordYield(poiId: string, key: string, mined: Record<string, number>): void {
		this.world.recordYield(poiId, key, mined);
	}

	markExhausted(poiId: string): void {
		this.world.markExhausted(poiId);
	}

	recordEmpire(systemId: string, empire: string): void {
		this.world.recordEmpire(systemId, empire);
	}

	empire(systemId: string): string | undefined {
		return this.world.empire(systemId);
	}

	recordPrice(itemId: string, price: number): void {
		this.world.recordPrice(itemId, price);
	}

	price(itemId: string): number | undefined {
		return this.world.price(itemId);
	}

	recordMarket(baseId: string, quotes: Quote[]): void {
		this.world.recordMarket(baseId, quotes);
	}

	market(
		baseId: string,
		maxAgeMs: number,
	): ReadonlyMap<string, Quote> | undefined {
		return this.world.market(baseId, maxAgeMs);
	}

	marketReadAt(baseId: string): number {
		return this.world.marketReadAt(baseId);
	}

	recordFuelPrice(baseId: string, perUnit: number): void {
		this.world.recordFuelPrice(baseId, perUnit);
	}

	fuelPrice(baseId: string): number | undefined {
		return this.world.fuelPrice(baseId);
	}

	bid(
		baseId: string,
		itemId: string,
		maxAgeMs: number,
	): { price: number; quantity: number } | undefined {
		return this.world.bid(baseId, itemId, maxAgeMs);
	}

	distances(start: string, limit?: number): Map<string, number> {
		return this.world.distances(start, limit);
	}

	// ---- stations, as this player may use them ---------------------------

	/** The station POI of a base, if charted. */
	stationOfBase(baseId: string): PoiInfo | undefined {
		return this.pois().find((p) => p.baseId === baseId);
	}

	/** Stations in a system this player may dock at. */
	stationsIn(systemId: string): PoiInfo[] {
		return this.pois().filter(
			(p) => p.systemId === systemId && p.baseId && this.canDock(p.baseId),
		);
	}

	/**
	 * Stations that refused this player docking (e.g. faction outposts), and
	 * when. Kept over a restart: finding out again can strand the ship.
	 */
	private get refusals(): Kept<Record<string, number>> {
		return this.kept("nodock");
	}

	/** Don't pick this station for `noDockMs`: it refused docking. */
	markNoDock(baseId: string): void {
		const now = Date.now();
		const recent = Object.entries(this.refusals.get() ?? {}).filter(
			(e): e is [string, number] => now - (e[1] ?? 0) < config.noDockMs,
		);
		this.refusals.set({ ...Object.fromEntries(recent), [baseId]: now });
	}

	canDock(baseId: string): boolean {
		const at = this.refusals.get()?.[baseId];
		return at === undefined || Date.now() - at >= config.noDockMs;
	}
}
