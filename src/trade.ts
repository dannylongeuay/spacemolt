import type { Account, SpacemoltClient } from "@spacemolt/lib";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Memory } from "./memory.ts";

export type Catalog = Awaited<ReturnType<SpacemoltClient["catalog"]>>;

/**
 * Sell everything in cargo (except `keep`) at the docked station: straight
 * into buy orders at whatever they pay. What bids can't absorb is listed as
 * one sell order per item (never stacked on an order we already have), and
 * anything beyond that is put in station storage so the hold is free.
 */
export async function sellCargo(
	account: Account,
	memory: Memory,
	catalog: Catalog,
	keep: Set<string>,
): Promise<void> {
	if (!account.location?.docked_at) return;
	const market = account.commands.spacemolt_market;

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

		// 1. Sell into every bid, whatever it pays.
		const bidQty = listing?.buy_quantity ?? 0;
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
		}
		if (remaining <= 0) continue;

		// 2. One sell order per item: list only if we have none resting.
		if (!mine) {
			const ask = listing?.best_sell ?? 0;
			const price = Math.max(ask > 0 ? ask - config.undercutBy : baseValue, 1);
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
			log.info(
				`storing ${name} failed (${err instanceof Error ? err.message : err}); listing it`,
			);
			await market.create_sell_order({
				item_id: item.item_id,
				quantity: remaining,
				price_each: mine.price_each,
			});
		}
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

/**
 * Record a price for every item on the docked station's market, so ore is
 * valued at current prices even before the bot has sold any: the best bid
 * (what it really sells for), else the lowest ask.
 */
export async function recordMarketPrices(
	account: Account,
	memory: Memory,
): Promise<void> {
	if (!account.location?.docked_at) return;
	const items =
		(
			await account.commands.spacemolt_market
				.view_market({})
				.catch(() => undefined)
		)?.structuredContent?.items ?? [];
	for (const i of items) {
		if (i.best_buy > 0 && i.buy_quantity > 0)
			memory.recordPrice(i.item_id, i.best_buy);
		else if (i.best_sell > 0 && i.sell_quantity > 0)
			memory.recordPrice(i.item_id, i.best_sell);
	}
}
