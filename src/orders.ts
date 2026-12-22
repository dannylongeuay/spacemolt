import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import type { Catalog } from "./trade.ts";
import { marketAsks, remoteAsks } from "./upgrade.ts";

/** A ship on order, as `commission_status` lists it. */
export interface Order {
	commission_id: string;
	ship_class_id: string;
	status: string;
	base_id?: string;
	created_at?: string;
	credits_paid?: number;
	materials_gathered?: Record<string, number>;
	materials_to_source?: { item_id: string; quantity: number }[];
}

export interface OrderReport {
	/** Fly here next: a shop with missing parts, or the yard to deliver them. */
	stop?: PoiInfo;
	cancelled?: boolean;
	/** Still short of parts after `orderDragMs`: don't wait for it. */
	dragging?: boolean;
}

export interface OrderOptions {
	/** Credits it may spend on parts now. */
	budget: () => number;
	/** Stations near enough to fly to for parts, nearest first. */
	shops: () => PoiInfo[];
}

/**
 * Looks after a ship on order. A yard gathers the materials itself, but can
 * stall for days on one that nobody sells there. So, after giving it a while,
 * buy missing parts elsewhere and donate them (credits the yard doesn't need
 * in the end are refunded), and cancel an order that gets nowhere.
 */
export class ShipOrders {
	/** The order as last seen, while it lacks parts. */
	private open?: Order;
	/** When it last went back to the yard to help. */
	private returnedAt = 0;
	/** Parts aboard bought for the order, by item. */
	private readonly parts = new Map<string, number>();
	/** "order:station" flown to for parts already. */
	private readonly tried = new Set<string>();
	/** Spent on parts, by order. */
	private readonly spent = new Map<string, number>();

	constructor(
		private readonly account: Account,
		private readonly catalog: Catalog,
		private readonly memory: Memory,
		/** Without these it only cancels stalled orders. */
		private readonly buying?: OrderOptions,
	) {}

	/** Items aboard that belong to the order: not to be sold as spare. */
	held(): string[] {
		return [...this.parts.keys()];
	}

	/** Was an order for this class given up lately? */
	avoid(classId: string): boolean {
		const at = this.memory.boardReadAt(`order-cancelled:${classId}`);
		return at !== undefined && Date.now() - at < config.orderRetryMs;
	}

	/** Time since it was ordered. */
	private ageOf(order: Order): number {
		const created = Date.parse(order.created_at ?? "");
		return Number.isNaN(created) ? 0 : Date.now() - created;
	}

	/**
	 * For a player with nothing better to do: the yard, if the order waits for
	 * a part that was lately on sale there or nearby. At most every
	 * `orderReturnMs`, counted from `returning`.
	 */
	worthReturning(): PoiInfo | undefined {
		const order = this.open;
		if (!order?.base_id || !this.buying) return;
		if (Date.now() - this.returnedAt < config.orderReturnMs) return;
		if (this.ageOf(order) < config.orderPartsAfterMs) return;
		if (this.account.location?.docked_at === order.base_id) return;
		const yard = this.memory.stationOfBase(order.base_id);
		if (!yard) return;
		const allowance = this.allowance(order);
		const near = this.memory.distances(yard.systemId, config.refitTripJumps);
		const sold = this.memory.pois().some((p) => {
			if (!p.baseId || !near.has(p.systemId)) return false;
			if (!this.memory.canDock(p.baseId)) return false;
			const market = this.memory.market(p.baseId, config.orderMarketAgeMs);
			return (order.materials_to_source ?? []).some(({ item_id }) => {
				const q = market?.get(item_id);
				return (
					!!q &&
					q.ask > 0 &&
					q.askQty > 0 &&
					q.ask <= Math.min(this.maxPrice(item_id), allowance)
				);
			});
		});
		return sold ? yard : undefined;
	}

	/** It sets off for the yard (see `worthReturning`). */
	returning(): void {
		this.returnedAt = Date.now();
	}

	async tend(order: Order): Promise<OrderReport> {
		this.open = undefined;
		if (!/sourc/i.test(order.status)) {
			this.parts.clear();
			return {};
		}
		const age = this.ageOf(order);
		const dragging = age >= config.orderDragMs;
		if (this.stalledFor(order) >= config.orderStallMs)
			if (await this.cancel(order)) return { cancelled: true };
		this.open = order;
		if (!this.buying || age < config.orderPartsAfterMs) return { dragging };
		return { dragging, stop: await this.supply(order) };
	}

	/**
	 * Time since the yard last got a part. The time each count was first seen
	 * is kept in the store: restarts don't reset it.
	 */
	private stalledFor(order: Order): number {
		const n = Object.values(order.materials_gathered ?? {}).reduce(
			(a, b) => a + b,
			0,
		);
		const key = `order:${order.commission_id}:${n}`;
		const seen = this.memory.boardReadAt(key);
		if (seen !== undefined) return Date.now() - seen;
		this.memory.recordBoardRead(key);
		return 0;
	}

	private async cancel(order: Order): Promise<boolean> {
		try {
			await this.account.commands.spacemolt_ship.cancel_commission({
				id: order.commission_id,
			});
		} catch (err) {
			logChanged(
				"order",
				`cancelling the stalled ${order.ship_class_id} order failed: ${errMsg(err)}`,
			);
			return false;
		}
		this.memory.recordBoardRead(`order-cancelled:${order.ship_class_id}`);
		this.parts.clear();
		log.info(
			`cancelled the ${order.ship_class_id} order: no part arrived in ${config.orderStallMs / 3_600_000}h`,
		);
		return true;
	}

