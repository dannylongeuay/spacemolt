import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import {
	type HullPlan,
	hullOptions,
	MAX_QUOTES,
	type ModuleCost,
	quoteHull,
	type ShipClassStats,
} from "./hull.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { PoiInfo } from "./memory.ts";
import type { Catalog } from "./trade.ts";
import {
	type FittedModule,
	fitted,
	marketAsks,
	remoteAsks,
	stats,
} from "./upgrade.ts";

/**
 * Ships and modules for mission runners (deliveries, visits, smuggling,
 * trading). What earns there is a hold big enough for the jobs on offer and
 * short jumps, less the fuel both cost: see `missionRate`.
 */

interface HaulerStats extends ModuleCost {
	speed_bonus?: number;
	survey_power?: number;
	hidden?: boolean;
	fixed?: boolean;
	size?: number;
}

/** What a fit means for a mission runner. */
export interface MissionFit {
	cargo: number;
	speed: number;
	fuelPerJump: number;
}

/** Fastest a ship jumps: 7 - speed ticks, at least one. */
const MAX_SPEED = 6;
/** Free cargo a module takes on its way in or out. */
const MODULE_SIZE = 10;

/** Seconds a typical job takes: `missionJumps` jumps, plus docking. */
const jobSecs = (speed: number) =>
	config.missionDockSecs +
	config.missionJumps *
		((7 - Math.min(MAX_SPEED, Math.max(1, speed))) * 10 + 10);

/**
 * How many of the jobs on offer a hold can take, relatively: grows ever
 * more slowly, and not at all past `missionCargoCap` (no job needs more).
 */
const cargoValue = (cargo: number) =>
	Math.min(Math.max(cargo, 1), config.missionCargoCap) **
	config.missionCargoWeight;

/** Estimated credits per hour running missions with a fit, fuel paid. */
export function missionRate(f: MissionFit): number {
	const secs = jobSecs(f.speed);
	const gross =
		config.missionIncome *
		(cargoValue(f.cargo) / cargoValue(100)) *
		(jobSecs(2) / secs);
	const jumps = (3600 / secs) * config.missionJumps;
	return gross - jumps * f.fuelPerJump * config.missionFuelPrice;
}

/** Worth of an extra income over the payback horizon, less its price. */
const net = (extra: number, price: number) =>
	extra * config.missionPaybackHours - price;

const statsOf = (catalog: Catalog, m: { type_id: string }) =>
	stats(catalog, m.type_id) as HaulerStats | undefined;

/** A cargo expander or afterburner without strings attached. */
const buyable = (m: HaulerStats): boolean =>
	m.slot === "utility" &&
	((m.cargo_bonus ?? 0) > 0 || (m.speed_bonus ?? 0) > 0) &&
	!m.ammo_type &&
	!m.special &&
	!m.quest_item &&
	!m.hidden &&
	!m.fixed;

interface Upgrade {
	install: HaulerStats;
	replace?: FittedModule;
	price: number;
	/** Extra credits per hour, from the server's preview of the fit. */
	extra: number;
	fit: MissionFit;
	/** Station selling it; undefined = the docked one. */
	shop?: PoiInfo;
}

const describe = (u: Upgrade) =>
	`${u.install.id}${u.replace ? ` (replacing ${u.replace.type_id})` : ""}: cargo ${u.fit.cargo}, speed ${u.fit.speed}, ${u.fit.fuelPerJump} fuel/jump, ~+${Math.round(u.extra)}cr/h, ${u.price}cr${u.shop ? ` at ${u.shop.name}` : ""}`;

