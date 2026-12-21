import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import type { Economy } from "./economy.ts";
import { log } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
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
 * At a station with a shipyard, the bot quotes bare hulls (no default
 * modules) that would carry its current mining laser and cargo expanders and
 * deliver more ore per hour, and commissions the best affordable one. The
 * build runs while it keeps mining. Once built, the ship waits docked at that
 * station; the bot goes there and moves its modules across:
 *
 *   uninstall modules into cargo -> switch_ship (cargo moves to station
 *   storage) -> withdraw the modules -> install them on the new hull.
 *
 * The old ship is left stored at that station.
 */

interface ShipClassStats {
	id: string;
	name: string;
	tier?: number;
	faction?: string;
	cargo_capacity: number;
	cpu_capacity: number;
	power_capacity: number;
	utility_slots: number;
}

interface ModuleCost extends ModuleStats {
	base_value?: number;
	cpu_usage?: number;
	power_usage?: number;
}

/** Piloting level needed per hull tier (tiers 0-1 need none). */
const PILOTING_FOR_TIER: Record<number, number> = {
	2: 10,
	3: 20,
	4: 30,
	5: 50,
};
/** Quote at most this many hull classes per station visit. */
const MAX_QUOTES = 4;
/** Don't re-quote a station more often than this. */
const QUOTE_TTL_MS = 60 * 60 * 1000;

/** Rough market price of a module: listings run above catalog value. */
const estPrice = (m: { base_value?: number }) => 1.5 * (m.base_value ?? 0);

let lastLogged = "";
function logChanged(msg: string): void {
	if (msg === lastLogged) return;
	lastLogged = msg;
	log.info(msg);
}

