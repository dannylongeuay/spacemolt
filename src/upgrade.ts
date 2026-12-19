import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { PoiInfo } from "./memory.ts";
import type { Perf } from "./perf.ts";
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
	/** Estimated throughput gain, as a fraction (0.25 = +25%). */
	gain: number;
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

/** Modules whose install failed this session: never bought again. */
const failed = new Set<string>();

/** Remote market listings, cached so every dock doesn't re-query every station. */
const REMOTE_MARKET_TTL_MS = 30 * 60 * 1000;
const remoteMarkets = new Map<
	string,
	{ at: number; asks: Map<string, number> }
>();

let lastLogged = "";
/** Log a status line only when it changes, so repeats don't spam every dock. */
function logChanged(msg: string): void {
	if (msg === lastLogged) return;
	lastLogged = msg;
	log.info(msg);
}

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
async function marketAsks(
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

async function remoteAsks(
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

/**
 * Every mining laser or cargo expander upgrade over the current fit, with its
 * estimated throughput gain. Prices are filled in later.
 */
function upgradeOptions(
	account: Account,
	catalog: Catalog,
	perf: Perf,
): Omit<Candidate, "price" | "shop">[] {
	const mods = fitted(account);
	const ship = account.ship;
	const cargo = ship?.cargo_capacity ?? 0;
	const power = miningPower(account, catalog);
	// With no usable laser, value lasers against a nominal power of 1.
	const base = perf.unitsPerHour(cargo, Math.max(power, 1));
	if (!ship || base <= 0) return [];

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
	const expanders = mods
		.filter((m) => (stats(catalog, m.type_id)?.cargo_bonus ?? 0) > 0)
		.sort(
			(a, b) =>
				(stats(catalog, a.type_id)?.cargo_bonus ?? 0) -
				(stats(catalog, b.type_id)?.cargo_bonus ?? 0),
		);
	const smallestExpander = expanders[0];

	const out: Omit<Candidate, "price" | "shop">[] = [];
	const gain = (c: number, p: number) => perf.unitsPerHour(c, p) / base - 1;

	for (const item of catalog.items as readonly ModuleStats[]) {
		if (!usable(item) || failed.has(item.id)) continue;
		const mp = item.mining_power ?? 0;
		const cb = item.cargo_bonus ?? 0;

		// Lasers: add one in a free slot (power sums), or swap out the weakest.
		if (mp > 0) {
			if (freeUtility > 0)
				out.push({ install: item, gain: gain(cargo, power + mp) });
			if (weakestLaser && mp > weakPower)
				out.push({
					install: item,
					replace: weakestLaser,
					gain: gain(cargo, power - weakPower + mp),
				});
		}

		// Expanders: fill a free slot, or swap out the smallest fitted one.
		if (cb > 0) {
			if (freeUtility > 0)
				out.push({ install: item, gain: gain(cargo + cb, power) });
			const replaced = smallestExpander
				? (stats(catalog, smallestExpander.type_id)?.cargo_bonus ?? 0)
				: 0;
			if (smallestExpander && cb > replaced)
				out.push({
					install: item,
					replace: smallestExpander,
					gain: gain(cargo + cb - replaced, power),
				});
		}
	}
	return out.filter((c) => c.gain >= config.upgradeMinGain);
}

/** Validate a candidate with the server's fit preview. */
async function fits(account: Account, c: Candidate): Promise<boolean> {
	const plan = fitted(account)
		.filter((m) => m.module_id !== c.replace?.module_id)
		.map((m) => m.type_id);
	plan.push(c.install.id);
	const res = (
		await account.commands.spacemolt_ship
			.fit_preview({ modules: plan })
			.catch(() => undefined)
	)?.structuredContent;
	if (!res) return false;
	if (!res.valid)
		log.info(
			`upgrade ${c.install.id} won't fit: ${res.issues.map((i) => i.code).join(", ")}`,
		);
	return res.valid;
}

const describe = (c: Candidate) =>
	`${c.install.id}${c.replace ? ` (replacing ${c.replace.type_id})` : ""}, +${Math.round(c.gain * 100)}% throughput, ${c.price}cr${c.shop ? ` at ${c.shop.name}` : ""}`;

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
	perf: Perf,
	keep: Set<string>,
	stations: PoiInfo[],
): Promise<Shop | undefined> {
	const here = account.location?.docked_at;
	if (!here) return;
	// Refresh fitted modules; a repeat read in the same tick is refused, which is fine.
	await account.commands.spacemolt.get_ship({}).catch(() => {});

	// Buy one at a time: each purchase changes what the next is worth.
	for (let bought = 0; bought < 5; bought++) {
		const options = upgradeOptions(account, catalog, perf);
		if (!options.length) {
			logChanged(
				`no upgrade adds ${Math.round(config.upgradeMinGain * 100)}% throughput`,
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
		if (!priced.length) {
			logChanged("no worthwhile upgrade is sold at any known station in range");
			return;
		}
		// Normally best gain per credit; with no usable laser, the best laser.
		priced.sort((a, b) =>
			miningPower(account, catalog) > 0
				? b.gain / b.price - a.gain / a.price
				: b.gain - a.gain,
		);

		const credits = account.credits ?? 0;
		const affordable = priced.filter(
			(c) => credits - c.price >= config.creditReserve,
		);
		let choice: Candidate | undefined;
		for (const c of affordable) {
			if (await fits(account, c)) {
				choice = c;
				break;
			}
			failed.add(c.install.id); // won't fit this hull; stop considering it
		}
		if (!choice) {
			// Only name a target worth saving for: one that would actually fit.
			let next: Candidate | undefined;
			for (const c of priced) {
				if (failed.has(c.install.id)) continue;
				if (await fits(account, c)) {
					next = c;
					break;
				}
				failed.add(c.install.id);
			}
			if (next)
				logChanged(
					`next upgrade: ${describe(next)} (have ${credits}cr, reserve ${config.creditReserve}cr)`,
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
			failed.add(choice.install.id);
			log.error(
				`install ${choice.install.id} failed:`,
				err instanceof Error ? err.message : err,
			);
			if (choice.replace)
				await account.commands.spacemolt
					.install_mod({ id: choice.replace.type_id })
					.catch(() => {});
			return;
		}
		await account.commands.spacemolt.get_ship({}).catch(() => {});
	}
}
