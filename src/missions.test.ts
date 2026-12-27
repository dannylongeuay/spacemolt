import { describe, expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { MinerBot } from "./bot.ts";
import type { Active, Offer } from "./desk.ts";
import { Memory, World } from "./memory.ts";
import { CombatBot } from "./combat.ts";
import { MissionBot } from "./missions.ts";
import { goToPoi, UnreachableError } from "./nav.ts";
import { Pilot } from "./pilot.ts";
import type { Profile } from "./players.ts";
import { type Catalog, sellCargo } from "./trade.ts";
import { Trader } from "./trader.ts";

/**
 * The mission loop against a fake server: two charted systems a and b, one
 * station each, boards with nothing doable. Every command answers with an
 * empty result unless `handlers` says otherwise; travel is a teleport.
 */
function fakeWorld(active: Active[] = [], max = 5) {
	active = [...active];
	const world = new World();
	const sys = (id: string, connections: string[]) => ({
		id,
		connections,
		pois: [],
		chartedAt: Date.now(),
		empire: "solarian",
	});
	const station = (s: string) => ({
		id: `st_${s}`,
		systemId: s,
		type: "station",
		name: `Station ${s.toUpperCase()}`,
		baseId: `base_${s}`,
	});
	world.recordSystem(sys("a", ["b"]), [station("a")]);
	world.recordSystem(sys("b", ["a"]), [station("b")]);
	world.recordEmpire("a", "solarian");
	world.recordEmpire("b", "solarian");
	const memory = new Memory(world);

	const calls: string[] = [];
	const handlers: Record<string, (args: unknown) => unknown> = {
		get_active_missions: () => ({
			structuredContent: { missions: { active, max_missions: max } },
		}),
		get_missions: () => ({ structuredContent: { missions: [] } }),
		abandon_mission: (args) => {
			const id = (args as { id: string }).id;
			active.splice(
				active.findIndex((m) => m.mission_id === id),
				1,
			);
			return { structuredContent: {} };
		},
	};
	const group = (name: string) =>
		new Proxy(
			{},
			{
				get: (_, cmd: string) => async (args: unknown) => {
					calls.push(`${name}.${cmd}`);
					return handlers[cmd]?.(args) ?? { structuredContent: {} };
				},
			},
		);
	const account = {
		id: "solo",
		player: { username: "Solo" },
		credits: 50_000,
		location: { system_id: "a", docked_at: "base_a", poi_id: "st_a" },
		ship: {
			class_id: "shuttle",
			hull: 100,
			max_hull: 100,
			fuel: 100,
			max_fuel: 100,
			cargo_used: 0,
			cargo_capacity: 50,
		},
		cargo: [],
		state: { modules: [] },
		refresh: async () => {},
		commands: new Proxy({}, { get: (_, name: string) => group(name) }),
	} as unknown as Account;

	const profile: Profile = {
		role: "missions",
		empire: "solarian",
		homeSystem: "a",
		maxJumps: 2,
	};
	const catalog = {
		items: [],
		ships: [],
		item: () => undefined,
		ship: () => undefined,
	} as unknown as Catalog;
	// Waits end at once: the signal is already aborted.
	const ctl = new AbortController();
	ctl.abort();
	const pilot = new Pilot(account, profile, memory, catalog, ctl.signal);
	const bot = new MissionBot(pilot);

	const visits: string[] = [];
	// Travel is a teleport to the destination's station.
	(
		bot as unknown as { goTo: (d: { systemId?: string }) => Promise<void> }
	).goTo = async (d) => {
		if (!d.systemId) return;
		visits.push(d.systemId);
		(account as { location: unknown }).location = {
			system_id: d.systemId,
			docked_at: `base_${d.systemId}`,
			poi_id: `st_${d.systemId}`,
		};
	};
	let fallbacks = 0;
	bot.fallback = async () => {
		fallbacks++;
		return true;
	};
	return {
		bot,
		pilot,
		memory,
		world,
		handlers,
		visits,
		calls,
		fallbacks: () => fallbacks,
	};
}

/** How often the bot flew a -> b -> a (or b -> a -> b) in a row. */
const bounces = (visits: string[]) =>
	visits.filter((v, i) => i >= 2 && visits[i - 2] === v && visits[i - 1] !== v)
		.length;

describe("mission loop", () => {
	test("empty boards: one tour, then fallback work instead of ping-pong", async () => {
		const w = fakeWorld();
		for (let i = 0; i < 12; i++) await w.bot.tryStep();
		expect(w.fallbacks()).toBeGreaterThan(0);
		expect(bounces(w.visits)).toBeLessThanOrEqual(1);
		expect(w.visits.length).toBeLessThanOrEqual(3);
	});

	test("full slots: board reads still count, no ping-pong", async () => {
		// Five mining contracts in progress: nothing to fly to, no slot free.
		const mining = (i: number): Active =>
			({
				mission_id: `m${i}`,
				template_id: `mine_${i}`,
				title: `Mine ${i}`,
				type: "mining",
				objectives: [
					{
						completed: false,
						current: 0,
						required: 10,
						type: "mine",
						item_id: "iron_ore",
					},
				],
			}) as unknown as Active;
		const w = fakeWorld([0, 1, 2, 3, 4].map(mining));
		for (let i = 0; i < 12; i++) await w.bot.tryStep();
		// Two mining contracts dropped (`contractOpenSlots`), once each.
		expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toHaveLength(
			2,
		);
		expect(w.fallbacks()).toBeGreaterThan(0);
		expect(bounces(w.visits)).toBeLessThanOrEqual(1);
		expect(w.visits.length).toBeLessThanOrEqual(3);
	});

	/** A mission with the given objectives (defaults filled in). */
	const mission = (
		objectives: Record<string, unknown>[],
		more: Record<string, unknown> = {},
	): Active =>
		({
			mission_id: "m1",
			template_id: "t1",
			title: "Job",
			type: "delivery",
			percent_complete: 0,
			rewards: { credits: 4000 },
			objectives: objectives.map((o) => ({
				completed: false,
				current: 0,
				required: 1,
				type: "dock_at_base",
				...o,
			})),
			...more,
		}) as unknown as Active;

	test("a mission out of the ship's reach is abandoned, not retried", async () => {
		const w = fakeWorld([mission([{ system_id: "b", target_base: "base_b" }])]);
		(w.bot as unknown as { goTo: () => Promise<void> }).goTo = async () => {
			throw new UnreachableError("not enough fuel to reach b");
		};
		await w.bot.tryStep();
		expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toHaveLength(
			1,
		);
	});

	/** Two deliveries, one per station, with the goods for both aboard. */
	function splitDelivery(more: Record<string, unknown> = {}) {
		const w = fakeWorld([
			mission(
				[
					{
						type: "deliver_item",
						item_id: "copper_wiring",
						required: 8,
						system_id: "a",
						target_base: "base_a",
						in_cargo: 8,
					},
					{
						type: "deliver_item",
						item_id: "nickel_ore",
						required: 10,
						system_id: "b",
						target_base: "base_b",
						in_cargo: 10,
					},
				],
				more,
			),
		]);
		const account = w.pilot.account as unknown as {
			cargo: { item_id: string; quantity: number }[];
		};
		account.cargo = [
			{ item_id: "copper_wiring", quantity: 8 },
			{ item_id: "nickel_ore", quantity: 10 },
		];
		const stored: string[] = [];
		w.handlers.deposit = (args) => {
			const { item_id } = args as { item_id: string };
			stored.push(`${item_id}@${w.pilot.dockedBase}`);
			account.cargo = account.cargo.filter((c) => c.item_id !== item_id);
			return { structuredContent: {} };
		};
		return { w, stored };
	}

	test.each([
		["independent", false],
		["sequential", true],
	])(
		"%s deliveries to two stations: stores one, hands in at the other",
		async (_, sequential_objectives) => {
			const { w, stored } = splitDelivery({ sequential_objectives });
			const handIns: (string | undefined)[] = [];
			w.handlers.complete_mission = () => {
				handIns.push(w.pilot.dockedBase);
				w.handlers.get_active_missions = () => ({
					structuredContent: { missions: { active: [], max_missions: 5 } },
				});
				return { delta: { details: { credits_earned: 4000 } } };
			};
			for (let i = 0; i < 2; i++) await w.bot.tryStep();
			expect(stored).toEqual(["copper_wiring@base_a"]);
			expect(handIns).toEqual(["base_b"]);
			expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toEqual([]);
		},
	);

	test("stores a delivery the server shows as completed only while docked there", async () => {
		const { w, stored } = splitDelivery();
		const read = w.handlers.get_active_missions as (a: unknown) => {
			structuredContent: { missions: { active: Active[] } };
		};
		// As the live server does: done at its station with the goods aboard,
		// open again elsewhere.
		w.handlers.get_active_missions = (args) => {
			const r = read(args);
			for (const m of r.structuredContent.missions.active)
				for (const o of m.objectives ?? []) {
					o.completed =
						o.target_base === w.pilot.dockedBase &&
						w.pilot.inCargo(o.item_id as string) >= o.required;
					o.current = o.completed ? o.required : 0;
				}
			return r;
		};
		const handIns: (string | undefined)[] = [];
		w.handlers.complete_mission = () => {
			handIns.push(w.pilot.dockedBase);
			w.handlers.get_active_missions = () => ({
				structuredContent: { missions: { active: [], max_missions: 5 } },
			});
			return { delta: { details: { credits_earned: 4000 } } };
		};
		for (let i = 0; i < 2; i++) await w.bot.tryStep();
		expect(stored).toEqual(["copper_wiring@base_a"]);
		expect(handIns).toEqual(["base_b"]);
	});

	const offer = (more: Record<string, unknown> = {}) =>
		({
			mission_id: "o1",
			title: "Visit",
			type: "exploration",
			expires_in_ticks: 0,
			rewards: { credits: 4000 },
			objectives: [
				{ type: "dock_at_base", system_id: "a", target_base_id: "base_a" },
			],
			...more,
		}) as unknown as Offer;

	test("a board another player found empty isn't visited", async () => {
		const w = fakeWorld();
		w.world.recordBoard("base_b", [offer({ type: "mining" })]);
		await w.bot.tryStep();
		expect(w.visits).toEqual([]);
	});

	test("a board another player read with a job on it is visited", async () => {
		const w = fakeWorld();
		w.world.recordBoard("base_b", [offer()]);
		await w.bot.tryStep();
		expect(w.visits).toEqual(["b"]);
	});

	test("a board with a job another player is flying to is left alone", async () => {
		const w = fakeWorld();
		w.world.recordBoard("base_b", [offer()]);
		w.world.claimBoard("base_b", "Dean", 1);
		await w.bot.tryStep();
		expect(w.visits).toEqual([]);
	});

	test("looks for a trade run after a few empty boards", async () => {
		const w = fakeWorld();
		const asked: (boolean | undefined)[] = [];
		w.bot.fallback = async (tradeOnly) => {
			asked.push(tradeOnly);
			return !!tradeOnly;
		};
		for (let i = 0; i < 3; i++) await w.bot.tryStep();
		expect(asked[0]).toBe(true);
	});

	test("deliveries the server never takes are dropped, not flown forever", async () => {
		const { w } = splitDelivery();
		w.handlers.complete_mission = () => {
			throw new Error("objectives not complete");
		};
		for (let i = 0; i < 12; i++) await w.bot.tryStep();
		expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toHaveLength(
			1,
		);
		expect(w.visits.length).toBeLessThanOrEqual(4);
	});

	test("a stop that never counts is dropped after maxFruitlessTrips", async () => {
		// Visits of systems (no station): nothing marks them as stalled.
		const w = fakeWorld([
			mission([{ type: "visit_system", system_id: "b" }], {
				type: "exploration",
			}),
		]);
		for (let i = 0; i < 20; i++) {
			await w.bot.tryStep();
			(w.pilot.account as { location: unknown }).location = {
				system_id: "a",
				docked_at: "base_a",
				poi_id: "st_a",
			};
		}
		expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toHaveLength(
			1,
		);
	});

	test("a smuggling job without progress is left out, not abandoned", async () => {
		const w = fakeWorld([
			mission([{ type: "visit_system", system_id: "c" }], {
				type: "smuggling",
			}),
		]);
		for (let i = 0; i < 20; i++) {
			await w.bot.tryStep();
			(w.pilot.account as { location: unknown }).location = {
				system_id: "a",
				docked_at: "base_a",
				poi_id: "st_a",
			};
		}
		expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toEqual([]);
		expect(w.visits.filter((v) => v === "c")).toHaveLength(3);
	});

	test("sequential objectives: flies to the first open one, not the nearest", async () => {
		const w = fakeWorld([
			mission(
				[
					{ system_id: "b", target_base: "base_b" },
					{ system_id: "a", target_base: "base_a" },
				],
				{ type: "exploration", sequential_objectives: true },
			),
		]);
		await w.bot.tryStep();
		expect(w.visits).toEqual(["b"]);
	});
});

describe("mobile stations", () => {
	test("re-charts the system when the station it came for isn't known there", async () => {
		const w = fakeWorld();
		const world = w.world;
		// Charted at b; the server says it is at a now.
		const moved = {
			id: "mobile",
			type: "station",
			name: "Mobile Capital",
			baseId: "base_m",
		};
		world.recordSystem(
			{ id: "b", connections: ["a"], pois: [], chartedAt: 0 },
			[{ ...moved, systemId: "b" }],
		);
		w.handlers.get_system = () => ({
			structuredContent: {
				kind: "normal",
				system: {
					id: "a",
					name: "A",
					pois: [
						{
							id: "mobile",
							type: "station",
							name: "Mobile Capital",
							has_base: true,
							base_id: "base_m",
						},
					],
				},
			},
		});
		const account = w.pilot.account as unknown as {
			location: Record<string, unknown>;
		};
		account.location = { system_id: "a", poi_id: "st_a", connections: ["b"] };
		// The real goTo (fakeWorld replaces it with a teleport).
		const goTo = (
			MissionBot.prototype as unknown as {
				goTo: (d: { systemId: string; baseId: string }) => Promise<void>;
			}
		).goTo;
		await goTo.call(w.bot, { systemId: "a", baseId: "base_m" });
		expect(w.memory.stationOfBase("base_m")?.systemId).toBe("a");
		expect(w.calls).toContain("spacemolt.travel");
		expect(w.calls).toContain("spacemolt.dock");
		expect(w.calls).not.toContain("spacemolt.jump");
	});
});

describe("miner", () => {
	/** A belt with iron at system a; station a's market bids `bid` for it. */
	function miner(bid: number) {
		const w = fakeWorld();
		w.world.recordSystem(
			{
				id: "a",
				connections: ["b"],
				pois: [],
				chartedAt: Date.now(),
				empire: "solarian",
			},
			[{ id: "belt", systemId: "a", type: "asteroid_belt", name: "Belt" }],
		);
		w.world.recordMarket("base_a", [
			{ itemId: "iron_ore", ask: 5, askQty: 10, bid, bidQty: bid ? 100 : 0 },
			{ itemId: "gold_ore", ask: 0, askQty: 0, bid: 9, bidQty: 5 },
		]);
		const account = w.pilot.account as unknown as {
			location: Record<string, unknown>;
			state: unknown;
		};
		account.location = {
			system_id: "a",
			poi_id: "belt",
			resources: [{ item_id: "iron_ore", richness: 50, remaining: 1000 }],
		};
		account.state = { modules: [{ module_id: "x", type_id: "laser" }] };
		(w.pilot.catalog as unknown as { item: unknown }).item = (id: string) =>
			id === "laser"
				? { id, slot: "utility", type: "mining", mining_power: 5 }
				: undefined;
		const bot = new MinerBot(w.pilot);
		// The fake's signal is aborted, so the real mining loop would not run.
		let mined = 0;
		(bot as unknown as { mineHere: () => Promise<void> }).mineHere =
			async () => {
				mined++;
			};
		bot.bidsOnly = () => true;
		bot.tourBoards = () => false;
		return { bot, memory: w.memory, mined: () => mined };
	}

	test("leaves ore nobody in range bids for", async () => {
		const m = miner(0);
		await m.bot.step();
		expect(m.mined()).toBe(0);
	});

	test("outlook: poor once the belt was seen and nobody buys its ore", () => {
		const m = miner(0);
		expect(m.bot.outlook()).toBe("unchecked");
		m.memory.recordDeposits("belt", [
			{ item_id: "iron_ore", richness: 50, remaining: 1000 },
		]);
		expect(m.bot.outlook()).toBe("poor");
	});

	test("mines ore with a buyer", async () => {
		const m = miner(4);
		await m.bot.step();
		expect(m.mined()).toBe(1);
	});
});

describe("trader", () => {
	const quote = (itemId: string, ask: number, bid: number) => ({
		itemId,
		ask,
		askQty: ask ? 100 : 0,
		bid,
		bidQty: bid ? 100 : 0,
	});

	test("buys where it is cheap and sells into a richer bid next door", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 400 });
		const plan = await trader.find();
		expect(plan?.itemId).toBe("gadget");
		expect(plan?.from.baseId).toBe("base_a");
		expect(plan?.to.baseId).toBe("base_b");
		// The budget buys 40; the hold has room for 50.
		expect(plan?.qty).toBe(40);
		expect(plan?.profit).toBe(40 * 20 - 100);
	});

	test("no run worth tradeMinProfit: no plan", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 12)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 400 });
		expect(await trader.find()).toBeUndefined();
	});

	test("buys nothing for a bid wanting one or two units", async () => {
		for (const [bidQty, qty] of [
			[2, undefined],
			[3, 3],
		] as const) {
			const w = fakeWorld();
			w.memory.recordMarket("base_a", [quote("alloy", 545, 0)]);
			w.memory.recordMarket("base_b", [{ ...quote("alloy", 0, 2064), bidQty }]);
			const trader = new Trader(w.pilot, {
				range: () => 2,
				budget: () => 9000,
			});
			expect((await trader.find())?.qty).toBe(qty as number);
		}
	});

	test("leaves a bid to the player already bringing goods to it", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 400 });
		w.world.claimBuyer("base_b", "gadget", "Skip", 98);
		expect(await trader.find()).toBeUndefined();
		// Room for both, less what the other brings.
		w.world.claimBuyer("base_b", "gadget", "Skip", 65);
		expect((await trader.find())?.qty).toBe(35);
		w.world.releaseBuyer("base_b", "gadget", "Skip");
		// Its own claim doesn't count against it, and shows to the others.
		expect(await trader.ready()).toBe(true);
		expect(w.world.buyerClaimed("base_b", "gadget", "Skip")).toBe(40);
		expect((await trader.find())?.qty).toBe(40);
		// Giving the run up frees the bid.
		w.handlers.view_market = () => {
			throw new Error("no reply");
		};
		await expect(trader.step()).rejects.toThrow();
		expect(w.world.buyerClaimed("base_b", "gadget", "Skip")).toBe(0);
	});

	test("a thin margin gets a small load, a wide one the full budget", async () => {
		const plan = async (bid: number) => {
			const w = fakeWorld();
			w.memory.recordMarket("base_a", [quote("alloy", 200, 0)]);
			w.memory.recordMarket("base_b", [quote("alloy", 0, bid)]);
			return new Trader(w.pilot, {
				range: () => 2,
				budget: () => 10_000,
			}).find();
		};
		// 10%: a fifth of the budget, 10 units, not worth flying.
		expect(await plan(220)).toBeUndefined();
		// 25%: half of it.
		expect((await plan(250))?.qty).toBe(25);
		expect((await plan(300))?.qty).toBe(50);
	});

	test("lists leftovers at what other stations ask, and marks dear orders down", async () => {
		const w = fakeWorld();
		for (const [base, ask] of [
			["x", 470],
			["y", 500],
			["z", 1900],
		] as const)
			w.memory.recordMarket(`base_${base}`, [quote("grid", ask, 0)]);
		const account = w.pilot.account as unknown as {
			cargo: { item_id: string; quantity: number }[];
		};
		account.cargo = [{ item_id: "grid", quantity: 8 }];
		w.handlers.view_market = () => ({
			structuredContent: {
				items: [
					{ item_id: "grid", best_buy: 0, best_sell: 1900, sell_quantity: 9 },
				],
			},
		});
		const orders: unknown[] = [];
		w.handlers.view_orders = (args) => ({
			structuredContent: {
				orders: (args as { item_id?: string }).item_id
					? []
					: [
							{
								order_id: "o1",
								item_id: "grid",
								remaining: 8,
								price_each: 1899,
							},
							{
								order_id: "o2",
								item_id: "ore",
								remaining: 8,
								price_each: 1899,
							},
						],
			},
		});
		w.handlers.modify_order = (args) => {
			orders.push(args);
			return {};
		};
		w.handlers.create_sell_order = (args) => {
			orders.push(args);
			return {};
		};
		await sellCargo(w.pilot.account, w.memory, w.pilot.catalog, new Set());
		expect(orders).toEqual([
			{ order_id: "o1", price_each: 500 },
			{ item_id: "grid", quantity: 8, price_each: 500 },
		]);
	});

	test("a bid it has just filled is not planned for again", async () => {
		for (const readable of [true, false]) {
			const w = fakeWorld();
			w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
			w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
			const account = w.pilot.account as unknown as {
				location: Record<string, unknown>;
				cargo: { item_id: string; quantity: number }[];
			};
			let bidQty = 40;
			w.handlers.view_market = () => {
				if (!readable && !bidQty) throw new Error("no reply");
				return {
					structuredContent: {
						items: [
							{
								item_id: "gadget",
								best_buy: bidQty ? 30 : 0,
								best_buy_qty: bidQty,
								buy_quantity: bidQty,
								best_sell: 0,
								sell_quantity: 0,
							},
						],
					},
				};
			};
			w.handlers.sell = () => {
				bidQty = 0;
				account.cargo = [];
				return { structuredContent: {} };
			};
			const trader = new Trader(w.pilot, { range: () => 2, budget: () => 400 });
			const plan = await trader.find();
			if (!plan) throw new Error("no plan");
			trader.plan = { ...plan, loaded: true };
			account.location = {
				system_id: "b",
				docked_at: "base_b",
				poi_id: "st_b",
			};
			account.cargo = [{ item_id: "gadget", quantity: 40 }];
			await trader.step();
			expect(w.calls).toContain("spacemolt.sell");
			expect(await trader.find()).toBeUndefined();
		}
	});

	test("a market it can't read: fails, so the player backs off", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 400 });
		expect(await trader.ready()).toBe(true);
		w.handlers.view_market = () => {
			throw new Error("cannot send: account is reconnecting");
		};
		await expect(trader.step()).rejects.toThrow("can't read the market");
		expect(w.calls).not.toContain("spacemolt.buy");
	});

	/** Docked at b with 20 gadgets bought at 100 for a bid now at 5. */
	const letDown = (bidAtA: number) => {
		const w = fakeWorld();
		const item = (bid: number, ask: number) => ({
			structuredContent: {
				items: [
					{
						item_id: "gadget",
						best_buy: bid,
						best_buy_qty: 50,
						buy_quantity: 50,
						best_sell: ask,
						sell_quantity: ask ? 50 : 0,
					},
				],
			},
		});
		w.handlers.view_market = (args) =>
			(args as { base_id?: string }).base_id === "base_a"
				? item(bidAtA, 0)
				: item(5, 0);
		const listed: { price_each: number; quantity: number }[] = [];
		w.handlers.create_sell_order = (args) => {
			listed.push(args as { price_each: number; quantity: number });
			return { structuredContent: {} };
		};
		const account = w.pilot.account as unknown as {
			location: Record<string, unknown>;
			cargo: { item_id: string; quantity: number }[];
		};
		account.location = { system_id: "b", docked_at: "base_b", poi_id: "st_b" };
		account.cargo = [{ item_id: "gadget", quantity: 20 }];
		w.memory.recordCost("gadget", 100);
		const poi = (s: string) => {
			const p = w.memory.stationOfBase(`base_${s}`);
			if (!p) throw new Error("no station");
			return p;
		};
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 0 });
		trader.plan = {
			itemId: "gadget",
			qty: 20,
			from: poi("a"),
			to: poi("b"),
			source: "market",
			buyAt: 100,
			sellAt: 120,
			profit: 300,
			jumps: 1,
			loaded: true,
		};
		return { w, trader, listed };
	};

	test("the bid is gone on arrival: takes the goods to a better one", async () => {
		const { w, trader, listed } = letDown(110);
		await trader.step();
		expect(trader.plan?.to.baseId).toBe("base_a");
		expect(trader.plan?.loaded).toBe(true);
		expect(w.calls).not.toContain("spacemolt.sell");
		expect(listed).toEqual([]);
	});

	test("no good bid anywhere: lists the goods, not under cost", async () => {
		const { w, trader, listed } = letDown(20);
		await trader.step();
		expect(trader.plan).toBeUndefined();
		expect(w.calls).not.toContain("spacemolt.sell");
		expect(listed.map((o) => [o.quantity, o.price_each])).toEqual([[20, 90]]);
	});

	test("looks at the bid again before buying", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 400 });
		expect(await trader.ready()).toBe(true);
		w.handlers.view_market = (args) => ({
			structuredContent: {
				items: [
					(args as { base_id?: string }).base_id
						? { item_id: "gadget", best_buy: 1, buy_quantity: 50 }
						: { item_id: "gadget", best_sell: 10, sell_quantity: 50 },
				],
			},
		});
		await trader.step();
		expect(trader.plan).toBeUndefined();
		expect(w.calls).not.toContain("spacemolt.buy");
	});

	test("no budget: hauls stored goods only", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 0 });
		expect(await trader.find()).toBeUndefined();
	});

	test("survey reads stale markets in range, then leaves them be", async () => {
		const w = fakeWorld();
		const read: string[] = [];
		w.handlers.view_market = (args) => {
			read.push((args as { base_id?: string }).base_id ?? "here");
			return {
				structuredContent: {
					items: [
						{
							item_id: "gadget",
							best_buy: 30,
							best_buy_qty: 10,
							buy_quantity: 10,
							best_sell: 0,
							sell_quantity: 0,
						},
					],
				},
			};
		};
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 0 });
		expect(await trader.survey()).toBe(2);
		expect(read.sort()).toEqual(["base_b", "here"]);
		expect(w.memory.bid("base_b", "gadget", 60_000)?.price).toBe(30);
		// Fresh now: nothing to read.
		expect(await trader.survey()).toBe(0);
	});

	test("markets loaded from the store count as read then", () => {
		const w = fakeWorld();
		const at = Date.now() - 60_000;
		w.world.load({
			systems: [],
			pois: [],
			prices: [],
			empires: {},
			fuelPrices: [{ baseId: "base_b", perUnit: 1.9 }],
			markets: [
				{
					baseId: "base_b",
					at,
					quotes: [{ itemId: "gadget", ask: 5, askQty: 3, bid: 0, bidQty: 0 }],
				},
			],
		});
		expect(w.memory.market("base_b", 120_000)?.get("gadget")?.ask).toBe(5);
		expect(w.memory.market("base_b", 30_000)).toBeUndefined();
		expect(w.memory.marketReadAt("base_b")).toBe(at);
		expect(w.memory.fuelPrice("base_b")).toBe(1.9);
	});
});

