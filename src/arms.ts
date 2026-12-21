import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import {
	estPrice,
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
	fitsWith,
	fitted,
	marketAsks,
	remoteAsks,
	stats,
} from "./upgrade.ts";

/** Combat figures of a module (see the catalog's Module type). */
interface ArmsStats extends ModuleCost {
	damage?: number;
	cooldown?: number;
	shield_bonus?: number;
	hull_bonus?: number;
	armor_bonus?: number;
	hidden?: boolean;
	fixed?: boolean;
	reach?: number;
}

const armsStats = (catalog: Catalog, id: string) =>
	stats(catalog, id) as ArmsStats | undefined;

/** Damage per tick of a weapon (0 for anything else). */
export const dpsOf = (m: ArmsStats | undefined): number =>
	m?.type === "weapon" && m.damage
		? m.damage / Math.max(1, m.cooldown ?? 1)
		: 0;

/** Damage per tick of the fitted weapons. */
export const firepower = (account: Account, catalog: Catalog): number =>
	fitted(account).reduce((n, m) => n + dpsOf(armsStats(catalog, m.type_id)), 0);

/**
 * How much a weapon is worth in a fight: its damage per tick, more for
 * longer reach (`combatReachWeight` per point above 1): it starts hitting
 * sooner, instead of spending ticks closing in.
 */
export const ratingOf = (m: ArmsStats | undefined): number =>
	dpsOf(m) * (1 + config.combatReachWeight * Math.max(0, (m?.reach ?? 1) - 1));

/**
 * Hit points that count for a fight: shields weigh `combatShieldWeight`
 * times hull, since they recharge for free between fights while hull costs
 * repairs.
 */
export const effectiveHp = (hull: number, shield: number): number =>
	hull + shield * config.combatShieldWeight;

/**
 * Hit points a defense module adds (see `effectiveHp`). Armor is counted
 * like hull: it soaks damage either way, and the catalog gives no better
 * conversion.
 */
export const toughOf = (m: ArmsStats | undefined): number =>
	m?.slot === "defense"
		? effectiveHp(
				(m.hull_bonus ?? 0) + (m.armor_bonus ?? 0),
				m.shield_bonus ?? 0,
			)
		: 0;

/**
 * A module the hunter will buy: no ammunition to keep stocked, no quest or
 * hidden item, no special restriction it can't judge.
 */
const buyable = (m: ArmsStats): boolean =>
	!m.ammo_type && !m.quest_item && !m.hidden && !m.special && !m.fixed;

/**
 * How strong a fit is in a fight: firepower times what it takes to destroy
 * the ship. Doubling either halves the time to kill a target relative to the
 * time it takes to kill us, so the product ranks fits fairly.
 */
const strength = (dps: number, hp: number) => dps * hp;

interface Upgrade {
	install: ArmsStats;
	replace?: FittedModule;
	dps: number;
	hp: number;
	gain: number;
	price: number;
}

/**
 * Weapon and defense upgrades for the hunter, bought at the docked station:
 * every weapon and defense module sold here is rated by how much it adds to
 * the fit's strength (firepower x hull and shields), in a free slot or in
 * place of the weakest fitted one. The best by strength gained per credit
 * that adds at least `combatUpgradeMinGain`, passes the server's fit check
 * and leaves `reserve` is bought and fitted.
 */
export class Armory {
	/** Modules whose install failed: never bought again this run. */
	private readonly failed = new Set<string>();
	/** "class:module" pairs the fit check refused: not on this hull class. */
	private readonly noFit = new Set<string>();

