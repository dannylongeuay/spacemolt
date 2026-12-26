import { type Account, SpacemoltError } from "@spacemolt/lib";
import { config } from "./config.ts";
import { MiningContracts } from "./contracts.ts";
import { Economy } from "./economy.ts";
import { MiningHulls, Shipyard } from "./hull.ts";
import { errMsg, log } from "./log.ts";
import { filterKey, type Memory, type PoiInfo } from "./memory.ts";
import {
	chartCurrentSystem,
	dockAt,
	goToPoi,
	goToSystem,
	observeDeposits,
	systemEmpire,
} from "./nav.ts";
import { Perf } from "./perf.ts";
import type { Pilot } from "./pilot.ts";
import type { Profile } from "./players.ts";
import { Reach } from "./reach.ts";
import { idle } from "./stats.ts";
import { type Catalog, recordMarketPrices, sellCargo } from "./trade.ts";
import type { Trader } from "./trader.ts";
import { applyUpgrades, miningPower } from "./upgrade.ts";

/** Belts the bot can mine with a mining laser. */
const MINABLE_TYPES = new Set(["asteroid_belt", "asteroid"]);

type Target =
	| { kind: "mine"; poi: PoiInfo }
	| { kind: "explore"; systemId: string }
	| { kind: "idle" };

export class MinerBot {
	/** Bought modules waiting to be installed: never sold. */
	private readonly keep = new Set<string>();
	/** Measured mining speed. */
	private readonly perf: Perf;
	/** Credits per hour at belts, for choosing belts, upgrades and hulls. */
	private readonly economy: Economy;
	/** Hull commissions and swaps. */
	private readonly shipyard: Shipyard;
	/** Home system (from the profile, else where the ship started). */
	private readonly home: string;
	/**
	 * Credits never spent on upgrades or hulls. A bootstrapping player raises
	 * it to save towards its goal (see index.ts).
	 */
	reserve: () => number = () => config.creditReserve;
	/**
	 * Whether to tour other stations' boards for mining contracts (off while
	 * a mission runner mines as fallback work: it should mine, not tour).
	 */
	tourBoards: () => boolean = () => true;
	/**
	 * Whether to commission and fly mining hulls (off for a hunter: it picks
	 * its hulls for combat, not cargo).
	 */
	buyHulls: () => boolean = () => true;
	/** Mining contracts taken from mission boards. */
	readonly contracts: MiningContracts;
	/**
	 * Value ore nobody in range bids for at nothing, so only ore that sells
	 * (or that an open contract wants) is mined: miners and fallback mining,
	 * see index.ts.
	 */
	bidsOnly: () => boolean = () => false;
	/** Hauls stored ore to stations that bid for it (miners; see index.ts). */
	hauler?: Trader;
	private haulCheckedAt = 0;
	/** Best bid per item at stations in range, this step (see `bestBid`). */
	private bids?: Map<string, number>;
	/** Stations in range and jumps from each belt's system, this step. */
	private sellStations?: PoiInfo[];
	private readonly sellHops = new Map<string, Map<string, number>>();
	/**
	 * Range beyond the profile's, grown while loads find no buyers or there
	 * is no ore to mine (see `Reach`).
	 */
	private readonly reach: Reach;

	private readonly account: Account;
	private readonly profile: Profile;
	private readonly memory: Memory;
	private readonly catalog: Catalog;
	private readonly signal: AbortSignal;

	constructor(
		private readonly pilot: Pilot,
		/** Mining speeds measured in earlier runs (from the store). */
		miningSpeed?: Map<number, number>,
	) {
		const { account, profile, memory, catalog } = pilot;
		this.reach = new Reach(
			"ore buyers",
			config.reachMaxLevelOther,
			memory.kept("reach.ore"),
		);
		this.account = account;
		this.profile = profile;
		this.memory = memory;
		this.catalog = catalog;
		this.signal = pilot.signal;
		this.home = pilot.home;
		this.perf = new Perf((power, spu) =>
			memory.enqueue((st) => st.saveMiningSpeed(power, spu)),
		);
		if (miningSpeed) this.perf.load(miningSpeed);
		this.economy = new Economy(
			memory,
			catalog,
			this.perf,
			() => this.knownBelts(),
			(poi) => this.hopsToSell(poi),
			(id) => this.contracts.bonus(id),
			(id) => this.bestBid(id),
			() => (this.bidsOnly() ? 0 : config.unbidValueShare),
			(load, poi) => this.loadValue(load, poi),
		);
		this.contracts = new MiningContracts(pilot, () => this.minableOres());
		this.shipyard = new Shipyard(
			account,
			catalog,
			memory,
			new MiningHulls(account, catalog, this.economy, profile.empire, () =>
				this.reserve(),
			),
		);
	}