describe("fuel", () => {
	const setup = (fuel: number) => {
		const w = fakeWorld();
		const ship = w.pilot.account.ship as { fuel: number; max_fuel: number };
		ship.fuel = fuel;
		const refuels: unknown[] = [];
		w.handlers.refuel = (args) => {
			refuels.push(args);
			const units = (args as { quantity?: number }).quantity ?? 100 - fuel;
			return {
				structuredContent: {},
				delta: {
					details: {
						cost: units * 3,
						market_cost: units * 2,
						tax_amount: units,
						fuel: units,
					},
				},
			};
		};
		return { ...w, refuels };
	};

	test("unknown price: fills up, and learns the price with tax", async () => {
		const w = setup(60);
		await w.pilot.refuelHere();
		expect(w.refuels).toEqual([{}]);
		expect(w.memory.fuelPrice("base_a")).toBe(3);
	});

	test("saves a new price, not the same one again", async () => {
		const w = setup(60);
		const saved: [string, number][] = [];
		w.world.attach({
			saveFuelPrice: async (base: string, perUnit: number) => {
				saved.push([base, perUnit]);
			},
		} as unknown as Parameters<typeof w.world.attach>[0]);
		w.memory.recordFuelPrice("base_a", 3);
		await w.pilot.refuelHere();
		w.memory.recordFuelPrice("base_a", 4);
		await w.world.flush();
		expect(saved).toEqual([
			["base_a", 3],
			["base_a", 4],
		]);
	});

	test("dear here, cheap next door: skips above the reserve", async () => {
		const w = setup(60);
		w.memory.recordFuelPrice("base_a", 4);
		w.memory.recordFuelPrice("base_b", 2);
		await w.pilot.refuelHere();
		expect(w.refuels).toHaveLength(0);
	});

	test("dear here, below the reserve: tops up to it only", async () => {
		const w = setup(30);
		w.memory.recordFuelPrice("base_a", 4);
		w.memory.recordFuelPrice("base_b", 2);
		await w.pilot.refuelHere();
		expect(w.refuels).toEqual([{ quantity: 20 }]);
	});

	test("cheapest known here: fills up", async () => {
		const w = setup(60);
		w.memory.recordFuelPrice("base_a", 2);
		w.memory.recordFuelPrice("base_b", 4);
		await w.pilot.refuelHere();
		expect(w.refuels).toEqual([{}]);
	});
});

