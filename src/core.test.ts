import { describe, expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { Armory } from "./arms.ts";
import { type Active, MissionDesk, Tally } from "./desk.ts";
import { Ledger } from "./ledger.ts";
import { sleep } from "./log.ts";
import { Memory, World } from "./memory.ts";
import type { Catalog } from "./trade.ts";

describe("sleep", () => {
	test("ends early on abort and leaves no listener behind", async () => {
		let listeners = 0;
		const ctl = new AbortController();
		const signal = ctl.signal;
		const add = signal.addEventListener.bind(signal);
		const remove = signal.removeEventListener.bind(signal);
		signal.addEventListener = ((...a: Parameters<typeof add>) => {
			listeners++;
			add(...a);
		}) as typeof add;
		signal.removeEventListener = ((...a: Parameters<typeof remove>) => {
			listeners--;
			remove(...a);
		}) as typeof remove;

		for (let i = 0; i < 20; i++) await sleep(1, signal);
		expect(listeners).toBe(0);

		const started = Date.now();
		const waiting = sleep(60_000, signal);
		ctl.abort();
		await waiting;
		expect(Date.now() - started).toBeLessThan(1000);
		expect(listeners).toBe(0);
		// Already aborted: returns at once without listening.
		await sleep(60_000, signal);
		expect(listeners).toBe(0);
	});
});

describe("World and Memory", () => {
	const chart = (world: World) => {
		// a - b - c, and d is known only as a neighbour of c
		const sys = (id: string, connections: string[]) => ({
			id,
			connections,
			pois: [],
			chartedAt: 0,
		});
		world.recordSystem(sys("a", ["b"]), []);
		world.recordSystem(sys("b", ["a", "c"]), [
			{ id: "st", systemId: "b", type: "station", name: "B", baseId: "base_b" },
		]);
		world.recordSystem(sys("c", ["b", "d"]), []);
	};

	test("what one player charts, another sees at once", () => {
		const world = new World();
		const dean = new Memory(world);
		const solo = new Memory(world);
		chart(world);
		dean.recordPrice("iron_ore", 7);
		expect(solo.price("iron_ore")).toBe(7);
		expect(solo.stationOfBase("base_b")?.name).toBe("B");
		dean.recordMarket("base_b", [
			{ itemId: "iron_ore", ask: 0, askQty: 0, bid: 9, bidQty: 5 },
		]);
		expect(solo.bid("base_b", "iron_ore", 60_000)?.price).toBe(9);
	});

	test("docking refusals stay with the player", () => {
		const world = new World();
		chart(world);
		const dean = new Memory(world);
		const solo = new Memory(world);
		dean.markNoDock("base_b");
		expect(dean.stationsIn("b")).toHaveLength(0);
		expect(solo.stationsIn("b")).toHaveLength(1);
	});

	test("distances run over charted links and stop at uncharted systems", () => {
		const world = new World();
		chart(world);
		expect([...world.distances("a")]).toEqual([
			["a", 0],
			["b", 1],
			["c", 2],
			["d", 3],
		]);
		expect([...world.distances("a", 1).keys()]).toEqual(["a", "b"]);
	});
});

describe("Tally", () => {
	test("groups reasons by wording, most common first", () => {
		const t = new Tally();
		for (const why of ["3 jumps away", "community", "5 jumps away"]) t.add(why);
		expect(t.toString()).toBe("2 N jumps away; 1 community");
		expect(new Tally().toString()).toBe("");
	});
});

describe("MissionDesk.freeMiningSlots", () => {
	const mission = (id: string, type: string, pct: number): Active => ({
		mission_id: id,
		title: id,
		type,
		percent_complete: pct,
		rewards: { credits: 100 },
	});

	test("abandons mining contracts, least progress first, until 2 slots are free", async () => {
		const abandoned: string[] = [];
		const account = {
			location: {},
			commands: {
				spacemolt: {
					abandon_mission: async ({ id }: { id: string }) => {
						abandoned.push(id);
						return {};
					},
				},
			},
		} as unknown as Account;
		const desk = new MissionDesk(account);
		const dropped = await desk.freeMiningSlots(
			{
				max_missions: 5,
				active: [
					mission("m80", "mining", 80),
					mission("d1", "delivery", 0),
					mission("m10", "mining", 10),
					mission("m40", "mine_ore", 40),
					mission("d2", "delivery", 0),
				],
			},
			"test jobs",
		);
		expect(dropped).toBe(true);
		expect(abandoned).toEqual(["m10", "m40"]);
	});

	test("leaves them alone while enough slots are free", async () => {
		const account = {
			location: {},
			commands: { spacemolt: { abandon_mission: async () => ({}) } },
		} as unknown as Account;
		const desk = new MissionDesk(account);
		expect(
			await desk.freeMiningSlots(
				{ max_missions: 5, active: [mission("m", "mining", 0)] },
				"test jobs",
			),
		).toBe(false);
	});
});

describe("Armory", () => {
	const items = [
		{
			id: "laser_1",
			name: "Laser I",
			slot: "weapon",
			type: "weapon",
			damage: 10,
			cooldown: 1,
		},
		{
			id: "laser_2",
			name: "Laser II",
			slot: "weapon",
			type: "weapon",
			damage: 20,
			cooldown: 1,
		},
		{
			id: "railgun",
			name: "Railgun",
			slot: "weapon",
			type: "weapon",
			damage: 99,
			cooldown: 1,
			ammo_type: "slug",
		},
		{
			id: "shield_1",
			name: "Shield I",
			slot: "defense",
			type: "defense",
			shield_bonus: 50,
		},
	];
	const catalog = {
		items,
		item: (id: string) => items.find((i) => i.id === id),
	} as unknown as Catalog;

	const fake = (credits: number) => {
		const modules = [{ module_id: "w1", type_id: "laser_1", slot: "weapon" }];
		const bought: string[] = [];
		const account = {
			credits,
			location: { docked_at: "base" },
			ship: {
				class_id: "fighter",
				max_hull: 100,
				max_shield: 50,
				weapon_slots: 1,
				defense_slots: 1,
			},
			state: { modules },
			commands: {
				spacemolt: {
					get_ship: async () => ({}),
					buy: async ({ id }: { id: string }) => {
						bought.push(id);
						return {};
					},
					uninstall_mod: async ({ id }: { id: string }) => {
						modules.splice(
							modules.findIndex((m) => m.module_id === id),
							1,
						);
						return {};
					},
					install_mod: async ({ id }: { id: string }) => {
						const slot = items.find((i) => i.id === id)?.slot ?? "";
						modules.push({ module_id: `new_${id}`, type_id: id, slot });
						return {};
					},
				},
				spacemolt_market: {
					view_market: async () => ({
						structuredContent: {
							items: [
								{ item_id: "laser_2", best_sell: 400, sell_quantity: 3 },
								{ item_id: "railgun", best_sell: 10, sell_quantity: 3 },
								{ item_id: "shield_1", best_sell: 100, sell_quantity: 3 },
							],
						},
					}),
				},
				spacemolt_ship: {
					fit_preview: async () => ({
						structuredContent: { valid: true, issues: [] },
					}),
				},
			},
		} as unknown as Account;
		return { account, bought, modules };
	};

	test("buys the best strength per credit first, never ammo-fed weapons", async () => {
		const { account, bought, modules } = fake(10_000);
		const replaced = await new Armory(account, catalog).upgrade(200);
		// Shield I: +33% strength for 100cr beats Laser II: +100% for 400cr.
		expect(bought).toEqual(["shield_1", "laser_2"]);
		expect(replaced).toBe(true);
		expect(modules.map((m) => m.type_id).sort()).toEqual([
			"laser_2",
			"shield_1",
		]);
	});

	test("keeps the reserve", async () => {
		const { account, bought } = fake(350);
		await new Armory(account, catalog).upgrade(200);
		// 350 - 100 leaves the reserve; Laser II at 400 never could.
		expect(bought).toEqual(["shield_1"]);
	});
});

describe("Ledger", () => {
	const entry = (id: number, event_type = "trading.sell") => ({
		id,
		created_at: "2026-12-21T16:00:00Z",
		category: "trading",
		event_type,
		summary: `entry ${id}`,
	});

	test("backfills newest-first pages once, then fetches only new entries", async () => {
		const asked: unknown[] = [];
		let log = [3, 2, 1].map((id) => entry(id));
		const account = {
			commands: {
				spacemolt_social: {
					get_action_log: async (p: { since_id?: number; page?: number }) => {
						asked.push(p);
						const entries =
							p.since_id !== undefined
								? log.filter((e) => e.id > (p.since_id ?? 0)).reverse()
								: p.page === 1
									? log
									: [];
						return { structuredContent: { entries, has_more: false } };
					},
				},
			},
		} as unknown as Account;
		const saved: number[] = [];
		const ledger = new Ledger(
			account,
			(es) => saved.push(...es.map((e) => e.id)),
			0,
		);
		expect((await ledger.sync()).map((e) => e.id)).toEqual([1, 2, 3]);
		log = [entry(5, "tax.income"), entry(4), ...log];
		expect((await ledger.sync()).map((e) => e.id)).toEqual([4, 5]);
		expect(await ledger.sync()).toHaveLength(0);
		expect(saved).toEqual([1, 2, 3, 4, 5]);
		expect(asked[1]).toMatchObject({ since_id: 3 });
	});

	test("tells where pirates attacked: the system last jumped to", async () => {
		const jump = (id: number, to: string) => ({
			...entry(id, "navigation.jumped"),
			data: { to_system: to, arrival_poi: `${to}_i` },
		});
		const account = {
			commands: {
				spacemolt_social: {
					get_action_log: async () => ({
						structuredContent: {
							entries: [
								jump(4, "c"),
								entry(3, "combat.pirate_attacking"),
								jump(2, "b"),
								jump(1, "a"),
							],
							has_more: false,
						},
					}),
				},
			},
		} as unknown as Account;
		const seen: unknown[] = [];
		await new Ledger(
			account,
			() => {},
			0,
			(p) => seen.push(p),
		).sync();
		expect(seen).toEqual([
			{ systemId: "b", poiId: "b_i", at: Date.parse("2026-12-21T16:00:00Z") },
		]);
	});
});