	/** Dock at the nearest known station; throws when none is known. */
	private async dockNearest(): Promise<void> {
		if (!(await this.pilot.dockNearest())) throw new Error("no known station");
	}

	/** Units in cargo the bot would sell (everything but modules awaiting install). */
	private get sellableCargo(): number {
		return (this.account.cargo ?? [])
			.filter((c) => !this.keep.has(c.item_id))
			.reduce((n, c) => n + c.quantity, 0);
	}

	/**
	 * The server refused to mine more (cargo_full): the next unit may not fit
	 * even with a little space left. Cleared once cargo is sold.
	 */
	private holdFull = false;

	private get cargoFull(): boolean {
		const s = this.account.ship;
		return this.holdFull || (!!s && s.cargo_used >= s.cargo_capacity);
	}

	/** Systems within range of home (charted or not), excluding other empires. */
	private inRange(): Map<string, number> {
		const range = this.memory.distances(
			this.home,
			this.profile.maxJumps + this.reach.jumps,
		);
		for (const id of range.keys()) {
			const empire = this.memory.empire(id) ?? this.memory.system(id)?.empire;
			if (empire !== undefined && empire !== this.profile.empire)
				range.delete(id);
		}
		return range;
	}

	private hops(systemId: string): number {
		const here = this.account.location?.system_id ?? this.home;
		return (
			this.memory.distances(here).get(systemId) ?? this.profile.maxJumps * 2
		);
	}

	/** Minable belts in range. */
	private beltsInRange(): PoiInfo[] {
		const range = this.inRange();
		return this.memory
			.pois()
			.filter((p) => MINABLE_TYPES.has(p.type) && range.has(p.systemId));
	}

	/**
	 * Ores still to be had at belts in range: deposits not depleted, or any
	 * ore seen or mined at a belt not checked for `staleAfterMs` (it may have
	 * refilled).
	 */
	private minableOres(): Set<string> {
		const ores = new Set<string>();
		const now = Date.now();
		for (const p of this.beltsInRange()) {
			const fresh = !!p.seenAt && now - p.seenAt <= config.staleAfterMs;
			for (const d of p.deposits ?? [])
				if (!fresh || d.remaining === -1 || (d.remaining ?? 0) > 0)
					ores.add(d.item_id);
			if (fresh && p.deposits) continue;
			for (const mix of Object.values(p.yields ?? {}))
				for (const id of Object.keys(mix)) ores.add(id);
		}
		return ores;
	}

	/** Belts in range whose deposits were seen recently. */
	private knownBelts(): PoiInfo[] {
		const now = Date.now();
		return this.beltsInRange().filter(
			(p) => p.seenAt && now - p.seenAt <= config.staleAfterMs,
		);
	}

	/** Jumps from a belt to where the bot sells: its own system, else home. */
	private hopsToSell(poi: PoiInfo): number {
		if (this.memory.stationsIn(poi.systemId).length) return 0;
		return (
			this.memory.distances(poi.systemId).get(this.home) ??
			this.profile.maxJumps
		);
	}