describe("shipyard trip", () => {
	/** A world whose system b holds the capital, with a better hull to buy. */
	function world(active: Active[] = [], materials = 1) {
		const w = fakeWorld(active);
		const hull = (id: string, cargo_capacity: number) => ({
			id,
			name: id,
			faction: "solarian",
			cargo_capacity,
			base_speed: 2,
			cpu_capacity: 10,
			power_capacity: 10,
			utility_slots: 2,
			build_materials: [{ item_id: "steel", quantity: materials }],
		});
		const ships = [hull("shuttle", 50), hull("freighter", 400)];
		Object.assign(w.pilot.catalog, {
			ships,
			ship: (id: string) => ships.find((s) => s.id === id),
			item: () => ({ base_value: 1000 }),
		});
		w.world.recordSystem(
			{ id: "b", connections: ["a"], chartedAt: Date.now() } as never,
			[
				{
					id: "st_b",
					systemId: "b",
					type: "station",
					name: "Capital",
					baseId: "confederacy_central_command",
				},
			],
		);
		return w;
	}
	const job = (type: string, more: Partial<Active> = {}): Active =>
		({
			mission_id: `${type}_1`,
			title: type,
			type,
			percent_complete: 0,
			rewards: { credits: 100 },
			objectives: [
				{
					type: "deliver_item",
					item_id: "parcel",
					completed: false,
					current: 0,
					required: 1,
					target_base: "base_a",
				},
			],
			...more,
		}) as unknown as Active;
	const trip = (w: ReturnType<typeof fakeWorld>, active: Active[]) =>
		(
			w.bot as unknown as { shipyardTrip: (a: Active[]) => Promise<boolean> }
		).shipyardTrip(active);

	test("goes even with missions under way, once", async () => {
		const active = [job("delivery")];
		const w = world(active);
		expect(await trip(w, active)).toBe(true);
		expect(w.visits).toEqual(["b"]);
		expect(await trip(w, active)).toBe(false);
	});

	test("not for a hull it can't afford", async () => {
		expect(await trip(world([], 1000), [])).toBe(false);
	});

	test("a mission about to expire comes first", async () => {
		const active = [job("delivery", { expires_in_ticks: 20 })];
		expect(await trip(world(active), active)).toBe(false);
	});

	test("smuggling jobs are finished first, and none taken", async () => {
		const active = [job("smuggling")];
		const w = world(active);
		const hold = w.bot as unknown as { holdCargoJobs: boolean };
		expect(await trip(w, active)).toBe(false);
		expect(hold.holdCargoJobs).toBe(true);
		expect(await trip(w, [])).toBe(true);
		expect(hold.holdCargoJobs).toBe(false);
	});
});

