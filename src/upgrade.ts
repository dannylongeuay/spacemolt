import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { type Economy, type Fit, filteredBy } from "./economy.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { PoiInfo } from "./memory.ts";
import type { Catalog } from "./trade.ts";

export interface FittedModule {
	module_id: string;
	type_id: string;
	slot?: string;
}

export interface ModuleStats {
	id: string;
	name: string;
	slot?: string;
	type?: string;
	mining_power?: number;
	cargo_bonus?: number;
	/** Set on modules that consume ammunition to work. */
	ammo_type?: string;
	/** Set on modules with restrictions (gas/ice/rad only, common ore only, …). */
	special?: unknown;
	quest_item?: unknown;
}

/**
 * Modules the bot can use as-is: plain asteroid mining modules and cargo
 * expanders. Excludes gas/ice/radiation harvesters (type "utility"),
 * ammo-fed drills, and modules with special restrictions (strip miners skip
 * non-common ore, the crystal probe only helps crystals, deep core rigs).
 */
export function usable(m: ModuleStats | undefined): m is ModuleStats {
	if (!m?.slot || m.ammo_type || m.special || m.quest_item) return false;
	if ((m.mining_power ?? 0) > 0) return m.type === "mining";
	return (m.cargo_bonus ?? 0) > 0;
}

/** A module purchase: what to buy, what it replaces, and what it is worth. */
interface Candidate {
	install: ModuleStats;
	/** Fitted module it replaces; undefined when it goes into a free slot. */
	replace?: FittedModule;
	/** Estimated earnings gain, as a fraction (0.25 = +25%). */
	gain: number;
	/** Estimated extra credits per hour. */
	extra: number;
	price: number;
	/** Station selling it; undefined = the docked station. */
	shop?: PoiInfo;
}

/** A station elsewhere that sells the chosen upgrade. */
export interface Shop {
	poi: PoiInfo;
	itemId: string;
	price: number;
}

/**
 * Modules whose install failed this session, per account: never bought again
 * by that player (another's hull may take them).
 */
const failedInstalls = new WeakMap<Account, Set<string>>();
const failed = (account: Account): Set<string> => {
	let s = failedInstalls.get(account);
	if (!s) {
		s = new Set();
		failedInstalls.set(account, s);
	}
	return s;
};
/** "class:module" pairs the fit check refused: not on this hull class. */
const noFit = new Set<string>();

/** Remote market listings, cached so every dock doesn't re-query every station. */
const REMOTE_MARKET_TTL_MS = 30 * 60 * 1000;
const remoteMarkets = new Map<
	string,
	{ at: number; asks: Map<string, number> }
>();

export const fitted = (account: Account): FittedModule[] =>
	(account.state.modules ?? []) as FittedModule[];

export const stats = (catalog: Catalog, id: string): ModuleStats | undefined =>
	catalog.item(id) as ModuleStats | undefined;

/**
 * Mining power of the current fit: the sum over fitted mining modules the bot
 * can actually use (beam power sums across modules, per the miner guide).
 * 0 when there are none, e.g. only an ammo-fed drill is fitted.
 */
export function miningPower(account: Account, catalog: Catalog): number {
	return fitted(account).reduce((sum, m) => {
		const st = stats(catalog, m.type_id);
		return sum + (usable(st) ? (st.mining_power ?? 0) : 0);
	}, 0);
}

/** Lowest ask per item at a station (the docked one when baseId is omitted). */
export async function marketAsks(
	account: Account,
	baseId?: string,
): Promise<Map<string, number>> {
	const items =
		(
			await account.commands.spacemolt_market.view_market(
				baseId ? { base_id: baseId } : {},
			)
		).structuredContent?.items ?? [];
	return new Map(
		items
			.filter((i) => i.best_sell > 0 && i.sell_quantity > 0)
			.map((i) => [i.item_id, i.best_sell]),
	);
}