	private chooseTarget(): Target {
		const now = Date.now();
		const belts = this.beltsInRange();
		const range = this.inRange();

		// 1. Known belt with the best expected earnings (credits per hour).
		const fit = this.economy.fitOf(
			this.account,
			miningPower(this.account, this.catalog),
		);
		const best = this.economy.best(fit, true);
		if (best.poi) return { kind: "mine", poi: best.poi };

		// 2. Unvisited or stale belts, nearest first.
		const unknown = belts
			.filter((p) => !p.seenAt || now - p.seenAt > config.staleAfterMs)
			.sort(
				(a, b) =>
					this.hops(a.systemId) - this.hops(b.systemId) ||
					(a.seenAt ?? 0) - (b.seenAt ?? 0),
			);
		if (unknown[0]) return { kind: "mine", poi: unknown[0] };

		// 3. In-range systems we have never charted, nearest first.
		const uncharted = [...range.keys()]
			.filter((s) => !this.memory.system(s))
			.sort((a, b) => this.hops(a) - this.hops(b))[0];
		if (uncharted) return { kind: "explore", systemId: uncharted };

		return { kind: "idle" };
	}

	/** Charted stations in range, where the bot may go to buy upgrades. */
	private stationsInRange(): PoiInfo[] {
		const range = this.inRange();
		return this.memory
			.pois()
			.filter(
				(p) =>
					p.baseId && this.memory.canDock(p.baseId) && range.has(p.systemId),
			)
			.sort((a, b) => this.hops(a.systemId) - this.hops(b.systemId));
	}

	/**
	 * Repair, refuel, sell, upgrade. Assumes docked. If the next upgrade is
	 * sold at another station in range, go there once and buy it.
	 */
	private async serviceAtStation(): Promise<void> {
		await this.serviceHere(this.stationsInRange(), true);
	}

	private async serviceHere(
		shops: PoiInfo[],
		allowDetour: boolean,
	): Promise<void> {
		await this.pilot.repairAndRefuel();
		await recordMarketPrices(this.account, this.memory);
		// Contracts count ore as it is mined, so turn in before selling.
		const handIn = await this.contracts.service().catch((err) => {
			log.error("contracts:", errMsg(err));
			return undefined;
		});
		// Contraband aboard is a smuggling job's, lent by the fixer: never sell it.
		for (const c of this.account.cargo ?? []) {
			const item = this.catalog.item(c.item_id);
			if (item && "category" in item && item.category === "contraband")
				this.keep.add(c.item_id);
		}
		const load = this.sellableCargo;
		const sold = await sellCargo(
			this.account,
			this.memory,
			this.catalog,
			this.keep,
		);
		// A load nobody bid on (it went to storage) counts as idle.
		if (load > 0) {
			if (sold > 0) this.reach.busy();
			else this.reach.idle();
		}
		this.holdFull = false;
		// The sale used up bids: don't count on them for the next load.
		if (sold > 0) await recordMarketPrices(this.account, this.memory);
		this.forgetBids();
		// Hull first, so module upgrades are judged on the ship actually flown.
		const pickup = this.buyHulls()
			? await this.shipyard.service().catch((err) => {
					log.error("shipyard:", errMsg(err));
					return undefined;
				})
			: undefined;
		const shop = await applyUpgrades(
			this.account,
			this.catalog,
			this.economy,
			this.keep,
			shops,
			this.reserve(),
		);
		// Sell any modules the upgrades replaced.
		if (this.sellableCargo > 0) {
			await sellCargo(this.account, this.memory, this.catalog, this.keep);
		}
		log.info(`credits: ${this.account.credits}`);

		// One detour at most: a contract to hand in, a finished hull, else a
		// module shop.
		const detour = handIn ?? pickup ?? shop?.poi;
		if (detour && allowDetour && !this.signal.aborted) {
			await goToPoi(this.account, this.memory, detour.id);
			await dockAt(this.account, this.memory, detour);
			await this.serviceHere([], false);
		}
	}

	/** Cargo quantities by item. */
	private cargoCounts(): Map<string, number> {
		return new Map(
			(this.account.cargo ?? []).map((c) => [c.item_id, c.quantity]),
		);
	}