test("idle with a ship order lacking parts: goes to the yard, not on tour", async () => {
	const w = fakeWorld();
	w.handlers.commission_status = () => ({
		structuredContent: {
			commissions: [
				{
					commission_id: "c1",
					ship_class_id: "prayer",
					status: "sourcing",
					base_id: "base_b",
					created_at: new Date(Date.now() - 3_600_000).toISOString(),
					credits_paid: 4000,
					materials_to_source: [{ item_id: "tank", quantity: 3 }],
				},
			],
		},
	});
	Object.assign(w.pilot.catalog, { item: () => ({ base_value: 100 }) });
	// Not sold where it is, only at the yard.
	w.memory.recordMarket("base_b", [
		{ itemId: "tank", ask: 200, askQty: 9, bid: 0, bidQty: 0 },
	]);
	const orders = (w.bot as unknown as { orders: { returning: () => void } })
		.orders;
	let returned = 0;
	const returning = orders.returning.bind(orders);
	orders.returning = () => {
		returned++;
		returning();
	};
	await w.bot.tryStep();
	expect(w.visits).toEqual(["b"]);
	expect(returned).toBe(1);
});

describe("a good board beyond its range", () => {
	/** Systems c1..c9 past b, a station at c9 selling what its job needs. */
	const far = (credits = 100_000, ask = 100) => {
		const w = fakeWorld();
		const ids = ["a", "b", ...Array.from({ length: 9 }, (_, i) => `c${i + 1}`)];
		for (const [i, id] of ids.entries())
			w.world.recordSystem(
				{
					id,
					connections: [ids[i - 1], ids[i + 1]].filter((x) => x !== undefined),
					pois: [],
					chartedAt: 1,
					empire: "solarian",
				},
				id === "c9"
					? [
							{
								id: "st_c9",
								systemId: id,
								type: "station",
								name: "Station C9",
								baseId: "base_c9",
							},
						]
					: [],
			);
		for (const id of ids) w.world.recordEmpire(id, "solarian");
		(w.pilot.account as { credits: number }).credits = credits;
		w.memory.recordMarket("base_c9", [
			{ itemId: "core", ask, askQty: 50, bid: 0, bidQty: 0 },
		]);
		w.world.recordBoard("base_c9", [
			{
				mission_id: "supply~1",
				title: "Shipyard Supply",
				type: "delivery",
				rewards: { credits: 12_000 },
				expires_in_ticks: 0,
				objectives: [
					{
						type: "deliver_item",
						item_id: "core",
						quantity: 40,
						system_id: "c9",
						target_base_id: "base_c9",
					},
				],
			} as unknown as Offer,
		]);
		(w.bot as unknown as { dryBoards: number }).dryBoards = 6;
		return w;
	};

	test("idle after a dry tour: flies there", async () => {
		const w = far();
		await w.bot.tryStep();
		expect(w.visits).toEqual(["c9"]);
	});

	test("not for jobs it can't pay for, or that don't pay", async () => {
		for (const w of [far(3_000), far(100_000, 240)]) {
			await w.bot.tryStep();
			expect(w.visits).not.toContain("c9");
		}
	});

	test("not while another player is still on its way there", async () => {
		const w = far();
		w.world.claimBoard("base_c9", "Dean", 10);
		// 10 jumps take longer than boardClaimMs.
		const now = Date.now;
		Date.now = () => now() + 10 * 60_000;
		try {
			expect(w.world.boardClaimed("base_c9", "Solo")).toBe(true);
			expect(w.world.boardClaimed("base_c9", "Dean")).toBe(false);
			// A later claim doesn't take it over.
			w.world.claimBoard("base_c9", "Solo");
			expect(w.world.boardClaimed("base_c9", "Solo")).toBe(true);
		} finally {
			Date.now = now;
		}
		await w.bot.tryStep();
		expect(w.visits).not.toContain("c9");
		w.world.releaseBoard("base_c9", "Dean");
		const again = far();
		await again.bot.tryStep();
		expect(again.visits).toContain("c9");
	});

	test("not again soon after finding nothing there", async () => {
		const w = far();
		const bot = w.bot as unknown as {
			dryBoards: number;
			boardTripAt: number;
		};
		// The fake server's own board at c9 is empty.
		for (let i = 0; i < 2; i++) await w.bot.tryStep();
		expect(w.visits[0]).toBe("c9");
		const offers = w.world.board("base_c9", 1e9)?.offers ?? [];
		expect(offers).toEqual([]);
		w.visits.length = 0;
		const again = far();
		Object.assign(again.bot, {
			wastedTrips: (bot as unknown as { wastedTrips: unknown }).wastedTrips,
		});
		await again.bot.tryStep();
		expect(again.visits).not.toContain("c9");
	});

	test("not for a load it was lent that the hold can't take", async () => {
		const w = far();
		const seen = w.world.board("base_c9", 1e9)?.offers ?? [];
		w.world.recordBoard("base_c9", [
			{ ...(seen[0] as Offer), provided_items: { core: 60 } },
		]);
		await w.bot.tryStep();
		expect(w.visits).not.toContain("c9");
	});

	test("not beyond the reach of its tank", async () => {
		const w = far();
		w.handlers.find_route = () => ({
			structuredContent: { found: true, route: [], fuel_per_jump: 20 },
		});
		await w.bot.tryStep();
		expect(w.visits).not.toContain("c9");
	});

	test("not for a one-off job another player took", async () => {
		const w = far();
		w.world.takeOffer("base_c9", "supply~1");
		await w.bot.tryStep();
		expect(w.visits).not.toContain("c9");
	});
});

