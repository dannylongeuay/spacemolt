import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import type { Economy } from "./economy.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import { ShipOrders } from "./orders.ts";
import type { Catalog } from "./trade.ts";
import {
	type FittedModule,
	fitted,
	isOreFilter,
	type ModuleStats,
	miningPower,
	stats,
	usable,
} from "./upgrade.ts";

/**
 * Hull upgrades by commission.
 *
 * At a station with a shipyard, the bot asks its hull plan (what the player
 * values: mining throughput, combat strength) for the best bare hull (no
 * default modules) worth commissioning, and commissions it. The build runs
 * while it keeps working. Once built, the ship waits docked at that
 * station; the bot goes there and moves its modules across:
 *
 *   uninstall modules into cargo -> switch_ship (cargo moves to station
 *   storage) -> withdraw the modules -> install them on the new hull.
 *
 * The old ship is left stored at that station.
 */

export interface ShipClassStats {
	id: string;
	name: string;
	tier?: number;
	faction?: string;
	piloting_required?: number;
	cargo_capacity: number;
	cpu_capacity: number;
	power_capacity: number;
	utility_slots: number;
	weapon_slots?: number;
	defense_slots?: number;
	base_hull?: number;
	base_shield?: number;
	base_speed?: number;
	/** Size class: bigger hulls burn more fuel. */
	scale?: number;
	build_materials?: { item_id: string; quantity: number }[];
	hidden?: boolean;
	/** Prestige hulls: only for pilots with the achievement. */
	required_achievement?: string;
	required_faction_achievement?: string;
	prestige_lock?: string;
}

export interface ModuleCost extends ModuleStats {
	base_value?: number;
	cpu_usage?: number;
	power_usage?: number;
}

/** Piloting level needed per hull tier (tiers 0-1 need none), when the class doesn't say. */
const PILOTING_FOR_TIER: Record<number, number> = {
	2: 10,
	3: 20,
	4: 30,
	5: 50,
};
/** Quote at most this many hull classes per station visit. */
export const MAX_QUOTES = 4;
/** Don't re-quote a station more often than this. */
const QUOTE_TTL_MS = 60 * 60 * 1000;

/** Rough market price of a module: listings run above catalog value. */
export const estPrice = (m: { base_value?: number }) =>
	1.5 * (m.base_value ?? 0);

/**
 * Hull classes a player could fly instead of `current`: its empire's or
 * neutral, within its Piloting skill, with room (slots, CPU, power) for the
 * modules it would move across.
 */
export function hullOptions(
	account: Account,
	catalog: Catalog,
	empire: string,
	current: ShipClassStats,
	mods: FittedModule[],
	/** Count this many Piloting levels more than the pilot has. */
	ahead = 0,
): ShipClassStats[] {
	const piloting = (account.skills?.piloting?.level ?? 0) + ahead;
	const costs = mods.map((m) => stats(catalog, m.type_id) as ModuleCost);
	const cpu = costs.reduce((n, m) => n + (m?.cpu_usage ?? 0), 0);
	const power = costs.reduce((n, m) => n + (m?.power_usage ?? 0), 0);
	const slots = (slot: string) =>
		costs.filter((m) => (m?.slot ?? "") === slot).length;
	return (catalog.ships as readonly ShipClassStats[]).filter(
		(c) =>
			c.id !== current.id &&
			!c.hidden &&
			!c.required_achievement &&
			!c.required_faction_achievement &&
			!c.prestige_lock &&
			(c.piloting_required ?? PILOTING_FOR_TIER[c.tier ?? 0] ?? 0) <=
				piloting &&
			(c.faction === undefined || c.faction === empire) &&
			c.utility_slots >= slots("utility") &&
			(c.weapon_slots ?? 0) >= slots("weapon") &&
			(c.defense_slots ?? 0) >= slots("defense") &&
			c.cpu_capacity >= cpu &&
			c.power_capacity >= power,
	);
}

/** A bare-hull quote: its credits-only price, or why it can't be had. */
export async function quoteHull(
	account: Account,
	classId: string,
): Promise<{ price: number } | { refused: string }> {
	const q = (
		await account.commands.spacemolt_ship
			.commission_quote({ id: classId, bare_hull: true })
			.catch(() => undefined)
	)?.structuredContent;
	if (!q?.can_commission || !q.credits_only_available)
		return {
			refused: q?.blockers?.join("; ") || q?.message || "no quote",
		};
	return { price: q.credits_only_total };
}