	/** Mine at the current POI until the hold is full or the deposit gives out. */
	private async mineHere(): Promise<void> {
		const poiId = this.account.location?.poi_id;
		const used = () => this.account.ship?.cargo_used ?? 0;
		const start = used();
		const startedAt = Date.now();
		const power = miningPower(this.account, this.catalog);
		const before = this.cargoCounts();
		let misses = 0;
		let exhausted = false;
		while (!this.signal.aborted && !this.cargoFull) {
			try {
				const before = used();
				await this.account.commands.spacemolt.mine();
				// A tick can yield nothing (low mining power vs richness); give up
				// only after several empty ticks in a row.
				misses = used() > before ? 0 : misses + 1;
				if (misses >= 5) {
					log.info("stopped mining: no yield");
					break;
				}
			} catch (err) {
				if (
					err instanceof SpacemoltError &&
					["depleted", "deposit_too_sparse", "cargo_full"].includes(err.code)
				) {
					if (err.code === "cargo_full") this.holdFull = true;
					else if (poiId) {
						this.memory.markExhausted(poiId);
						exhausted = true;
					}
					log.info(`stopped mining: ${err.code}`);
					break;
				}
				throw err;
			}
		}
		// The location can still list ore after the server says the belt is
		// depleted; do not let it undo the exhausted mark.
		if (!exhausted) observeDeposits(this.account, this.memory);
		this.perf.mineEnd(used() - start, (Date.now() - startedAt) / 1000, power);

		// Learn this belt's ore mix and report what the run is worth.
		const mined: Record<string, number> = {};
		let worth = 0;
		for (const [id, n] of this.cargoCounts()) {
			const d = n - (before.get(id) ?? 0);
			if (d <= 0) continue;
			mined[id] = d;
			worth += d * this.economy.price(id);
		}
		const poi = poiId ? this.memory.poi(poiId) : undefined;
		if (poi)
			worth = this.loadValue(new Map(Object.entries(mined)), poi) ?? worth;
		const filters = filterKey(this.economy.fitOf(this.account, power).filters);
		if (poiId && Object.keys(mined).length)
			this.memory.recordYield(poiId, filters, mined);
		const units = used() - start;
		this.memory.enqueue((st) =>
			st.saveRun({
				poiId,
				power,
				filterKey: filters,
				startedAt,
				endedAt: Date.now(),
				units,
				mix: mined,
				worth,
			}),
		);
		const s = this.account.ship;
		const mix = Object.entries(mined)
			.sort((a, b) => b[1] - a[1])
			.map(([id, n]) => `${n} ${id}`)
			.join(", ");
		log.info(
			`mined ${used() - start} units${mix ? ` (${mix})` : ""}, worth ~${Math.round(worth)}cr (cargo ${s?.cargo_used}/${s?.cargo_capacity})`,
		);
	}

	/**
	 * Dock where the cargo sells best: the station in range seen bidding the
	 * most for it, less `sellJumpCost` per jump; with no bids known, the
	 * nearest station.
	 */
	private async dockToSell(): Promise<void> {
		if (this.account.location?.docked_at) return;
		const cargo = (this.account.cargo ?? []).filter(
			(c) => c.quantity > 0 && !this.keep.has(c.item_id),
		);
		let best: { poi: PoiInfo; revenue: number; score: number } | undefined;
		if (cargo.length)
			for (const poi of this.stationsInRange()) {
				const revenue = this.revenueAt(
					poi,
					cargo.map((c) => [c.item_id, c.quantity]),
				);
				const score = revenue - this.hops(poi.systemId) * config.sellJumpCost;
				if (revenue > 0 && score > 0 && (!best || score > best.score))
					best = { poi, revenue, score };
			}
		if (!best) {
			await this.dockNearest();
			return;
		}
		log.info(
			`selling at ${best.poi.name}: bids there for ~${Math.round(best.revenue)}cr of the cargo`,
		);
		await goToPoi(this.account, this.memory, best.poi.id);
		await dockAt(this.account, this.memory, best.poi);
	}

	/** What the bids seen at a station would pay for goods. */
	private revenueAt(poi: PoiInfo, goods: Iterable<[string, number]>): number {
		let revenue = 0;
		for (const [id, n] of goods) {
			const b =
				poi.baseId && this.memory.bid(poi.baseId, id, config.sellBidsMaxAgeMs);
			if (b) revenue += Math.min(n, b.quantity) * b.price;
		}
		return revenue;
	}