	/** A station elsewhere selling an upgrade worth flying to (see `upgrade`). */
	shop?: { poi: PoiInfo; n: number; upgrade: Upgrade };
	/** Stations shopped at for an upgrade that then wasn't bought there: not again. */
	private readonly shopped = new Set<string>();

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		/** Charted stations it may shop at, with jumps from here. */
		private readonly shops: () => { poi: PoiInfo; n: number }[] = () => [],
	) {}

	/**
	 * The best upgrade sold at another station it can afford with `budget`,
	 * by strength gained per credit (counting `tradeJumpCost` per jump).
	 */
	private async remoteShop(
		options: Omit<Upgrade, "price">[],
		budget: number,
	): Promise<{ poi: PoiInfo; n: number; upgrade: Upgrade } | undefined> {
		let best:
			| { poi: PoiInfo; n: number; upgrade: Upgrade; score: number }
			| undefined;
		const here = this.account.location?.docked_at;
		for (const { poi, n } of this.shops().slice(0, config.armoryShops)) {
			if (!poi.baseId || poi.baseId === here) continue;
			const asks = await remoteAsks(this.account, poi.baseId);
			for (const o of options) {
				const price = asks.get(o.install.id);
				if (price === undefined || price > budget) continue;
				if (this.shopped.has(`${poi.baseId}:${o.install.id}`)) continue;
				const score = o.gain / (price + n * config.tradeJumpCost);
				if (!best || score > best.score)
					best = { poi, n, upgrade: { ...o, price }, score };
			}
		}
		if (!best) return undefined;
		const { score: _, ...shop } = best;
		return shop;
	}

	/** Arrived at `shop`: don't fly there for the same module again. */
	shoppedAt(shop: { poi: PoiInfo; upgrade: Upgrade }): void {
		this.shopped.add(`${shop.poi.baseId}:${shop.upgrade.install.id}`);
	}

	private stats(id: string): ArmsStats | undefined {
		return armsStats(this.catalog, id);
	}

	/** Firepower and hit points of the current fit. */
	private current(): { dps: number; hp: number } {
		const s = this.account.ship;
		const dps = fitted(this.account).reduce(
			(n, m) => n + ratingOf(this.stats(m.type_id)),
			0,
		);
		return { dps, hp: s ? effectiveHp(s.max_hull, s.max_shield) : 0 };
	}

	/** Every upgrade over the current fit, unpriced. */
	private options(): Omit<Upgrade, "price">[] {
		const ship = this.account.ship as
			| (NonNullable<Account["ship"]> & { weapon_slots?: number })
			| undefined;
		if (!ship) return [];
		const mods = fitted(this.account);
		const cur = this.current();
		const base = Math.max(strength(cur.dps, cur.hp), 1);
		const weapons = mods.filter((m) => dpsOf(this.stats(m.type_id)) > 0);
		const defense = mods.filter(
			(m) => (this.stats(m.type_id)?.slot ?? m.slot) === "defense",
		);
		const weakest = (list: FittedModule[], f: (m?: ArmsStats) => number) =>
			[...list].sort(
				(a, b) => f(this.stats(a.type_id)) - f(this.stats(b.type_id)),
			)[0];
		const weakWeapon = weakest(weapons, ratingOf);
		const weakDefense = weakest(defense, toughOf);
		const freeWeapon = (ship.weapon_slots ?? 0) - weapons.length;
		const freeDefense = (ship.defense_slots ?? 0) - defense.length;

		const out: Omit<Upgrade, "price">[] = [];
		const consider = (item: ArmsStats, replace?: FittedModule) => {
			const old = replace ? this.stats(replace.type_id) : undefined;
			const dps = cur.dps + ratingOf(item) - ratingOf(old);
			const hp = cur.hp + toughOf(item) - toughOf(old);
			const gain = strength(dps, hp) / base - 1;
			if (gain >= config.combatUpgradeMinGain)
				out.push({ install: item, replace, dps, hp, gain });
		};
		for (const item of this.catalog.items as readonly ArmsStats[]) {
			if (
				!buyable(item) ||
				this.failed.has(item.id) ||
				this.noFit.has(`${ship.class_id}:${item.id}`)
			)
				continue;
			const d = dpsOf(item);
			if (d > 0) {
				if (freeWeapon > 0) consider(item);
				else if (weakWeapon && d > dpsOf(this.stats(weakWeapon.type_id)))
					consider(item, weakWeapon);
			}
			const t = toughOf(item);
			if (t > 0) {
				if (freeDefense > 0) consider(item);
				else if (weakDefense && t > toughOf(this.stats(weakDefense.type_id)))
					consider(item, weakDefense);
			}
		}
		return out;
	}

	/**
	 * Buy and fit upgrades sold here, one at a time (each changes what the
	 * next is worth). Must be docked. Returns whether a fitted module was
	 * replaced (it is left in the hold to sell).
	 */
	async upgrade(reserve: number): Promise<boolean> {
		if (!this.account.location?.docked_at) return false;
		await this.account.commands.spacemolt.get_ship({}).catch(() => {});
		let replaced = false;
		for (let bought = 0; bought < 3; bought++) {
			const options = this.options();
			if (!options.length) {
				logChanged(
					"arms",
					`no weapon or defense module adds ${Math.round(config.combatUpgradeMinGain * 100)}% strength`,
				);
				return replaced;
			}
			const asks = await marketAsks(this.account).catch(
				() => new Map<string, number>(),
			);
			const priced: Upgrade[] = options.flatMap((o) => {
				const price = asks.get(o.install.id);
				return price === undefined ? [] : [{ ...o, price }];
			});
			priced.sort((a, b) => b.gain / b.price - a.gain / a.price);
			const credits = this.account.credits ?? 0;
			let choice: Upgrade | undefined;
			for (const c of priced) {
				if (credits - c.price < reserve) continue;
				if (await fitsWith(this.account, c.install.id, c.replace)) {
					choice = c;
					break;
				}
				this.noFit.add(`${this.account.ship?.class_id}:${c.install.id}`);
			}
			if (!choice && !priced.some((p) => credits - p.price >= reserve)) {
				// Nothing affordable worth having here: maybe at another station.
				const shop = await this.remoteShop(options, credits - reserve);
				if (shop) {
					this.shop = shop;
					log.info(
						`next combat upgrade is sold at ${shop.poi.name} (${shop.n} jump(s)): ${describe(shop.upgrade)}`,
					);
					return replaced;
				}
			}
			if (!choice) {
				const next = priced[0];
				logChanged(
					"arms",
					next
						? `next combat upgrade: ${describe(next)} (have ${credits}cr, reserve ${reserve}cr)`
						: "no combat upgrade worth having is sold here",
				);
				return replaced;
			}
			log.info(`buying ${describe(choice)}`);
			const s = this.account.commands.spacemolt;
			try {
				await s.buy({ id: choice.install.id, quantity: 1 });
				if (choice.replace)
					await s.uninstall_mod({ id: choice.replace.module_id });
				await s.install_mod({ id: choice.install.id });
				if (choice.replace) replaced = true;
				log.info(`fitted ${choice.install.name ?? choice.install.id}`);
			} catch (err) {
				this.failed.add(choice.install.id);
				log.error(`fitting ${choice.install.id} failed:`, errMsg(err));
				if (choice.replace)
					await s.install_mod({ id: choice.replace.type_id }).catch(() => {});
				return replaced;
			}
			await s.get_ship({}).catch(() => {});
		}
		return replaced;
	}
}

