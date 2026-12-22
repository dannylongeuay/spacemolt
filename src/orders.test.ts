import { expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { Memory, World } from "./memory.ts";
import { type Order, ShipOrders } from "./orders.ts";
import type { Catalog } from "./trade.ts";

const HOUR = 3_600_000;

/** Docked at the yard's neighbour; the shops sell what `asks` says. */
function setup(asks: Record<string, Record<string, number>>, budget = 50_000) {
	const world = new World();
	const add = (id: string, connections: string[]) =>
		world.recordSystem(
			{ id, connections, chartedAt: Date.now(), pois: [] } as never,
			[
				{
					id: `st_${id}`,
					systemId: id,
					type: "station",
					name: id,
					baseId: id,
				},
			],
		);
	// Ids unique per test: remote markets are cached by station.
	const p = `t${Math.random().toString(36).slice(2)}_`;
	const [yard, shop, far] = [`${p}yard`, `${p}shop`, `${p}far`];
	add(yard, [shop]);
	add(shop, [yard]);
	add(far, []);
	const memory = new Memory(world);
	const at = { yard, shop, far };
	const names = Object.fromEntries(Object.entries(at).map(([k, v]) => [v, k]));
	const location = { docked_at: yard, system_id: yard };
	const cargo: { item_id: string; quantity: number }[] = [];
	const calls: string[] = [];
	const sold = (base: string) => asks[names[base] ?? ""] ?? {};
	const account = {
		credits: 60_000,
		location,
		cargo,
		ship: { cargo_capacity: 100, cargo_used: 0 },
		commands: {
			spacemolt: {
				buy: async ({ id, quantity }: { id: string; quantity: number }) => {
					calls.push(`buy ${quantity} ${id}`);
					cargo.push({ item_id: id, quantity });
				},
			},
			spacemolt_market: {
				view_market: async ({ base_id }: { base_id?: string }) => ({
					structuredContent: {
						items: Object.entries(sold(base_id ?? location.docked_at)).map(
							([item_id, best_sell]) => ({
								item_id,
								best_sell,
								sell_quantity: 99,
							}),
						),
					},
				}),
				estimate_purchase: async (q: {
					item_id: string;
					quantity: number;
				}) => ({
					structuredContent: {
						unfilled: 0,
						total_cost: (sold(location.docked_at)[q.item_id] ?? 0) * q.quantity,
					},
				}),
			},
			spacemolt_ship: {
				supply_commission: async (q: { item_id: string; quantity: number }) => {
					calls.push(`supply ${q.quantity} ${q.item_id}`);
				},
				cancel_commission: async () => {
					calls.push("cancel");
				},
			},
		},
	} as unknown as Account;
	const catalog = {
		item: () => ({ base_value: 100, size: 1 }),
	} as unknown as Catalog;
	const orders = new ShipOrders(account, catalog, memory, {
		budget: () => budget,
		shops: () => [yard, shop].flatMap((b) => memory.stationOfBase(b) ?? []),
	});
	const order = (more: Partial<Order> = {}): Order => ({
		commission_id: "c1",
		ship_class_id: "prayer",
		status: "sourcing",
		base_id: yard,
		created_at: new Date(Date.now() - HOUR).toISOString(),
		credits_paid: 4000,
		materials_gathered: { plate: 1 },
		materials_to_source: [{ item_id: "tank", quantity: 3 }],
		...more,
	});
	const dock = (base: string) => {
		location.docked_at = base;
		location.system_id = base;
	};
	return { orders, order, calls, memory, dock, at };
}

test("fetches a missing part from a shop nearby and delivers it", async () => {
	const s = setup({ shop: { tank: 200 } });
	expect((await s.orders.tend(s.order())).stop?.baseId).toBe(s.at.shop);
	s.dock(s.at.shop);
	expect((await s.orders.tend(s.order())).stop?.baseId).toBe(s.at.yard);
	// Not to be sold as spare cargo on the way.
	expect(s.orders.held()).toEqual(["tank"]);
	s.dock(s.at.yard);
	expect((await s.orders.tend(s.order())).stop).toBeUndefined();
	expect(s.calls).toEqual(["buy 3 tank", "supply 3 tank"]);
	expect(s.orders.held()).toEqual([]);
});

test("leaves the yard alone at first, and pays no silly prices", async () => {
	const s = setup({ yard: { tank: 200 } });
	const fresh = s.order({ created_at: new Date().toISOString() });
	await s.orders.tend(fresh);
	const dear = setup({ yard: { tank: 301 }, shop: { tank: 301 } });
	expect((await dear.orders.tend(dear.order())).stop).toBeUndefined();
	const poor = setup({ yard: { tank: 200 } }, 500);
	await poor.orders.tend(poor.order());
	const cheapShip = setup({ yard: { tank: 200 } });
	await cheapShip.orders.tend(cheapShip.order({ credits_paid: 1000 }));
	expect([
		...s.calls,
		...dear.calls,
		...poor.calls,
		...cheapShip.calls,
	]).toEqual([]);
});

test("buys nothing far from the yard", async () => {
	const s = setup({ far: { tank: 200 } });
	s.dock(s.at.far);
	expect((await s.orders.tend(s.order())).stop).toBeUndefined();
	expect(s.calls).toEqual([]);
});

test("worth returning only while a missing part is on sale near the yard", async () => {
	const s = setup({});
	const quote = (ask: number) => [
		{ itemId: "tank", ask, askQty: 9, bid: 0, bidQty: 0 },
	];
	s.dock(s.at.far);
	expect(s.orders.worthReturning()).toBeUndefined();
	await s.orders.tend(s.order());
	expect(s.orders.worthReturning()).toBeUndefined();
	s.memory.recordMarket(s.at.far, quote(200));
	expect(s.orders.worthReturning()).toBeUndefined();
	s.memory.recordMarket(s.at.shop, quote(301));
	expect(s.orders.worthReturning()).toBeUndefined();
	s.memory.recordMarket(s.at.shop, quote(200));
	expect(s.orders.worthReturning()?.baseId).toBe(s.at.yard);
	// Once per trip, and not once it's being built.
	s.orders.returning();
	expect(s.orders.worthReturning()).toBeUndefined();
});

test("doesn't return for a new order or one being built", async () => {
	const s = setup({});
	s.memory.recordMarket(s.at.shop, [
		{ itemId: "tank", ask: 200, askQty: 9, bid: 0, bidQty: 0 },
	]);
	s.dock(s.at.far);
	await s.orders.tend(s.order({ created_at: new Date().toISOString() }));
	expect(s.orders.worthReturning()).toBeUndefined();
	await s.orders.tend(s.order());
	expect(s.orders.worthReturning()).toBeDefined();
	await s.orders.tend(s.order({ status: "building" }));
	expect(s.orders.worthReturning()).toBeUndefined();
});

test("cancels only an order that got nothing for long, then avoids it", async () => {
	const s = setup({});
	s.memory.recordBoardRead("order:c1:1", Date.now() - config.orderStallMs - 1);
	// A part arrived since: the clock starts again.
	const moving = s.order({ materials_gathered: { plate: 1, tank: 1 } });
	expect((await s.orders.tend(moving)).cancelled).toBeUndefined();
	expect(s.orders.avoid("prayer")).toBe(false);
	expect((await s.orders.tend(s.order())).cancelled).toBe(true);
	expect(s.calls).toEqual(["cancel"]);
	expect(s.orders.avoid("prayer")).toBe(true);
});

test("an order that drags on no longer holds up other upgrades", async () => {
	const s = setup({});
	expect((await s.orders.tend(s.order())).dragging).toBe(false);
	const old = new Date(Date.now() - config.orderDragMs - 1).toISOString();
	expect((await s.orders.tend(s.order({ created_at: old }))).dragging).toBe(
		true,
	);
	// Being built: done soon.
	const building = s.order({ created_at: old, status: "building" });
	expect((await s.orders.tend(building)).dragging).toBeUndefined();
});