/** A charted station's asks (cached for a while). */
export async function remoteAsks(
	account: Account,
	baseId: string,
): Promise<Map<string, number>> {
	const hit = remoteMarkets.get(baseId);
	if (hit && Date.now() - hit.at < REMOTE_MARKET_TTL_MS) return hit.asks;
	const asks = await marketAsks(account, baseId).catch(
		() => new Map<string, number>(),
	);
	remoteMarkets.set(baseId, { at: Date.now(), asks });
	return asks;
}

/** Extraction filters for ore: modules that only make the miner skip ores. */
export function isOreFilter(m: ModuleStats | undefined): m is ModuleStats {
	return (
		!!m?.slot &&
		!m.ammo_type &&
		!m.quest_item &&
		!(m.mining_power ?? 0) &&
		filteredBy(m.special).length > 0
	);
}

/** The earnings-relevant fit after swapping `remove` (if any) for `add`. */
function planFit(
	cur: Fit,
	catalog: Catalog,
	add: ModuleStats,
	remove?: FittedModule,
	others: FittedModule[] = [],
): Fit {
	const old = remove ? stats(catalog, remove.type_id) : undefined;
	const powerOf = (m?: ModuleStats) => (usable(m) ? (m.mining_power ?? 0) : 0);
	const filters = new Set<string>();
	for (const m of others)
		if (m.module_id !== remove?.module_id)
			for (const r of filteredBy(stats(catalog, m.type_id)?.special))
				filters.add(r);
	for (const r of filteredBy(add.special)) filters.add(r);
	return {
		cargo: cur.cargo + (add.cargo_bonus ?? 0) - (old?.cargo_bonus ?? 0),
		power: cur.power + powerOf(add) - powerOf(old),
		filters,
	};
}

/**
 * Every laser, cargo expander or ore filter upgrade over the current fit,
 * with what it adds in credits per hour at the best belt in range. Prices
 * are filled in later.
 */
function upgradeOptions(
	account: Account,
	catalog: Catalog,
	economy: Economy,
): Omit<Candidate, "price" | "shop">[] {
	const mods = fitted(account);
	const ship = account.ship;
	if (!ship) return [];
	const cur = economy.fitOf(account, miningPower(account, catalog));
	const curCph = economy.best(cur).cph;
	// With no usable laser, gains are measured against a nominal 1 cr/h.
	const base = Math.max(curCph, 1);

	const freeUtility =
		(ship.utility_slots ?? 0) -
		mods.filter((m) => {
			const slot = stats(catalog, m.type_id)?.slot ?? m.slot;
			return slot === "utility";
		}).length;

	// The mining module to swap out: an unusable one (power 0) first, else the
	// weakest.
	const minePower = (m: FittedModule) => {
		const st = stats(catalog, m.type_id);
		return usable(st) ? (st.mining_power ?? 0) : 0;
	};
	const weakestLaser = mods
		.filter((m) => (stats(catalog, m.type_id)?.mining_power ?? 0) > 0)
		.sort((a, b) => minePower(a) - minePower(b))[0];
	const weakPower = weakestLaser ? minePower(weakestLaser) : 0;
	const smallestExpander = mods
		.filter((m) => (stats(catalog, m.type_id)?.cargo_bonus ?? 0) > 0)
		.sort(
			(a, b) =>
				(stats(catalog, a.type_id)?.cargo_bonus ?? 0) -
				(stats(catalog, b.type_id)?.cargo_bonus ?? 0),
		)[0];
	const smallBonus = smallestExpander
		? (stats(catalog, smallestExpander.type_id)?.cargo_bonus ?? 0)
		: 0;
	const fittedFilters = new Set(
		mods
			.filter((m) => isOreFilter(stats(catalog, m.type_id)))
			.map((m) => m.type_id),
	);

	const out: Omit<Candidate, "price" | "shop">[] = [];
	const consider = (item: ModuleStats, replace?: FittedModule) => {
		const cph = economy.best(planFit(cur, catalog, item, replace, mods)).cph;
		out.push({
			install: item,
			replace,
			gain: cph / base - 1,
			extra: cph - curCph,
		});
	};

	for (const item of catalog.items as readonly ModuleStats[]) {
		if (
			failed(account).has(item.id) ||
			noFit.has(`${ship.class_id}:${item.id}`)
		)
			continue;
		const canUse: boolean = usable(item);
		if (canUse) {
			const mp = item.mining_power ?? 0;
			const cb = item.cargo_bonus ?? 0;
			// Lasers: add one in a free slot (power sums), or swap out the weakest.
			if (mp > 0) {
				if (freeUtility > 0) consider(item);
				if (weakestLaser && mp > weakPower) consider(item, weakestLaser);
			}
			// Expanders: fill a free slot, or swap out the smallest fitted one.
			if (cb > 0) {
				if (freeUtility > 0) consider(item);
				if (smallestExpander && cb > smallBonus)
					consider(item, smallestExpander);
			}
		} else if (isOreFilter(item) && !fittedFilters.has(item.id)) {
			// Filters: skip low-value ore so each cycle mines something better.
			if (freeUtility > 0) consider(item);
			if (smallestExpander) consider(item, smallestExpander);
		}
	}
	return out.filter(
		(c) => c.gain >= config.upgradeMinGain && (curCph <= 0 || c.extra > 0),
	);
}