	/**
	 * What a load mined at a belt fetches at the best station in range, less
	 * `sellJumpCost` per jump there (see `dockToSell`): bids take only so many
	 * units, so a hold of ore can be worth far less than its best price says.
	 * Undefined unless `bidsOnly`, or when no market was read lately.
	 */
	private loadValue(
		load: Map<string, number>,
		poi: PoiInfo,
	): number | undefined {
		if (!this.bidsOnly() || this.bestBid("") === undefined) return undefined;
		this.sellStations ??= this.stationsInRange();
		let hops = this.sellHops.get(poi.systemId);
		if (!hops) {
			hops = this.memory.distances(poi.systemId);
			this.sellHops.set(poi.systemId, hops);
		}
		let best = 0;
		for (const st of this.sellStations) {
			const n = hops.get(st.systemId);
			if (n === undefined) continue;
			best = Math.max(best, this.revenueAt(st, load) - n * config.sellJumpCost);
		}
		return best;
	}

	/** Drop what was cached from markets for this step. */
	private forgetBids(): void {
		this.bids = undefined;
		this.sellStations = undefined;
		this.sellHops.clear();
	}

	/**
	 * Best bid for an item at stations in range seen within
	 * `sellBidsMaxAgeMs`: 0 if those markets don't bid for it, undefined if
	 * none was read (cached for the step: belts and upgrades ask often).
	 */
	private bestBid(itemId: string): number | undefined {
		if (!this.bids) {
			const bids = new Map<string, number>();
			for (const poi of this.stationsInRange())
				for (const q of this.memory
					.market(poi.baseId as string, config.sellBidsMaxAgeMs)
					?.values() ?? [])
					if (q.bid > (bids.get(q.itemId) ?? 0)) bids.set(q.itemId, q.bid);
			this.bids = bids;
		}
		// No market read lately: no judgement either way.
		return this.bids.size ? (this.bids.get(itemId) ?? 0) : undefined;
	}

	/**
	 * Haul stored ore to a station that bids for it, when the hold is empty:
	 * a run under way first, else a new one every `haulCheckMs`. Returns
	 * whether it took the step.
	 */
	private async haul(): Promise<boolean> {
		const hauler = this.hauler;
		if (!hauler) return false;
		if (!hauler.plan) {
			if (this.sellableCargo > 0) return false;
			if (Date.now() - this.haulCheckedAt < config.haulCheckMs) return false;
			this.haulCheckedAt = Date.now();
			if (!(await hauler.ready())) return false;
		}
		await hauler.step();
		return true;
	}

	/** A haul of stored ore is under way. */
	get hauling(): boolean {
		return !!this.hauler?.plan;
	}

	/**
	 * Does mining pay? "good" when the best known belt (open contracts
	 * counted) should earn `minerMinIncome` an hour, "unchecked" when none is
	 * worth anything but some belt or system in range wasn't looked at lately,
	 * else "poor".
	 */
	outlook(): "good" | "poor" | "unchecked" {
		this.forgetBids();
		const fit = this.economy.fitOf(
			this.account,
			miningPower(this.account, this.catalog),
		);
		const best = this.economy.best(fit, true);
		if (best.cph >= config.minerMinIncome) return "good";
		if (best.poi) return "poor";
		return this.chooseTarget().kind === "idle" ? "poor" : "unchecked";
	}

	/**
	 * Is any ore left at the current belt worth something: would a hold of it
	 * pay for the trip to a buyer, or an open contract? Always true unless `bidsOnly`. Goes by the deposits
	 * in view, not the ore mix mined before, which misses new deposits.
	 */
	private oreWanted(): boolean {
		if (!this.bidsOnly()) return true;
		const { filters, cargo } = this.economy.fitOf(this.account, 0);
		const id = this.account.location?.poi_id;
		const poi = id ? this.memory.poi(id) : undefined;
		const pays = (ore: string) =>
			(poi && this.loadValue(new Map([[ore, cargo]]), poi)) ??
			this.economy.price(ore);
		return (this.account.location?.resources ?? []).some(
			(r) =>
				(r.remaining === -1 || (r.remaining ?? 0) > 0) &&
				!filters.has(r.item_id) &&
				pays(r.item_id) + this.contracts.bonus(r.item_id) > 0,
		);
	}