/** Buys and fits cargo expanders and afterburners for a mission runner. */
export class Outfitter {
	/** Modules whose install failed: never bought again this run. */
	private readonly failed = new Set<string>();
	/** "station:module" flown to already: not again. */
	private readonly shopped = new Set<string>();

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		/** Charted stations near enough to fly to for a module, nearest first. */
		private readonly shops: () => PoiInfo[] = () => [],
		/**
		 * Whether its last mining laser may go: a player that could fall back
		 * to bootstrapping needs it.
		 */
		private readonly shedLasers: () => boolean = () => false,
		/** A miner running missions meanwhile: never touch its mining kit. */
		private readonly keepMining = false,
	) {}

	/** The server's figures for a planned set of modules, if it allows it. */
	private async preview(modules: string[]): Promise<MissionFit | undefined> {
		const r = (
			await this.account.commands.spacemolt_ship
				.fit_preview({ modules })
				.catch(() => undefined)
		)?.structuredContent;
		if (!r?.valid || r.stats.jump_range < config.missionMinJumpRange)
			return undefined;
		return {
			cargo: r.stats.cargo_capacity,
			speed: r.stats.speed,
			fuelPerJump: r.stats.fuel_per_jump,
		};
	}

	/**
	 * Fitted modules `item` could take the place of: ones a mission runner has
	 * no use for (ore filters, spare lasers) first, else a smaller one of its
	 * own kind. Survey scanners stay (exploration jobs ask for them).
	 */
	private replaceable(item: HaulerStats): FittedModule[] {
		const utility = fitted(this.account).filter((m) => {
			const st = statsOf(this.catalog, m);
			return (st?.slot ?? m.slot) === "utility" && !st?.fixed;
		});
		const of = (m: FittedModule) => statsOf(this.catalog, m);
		const lasers = utility
			.filter((m) => (of(m)?.mining_power ?? 0) > 0)
			.sort((a, b) => (of(a)?.mining_power ?? 0) - (of(b)?.mining_power ?? 0));
		const spareLasers = this.shedLasers() ? lasers : lasers.slice(0, -1);
		const filter = utility.find((m) =>
			String(of(m)?.special ?? "").startsWith("filter_"),
		);
		const useless = this.keepMining ? undefined : (spareLasers[0] ?? filter);
		const smallest = (f: (m?: HaulerStats) => number) =>
			utility
				.filter((m) => f(of(m)) > 0 && !of(m)?.special)
				.sort((a, b) => f(of(a)) - f(of(b)))[0];
		const cargo = (m?: HaulerStats) => m?.cargo_bonus ?? 0;
		const speed = (m?: HaulerStats) => m?.speed_bonus ?? 0;
		const out = useless ? [useless] : [];
		for (const f of [cargo, speed]) {
			const m = smallest(f);
			// Its own kind only if bigger; the other kind may be worth trading.
			if (m && (f(item) === 0 || f(item) > f(of(m)))) out.push(m);
		}
		return out;
	}

	/** Room in the hold to swap: the new module in, the old one out. */
	private roomFor(item: HaulerStats, replace?: FittedModule): boolean {
		const s = this.account.ship;
		if (!s) return false;
		const old = replace ? statsOf(this.catalog, replace) : undefined;
		const needed =
			(item.size ?? MODULE_SIZE) +
			(old ? (old.size ?? MODULE_SIZE) + (old.cargo_bonus ?? 0) : 0);
		return s.cargo_capacity - s.cargo_used >= needed;
	}

	/** The upgrade worth most over the payback horizon within `budget`. */
	private async best(budget: number): Promise<Upgrade | undefined> {
		const mods = fitted(this.account);
		const ids = mods.map((m) => m.type_id);
		const now = await this.preview(ids);
		const ship = this.account.ship;
		if (!now || !ship) return undefined;
		const rate = missionRate(now);

		const here = this.account.location?.docked_at;
		const markets: { shop?: PoiInfo; asks: Map<string, number> }[] = [
			{
				asks: await marketAsks(this.account).catch(
					() => new Map<string, number>(),
				),
			},
		];
		for (const shop of this.shops())
			if (shop.baseId && shop.baseId !== here)
				markets.push({
					shop,
					asks: await remoteAsks(this.account, shop.baseId),
				});

		const used = mods.filter(
			(m) => (statsOf(this.catalog, m)?.slot ?? m.slot) === "utility",
		).length;
		const free = (ship.utility_slots ?? 0) - used;
		let best: Upgrade | undefined;
		for (const item of this.catalog.items as readonly HaulerStats[]) {
			if (!buyable(item) || this.failed.has(item.id)) continue;
			let offer: { price: number; shop?: PoiInfo } | undefined;
			for (const { shop, asks } of markets) {
				const price = asks.get(item.id);
				if (price === undefined || price > budget) continue;
				if (shop && this.shopped.has(`${shop.baseId}:${item.id}`)) continue;
				if (!offer || price < offer.price) offer = { price, shop };
			}
			if (!offer) continue;
			const swaps: (FittedModule | undefined)[] =
				free > 0 ? [undefined] : this.replaceable(item);
			for (const replace of swaps) {
				if (!this.roomFor(item, replace)) continue;
				const plan = mods
					.filter((m) => m !== replace)
					.map((m) => m.type_id)
					.concat(item.id);
				const fit = await this.preview(plan);
				if (!fit || fit.cargo < ship.cargo_used) continue;
				const extra = missionRate(fit) - rate;
				if (extra < rate * config.missionUpgradeMinGain) continue;
				const u = { install: item, replace, extra, fit, ...offer };
				if (
					net(extra, offer.price) > 0 &&
					(!best || net(extra, offer.price) > net(best.extra, best.price))
				)
					best = u;
			}
		}
		return best;
	}

	/**
	 * Buy and fit what is worth it here, never going below `reserve`. Returns
	 * a station to fly to when the best buy is sold there. Must be docked.
	 */
	async upgrade(reserve: number): Promise<PoiInfo | undefined> {
		if (!this.account.location?.docked_at) return;
		const s = this.account.commands.spacemolt;
		await s.get_ship({}).catch(() => {});
		// One at a time: each changes what the next is worth.
		for (let bought = 0; bought < 4; bought++) {
			const budget = (this.account.credits ?? 0) - reserve;
			if (budget <= 0) return;
			const u = await this.best(budget);
			if (!u) {
				logChanged("outfit", "no cargo or speed module nearby is worth it");
				return;
			}
			if (u.shop) {
				this.shopped.add(`${u.shop.baseId}:${u.install.id}`);
				log.info(`flying to buy ${describe(u)}`);
				return u.shop;
			}
			log.info(`buying ${describe(u)}`);
			let removed = false;
			try {
				await s.buy({ id: u.install.id, quantity: 1 });
				if (u.replace) {
					await s.uninstall_mod({ id: u.replace.module_id });
					removed = true;
				}
				await s.install_mod({ id: u.install.id });
				log.info(`fitted ${u.install.name ?? u.install.id}`);
			} catch (err) {
				this.failed.add(u.install.id);
				log.error(`fitting ${u.install.id} failed:`, errMsg(err));
				if (u.replace && removed)
					await s.install_mod({ id: u.replace.type_id }).catch(() => {});
				return;
			}
			await s.get_ship({}).catch(() => {});
		}
		return;
	}
}