/** Validate a candidate with the server's fit preview. */
/**
 * Whether the fit with `remove` (a fitted module, if any) swapped for one
 * `install` passes the server's fit preview (CPU, power, slots). A refusal
 * is logged.
 */
export async function fitsWith(
	account: Account,
	install: string,
	remove?: FittedModule,
): Promise<boolean> {
	const plan = fitted(account)
		.filter((m) => m.module_id !== remove?.module_id)
		.map((m) => m.type_id);
	plan.push(install);
	const res = (
		await account.commands.spacemolt_ship
			.fit_preview({ modules: plan })
			.catch(() => undefined)
	)?.structuredContent;
	if (!res) return false;
	if (!res.valid)
		log.info(
			`upgrade ${install} won't fit: ${res.issues.map((i) => i.code).join(", ")}`,
		);
	return res.valid;
}

const fits = (account: Account, c: Candidate) =>
	fitsWith(account, c.install.id, c.replace);

const describe = (c: Candidate) =>
	`${c.install.id}${c.replace ? ` (replacing ${c.replace.type_id})` : ""}, +${Math.round(c.extra)}cr/h (+${Math.round(c.gain * 100)}%), ${c.price}cr${c.shop ? ` at ${c.shop.name}` : ""}, pays back in ${c.extra > 0 ? `${(c.price / c.extra).toFixed(1)}h` : "?"}`;

/**
 * Pick and apply the best upgrade at the docked station. Must be docked.
 * `keep` collects bought modules so the seller leaves them alone.
 *
 * Candidates are mining lasers and cargo expanders from the catalog, valued by
 * estimated throughput gain per credit, priced at the docked station and at
 * the other charted `stations` in range. When the best affordable one is
 * elsewhere, that station is returned so the caller can go there and dock.
 */