test("a mission that costs more to accept than it pays is passed on by all", async () => {
	const w = fakeWorld();
	const account = w.pilot.account as unknown as { credits: number };
	const offer = {
		mission_id: "m1",
		template_id: "toll_job",
		title: "Toll Job",
		type: "delivery",
		rewards: { credits: 8000 },
		expires_in_ticks: 0,
		objectives: [{ type: "dock_at_base", system_id: "b" }],
	} as unknown as Offer;
	w.handlers.accept_mission = () => {
		account.credits -= 9000;
		return { delta: { details: { mission_id: "m1" } } };
	};
	const bot = w.bot as unknown as {
		accept: (o: Offer, why: string) => Promise<string | undefined>;
		rejectReason: (o: Offer) => Promise<string | undefined>;
	};
	expect(await bot.rejectReason(offer)).toBeUndefined();
	await bot.accept(offer, "test");
	expect(w.world.charge("toll_job")).toBe(9000);
	expect(await bot.rejectReason(offer)).toContain("charge");
	expect(w.world.charge("federation_payment")).toBeGreaterThan(8000);
});

test("a mission past the reach of its tank is passed on", async () => {
	const w = fakeWorld();
	const job = {
		mission_id: "m1",
		title: "Far",
		type: "exploration",
		rewards: { credits: 8000 },
		expires_in_ticks: 0,
		objectives: [{ type: "dock_at_base", system_id: "b" }],
	} as unknown as Offer;
	const why = async (fuel_per_jump: number) => {
		w.handlers.find_route = () => ({
			structuredContent: { found: true, route: [], fuel_per_jump },
		});
		(w.bot as unknown as { jumpFuel: unknown }).jumpFuel = undefined;
		const bot = w.bot as unknown as {
			fuelPerJump: () => Promise<unknown>;
			rejectReason: (o: Offer) => Promise<string | undefined>;
		};
		await bot.fuelPerJump();
		return bot.rejectReason(job);
	};
	expect(await why(60)).toBeUndefined();
	expect(await why(120)).toBe("out of fuel range");
});

