import type { Account, SpacemoltClient } from "@spacemolt/lib";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Memory } from "./memory.ts";

export type Catalog = Awaited<ReturnType<SpacemoltClient["catalog"]>>;

/** Sell everything in cargo (except `keep`) at the docked station. */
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

		// Our own resting order for this item, if any: reuse its price instead of
		// undercutting ourselves on every trip.
		const mine = (
			await market.view_orders({ item_id: item.item_id, order_type: "sell" })
		).structuredContent?.orders?.find((o) => o.remaining > 0);

		const lowestAsk = listing?.best_sell ?? 0;
		const reference =
			mine?.price_each ?? (lowestAsk > 0 ? lowestAsk : baseValue);
		if (lowestAsk > 0) memory.recordPrice(item.item_id, lowestAsk);
		const fairBid = Math.ceil(reference * config.fairBidRatio);

		let remaining = item.quantity;

		// 1. Instant sale into bids that are fair.
		const fairBidQty = (listing?.buy_orders ?? [])
			.filter((b) => b.price_each >= fairBid)
			.reduce((n, b) => n + b.quantity, 0);
		const instantQty = Math.min(remaining, fairBidQty);
		if (instantQty > 0 && fairBid > 0) {
			const res = await account.commands.spacemolt.sell({
				id: item.item_id,
				quantity: instantQty,
			});
			const sold = res.delta?.details?.quantity_sold ?? instantQty;
			log.info(`sold ${sold} ${name} at market (bid ${listing?.best_buy}cr)`);
			remaining -= sold;
		}
		if (remaining <= 0) continue;

		// 2. List the rest as a sell order.
		const price =
			mine?.price_each ??
			Math.max(
				lowestAsk > 0 ? lowestAsk - config.undercutBy : baseValue,
				fairBid,
				1,
			);
		if (price <= (listing?.best_buy ?? 0)) {
			// Bids at or above our ask: just sell into them.
			await account.commands.spacemolt.sell({
				id: item.item_id,
				quantity: remaining,
			});
			log.info(`sold ${remaining} ${name} at market`);
			continue;
		}
		await market.create_sell_order({
			item_id: item.item_id,
			quantity: remaining,
			price_each: price,
		});
		log.info(`listed ${remaining} ${name} at ${price}cr each`);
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
 * Record the lowest ask for every item listed at the docked station, so ore
 * is valued at current prices even before the bot has sold any.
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
	for (const i of items)
		if (i.best_sell > 0 && i.sell_quantity > 0)
			memory.recordPrice(i.item_id, i.best_sell);
}
