import { expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { Economy } from "./economy.ts";
import { MinerBot } from "./bot.ts";
import { Memory, World } from "./memory.ts";
import type { Perf } from "./perf.ts";
import { Pilot } from "./pilot.ts";
import type { Catalog } from "./trade.ts";

/** A belt of tungsten at home, and a station there bidding for `bidQty` of it. */
function setup(bidQty: number) {
	const world = new World();
	world.recordSystem(
		{
			id: "a",
			connections: [],
			pois: ["belt", "st"],
			chartedAt: Date.now(),
			empire: "nebula",
		},
		[
			{ id: "belt", systemId: "a", type: "asteroid_belt", name: "Belt" },
			{ id: "st", systemId: "a", type: "station", name: "St", baseId: "base" },
		],
	);
	world.recordDeposits("belt", [
		{ item_id: "tungsten_ore", richness: 50, remaining: -1 },
	]);
	world.recordMarket("base", [
		{ itemId: "tungsten_ore", ask: 0, askQty: 0, bid: 60, bidQty },
	]);
	const account = {
		credits: 1000,
		location: { system_id: "a", poi_id: "belt" },
		ship: { cargo_capacity: 350, cargo_used: 0 },
		cargo: [],
		state: { modules: [] },
	} as unknown as Account;
	const catalog = {
		items: [],
		ships: [],
		item: () => undefined,
		ship: () => undefined,
	} as unknown as Catalog;
	const pilot = new Pilot(
		account,
		{ role: "miner", empire: "nebula", homeSystem: "a", maxJumps: 2 },
		new Memory(world),
		catalog,
		new AbortController().signal,
	);
	const bot = new MinerBot(pilot);
	bot.bidsOnly = () => true;
	// The belt's worth per hour at 1000 units an hour.
	const rate = () => {
		const inner = (bot as unknown as { economy: { perf: Perf } }).economy;
		inner.perf = { unitsPerHour: () => 1000 } as unknown as Perf;
		(bot as unknown as { forgetBids(): void }).forgetBids();
		return (inner as unknown as Economy).best(
			{ cargo: 350, power: 10, filters: new Set() },
			true,
		).cph;
	};
	return { rate, world };
}

test("a high bid for a few units doesn't make a belt pay", () => {
	expect(setup(100_000).rate()).toBeCloseTo(60_000);
	// 3 units at 60cr in a hold of 350.
	const poor = setup(3).rate();
	expect(poor).toBeCloseTo((1000 * 180) / 350);
	expect(poor).toBeLessThan(config.minerMinIncome);
});

test("a belt whose buyers are gone is worth nothing", () => {
	const { rate, world } = setup(100_000);
	world.recordMarket("base", [
		{ itemId: "iron_ore", ask: 0, askQty: 0, bid: 1, bidQty: 5 },
	]);
	expect(rate()).toBe(0);
});