test("a delivery whose goods now cost more than it pays is dropped", async () => {
	for (const [ask, dropped] of [
		[1400, 1],
		[100, 0],
	] as const) {
		const w = fakeWorld([
			{
				mission_id: "m1",
				template_id: "t1",
				title: "Neural",
				type: "delivery",
				percent_complete: 0,
				rewards: { credits: 5500 },
				objectives: [
					{
						type: "deliver_item",
						item_id: "matrix",
						completed: false,
						current: 0,
						required: 8,
						system_id: "a",
						target_base: "base_a",
					},
				],
			} as unknown as Active,
		]);
		w.memory.recordMarket("base_b", [
			{ itemId: "matrix", ask, askQty: 75, bid: 0, bidQty: 0 },
		]);
		await w.bot.tryStep();
		expect(w.calls.filter((c) => c.endsWith(".abandon_mission"))).toHaveLength(
			dropped,
		);
	}
});

test("a long dry tour: rests where jobs were found, then tours again", async () => {
	const w = fakeWorld();
	const bot = w.bot as unknown as {
		dryBoards: number;
		toured: number;
		restUntil?: number;
	};
	bot.dryBoards = 6;
	bot.toured = 6;
	w.world.recordJob("base_b");
	await w.bot.tryStep();
	expect(w.visits).toEqual(["b"]);
	for (let i = 0; i < 3; i++) await w.bot.tryStep();
	expect(w.visits).toEqual(["b"]);
	bot.restUntil = Date.now() - 1;
	await w.bot.tryStep();
	expect(bot.toured).toBeLessThan(6);
	expect(bot.restUntil).toBeUndefined();
});

