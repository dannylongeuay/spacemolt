import { describe, expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import type { Active } from "./desk.ts";
import { Memory, World } from "./memory.ts";
import { MissionBot } from "./missions.ts";
import { Pilot } from "./pilot.ts";
import type { Profile } from "./players.ts";
import type { Catalog } from "./trade.ts";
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
	const catalog = { items: [], item: () => undefined } as unknown as Catalog;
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
	return { bot, pilot, memory, visits, calls, fallbacks: () => fallbacks };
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

	test("no budget: hauls stored goods only", async () => {
		const w = fakeWorld();
		w.memory.recordMarket("base_a", [quote("gadget", 10, 0)]);
		w.memory.recordMarket("base_b", [quote("gadget", 0, 30)]);
		const trader = new Trader(w.pilot, { range: () => 2, budget: () => 0 });
		expect(await trader.find()).toBeUndefined();
	});
});