export class Shipyard {
	/** Stations quoted recently (base id -> time), so each dock doesn't re-quote. */
	private readonly quotedAt = new Map<string, number>();

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		private readonly memory: Memory,
		private readonly economy: Economy,
		/** Hull classes of this empire (or neutral) only. */
		private readonly empire: string,
		/** Credits never spent on hulls. */
		private readonly reserve: () => number = () => config.creditReserve,
	) {}

	private get cmd() {
		return this.account.commands;
	}

	private shipClass(id: string | undefined): ShipClassStats | undefined {
		return id
			? (this.catalog.ship(id) as ShipClassStats | undefined)
			: undefined;
	}

	/** Fitted modules worth moving to a new hull: lasers, expanders, ore filters. */
	private transferable(): FittedModule[] {
		return fitted(this.account).filter((m) => {
			const st = stats(this.catalog, m.type_id);
			return usable(st) || isOreFilter(st);
		});
	}

	/**
	 * Handle hull upgrades while docked. Returns a station to go to when a
	 * finished ship is waiting elsewhere.
	 */
	async service(): Promise<PoiInfo | undefined> {
		const here = this.account.location?.docked_at;
		if (!here) return;

		const commissions =
			(
				await this.cmd.spacemolt_ship
					.commission_status({})
					.catch(() => undefined)
			)?.structuredContent?.commissions ?? [];

		// Ready = a stored ship in our fleet with a bigger hull than the one we
		// fly. The fleet is the source of truth: a delivered commission drops
		// off commission_status, so looking only there missed a finished
		// Dividend and commissioned a second one. (Only bigger hulls, so an
		// older ship left stored after a later upgrade isn't swapped back to.)
		const fleet =
			(await this.cmd.spacemolt_ship.list_ships().catch(() => undefined))
				?.structuredContent?.ships ?? [];
		const currentCargo =
			this.shipClass(this.account.ship?.class_id)?.cargo_capacity ?? 0;
		const ready = fleet
			.filter(
				(s) =>
					!s.is_active &&
					s.location_base_id &&
					(this.shipClass(s.class_id)?.cargo_capacity ?? 0) > currentCargo,
			)
			.sort(
				(a, b) =>
					(this.shipClass(b.class_id)?.cargo_capacity ?? 0) -
					(this.shipClass(a.class_id)?.cargo_capacity ?? 0),
			)[0];
		if (ready?.location_base_id) {
			if (ready.location_base_id === here) {
				await this.swapTo(ready.ship_id, ready.class_id);
				return;
			}
			const poi = this.memory
				.pois()
				.find((p) => p.baseId === ready.location_base_id);
			if (poi) {
				log.info(
					`stored ${ready.class_id} is ready at ${poi.name}; going there`,
				);
				return poi;
			}
			logChanged(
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
				`commission ${pending.ship_class_id} at ${pending.base_name ?? pending.base_id}: ${pending.status}${pending.ticks_remaining !== undefined ? `, ${pending.ticks_remaining} ticks left` : ""}`,
			);
			return;
		}

		await this.maybeCommission(here);
	}

	/** Quote better hulls at this station and commission the best affordable one. */
	private async maybeCommission(here: string): Promise<void> {
		const last = this.quotedAt.get(here);
		if (last && Date.now() - last < QUOTE_TTL_MS) return;
		this.quotedAt.set(here, Date.now());

		const ship = this.account.ship;
		const current = this.shipClass(ship?.class_id);
		if (!ship || !current) return;

		const mods = this.transferable().map(
			(m) => stats(this.catalog, m.type_id) as ModuleCost,
		);
		const cpu = mods.reduce((n, m) => n + (m.cpu_usage ?? 0), 0);
		const power = mods.reduce((n, m) => n + (m.power_usage ?? 0), 0);
		const bonus = mods.reduce((n, m) => n + (m.cargo_bonus ?? 0), 0);
		// Empire and skill cargo bonuses, as a factor over the raw class figure.
		const cargoFactor = ship.cargo_capacity / (current.cargo_capacity + bonus);
		const mining = miningPower(this.account, this.catalog);
		const piloting = this.account.skills?.piloting?.level ?? 0;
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

		const options = (this.catalog.ships as readonly ShipClassStats[])
			.filter(
				(c) =>
					c.id !== current.id &&
					(PILOTING_FOR_TIER[c.tier ?? 0] ?? 0) <= piloting &&
					(c.faction === undefined || c.faction === this.empire) &&
					c.utility_slots >= mods.length &&
					c.cpu_capacity >= cpu &&
					c.power_capacity >= power,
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
				`no hull adds ${Math.round(config.hullMinGain * 100)}% earnings (piloting ${piloting})`,
			);
			return;
		}

		let best:
			| {
					id: string;
					gain: number;
					extra: number;
					cargo: number;
					power: number;
					price: number;
					cost: number;
			  }
			| undefined;
		const refused: string[] = [];
		for (const o of options) {
			const q = (
				await this.cmd.spacemolt_ship
					.commission_quote({ id: o.cls.id, bare_hull: true })
					.catch(() => undefined)
			)?.structuredContent;
			if (!q?.can_commission || !q.credits_only_available) {
				refused.push(
					`${o.cls.id}: ${q?.blockers?.join("; ") || q?.message || "no quote"}`,
				);
				continue;
			}
			const price = q.credits_only_total;
			if (credits - price < this.reserve()) {
				refused.push(`${o.cls.id}: costs ${price}cr`);
				continue;
			}
			// Counting the lasers still to buy, it must pay back in time.
			const cost = price + o.extraCost;
			if (cost > o.extra * config.maxPaybackHours) {
				refused.push(
					`${o.cls.id}: ${cost}cr for +${Math.round(o.extra)}cr/h doesn't pay back in ${config.maxPaybackHours}h`,
				);
				continue;
			}
			// Rank by extra credits per hour per credit.
			if (!best || o.extra / cost > best.extra / best.cost)
				best = {
					id: o.cls.id,
					gain: o.gain,
					extra: o.extra,
					cargo: o.cargo,
					power: o.power,
					price,
					cost,
				};
		}
		if (!best) {
			log.info(`no hull commission here: ${refused.join(" | ")}`);
			return;
		}

		const res = await this.cmd.spacemolt_ship.commission_ship({
			id: best.id,
			bare_hull: true,
		});
		log.info(
			`commissioned ${best.id} (cargo ~${best.cargo}, mining power up to ${best.power}, +${Math.round(best.extra)}cr/h, +${Math.round(best.gain * 100)}%) for ${res.delta?.details?.credits_paid ?? best.price}cr, status ${res.delta?.details?.status ?? "?"}`,
		);
	}

	/** Move this ship's modules onto the built ship and fly it. Must be docked there. */
	private async swapTo(shipId: string, classId: string): Promise<void> {
		const mods = this.transferable();
		log.info(
			`switching to commissioned ${classId}, moving ${mods.map((m) => m.type_id).join(", ") || "no modules"}`,
		);
		for (const m of mods)
			await this.cmd.spacemolt.uninstall_mod({ id: m.module_id });

		try {
			await this.cmd.spacemolt_ship.switch_ship({ id: shipId });
		} catch (err) {
			log.error(
				`switch to ${classId} failed:`,
				err instanceof Error ? err.message : err,
			);
			for (const m of mods)
				await this.cmd.spacemolt.install_mod({ id: m.type_id }).catch(() => {});
			return;
		}
		await this.cmd.spacemolt.get_ship({}).catch(() => {});

		// switch_ship moved the old ship's cargo (our modules) to station storage.
		// Lasers first, so the ship can mine even if an expander won't fit.
		const order = [...mods].sort(
			(a, b) =>
				(stats(this.catalog, b.type_id)?.mining_power ?? 0) -
				(stats(this.catalog, a.type_id)?.mining_power ?? 0),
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
				log.error(
					`moving ${m.type_id} to ${classId} failed:`,
					err instanceof Error ? err.message : err,
				);
			}
		}
		const s = this.account.ship;
		log.info(
			`now flying ${s?.class_name ?? classId}: cargo ${s?.cargo_capacity}, mining power ${miningPower(this.account, this.catalog)}`,
		);
	}
}