test("rests without earnings in between get longer, up to the limit", async () => {
	const w = fakeWorld();
	const bot = w.bot as unknown as {
		dryBoards: number;
		toured: number;
		restUntil?: number;
		maxRestMs: number;
	};
	const account = w.pilot.account as unknown as { credits: number };
	const rest = async () => {
		bot.dryBoards = 6;
		bot.toured = 6;
		bot.restUntil = undefined;
		const from = Date.now();
		await w.bot.tryStep();
		return Math.round(((bot.restUntil ?? 0) - from) / config.restMs);
	};
	bot.maxRestMs = config.restMs * 3;
	expect(await rest()).toBe(1);
	expect(await rest()).toBe(2);
	expect(await rest()).toBe(3);
	account.credits += config.restMinProfit;
	expect(await rest()).toBe(1);
});

describe("navigation", () => {
	test("restarted mid-jump: waits to be placed, not for a station", async () => {
		const w = fakeWorld();
		(w.pilot.account as { location: unknown }).location = { system_id: "" };
		await expect(w.pilot.dockNearest()).rejects.toThrow("no_current_system");
	});

	test("a mobile station that moved is put where the server says it is", async () => {
		const w = fakeWorld();
		(w.pilot.account as { location: unknown }).location = {
			system_id: "a",
			poi_id: "belt_a",
		};
		w.handlers.travel = () => {
			throw Object.assign(
				new Error("It's not here right now. Jump to B to find it."),
				{ code: "invalid_poi" },
			);
		};
		await expect(goToPoi(w.pilot.account, w.memory, "st_a")).rejects.toThrow(
			"has moved to B",
		);
		expect(w.memory.stationOfBase("base_a")?.systemId).toBe("b");
	});

	test("already_here from the server counts as arrival", async () => {
		const w = fakeWorld();
		let refreshed = 0;
		const account = w.pilot.account as unknown as {
			location: { system_id: string; poi_id: string; docked_at?: string };
			refresh: () => Promise<void>;
		};
		account.location = { system_id: "a", poi_id: "belt_a" };
		account.refresh = async () => {
			refreshed++;
		};
		w.handlers.travel = () => {
			throw Object.assign(new Error("You are already in Ashford."), {
				code: "already_here",
			});
		};
		await goToPoi(w.pilot.account, w.memory, "st_a");
		expect(refreshed).toBe(1);
	});
});

