import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { Memory, PoiInfo, Quote } from "./memory.ts";
import { dockAt, goToPoi } from "./nav.ts";
import type { Pilot } from "./pilot.ts";
import { type Catalog, readMarket, sellCargo } from "./trade.ts";

/** A trade run: pick goods up at `from`, sell them into a bid at `to`. */
export interface TradePlan {
	itemId: string;
	qty: number;
	from: PoiInfo;
	to: PoiInfo;
	/** "market": bought at `from`'s ask; "storage": withdrawn from our own storage there. */
	source: "market" | "storage";
	/** Ask per unit at `from` (0 for storage). */
	buyAt: number;
	/** Bid per unit at `to`. */
	sellAt: number;
	/** Expected profit, less `tradeJumpCost` per jump. */
	profit: number;
	jumps: number;
	/** The goods are aboard: next stop is `to`. */
	loaded: boolean;
	/** Times it was sent on to another station because the bid was gone. */
	reroutes?: number;
}

const MAX_REROUTES = 2;

export interface TraderOptions {
	/** Jumps from here it trades within. */
	range: () => number;
	/** Credits it may spend on one load (0: hauls stored goods only). */
	budget: () => number;
}

/**
 * Station-to-station trading, from the markets all players have read (the
 * shared World) and fresh reads of charted stations' markets: buy where an
 * item's ask is low and sell into a bid elsewhere that pays more, or haul
 * goods the player stored earlier to a station that bids for them. Plans one
 * run at a time, worth at least `tradeMinProfit` after `tradeJumpCost` per
 * jump, best profit per jump first; each `step` flies one leg of it.
 * Contraband is never traded (customs). Units other players are bringing to a
 * bid are left to them.
 */
export class Trader {
	plan?: TradePlan;
	/** Our stored goods per station (base id -> item -> units), and when read. */
	private stored = new Map<string, Map<string, number>>();
	private storedAt = 0;
	/** The bid claimed for the current plan (see `setPlan`). */
	private claim?: { baseId: string; itemId: string };
	private readonly account: Account;
	private readonly memory: Memory;
	private readonly catalog: Catalog;

	constructor(
		private readonly pilot: Pilot,
		private readonly opts: TraderOptions,
	) {
		this.account = pilot.account;
		this.memory = pilot.memory;
		this.catalog = pilot.catalog;
	}

	/** What it may spend on a load bought at `ask` for a bid: less at a thin margin. */
	private spend(budget: number, ask: number, bid: number): number {
		const margin = Math.max(0, bid / ask - 1);
		return budget * Math.min(1, margin / config.tradeFullMargin);
	}

	/** Who this is, among the players sharing the world. */
	private get player(): string {
		return this.account.player?.username ?? this.account.id ?? "";
	}

	/** Units a station bids for that no other player is bringing. */
	private bidLeft(baseId: string, q: Quote): number {
		const { world } = this.memory;
		return Math.max(
			0,
			q.bidQty - world.buyerClaimed(baseId, q.itemId, this.player),
		);
	}

	/** Take up a plan, claiming its bid, or drop the current one. */
	private setPlan(p: TradePlan | undefined): void {
		const { world } = this.memory;
		if (this.claim)
			world.releaseBuyer(this.claim.baseId, this.claim.itemId, this.player);
		this.claim = undefined;
		this.plan = p;
		if (!p?.to.baseId) return;
		this.claim = { baseId: p.to.baseId, itemId: p.itemId };
		world.claimBuyer(p.to.baseId, p.itemId, this.player, p.qty, p.jumps);
	}

	private isContraband(itemId: string): boolean {
		const item = this.catalog.item(itemId);
		return !!item && "category" in item && item.category === "contraband";
	}