	/** Most to pay for one unit; 0 = unknown value, not bought. */
	private maxPrice(itemId: string): number {
		const item = this.catalog.item(itemId) as
			| { base_value?: number }
			| undefined;
		return (item?.base_value ?? 0) * config.orderPartsMarkup;
	}

	private aboard(itemId: string): number {
		return (this.account.cargo ?? [])
			.filter((c) => c.item_id === itemId)
			.reduce((n, c) => n + c.quantity, 0);
	}

	/** Deliver, buy or go looking for the parts still missing. */
	private async supply(order: Order): Promise<PoiInfo | undefined> {
		const here = this.account.location;
		const yard = order.base_id && this.memory.stationOfBase(order.base_id);
		if (!yard || !here?.docked_at || !here.system_id) return;
		const atYard = here.docked_at === order.base_id;
		const missing = new Map(
			(order.materials_to_source ?? []).map((m) => [m.item_id, m.quantity]),
		);
		// Parts the yard found by itself meanwhile are spare again.
		for (const item of this.parts.keys())
			if (!missing.get(item)) this.parts.delete(item);
		if (atYard) await this.deliver(order, missing);
		const dist = this.memory.distances(here.system_id);
		const near = (dist.get(yard.systemId) ?? Infinity) <= config.orderTripJumps;
		if (!near) return;
		await this.buy(order, missing);
		if (atYard) await this.deliver(order, missing);
		if (this.parts.size) return atYard ? undefined : yard;

		const wanted = [...missing].filter(([, n]) => n > 0).map(([id]) => id);
		if (!wanted.length || this.allowance(order) <= 0) return;
		for (const shop of this.buying?.shops() ?? []) {
			const key = `${order.commission_id}:${shop.baseId}`;
			if (!shop.baseId || shop.baseId === here.docked_at) continue;
			if (this.tried.has(key)) continue;
			const asks = await remoteAsks(this.account, shop.baseId);
			const sold = wanted.filter((id) => {
				const ask = asks.get(id);
				return ask !== undefined && ask <= this.maxPrice(id);
			});
			if (!sold.length) continue;
			this.tried.add(key);
			log.info(
				`${shop.name} sells ${sold.join(", ")} for the ${order.ship_class_id} order`,
			);
			return shop;
		}
		logChanged(
			"order",
			`the ${order.ship_class_id} order lacks ${wanted.map((id) => `${missing.get(id)} ${id}`).join(", ")}: none sold nearby at a fair price`,
		);
		return;
	}

	/** Credits left to spend on parts for an order. */
	private allowance(order: Order): number {
		return Math.min(
			this.buying?.budget() ?? 0,
			(order.credits_paid ?? 0) * config.orderPartsShare -
				(this.spent.get(order.commission_id) ?? 0),
		);
	}

	private async buy(order: Order, missing: Map<string, number>): Promise<void> {
		const cmd = this.account.commands;
		const asks = await marketAsks(this.account).catch(
			() => new Map<string, number>(),
		);
		for (const [item, n] of missing) {
			const need = n - (this.parts.get(item) ?? 0);
			const ask = asks.get(item);
			if (need <= 0 || ask === undefined || ask > this.maxPrice(item)) continue;
			const size =
				(this.catalog.item(item) as { size?: number } | undefined)?.size ?? 1;
			const ship = this.account.ship;
			const room = ship ? ship.cargo_capacity - ship.cargo_used : 0;
			let quantity = Math.min(need, Math.floor(room / Math.max(size, 1)));
			if (quantity <= 0) continue;
			try {
				const estimate = async () =>
					(
						await cmd.spacemolt_market.estimate_purchase({
							item_id: item,
							quantity,
						})
					).structuredContent;
				let est = await estimate();
				// Fewer on sale than needed: take what there is.
				if (est && est.unfilled > 0) {
					quantity -= est.unfilled;
					if (quantity <= 0) continue;
					est = await estimate();
				}
				if (
					!est ||
					est.unfilled > 0 ||
					est.total_cost > quantity * this.maxPrice(item) ||
					est.total_cost > this.allowance(order)
				)
					continue;
				const before = this.aboard(item);
				await cmd.spacemolt.buy({ id: item, quantity });
				const got = Math.max(0, this.aboard(item) - before) || quantity;
				this.parts.set(item, (this.parts.get(item) ?? 0) + got);
				this.spent.set(
					order.commission_id,
					(this.spent.get(order.commission_id) ?? 0) + est.total_cost,
				);
				log.info(
					`bought ${got} ${item} for the ${order.ship_class_id} order (${est.total_cost}cr)`,
				);
			} catch (err) {
				log.info(`buying ${item} for the order: ${errMsg(err)}`);
			}
		}
	}

	private async deliver(
		order: Order,
		missing: Map<string, number>,
	): Promise<void> {
		for (const [item, held] of [...this.parts]) {
			const quantity = Math.min(
				held,
				missing.get(item) ?? 0,
				this.aboard(item),
			);
			this.parts.delete(item);
			if (quantity <= 0) continue;
			try {
				await this.account.commands.spacemolt_ship.supply_commission({
					id: order.commission_id,
					item_id: item,
					quantity,
				});
				missing.set(item, (missing.get(item) ?? 0) - quantity);
				log.info(
					`gave ${quantity} ${item} to the ${order.ship_class_id} order`,
				);
			} catch (err) {
				log.error(`supplying ${item} to the order failed:`, errMsg(err));
			}
		}
	}
}