/** What a player wants from a hull. */
export interface HullPlan {
	/** Topic for status lines ("hull", "combat hull"). */
	readonly name: string;
	/** Fitted modules worth moving to a new hull. */
	transferable(): FittedModule[];
	/** Install order on the new hull: higher first. */
	installFirst(m: FittedModule): number;
	/**
	 * How much better a class is (higher = better): a finished ship in the
	 * fleet is flown only if it beats the current class.
	 */
	rank(cls: ShipClassStats): number;
	/**
	 * The class to commission at the docked station, quoted and affordable,
	 * with a summary for the log; undefined (after logging why) if none.
	 */
	choose(
		current: ShipClassStats,
	): Promise<{ id: string; summary: string } | undefined>;
}

export class Shipyard {
	/** Stations quoted recently (base id -> time), so each dock doesn't re-quote. */
	private readonly quotedAt = new Map<string, number>();

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		private readonly memory: Memory,
		private readonly plan: HullPlan,
		/** Looks after a hull on order; by default it only cancels stalled ones. */
		private readonly orders = new ShipOrders(account, catalog, memory),
	) {}

	private get cmd() {
		return this.account.commands;
	}

	private shipClass(id: string | undefined): ShipClassStats | undefined {
		return id
			? (this.catalog.ship(id) as ShipClassStats | undefined)
			: undefined;
	}

	/**
	 * Handle hull upgrades while docked. Returns a station to go to when a
	 * finished ship is waiting elsewhere, or for parts a hull on order lacks.
	 */
	async service(): Promise<PoiInfo | undefined> {
		const here = this.account.location?.docked_at;
		if (!here) return;
		this.building = false;
		this.ordered = false;

		const commissions =
			(
				await this.cmd.spacemolt_ship
					.commission_status({})
					.catch(() => undefined)
			)?.structuredContent?.commissions ?? [];

		// Ready = a stored ship in our fleet that beats the one we fly. The
		// fleet is the source of truth: a delivered commission drops off
		// commission_status, so looking only there missed a finished hull and
		// commissioned a second one. (Only better hulls, so an older ship
		// left stored after a later upgrade isn't swapped back to.)
		const fleet =
			(await this.cmd.spacemolt_ship.list_ships().catch(() => undefined))
				?.structuredContent?.ships ?? [];
		const rank = (classId: string | undefined) => {
			const c = this.shipClass(classId);
			return c ? this.plan.rank(c) : 0;
		};
		const currentRank = rank(this.account.ship?.class_id);
		const ready = fleet
			.filter(
				(s) =>
					!s.is_active && s.location_base_id && rank(s.class_id) > currentRank,
			)
			.sort((a, b) => rank(b.class_id) - rank(a.class_id))[0];
		if (ready?.location_base_id) {
			if (ready.location_base_id === here) {
				await this.swapTo(ready.ship_id, ready.class_id);
				return;
			}
			const poi = this.memory.stationOfBase(ready.location_base_id);
			if (poi) {
				log.info(
					`stored ${ready.class_id} is ready at ${poi.name}; going there`,
				);
				return poi;
			}
			logChanged(
				this.plan.name,
				`stored ${ready.class_id} is ready at ${ready.location_base_id}, which isn't charted yet`,
			);
			return;
		}

		const pending = commissions.find(
			(c) =>
				!c.built_ship_id &&
				!/cancel|fail|complete|deliver|claim/i.test(c.status),
		);
		if (pending) {
			logChanged(
				this.plan.name,
				`commission ${pending.ship_class_id} at ${pending.base_name ?? pending.base_id}: ${pending.status}${pending.ticks_remaining !== undefined ? `, ${pending.ticks_remaining} ticks left` : ""}`,
			);
			const report = await this.orders.tend(pending);
			this.ordered = !report.cancelled;
			this.building = this.ordered && !report.dragging;
			return report.stop;
		}

		await this.maybeCommission(here);
	}

	/** A hull was on order when last looked (see `service`)... */
	ordered = false;
	/** ...and may be done soon: worth waiting with other upgrades. */
	building = false;

	/** Ask the plan for a better hull here and commission it. */
	private async maybeCommission(here: string): Promise<void> {
		const last = this.quotedAt.get(here);
		if (last && Date.now() - last < QUOTE_TTL_MS) return;
		this.quotedAt.set(here, Date.now());

		const current = this.shipClass(this.account.ship?.class_id);
		if (!current) return;
		const pick = await this.plan.choose(current);
		if (!pick) return;
		if (this.orders.avoid(pick.id)) {
			log.info(`not ordering ${pick.id}: its last order stalled`);
			return;
		}
		const res = await this.cmd.spacemolt_ship.commission_ship({
			id: pick.id,
			bare_hull: true,
		});
		this.building = true;
		this.ordered = true;
		log.info(
			`commissioned ${pick.id} (${pick.summary}) for ${res.delta?.details?.credits_paid ?? "?"}cr, status ${res.delta?.details?.status ?? "?"}`,
		);
	}

	/** Move this ship's modules onto the built ship and fly it. Must be docked there. */
	private async swapTo(shipId: string, classId: string): Promise<void> {
		const mods = this.plan.transferable();
		log.info(
			`switching to commissioned ${classId}, moving ${mods.map((m) => m.type_id).join(", ") || "no modules"}`,
		);
		// The modules pass through the hold, and the switch leaves the cargo in
		// storage here: store it first (goods for missions, say), and take it
		// aboard the new ship afterwards.
		const cargo = (this.account.cargo ?? [])
			.filter((c) => c.quantity > 0)
			.map((c) => ({ item_id: c.item_id, quantity: c.quantity }));
		const stored: typeof cargo = [];
		const reload = async () => {
			for (const c of stored)
				await this.cmd.spacemolt_storage
					.withdraw(c)
					.catch((err) =>
						log.error(
							`${c.quantity} ${c.item_id} left in storage here:`,
							errMsg(err),
						),
					);
		};
		const removed: FittedModule[] = [];
		try {
			for (const c of cargo) {
				await this.cmd.spacemolt_storage.deposit(c);
				stored.push(c);
			}
			for (const m of mods) {
				await this.cmd.spacemolt.uninstall_mod({ id: m.module_id });
				removed.push(m);
			}
		} catch (err) {
			log.error(`preparing to switch to ${classId} failed:`, errMsg(err));
			for (const m of removed)
				await this.cmd.spacemolt.install_mod({ id: m.type_id }).catch(() => {});
			await reload();
			return;
		}

		try {
			await this.cmd.spacemolt_ship.switch_ship({ id: shipId });
		} catch (err) {
			log.error(`switch to ${classId} failed:`, errMsg(err));
			for (const m of mods)
				await this.cmd.spacemolt.install_mod({ id: m.type_id }).catch(() => {});
			await reload();
			return;
		}
		await this.cmd.spacemolt.get_ship({}).catch(() => {});

		// switch_ship moved the old ship's cargo (our modules) to station storage.
		// The plan's essentials first, so the ship works even if the rest won't fit.
		const order = [...mods].sort(
			(a, b) => this.plan.installFirst(b) - this.plan.installFirst(a),
		);
		for (const m of order) {
			try {
				const inCargo = (this.account.cargo ?? []).some(
					(c) => c.item_id === m.type_id && c.quantity > 0,
				);
				if (!inCargo)
					await this.cmd.spacemolt_storage.withdraw({
						item_id: m.type_id,
						quantity: 1,
					});
				await this.cmd.spacemolt.install_mod({ id: m.type_id });
				log.info(`installed ${m.type_id} on ${classId}`);
			} catch (err) {
				log.error(`moving ${m.type_id} to ${classId} failed:`, errMsg(err));
			}
		}
		await reload();
		const s = this.account.ship;
		log.info(
			`now flying ${s?.class_name ?? classId}: cargo ${s?.cargo_capacity}, hull ${s?.max_hull}, shield ${s?.max_shield}`,
		);
	}
}