/**
 * A mission runner's hull plan: the bare hull (its empire's or neutral)
 * worth most over the payback horizon with the modules it would carry over.
 * With a much better class one Piloting level away, it saves up instead.
 */
export class MissionHulls implements HullPlan {
	readonly name = "mission hull";

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		private readonly empire: string,
		/** Credits it may spend on a hull. */
		private readonly budget: () => number,
		/** A miner running missions meanwhile: its lasers move over first. */
		private readonly keepMining = false,
	) {}

	/** Classes not to consider: their last order stalled. */
	avoid: (classId: string) => boolean = () => false;

	/** Everything that comes off; what doesn't fit the new hull is stored. */
	transferable(): FittedModule[] {
		return fitted(this.account).filter((m) => !statsOf(this.catalog, m)?.fixed);
	}

	installFirst(m: FittedModule): number {
		const st = statsOf(this.catalog, m);
		if ((st?.survey_power ?? 0) > 0) return 1000;
		if (this.keepMining && (st?.mining_power ?? 0) > 0)
			return 500 + (st?.mining_power ?? 0);
		if ((st?.cargo_bonus ?? 0) > 0) return 100 + (st?.cargo_bonus ?? 0);
		return (st?.speed_bonus ?? 0) > 0 ? 100 : 0;
	}

	/** Credits per hour of a class, with the modules that fit it. */
	private rate(cls: ShipClassStats, withModules = true): number {
		const mods = withModules
			? this.transferable().sort(
					(a, b) => this.installFirst(b) - this.installFirst(a),
				)
			: [];
		const room: Record<string, number> = {
			utility: cls.utility_slots,
			weapon: cls.weapon_slots ?? 0,
			defense: cls.defense_slots ?? 0,
		};
		let cpu = cls.cpu_capacity;
		let power = cls.power_capacity;
		let cargo = cls.cargo_capacity;
		let speed = cls.base_speed ?? 1;
		for (const m of mods) {
			const st = statsOf(this.catalog, m);
			const slot = st?.slot ?? "";
			if (!st || !(room[slot] ?? 0)) continue;
			if ((st.cpu_usage ?? 0) > cpu || (st.power_usage ?? 0) > power) continue;
			room[slot] = (room[slot] ?? 0) - 1;
			cpu -= st.cpu_usage ?? 0;
			power -= st.power_usage ?? 0;
			cargo += st.cargo_bonus ?? 0;
			speed += st.speed_bonus ?? 0;
		}
		// The catalog doesn't give a hull's fuel use: it grows with size and
		// speed, so scale the 2 per jump a small, slow hull was seen to burn.
		const fuelPerJump =
			2 * Math.max(1, cls.scale ?? 1) * Math.max(1, speed / 2);
		return missionRate({ cargo, speed, fuelPerJump });
	}

	private classOf(id: string | undefined): ShipClassStats | undefined {
		return id
			? (this.catalog.ship(id) as ShipClassStats | undefined)
			: undefined;
	}

	/**
	 * Whether a class can carry the modules the work depends on: survey
	 * scanners (exploration jobs) and, for a miner, a laser.
	 */
	private carriesKit(cls: ShipClassStats): boolean {
		const mods = this.transferable().map((m) => statsOf(this.catalog, m));
		const kit = mods.filter((m) => (m?.survey_power ?? 0) > 0);
		const laser = mods.find((m) => (m?.mining_power ?? 0) > 0);
		if (this.keepMining && laser) kit.push(laser);
		const sum = (f: (m?: HaulerStats) => number | undefined) =>
			kit.reduce((n, m) => n + (f(m) ?? 0), 0);
		return (
			kit.length <= cls.utility_slots &&
			sum((m) => m?.cpu_usage) <= cls.cpu_capacity &&
			sum((m) => m?.power_usage) <= cls.power_capacity
		);
	}

	/**
	 * By the bare class, so a stored hull isn't judged by today's modules; 0
	 * when it can't carry the kit, so it is neither bought nor switched to.
	 */
	rank(cls: ShipClassStats): number {
		return this.carriesKit(cls) ? this.rate(cls, false) : 0;
	}

	/**
	 * Classes worth flying instead, best first; `ahead` Piloting levels up.
	 * Never one with a smaller hold: the best-paid jobs are bulk deliveries,
	 * and there aren't jobs enough to make up for them with speed alone.
	 */
	private better(current: ShipClassStats, ahead = 0) {
		const base = this.rate(current);
		const used = this.account.ship?.cargo_used ?? 0;
		return hullOptions(
			this.account,
			this.catalog,
			this.empire,
			current,
			[],
			ahead,
		)
			.filter(
				(c) =>
					!this.avoid(c.id) &&
					c.cargo_capacity >= Math.max(used, current.cargo_capacity) &&
					this.rank(c) > this.rank(current),
			)
			.map((cls) => ({ cls, extra: this.rate(cls) - base }))
			.filter((o) => o.extra >= base * config.missionHullMinGain)
			.sort((a, b) => b.extra - a.extra);
	}

	/** The least a class should cost, by its materials (0 if unknown). */
	private leastPrice(cls: ShipClassStats): number {
		const materials = (cls.build_materials ?? []).reduce((n, b) => {
			const item = this.catalog.item(b.item_id) as
				| { base_value?: number }
				| undefined;
			return n + (item?.base_value ?? 0) * b.quantity;
		}, 0);
		return materials * config.hullPriceFactor;
	}

	/** Is any class it can fly, and may afford, worth a trip to a shipyard? */
	wanted(): boolean {
		const current = this.classOf(this.account.ship?.class_id);
		if (!current) return false;
		const budget = this.budget();
		return this.better(current).some((o) => {
			const price = this.leastPrice(o.cls);
			return price <= budget && net(o.extra, price) > 0;
		});
	}

	async choose(
		current: ShipClassStats,
	): Promise<{ id: string; summary: string } | undefined> {
		const options = this.better(current).slice(0, MAX_QUOTES);
		if (!options.length) {
			logChanged(
				this.name,
				`no hull it can fly adds ${Math.round(config.missionHullMinGain * 100)}% (piloting ${this.account.skills?.piloting?.level ?? 0})`,
			);
			return;
		}
		const budget = this.budget();
		let best: { o: (typeof options)[number]; price: number } | undefined;
		const refused: string[] = [];
		for (const o of options) {
			const q = await quoteHull(this.account, o.cls.id);
			if ("refused" in q) refused.push(`${o.cls.id}: ${q.refused}`);
			else if (q.price > budget)
				refused.push(
					`${o.cls.id}: costs ${q.price}cr (may spend ${Math.max(0, Math.floor(budget))}cr)`,
				);
			else if (net(o.extra, q.price) <= 0)
				refused.push(
					`${o.cls.id}: ${q.price}cr for ~+${Math.round(o.extra)}cr/h doesn't pay back in ${config.missionPaybackHours}h`,
				);
			else if (!best || net(o.extra, q.price) > net(best.o.extra, best.price))
				best = { o, price: q.price };
		}
		if (!best) {
			log.info(`no mission hull commission here: ${refused.join(" | ")}`);
			return;
		}
		const now = new Set(this.better(current).map((o) => o.cls.id));
		const soon = this.better(current, 1).find((o) => !now.has(o.cls.id));
		if (soon && soon.extra >= best.o.extra * config.missionHullWaitGain) {
			logChanged(
				this.name,
				`not commissioning ${best.o.cls.id} (~+${Math.round(best.o.extra)}cr/h): saving for ${soon.cls.id} (~+${Math.round(soon.extra)}cr/h), one Piloting level away`,
			);
			return;
		}
		const { cls, extra } = best.o;
		return {
			id: cls.id,
			summary: `cargo ${cls.cargo_capacity}, speed ${cls.base_speed ?? "?"}, ~+${Math.round(extra)}cr/h`,
		};
	}
}