const describe = (u: Upgrade) =>
	`${u.install.id}${u.replace ? ` (replacing ${u.replace.type_id})` : ""}: ${u.dps.toFixed(1)} rating, ${Math.round(u.hp)} hp (+${Math.round(u.gain * 100)}% strength), ${u.price}cr`;

/**
 * The hunter's hull plan: bare hulls that carry its weapons and defense
 * modules and are stronger in a fight (firepower x base hull and shields,
 * spare weapon slots counted as filled with its best weapon), by at least
 * `combatHullMinGain`; the best by strength gained per credit that leaves
 * `reserve`.
 */
export class CombatHulls implements HullPlan {
	readonly name = "combat hull";

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		/** Hull classes of this empire (or neutral) only. */
		private readonly empire: string,
		/** Credits never spent on hulls. */
		private readonly reserve: () => number,
	) {}

	private stats(id: string): ArmsStats | undefined {
		return armsStats(this.catalog, id);
	}

	/** Everything fitted moves across (a bootstrapping hunter still mines). */
	transferable(): FittedModule[] {
		return fitted(this.account).filter((m) => !this.stats(m.type_id)?.fixed);
	}

	installFirst(m: FittedModule): number {
		const st = this.stats(m.type_id);
		return dpsOf(st) > 0 ? 2 : toughOf(st) > 0 ? 1 : 0;
	}

	rank(cls: ShipClassStats): number {
		return (
			effectiveHp(cls.base_hull ?? 0, cls.base_shield ?? 0) *
			Math.max(1, cls.weapon_slots ?? 0)
		);
	}

	/** Strength of a class with our modules, and what filling its spare weapon slots would cost. */
	private potential(cls: ShipClassStats, mods: FittedModule[]) {
		const st = mods.map((m) => this.stats(m.type_id));
		const dps = st.reduce((n, m) => n + ratingOf(m), 0);
		const hp =
			effectiveHp(cls.base_hull ?? 0, cls.base_shield ?? 0) +
			st.reduce((n, m) => n + toughOf(m), 0);
		const best = st
			.filter((m) => dpsOf(m) > 0)
			.sort((a, b) => ratingOf(b) - ratingOf(a))[0];
		const weapons = st.filter((m) => dpsOf(m) > 0).length;
		const spare = Math.max(0, (cls.weapon_slots ?? 0) - weapons);
		return {
			strength: strength(dps + spare * ratingOf(best), hp),
			extraCost: best ? spare * estPrice(best) : 0,
		};
	}

	async choose(
		current: ShipClassStats,
	): Promise<{ id: string; summary: string } | undefined> {
		const mods = this.transferable();
		const base = this.potential(current, mods).strength;
		if (base <= 0) return;
		const options = hullOptions(
			this.account,
			this.catalog,
			this.empire,
			current,
			mods,
		)
			.map((cls) => {
				const p = this.potential(cls, mods);
				return { cls, ...p, gain: p.strength / base - 1 };
			})
			.filter((o) => o.gain >= config.combatHullMinGain)
			.sort((a, b) => b.gain - a.gain)
			.slice(0, MAX_QUOTES);
		if (!options.length) {
			logChanged(
				this.name,
				`no hull adds ${Math.round(config.combatHullMinGain * 100)}% combat strength (piloting ${this.account.skills?.piloting?.level ?? 0})`,
			);
			return;
		}
		const credits = this.account.credits ?? 0;
		let best: { o: (typeof options)[number]; price: number } | undefined;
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
			const cost = q.price + o.extraCost;
			if (
				!best ||
				o.gain / cost > best.o.gain / (best.price + best.o.extraCost)
			)
				best = { o, price: q.price };
		}
		if (!best) {
			log.info(`no combat hull commission here: ${refused.join(" | ")}`);
			return;
		}
		const { o } = best;
		return {
			id: o.cls.id,
			summary: `${o.cls.weapon_slots ?? 0} weapon / ${o.cls.defense_slots ?? 0} defense slots, hull ${o.cls.base_hull ?? "?"} + shield ${o.cls.base_shield ?? "?"}, +${Math.round(o.gain * 100)}% strength`,
		};
	}
}
