import type { Account, SpacemoltClient } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log } from "./log.ts";
import type { Memory, Quote } from "./memory.ts";

export type Catalog = Awaited<ReturnType<SpacemoltClient["catalog"]>>;

/**
 * Sell everything in cargo (except `keep`) at the docked station: straight
 * into buy orders at whatever they pay. What bids can't absorb is listed as
 * one sell order per item (never stacked on an order we already have), and
 * anything beyond that is put in station storage so the hold is free.
 * Returns how many units sold into bids; after a sale the market is read
 * again, as the bids it filled are gone.
 */
export async function sellCargo(
	account: Account,
	memory: Memory,
	catalog: Catalog,
	keep: Set<string>,
): Promise<number> {
	if (!account.location?.docked_at) return 0;
	const market = account.commands.spacemolt_market;
	await tidyOrders(account, memory, catalog);
	let soldUnits = 0;

	for (const item of [...(account.cargo ?? [])]) {
		if (keep.has(item.item_id) || item.quantity <= 0) continue;
		const name = itemName(catalog, item.item_id);
		const listing = (
			await market.view_market({ item_id: item.item_id })
		).structuredContent?.items?.find((i) => i.item_id === item.item_id);
		const baseValue = catalog.item(item.item_id)?.base_value ?? 0;

		// Our own resting order for this item, if any.
		const mine = (
			await market.view_orders({ item_id: item.item_id, order_type: "sell" })
		).structuredContent?.orders?.find((o) => o.remaining > 0);

		let remaining = item.quantity;

		// 1. Sell into every bid, whatever it pays, unless valuable goods
		// would go for scraps (bought goods left from a dropped delivery).
		const floor = memory.costFloor(item.item_id);
		const bid = listing?.best_buy ?? 0;
		const scraps =
			bid < floor ||
			(baseValue >= config.bidFloorValue &&
				bid < baseValue * config.bidFloorShare);
		const bidQty = scraps ? 0 : (listing?.buy_quantity ?? 0);
		const instantQty = Math.min(remaining, bidQty);
		if (instantQty > 0) {
			const res = await account.commands.spacemolt.sell({
				id: item.item_id,
				quantity: instantQty,
			});
			const d = res.delta?.details;
			const sold = d?.quantity_sold ?? instantQty;
			log.info(
				`sold ${sold} ${name} into bids (best ${listing?.best_buy}cr${d?.total_earned !== undefined ? `, +${d.total_earned}cr` : ""})`,
			);
			// What it really fetches: the price the ore is valued at.
			if (listing?.best_buy) memory.recordPrice(item.item_id, listing.best_buy);
			remaining -= sold;
			soldUnits += sold;
		}
		if (remaining <= 0) continue;

		// 2. One sell order per item: list only if we have none resting.
		if (!mine) {
			const ask = listing?.best_sell ?? 0;
			const price = Math.max(
				Math.min(
					ask > 0 ? ask - config.undercutBy : baseValue,
					// One dear seller here is no guide to what buyers pay.
					memory.world.fairAsk(item.item_id, account.location.docked_at) ??
						Number.POSITIVE_INFINITY,
				),
				Math.ceil(floor),
				1,
			);
			await market.create_sell_order({
				item_id: item.item_id,
				quantity: remaining,
				price_each: price,
			});
			log.info(`listed ${remaining} ${name} at ${price}cr each`);
			continue;
		}

		// 3. Already listed and unsold: store the rest rather than flood the
		// market (or carry it around).
		try {
			await account.commands.spacemolt_storage.deposit({
				item_id: item.item_id,
				quantity: remaining,
			});
			log.info(
				`stored ${remaining} ${name} (no bids; ${mine.remaining} already listed at ${mine.price_each}cr)`,
			);
		} catch (err) {
			// No storage here: list it after all, at our existing price.
			log.info(`storing ${name} failed (${errMsg(err)}); listing it`);
			await market.create_sell_order({
				item_id: item.item_id,
				quantity: remaining,
				price_each: mine.price_each,
			});
		}
	}
	if (soldUnits > 0) await readMarket(account, memory);
	return soldUnits;
}

/** When each account last tidied its orders, by station. */
const tidied = new WeakMap<Account, Map<string, number>>();

/**
 * Cancel our extra sell orders at the docked station, keeping the newest one
 * per item: older bots listed every load, piling up thousands of units at
 * 1-2cr that nobody buys. Orders asking far more than other stations do are
 * marked down. Runs every `ordersTidyMs` per station.
 */