	/**
	 * Does a station in range bid for ore at a belt in range? Undefined when
	 * no market in range was read lately (no judgement).
	 */
	oreBuyers(): boolean | undefined {
		this.forgetBids();
		const ores = this.minableOres();
		let known = false;
		for (const id of ores) {
			const b = this.bestBid(id);
			if (b === undefined) return undefined;
			known = true;
			if (b > 0) return true;
		}
		return known ? false : undefined;
	}

	/** One decision: sell, re-fit, mine, explore or wait. */
	async step(): Promise<void> {
		this.forgetBids();
		const loc = this.account.location;
		if (loc?.system_id && !this.memory.system(loc.system_id))
			await chartCurrentSystem(this.account, this.memory);
		if (await this.haul()) return;

		// Hold has cargo worth selling, or the ship needs service: head to a station.
		const s = this.account.ship;
		const needsService =
			!!s && (s.fuel < s.max_fuel * 0.5 || s.hull < s.max_hull * 0.5);
		if (
			this.cargoFull ||
			needsService ||
			(loc?.docked_at && this.sellableCargo > 0)
		) {
			await this.dockToSell();
			await this.serviceAtStation();
			if (this.cargoFull) {
				log.warn("cargo still full after selling; waiting");
				await idle(config.idleWaitMs, this.signal);
			}
			return;
		}

		// No usable mining module (e.g. an ammo-fed drill): re-fit before mining.
		if (miningPower(this.account, this.catalog) === 0) {
			await this.account.commands.spacemolt.get_ship({}).catch(() => {});
			if (miningPower(this.account, this.catalog) === 0) {
				log.warn("no usable mining module fitted; docking to re-fit");
				await this.dockNearest();
				await this.serviceAtStation();
				if (miningPower(this.account, this.catalog) === 0) {
					log.warn("still no usable mining module; waiting");
					await idle(config.idleWaitMs, this.signal);
				}
				return;
			}
		}

		// Free contract slots: read the boards at other stations in range now
		// and then (contracts pay far more than ore).
		const board = this.tourBoards()
			? this.contracts.boardToCheck(this.stationsInRange())
			: undefined;
		if (board) {
			log.info(`checking the mission board at ${board.name} for contracts`);
			await goToPoi(this.account, this.memory, board.id);
			await dockAt(this.account, this.memory, board);
			await this.serviceAtStation();
			return;
		}

		const target = this.chooseTarget();
		switch (target.kind) {
			case "mine": {
				log.info(`target: ${target.poi.name} (${target.poi.systemId})`);
				await goToPoi(this.account, this.memory, target.poi.id);
				observeDeposits(this.account, this.memory);
				const hasOre = (this.account.location?.resources ?? []).some(
					(r) => r.remaining === -1 || (r.remaining ?? 0) > 0,
				);
				if (hasOre && !this.oreWanted()) {
					// Seen now, so it isn't checked again for `staleAfterMs`.
					log.info(`no buyers in range for the ore at ${target.poi.name}`);
					this.reach.idle();
				} else if (hasOre) await this.mineHere();
				else {
					log.info(`${target.poi.name} is depleted`);
					this.memory.markExhausted(target.poi.id);
				}
				// Partially filled hold and nothing left here: sell what we have.
				if (this.sellableCargo > 0 && this.chooseTarget().kind !== "mine") {
					await this.dockToSell();
					await this.serviceAtStation();
				}
				return;
			}
			case "explore": {
				// Check the owner on the galaxy map before jumping in.
				if (this.memory.empire(target.systemId) === undefined) {
					const empire = await systemEmpire(
						this.account,
						this.memory,
						target.systemId,
					);
					if (empire !== this.profile.empire) {
						log.info(
							`skipping ${target.systemId}: not ${this.profile.empire} space (${empire || "unclaimed"})`,
						);
						return;
					}
				}
				log.info(`exploring ${target.systemId}`);
				await goToSystem(this.account, this.memory, target.systemId);
				return;
			}
			case "idle":
				this.reach.idle();
				log.info("no minable ore known; docking and waiting");
				await this.dockNearest();
				if (this.sellableCargo > 0) await this.serviceAtStation();
				await idle(config.idleWaitMs, this.signal);
				return;
		}
	}
}