export async function applyUpgrades(
	account: Account,
	catalog: Catalog,
	economy: Economy,
	keep: Set<string>,
	stations: PoiInfo[],
	/** Credits never spent on upgrades. */
	reserve: number = config.creditReserve,
): Promise<Shop | undefined> {
	const here = account.location?.docked_at;
	if (!here) return;
	// Refresh fitted modules; a repeat read in the same tick is refused, which is fine.
	await account.commands.spacemolt.get_ship({}).catch(() => {});

	// Buy one at a time: each purchase changes what the next is worth.
	for (let bought = 0; bought < 5; bought++) {
		const options = upgradeOptions(account, catalog, economy);
		if (!options.length) {
			logChanged(
				"upgrade",
				`no upgrade adds ${Math.round(config.upgradeMinGain * 100)}% earnings at a known belt`,
			);
			return;
		}

		// Price each option at the cheapest station selling it.
		const local = await marketAsks(account);
		const remote = await Promise.all(
			stations
				.filter((s) => s.baseId && s.baseId !== here)
				.map(async (s) => ({
					poi: s,
					asks: await remoteAsks(account, s.baseId as string),
				})),
		);
		const priced: Candidate[] = [];
		for (const o of options) {
			let best: Candidate | undefined;
			const p = local.get(o.install.id);
			if (p !== undefined) best = { ...o, price: p };
			for (const r of remote) {
				const rp = r.asks.get(o.install.id);
				if (rp !== undefined && (!best || rp < best.price))
					best = { ...o, price: rp, shop: r.poi };
			}
			if (best) priced.push(best);
		}
		// Must pay for itself in time (unless the ship can't mine at all).
		const recovering = miningPower(account, catalog) === 0;
		const worth = priced.filter(
			(c) => recovering || c.price <= c.extra * config.maxPaybackHours,
		);
		if (!worth.length) {
			// Name the best one that would fit, so the log says what's closest.
			priced.sort((a, b) => b.extra / b.price - a.extra / a.price);
			let closest: Candidate | undefined;
			for (const c of priced) {
				const key = `${account.ship?.class_id}:${c.install.id}`;
				if (noFit.has(key)) continue;
				if (await fits(account, c)) {
					closest = c;
					break;
				}
				noFit.add(key);
			}
			logChanged(
				"upgrade",
				closest
					? `no upgrade pays back within ${config.maxPaybackHours}h (closest: ${describe(closest)})`
					: "no worthwhile upgrade is sold at any known station in range",
			);
			return;
		}
		// Normally most credits/hour per credit; with no usable laser, the best.
		worth.sort((a, b) =>
			recovering ? b.gain - a.gain : b.extra / b.price - a.extra / a.price,
		);

		const credits = account.credits ?? 0;
		const affordable = worth.filter((c) => credits - c.price >= reserve);
		let choice: Candidate | undefined;
		for (const c of affordable) {
			if (await fits(account, c)) {
				choice = c;
				break;
			}
			noFit.add(`${account.ship?.class_id}:${c.install.id}`); // not on this hull
		}
		if (!choice) {
			// Only name a target worth saving for: one that would actually fit.
			let next: Candidate | undefined;
			for (const c of worth) {
				const key = `${account.ship?.class_id}:${c.install.id}`;
				if (noFit.has(key)) continue;
				if (await fits(account, c)) {
					next = c;
					break;
				}
				noFit.add(key);
			}
			if (next)
				logChanged(
					"upgrade",
					`next upgrade: ${describe(next)} (have ${credits}cr, reserve ${reserve}cr)`,
				);
			return;
		}

		if (choice.shop) {
			log.info(`upgrade: ${describe(choice)}; going there`);
			return {
				poi: choice.shop,
				itemId: choice.install.id,
				price: choice.price,
			};
		}

		log.info(`buying ${describe(choice)}`);
		keep.add(choice.install.id);
		await account.commands.spacemolt.buy({
			id: choice.install.id,
			quantity: 1,
		});
		if (choice.replace)
			await account.commands.spacemolt.uninstall_mod({
				id: choice.replace.module_id,
			});
		try {
			await account.commands.spacemolt.install_mod({ id: choice.install.id });
			keep.delete(choice.install.id);
			log.info(
				`installed ${choice.install.id}${choice.replace ? ` (replaced ${choice.replace.type_id}, will sell it)` : ""}`,
			);
		} catch (err) {
			// Don't buy it again every dock; the module stays in cargo (kept).
			failed(account).add(choice.install.id);
			log.error(`install ${choice.install.id} failed:`, errMsg(err));
			if (choice.replace)
				await account.commands.spacemolt
					.install_mod({ id: choice.replace.type_id })
					.catch(() => {});
			return;
		}
		await account.commands.spacemolt.get_ship({}).catch(() => {});
	}
}