describe("hunter", () => {
	const ground = (w: ReturnType<typeof fakeWorld>) => {
		const bot = new CombatBot(w.pilot);
		const next = bot as unknown as {
			nextGround: (p: boolean) => { poi?: { id: string } } | undefined;
			rejectReason: (o: unknown) => string | undefined;
		};
		const bounty = {
			mission_id: "p1",
			title: "Pirate Bounty",
			type: "combat",
			rewards: { credits: 6000 },
			objectives: [{ type: "kill_pirate", pirate_tier: "tier_1" }],
		};
		return { bot, next, bounty };
	};

	test("no pirates met: passes on pirate bounties", () => {
		const w = fakeWorld();
		w.world.recordPirates({ systemId: "far_away", at: Date.now() });
		w.world.recordPirates({ systemId: "b", at: Date.now() - 72 * 3_600_000 });
		const { bot, next, bounty } = ground(w);
		expect(bot.piratesInReach()).toBe(false);
		expect(next.rejectReason(bounty)).toBe("no pirates met in reach");
	});

	test("scouting: older sightings first, and no place twice", () => {
		const w = fakeWorld();
		for (const [id, other] of [
			["a", "b"],
			["b", "a"],
		] as const)
			w.world.recordSystem(
				{
					id,
					connections: [other],
					pois: [`belt_${id}`],
					chartedAt: 1,
					empire: "solarian",
				},
				[
					{
						id: `belt_${id}`,
						systemId: id,
						type: "asteroid_belt",
						name: `Belt ${id}`,
					},
				],
			);
		w.world.recordPirates({ systemId: "b", at: Date.now() - 72 * 3_600_000 });
		const { bot, next } = ground(w);
		const scout = bot as unknown as {
			scouting: boolean;
			checkedAt: Map<string, number>;
		};
		expect(next.nextGround(true)?.poi?.id).toBe("belt_a");
		scout.scouting = true;
		expect(next.nextGround(true)?.poi?.id).toBe("belt_b");
		scout.checkedAt.set("belt_b", Date.now() - config.huntRecheckMs);
		expect(next.nextGround(true)?.poi?.id).toBe("belt_a");
	});

	test("goes first to where a player met pirates", () => {
		const w = fakeWorld();
		const belt = (s: string) => ({
			id: `belt_${s}`,
			systemId: s,
			type: "asteroid_belt",
			name: `Belt ${s}`,
		});
		for (const [id, other] of [
			["a", "b"],
			["b", "a"],
		] as const)
			w.world.recordSystem(
				{
					id,
					connections: [other],
					pois: [`belt_${id}`],
					chartedAt: 1,
					empire: "solarian",
				},
				[belt(id)],
			);
		const { bot, next, bounty } = ground(w);
		expect(next.nextGround(true)?.poi?.id).toBe("belt_a");
		w.world.recordPirates({ systemId: "b", at: Date.now() });
		expect(bot.piratesInReach()).toBe(true);
		expect(next.rejectReason(bounty)).toBeUndefined();
		expect(next.nextGround(true)?.poi?.id).toBe("belt_b");
	});
});

test("a smuggler skips jobs that pay too little for the customs risk", () => {
	const w = fakeWorld();
	const bot = w.bot as unknown as {
		smuggler: boolean;
		fixer: { debt: number; available: number };
		kindReason: (o: unknown) => string | null | undefined;
	};
	Object.defineProperty(bot, "smuggler", { value: true });
	bot.fixer = { debt: 0, available: 10_000 };
	const why = (pay: number, cargo_liability: number, item = "goods") =>
		bot.kindReason({
			mission_id: "smuggling_courier_x~1",
			type: "smuggling",
			title: "Courier Run",
			rewards: { credits: pay },
			cargo_liability,
			provided_items: { [item]: 3 },
			objectives: [
				{ type: "deliver_item", system_id: "b", target_base: "base_b" },
			],
			expires_in_ticks: 0,
		});
	const no = "pays too little for the customs risk";
	// Starshine; Void Dust poorly and well paid; Hot Cell.
	expect(why(1000, 6225, "starshine")).toBe(no);
	expect(why(1400, 6225, "starshine")).toBeUndefined();
	expect(why(500, 5000, "void_dust")).toBe(no);
	expect(why(1280, 4800, "void_dust")).toBeUndefined();
	expect(why(600, 687, "hot_cell")).toBeUndefined();
	// Cargo it has no record of.
	expect(why(600, 5000)).toBe(no);
});

describe("smuggling as spare work", () => {
	const offer = (id: string, type: string, extra: object = {}) => ({
		mission_id: id,
		type,
		title: `Job ${id}`,
		rewards: { credits: 1000 },
		objectives: [
			{ type: "visit_system", system_id: "b", target_base: "base_b" },
		],
		expires_in_ticks: 0,
		...extra,
	});
	const courier = (n: number) =>
		offer(`smuggling_courier_${n}~1`, "smuggling", {
			cargo_liability: 500,
			provided_items: { hot_cell: 5 },
		});
	/** Reads a board with these offers; returns the ids it tried to accept. */
	const board = (offers: object[], smuggles = true) => {
		const w = fakeWorld();
		Object.assign(w.pilot.profile, { smuggles });
		w.handlers.get_missions = () => ({
			structuredContent: {
				missions: offers,
				fixer: { debt: 0, available: 2500 },
			},
		});
		const tried: string[] = [];
		const bot = w.bot as unknown as {
			desk: { accept: (o: { mission_id: string }) => Promise<object> };
			fillSlots: (m: object) => Promise<number>;
			boardReadAt: Map<string, number>;
		};
		let error: string | undefined;
		bot.desk.accept = async (o) => {
			tried.push(o.mission_id);
			return error ? { error } : { missionId: o.mission_id };
		};
		const read = async (active: object[] = []) => {
			tried.length = 0;
			bot.boardReadAt.clear();
			await bot.fillSlots({ active, max_missions: 5 });
			return [...tried];
		};
		return { w, read, refuse: (e?: string) => (error = e) };
	};

	test("only where the profile allows it", async () => {
		expect(await board([courier(1)]).read()).toEqual(["smuggling_courier_1~1"]);
		expect(await board([courier(1)], false).read()).toEqual([]);
	});

	test("not with another job to take or to run", async () => {
		const both = board([courier(1), offer("visit", "delivery")]);
		expect(await both.read()).toEqual(["visit"]);
		const running = {
			mission_id: "m",
			title: "Running",
			type: "delivery",
			percent_complete: 0,
			rewards: { credits: 500 },
			objectives: [
				{
					type: "visit_system",
					system_id: "b",
					completed: false,
					current: 0,
					required: 1,
				},
			],
		};
		const b = board([courier(1)]);
		expect(await b.read([running])).toEqual([]);
		expect(await b.read([{ ...running, type: "smuggling" }])).toEqual([
			"smuggling_courier_1~1",
		]);
	});

	test("refused for a skill: tries one, and again once it has the level", async () => {
		const b = board([courier(1), courier(2)]);
		let level = 0;
		b.w.handlers.get_skills = () => ({
			structuredContent: { skills: { smuggling: { level } } },
		});
		b.refuse("Courier runs require smuggling level 2.");
		expect(await b.read()).toHaveLength(1);
		expect(await b.read()).toEqual([]);
		level = 2;
		b.refuse(undefined);
		expect(await b.read()).toHaveLength(2);
	});
});