export async function tidyOrders(
	account: Account,
	memory: Memory,
	catalog: Catalog,
): Promise<void> {
	const baseId = account.location?.docked_at;
	if (!baseId) return;
	const done = tidied.get(account) ?? new Map<string, number>();
	tidied.set(account, done);
	if (Date.now() - (done.get(baseId) ?? 0) < config.ordersTidyMs) return;
	done.set(baseId, Date.now());

	const market = account.commands.spacemolt_market;
	try {
		const orders = [];
		for (let page = 1; ; page++) {
			const sc = (
				await market.view_orders({
					order_type: "sell",
					sort_by: "newest",
					page,
					page_size: 50,
				})
			).structuredContent;
			orders.push(...(sc?.orders ?? []));
			if (!sc?.has_more) break;
		}
		const kept = new Set<string>();
		const extra = orders.filter((o) => {
			if (o.remaining <= 0 || o.faction_order) return false;
			if (kept.has(o.item_id)) return true;
			kept.add(o.item_id); // Newest first: this one stays.
			return false;
		});
		for (const o of orders) {
			if (o.remaining <= 0 || o.faction_order || extra.includes(o)) continue;
			const fair = memory.world.fairAsk(o.item_id, baseId);
			if (fair === undefined || o.price_each <= fair * config.overpricedBy)
				continue;
			const price = Math.max(fair, Math.ceil(memory.costFloor(o.item_id)), 1);
			if (price >= o.price_each) continue;
			await market.modify_order({ order_id: o.order_id, price_each: price });
			log.info(
				`marked ${o.remaining} ${itemName(catalog, o.item_id)} down from ${o.price_each}cr to ${price}cr, as asked elsewhere`,
			);
		}
		if (!extra.length) return;

		const units = new Map<string, number>();
		for (const o of extra)
			units.set(o.item_id, (units.get(o.item_id) ?? 0) + o.remaining);
		for (let i = 0; i < extra.length; i += 50)
			await market.cancel_order({
				order_ids: extra.slice(i, i + 50).map((o) => o.order_id),
			});
		const what = [...units]
			.map(([id, n]) => `${n} ${itemName(catalog, id)}`)
			.join(", ");
		log.info(`cancelled ${extra.length} extra sell order(s): ${what}`);
	} catch (err) {
		log.info(`tidying orders failed: ${errMsg(err)}`);
	}
}

/**
 * Lowest ask for an item at the docked station (or at the charted station
 * `baseId`), or undefined if nobody sells it there.
 */
export async function lowestAsk(
	account: Account,
	itemId: string,
	baseId?: string,
): Promise<number | undefined> {
	const listing = (
		await account.commands.spacemolt_market.view_market({
			item_id: itemId,
			...(baseId ? { base_id: baseId } : {}),
		})
	).structuredContent?.items?.find((i) => i.item_id === itemId);
	return listing && listing.best_sell > 0 && listing.sell_quantity > 0
		? listing.best_sell
		: undefined;
}

function itemName(catalog: Catalog, itemId: string): string {
	return catalog.item(itemId)?.name ?? itemId;
}

/** A market listing as the bots keep it (see `Quote`). */
export function toQuote(i: {
	item_id: string;
	best_buy: number;
	best_buy_qty?: number;
	buy_quantity: number;
	best_sell: number;
	best_sell_qty?: number;
	sell_quantity: number;
}): Quote {
	// Quantity at the best price when the server says, else the total.
	const bidQty = i.best_buy > 0 ? i.best_buy_qty || i.buy_quantity : 0;
	const askQty = i.best_sell > 0 ? i.best_sell_qty || i.sell_quantity : 0;
	return {
		itemId: i.item_id,
		ask: askQty > 0 ? i.best_sell : 0,
		askQty,
		bid: bidQty > 0 ? i.best_buy : 0,
		bidQty,
	};
}

/**
 * Read a station's market (the docked one, or a charted `baseId`) into
 * memory. Returns it, or undefined if it couldn't be read.
 */
export async function readMarket(
	account: Account,
	memory: Memory,
	baseId?: string,
): Promise<Quote[] | undefined> {
	const id = baseId ?? account.location?.docked_at;
	if (!id) return undefined;
	const items = (
		await account.commands.spacemolt_market
			.view_market(baseId ? { base_id: baseId } : {})
			.catch(() => undefined)
	)?.structuredContent?.items;
	if (!items) return undefined;
	const quotes = items.map(toQuote);
	memory.recordMarket(id, quotes);
	return quotes;
}

/**
 * Record the docked station's market, and a price for every item on it, so
 * ore is valued at current prices even before the bot has sold any: the best
 * bid (what it really sells for), else the lowest ask.
 */
export async function recordMarketPrices(
	account: Account,
	memory: Memory,
): Promise<void> {
	if (!account.location?.docked_at) return;
	for (const q of (await readMarket(account, memory)) ?? []) {
		if (q.bid > 0) memory.recordPrice(q.itemId, q.bid);
		else if (q.ask > 0) memory.recordPrice(q.itemId, q.ask);
	}
}