	/** Charted stations in range it may dock at, outside lawless space, nearest first. */
	private stations(): { poi: PoiInfo; n: number }[] {
		const here = this.pilot.here ?? this.pilot.home;
		const dist = this.memory.distances(here, this.opts.range());
		const out: { poi: PoiInfo; n: number }[] = [];
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || !this.memory.canDock(poi.baseId)) continue;
			const n = dist.get(poi.systemId);
			if (n === undefined) continue;
			const empire =
				this.memory.empire(poi.systemId) ??
				this.memory.system(poi.systemId)?.empire;
			if (empire === "") continue;
			out.push({ poi, n });
		}
		return out.sort((a, b) => a.n - b.n).slice(0, config.tradeStations);
	}

	/** A station's market: as recently read by any player, else read now. */
	private async marketOf(
		baseId: string,
	): Promise<ReadonlyMap<string, Quote> | undefined> {
		const known = this.memory.market(baseId, config.tradeMarketMaxAgeMs);
		if (known) return known;
		const here = baseId === this.pilot.dockedBase ? undefined : baseId;
		await readMarket(this.account, this.memory, here);
		return this.memory.market(baseId, config.tradeMarketMaxAgeMs);
	}

	/** Refresh what we hold in storage, and where (at most every `tradeMarketMaxAgeMs`). */
	private async readStorage(inRange: Set<string>): Promise<void> {
		if (Date.now() - this.storedAt < config.tradeMarketMaxAgeMs) return;
		this.storedAt = Date.now();
		const storage = this.account.commands.spacemolt_storage;
		const view = (station_id?: string) =>
			storage
				.view(station_id ? { station_id } : {})
				.then(
					(r) =>
						r.structuredContent as
							| {
									items?: { item_id: string; quantity: number }[];
									locations?: { base_id: string; item_count: number }[];
							  }
							| undefined,
				)
				.catch(() => undefined);
		const here = await view();
		const stored = new Map<string, Map<string, number>>();
		for (const loc of here?.locations ?? []) {
			if (!loc.item_count || !inRange.has(loc.base_id)) continue;
			const items =
				loc.base_id === this.pilot.dockedBase
					? here?.items
					: (await view(loc.base_id))?.items;
			const m = new Map<string, number>();
			for (const i of items ?? [])
				if (i.quantity > 0) m.set(i.item_id, i.quantity);
			if (m.size) stored.set(loc.base_id, m);
		}
		this.stored = stored;
	}

	/**
	 * Read the markets of up to `tradeSurveyReads` stations in range not read
	 * within `tradeMarketMaxAgeMs`, least recently read first, so trading
	 * and goods sourcing have data before they need it. The World is shared:
	 * every player benefits. Returns how many were read.
	 */
	async survey(): Promise<number> {
		const stale = this.stations()
			.map((s) => s.poi.baseId as string)
			.filter((id) => !this.memory.market(id, config.tradeMarketMaxAgeMs))
			.sort((a, b) => this.memory.marketReadAt(a) - this.memory.marketReadAt(b))
			.slice(0, config.tradeSurveyReads);
		let read = 0;
		for (const id of stale) if (await this.marketOf(id)) read++;
		if (stale.length)
			logChanged(
				"trade survey",
				`trade: read ${read} of ${stale.length} stale market(s) in range${read < stale.length ? " (some reads failed)" : ""}`,
			);
		return read;
	}

	/** The best trade run in range, or undefined if none is worth `tradeMinProfit`. */
	async find(): Promise<TradePlan | undefined> {
		const none = (why: string) => {
			logChanged(
				"trade",
				`trade: no run worth ${config.tradeMinProfit}cr: ${why}`,
			);
			return undefined;
		};
		const stations = this.stations();
		if (!stations.length) return none("no dockable station in range");
		const free = this.pilot.freeCargo();
		if (free <= 0) return none("hold full");
		const budget = Math.max(0, this.opts.budget());
		const markets = new Map<string, ReadonlyMap<string, Quote>>();
		for (const { poi } of stations) {
			const m = await this.marketOf(poi.baseId as string);
			if (m) markets.set(poi.baseId as string, m);
		}
		await this.readStorage(
			new Set(stations.map((s) => s.poi.baseId as string)),
		);
		const between = new Map<string, Map<string, number>>();
		const jumps = (a: PoiInfo, b: PoiInfo): number => {
			let d = between.get(a.systemId);
			if (!d) {
				d = this.memory.distances(a.systemId, this.opts.range() * 2);
				between.set(a.systemId, d);
			}
			return d.get(b.systemId) ?? Number.POSITIVE_INFINITY;
		};

		let best: (TradePlan & { score: number }) | undefined;
		/** The most profitable run short of `tradeMinProfit`, for the log. */
		let nearest: (TradePlan & { score: number }) | undefined;
		let spreads = 0;
		const consider = (
			plan: Omit<TradePlan, "profit" | "jumps" | "loaded">,
			nFrom: number,
		) => {
			const n = nFrom + jumps(plan.from, plan.to);
			if (!Number.isFinite(n)) return;
			spreads++;
			const profit =
				plan.qty * (plan.sellAt - plan.buyAt) - n * config.tradeJumpCost;
			if (profit < config.tradeMinProfit) {
				if (!nearest || profit > nearest.profit)
					nearest = { ...plan, profit, jumps: n, loaded: false, score: 0 };
				return;
			}
			const score = profit / (1 + n);
			if (!best || score > best.score)
				best = { ...plan, profit, jumps: n, loaded: false, score };
		};
		const room = (itemId: string) =>
			Math.floor(free / Math.max(1, this.pilot.sizeOf(itemId)));

		for (const a of stations) {
			const baseA = a.poi.baseId as string;
			// Buy at A's ask, sell into B's bid.
			const mA = budget > 0 ? markets.get(baseA) : undefined;
			for (const qA of mA?.values() ?? []) {
				if (qA.ask <= 0 || this.isContraband(qA.itemId)) continue;
				for (const b of stations) {
					if (b === a) continue;
					const qB = markets.get(b.poi.baseId as string)?.get(qA.itemId);
					if (!qB || qB.bid <= qA.ask) continue;
					const wanted = this.bidLeft(b.poi.baseId as string, qB);
					if (wanted < config.tradeMinBidQty) continue;
					const qty = Math.min(
						qA.askQty,
						wanted,
						room(qA.itemId),
						Math.floor(this.spend(budget, qA.ask, qB.bid) / qA.ask),
					);
					if (qty <= 0) continue;
					consider(
						{
							itemId: qA.itemId,
							qty,
							from: a.poi,
							to: b.poi,
							source: "market",
							buyAt: qA.ask,
							sellAt: qB.bid,
						},
						a.n,
					);
				}
			}
			// Our own goods stored at A, into a bid at any station (A too).
			for (const [itemId, have] of this.stored.get(baseA) ?? []) {
				if (this.isContraband(itemId)) continue;
				for (const b of stations) {
					const qB = markets.get(b.poi.baseId as string)?.get(itemId);
					if (!qB || qB.bid <= 0) continue;
					if (qB.bid < this.memory.costFloor(itemId)) continue;
					const qty = Math.min(
						have,
						this.bidLeft(b.poi.baseId as string, qB),
						room(itemId),
					);
					if (qty <= 0) continue;
					consider(
						{
							itemId,
							qty,
							from: a.poi,
							to: b.poi,
							source: "storage",
							buyAt: 0,
							sellAt: qB.bid,
						},
						a.n,
					);
				}
			}
		}
		if (!best) {
			const stored = [...this.stored.values()].reduce((n, m) => n + m.size, 0);
			return none(
				`${markets.size}/${stations.length} market(s) in range read, ${spreads} spread(s), ${stored} stored item(s)${budget > 0 ? `, budget ${Math.floor(budget)}cr` : ", no budget"}${nearest ? `; best: ${describe(nearest)}` : ""}`,
			);
		}
		const { score: _, ...plan } = best;
		return plan;
	}

	/** Have a plan (finding one if needed)? */
	async ready(): Promise<boolean> {
		if (this.plan) return true;
		this.setPlan(await this.find());
		if (this.plan) log.info(`trade: ${describe(this.plan)}`);
		return !!this.plan;
	}

	private async dockAt(poi: PoiInfo): Promise<void> {
		if (this.pilot.dockedBase === poi.baseId) return;
		await goToPoi(this.account, this.memory, poi.id);
		await dockAt(this.account, this.memory, poi);
	}

	/** Fly one leg of the plan. Returns false when there is no plan. */
	async step(): Promise<boolean> {
		const p = this.plan;
		if (!p) return false;
		try {
			if (!p.loaded) await this.load(p);
			else await this.deliver(p);
		} catch (err) {
			log.info(`trade: ${errMsg(err)}; dropping the run`);
			this.setPlan(undefined);
			throw err;
		}
		return true;
	}

	/** At `from`: buy the goods (if still worth it) or take them out of storage. */
	private async load(p: TradePlan): Promise<void> {
		await this.dockAt(p.from);
		const before = this.pilot.inCargo(p.itemId);
		const room = Math.floor(
			this.pilot.freeCargo() / Math.max(1, this.pilot.sizeOf(p.itemId)),
		);
		if (p.source === "storage") {
			const qty = Math.min(p.qty, room);
			if (qty > 0)
				await this.account.commands.spacemolt_storage.withdraw({
					item_id: p.itemId,
					quantity: qty,
				});
			this.stored.get(p.from.baseId as string)?.delete(p.itemId);
		} else {
			const market = await readMarket(this.account, this.memory);
			// Not known to be a bad deal: fail, so the player backs off. (While
			// the connection was down, the market remembered from before gave
			// the same plan again at once, thousands of times over.)
			if (!market) throw new Error(`can't read the market at ${p.from.name}`);
			const q = market.find((x) => x.itemId === p.itemId);
			// The bid may be gone since it was read: look again before paying.
			const there = (
				await readMarket(this.account, this.memory, p.to.baseId)
			)?.find((x) => x.itemId === p.itemId);
			if (there) p.sellAt = there.bid;
			const wanted = there ? this.bidLeft(p.to.baseId as string, there) : p.qty;
			const qty = Math.min(
				p.qty,
				room,
				wanted >= config.tradeMinBidQty ? wanted : 0,
				q?.askQty ?? 0,
				q && q.ask > 0
					? Math.floor(this.spend(this.opts.budget(), q.ask, p.sellAt) / q.ask)
					: 0,
			);
			if (
				!q ||
				qty <= 0 ||
				qty * (p.sellAt - q.ask) - p.jumps * config.tradeJumpCost <
					config.tradeMinProfit / 2
			) {
				log.info(
					`trade: ${p.itemId} at ${p.from.name} is no longer worth it (ask ${q?.ask ?? "none"}, bid ${p.sellAt} for ${wanted}); dropping the run`,
				);
				this.setPlan(undefined);
				return;
			}
			await this.pilot.s.buy({ id: p.itemId, quantity: qty });
			p.buyAt = q.ask;
			this.memory.recordCost(p.itemId, q.ask);
		}
		const got = this.pilot.inCargo(p.itemId) - before;
		if (got <= 0) {
			log.info(`trade: got no ${p.itemId} at ${p.from.name}; dropping the run`);
			this.setPlan(undefined);
			return;
		}
		log.info(
			`trade: loaded ${got} ${p.itemId} at ${p.from.name}; selling at ${p.to.name}`,
		);
		p.qty = got;
		p.loaded = true;
		this.setPlan(p);
	}

	/**
	 * The bid at `to` fell below what the goods cost: where in range to take
	 * them instead, if a bid there covers that and the trip. At most
	 * `MAX_REROUTES` times a run.
	 */
	private async reroute(
		p: TradePlan,
		have: number,
	): Promise<TradePlan | undefined> {
		if ((p.reroutes ?? 0) >= MAX_REROUTES) return undefined;
		const floor = this.memory.costFloor(p.itemId);
		let best: { poi: PoiInfo; n: number; bid: number; net: number } | undefined;
		for (const { poi, n } of this.stations()) {
			if (poi.baseId === p.to.baseId) continue;
			const q = (await this.marketOf(poi.baseId as string))?.get(p.itemId);
			if (!q || q.bid < floor) continue;
			const wanted = this.bidLeft(poi.baseId as string, q);
			if (wanted <= 0) continue;
			const net = Math.min(have, wanted) * q.bid - n * config.tradeJumpCost;
			if (net > 0 && (!best || net > best.net))
				best = { poi, n, bid: q.bid, net };
		}
		if (!best) return undefined;
		log.info(
			`trade: the bid for ${p.itemId} at ${p.to.name} is gone; taking them to ${best.poi.name} (${best.bid}cr, ${best.n} jump(s))`,
		);
		return {
			...p,
			from: p.to,
			to: best.poi,
			sellAt: best.bid,
			qty: have,
			jumps: best.n,
			reroutes: (p.reroutes ?? 0) + 1,
		};
	}

	/**
	 * At `to`: sell into bids near or above what the goods cost; the rest goes
	 * to a better bid, or is listed or stored.
	 */
	private async deliver(p: TradePlan): Promise<void> {
		await this.dockAt(p.to);
		this.plan = undefined;
		const have = this.pilot.inCargo(p.itemId);
		const q = (await readMarket(this.account, this.memory))?.find(
			(x) => x.itemId === p.itemId,
		);
		const qty = Math.min(have, q?.bidQty ?? 0);
		if (have > 0 && (q?.bid ?? 0) < this.memory.costFloor(p.itemId)) {
			this.setPlan(await this.reroute(p, have));
			if (this.plan) return;
		} else if (q && qty > 0 && q.bid > 0) {
			const r = await this.pilot.s.sell({ id: p.itemId, quantity: qty });
			const earned = r.delta?.details?.total_earned ?? qty * q.bid;
			log.info(
				`trade: sold ${qty} ${p.itemId} at ${p.to.name} for ${earned}cr (+${Math.round(earned - qty * p.buyAt)}cr on cost)`,
			);
			this.memory.recordPrice(p.itemId, q.bid);
			// The sale used up bids: the next plan must not count on them. If
			// the market can't be read, assume this one is gone.
			const base = p.to.baseId as string;
			const after = await readMarket(this.account, this.memory);
			const old = this.memory.market(base, Number.POSITIVE_INFINITY);
			if (!after && old)
				this.memory.recordMarket(
					base,
					[...old.values()].map((x) =>
						x.itemId === p.itemId ? { ...x, bid: 0, bidQty: 0 } : x,
					),
				);
		}
		if (this.pilot.inCargo(p.itemId) > 0) {
			log.info(`trade: no good bid left at ${p.to.name}; listing the rest`);
			const keep = new Set(
				(this.account.cargo ?? [])
					.map((c) => c.item_id)
					.filter((id) => id !== p.itemId),
			);
			await sellCargo(this.account, this.memory, this.catalog, keep);
		}
		this.setPlan(undefined);
	}
}

const describe = (p: TradePlan) =>
	`${p.source === "storage" ? `haul ${p.qty} stored ${p.itemId} from` : `buy ${p.qty} ${p.itemId} at ${p.buyAt}cr in`} ${p.from.name}, sell at ${p.sellAt}cr in ${p.to.name} (~${Math.round(p.profit)}cr after ${p.jumps} jump(s))`;