/**
 * A miner's hull plan: bare hulls that would carry its mining lasers, cargo
 * expanders and ore filters (plus the strongest affordable lasers in spare
 * slots) and deliver more ore per hour, ranked by extra credits per hour per
 * credit, paying back within `maxPaybackHours`.
 */
export class MiningHulls implements HullPlan {
	readonly name = "hull";

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		private readonly economy: Economy,
		/** Hull classes of this empire (or neutral) only. */
		private readonly empire: string,
		/** Credits never spent on hulls. */
		private readonly reserve: () => number = () => config.creditReserve,
	) {}

	transferable(): FittedModule[] {
		return fitted(this.account).filter((m) => {
			const st = stats(this.catalog, m.type_id);
			return usable(st) || isOreFilter(st);
		});
	}

	installFirst(m: FittedModule): number {
		return stats(this.catalog, m.type_id)?.mining_power ?? 0;
	}

	rank(cls: ShipClassStats): number {
		return cls.cargo_capacity;
	}

	async choose(
		current: ShipClassStats,
	): Promise<{ id: string; summary: string } | undefined> {
		const ship = this.account.ship;
		if (!ship) return;
		const moved = this.transferable();
		const mods = moved.map((m) => stats(this.catalog, m.type_id) as ModuleCost);
		const cpu = mods.reduce((n, m) => n + (m.cpu_usage ?? 0), 0);
		const power = mods.reduce((n, m) => n + (m.power_usage ?? 0), 0);
		const bonus = mods.reduce((n, m) => n + (m.cargo_bonus ?? 0), 0);
		// Empire and skill cargo bonuses, as a factor over the raw class figure.
		const cargoFactor = ship.cargo_capacity / (current.cargo_capacity + bonus);
		const mining = miningPower(this.account, this.catalog);
		const credits = this.account.credits ?? 0;

		// What a hull can carry: our modules, plus the strongest affordable
		// lasers that fit its spare slots, CPU and power (mining power sums).
		const lasers = (this.catalog.items as readonly ModuleCost[])
			.filter((m) => usable(m) && (m.mining_power ?? 0) > 0)
			.sort((x, y) => (y.mining_power ?? 0) - (x.mining_power ?? 0));
		const laserBudget = (credits - this.reserve()) / 2;
		const potential = (c: ShipClassStats) => {
			let slots = c.utility_slots - mods.length;
			let cpuLeft = c.cpu_capacity - cpu;
			let powerLeft = c.power_capacity - power;
			let p = mining;
			let cost = 0;
			while (slots > 0) {
				const l = lasers.find(
					(x) =>
						(x.cpu_usage ?? 0) <= cpuLeft &&
						(x.power_usage ?? 0) <= powerLeft &&
						cost + estPrice(x) <= laserBudget,
				);
				if (!l) break;
				p += l.mining_power ?? 0;
				cost += estPrice(l);
				cpuLeft -= l.cpu_usage ?? 0;
				powerLeft -= l.power_usage ?? 0;
				slots--;
			}
			return {
				power: p,
				extraCost: cost,
				cargo: Math.floor((c.cargo_capacity + bonus) * cargoFactor),
			};
		};
		// Credits per hour at the best known belt, keeping the current filters.
		const filters = this.economy.fitOf(this.account, mining).filters;
		const cph = (pot: { cargo: number; power: number }) =>
			this.economy.best({ ...pot, filters }).cph;
		const base = cph(potential(current));
		if (base <= 0) return;

		const options = hullOptions(
			this.account,
			this.catalog,
			this.empire,
			current,
			moved,
		)
			.map((c) => {
				const pot = potential(c);
				const extra = cph(pot) - base;
				return { cls: c, ...pot, extra, gain: extra / base };
			})
			.filter((o) => o.gain >= config.hullMinGain)
			.sort((x, y) => y.gain - x.gain)
			.slice(0, MAX_QUOTES);
		if (!options.length) {
			logChanged(
				this.name,
				`no hull adds ${Math.round(config.hullMinGain * 100)}% earnings (piloting ${this.account.skills?.piloting?.level ?? 0})`,
			);
			return;
		}

		let best: { o: (typeof options)[number]; cost: number } | undefined;
		const refused: string[] = [];
		for (const o of options) {
			const q = await quoteHull(this.account, o.cls.id);
			if ("refused" in q) {
				refused.push(`${o.cls.id}: ${q.refused}`);
				continue;
			}
			if (credits - q.price < this.reserve()) {
				refused.push(`${o.cls.id}: costs ${q.price}cr`);
				continue;
			}
			// Counting the lasers still to buy, it must pay back in time.
			const cost = q.price + o.extraCost;
			if (cost > o.extra * config.maxPaybackHours) {
				refused.push(
					`${o.cls.id}: ${cost}cr for +${Math.round(o.extra)}cr/h doesn't pay back in ${config.maxPaybackHours}h`,
				);
				continue;
			}
			// Rank by extra credits per hour per credit.
			if (!best || o.extra / cost > best.o.extra / best.cost)
				best = { o, cost };
		}
		if (!best) {
			log.info(`no hull commission here: ${refused.join(" | ")}`);
			return;
		}
		const { o } = best;
		return {
			id: o.cls.id,
			summary: `cargo ~${o.cargo}, mining power up to ${o.power}, +${Math.round(o.extra)}cr/h, +${Math.round(o.gain * 100)}%`,
		};
	}
}
