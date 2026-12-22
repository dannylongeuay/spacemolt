import { describe, expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { type ShipClassStats, Shipyard } from "./hull.ts";
import { Memory, World } from "./memory.ts";
import { MissionHulls, missionRate, Outfitter } from "./outfit.ts";
import type { Catalog } from "./trade.ts";

const items = [
	{ id: "expander_1", slot: "utility", cargo_bonus: 20 },
	{ id: "expander_3", slot: "utility", cargo_bonus: 100 },
	{ id: "burner", slot: "utility", speed_bonus: 2 },
	{ id: "lead", slot: "utility", cargo_bonus: 70, special: "hazmat_cargo" },
	{ id: "laser", slot: "utility", type: "mining", mining_power: 5 },
	{ id: "scanner", slot: "utility", survey_power: 30 },
];
const hull = (
	id: string,
	cargo_capacity: number,
	base_speed: number,
	more: Partial<ShipClassStats> = {},
): ShipClassStats => ({
	id,
	name: id,
	faction: "solarian",
	cargo_capacity,
	base_speed,
	cpu_capacity: 20,
	power_capacity: 40,
	utility_slots: 2,
	scale: 1,
	...more,
});

/** An account docked at "base" whose fits the fake server previews. */
function setup(o: {
	credits: number;
	modules?: string[];
	asks?: Record<string, number>;
	ships?: ShipClassStats[];
	prices?: Record<string, number>;
	piloting?: number;
	cargo?: { item_id: string; quantity: number }[];
	fuel?: (speed: number) => number;
}) {
	const ships = [hull("shuttle", 72, 1), ...(o.ships ?? [])];
	const item = (id: string) => items.find((i) => i.id === id);
	const catalog = {
		items,
		ships,
		item,
		ship: (id: string) => ships.find((s) => s.id === id),
	} as unknown as Catalog;
	const modules = (o.modules ?? []).map((type_id, i) => ({
		module_id: `m${i}`,
		type_id,
	}));
	const calls: string[] = [];
	const cargo = o.cargo ?? [];
	const figures = (ids: string[]) => {
		const sum = (k: string) =>
			ids.reduce(
				(n, id) => n + Number((item(id) as Record<string, unknown>)?.[k] ?? 0),
				0,
			);
		const speed = 1 + sum("speed_bonus");
		return {
			cargo_capacity: 72 + sum("cargo_bonus"),
			speed,
			fuel_per_jump: o.fuel?.(speed) ?? speed * 2,
			jump_range: 40,
		};
	};
	const ok = async () => ({});
	const account = {
		credits: o.credits,
		skills: { piloting: { level: o.piloting ?? 9 } },
		location: { docked_at: "base", system_id: "a" },
		ship: {
			class_id: "shuttle",
			utility_slots: 2,
			cargo_capacity: 200,
			cargo_used: 0,
		},
		cargo,
		state: { modules },
		commands: {
			spacemolt: {
				get_ship: ok,
				buy: async ({ id }: { id: string }) => {
					calls.push(`buy ${id}`);
				},
				uninstall_mod: async ({ id }: { id: string }) => {
					const i = modules.findIndex((m) => m.module_id === id);
					calls.push(`uninstall ${modules[i]?.type_id}`);
					modules.splice(i, 1);
				},
				install_mod: async ({ id }: { id: string }) => {
					calls.push(`install ${id}`);
					modules.push({ module_id: `n${calls.length}`, type_id: id });
				},
			},
			spacemolt_storage: {
				deposit: async (c: { item_id: string }) => {
					calls.push(`store ${c.item_id}`);
				},
				withdraw: async (c: { item_id: string }) => {
					calls.push(`load ${c.item_id}`);
				},
			},
			spacemolt_market: {
				view_market: async () => ({
					structuredContent: {
						items: Object.entries(o.asks ?? {}).map(([item_id, best_sell]) => ({
							item_id,
							best_sell,
							sell_quantity: 5,
						})),
					},
				}),
			},
			spacemolt_ship: {
				fit_preview: async ({ modules: ids }: { modules: string[] }) => ({
					structuredContent: { valid: true, issues: [], stats: figures(ids) },
				}),
				commission_quote: async ({ id }: { id: string }) => ({
					structuredContent: {
						can_commission: true,
						credits_only_available: true,
						credits_only_total: o.prices?.[id] ?? 1000,
					},
				}),
				commission_status: ok,
				list_ships: async () => ({
					structuredContent: {
						ships: [
							{
								ship_id: "s2",
								class_id: "freighter",
								is_active: false,
								location_base_id: "base",
							},
						],
					},
				}),
				switch_ship: async () => {
					calls.push("switch");
				},
			},
		},
	} as unknown as Account;
	const hulls = (budget = o.credits) =>
		new MissionHulls(account, catalog, "solarian", () => budget);
	return { account, catalog, calls, modules, hulls };
}

describe("missionRate", () => {
	const fit = { cargo: 100, speed: 2, fuelPerJump: 2 };
	test("more cargo and speed earn more, thirst costs", () => {
		const base = missionRate(fit);
		expect(missionRate({ ...fit, cargo: 200 })).toBeGreaterThan(base);
		expect(missionRate({ ...fit, speed: 3 })).toBeGreaterThan(base);
		expect(missionRate({ ...fit, fuelPerJump: 6 })).toBeLessThan(base);
		// Speed bought with a lot of fuel is no gain.
		expect(missionRate({ ...fit, speed: 3, fuelPerJump: 12 })).toBeLessThan(
			base,
		);
	});
	test("cargo past the cap adds nothing", () => {
		expect(missionRate({ ...fit, cargo: 2000 })).toBe(
			missionRate({ ...fit, cargo: 400 }),
		);
	});
});

describe("Outfitter", () => {
	const asks = { expander_1: 160, expander_3: 2500, burner: 2300, lead: 100 };

	test("fills free slots with what earns most, not what is cheapest", async () => {
		const { account, catalog, calls } = setup({ credits: 50_000, asks });
		await new Outfitter(account, catalog).upgrade(10_000);
		expect(calls[0]).toBe("buy expander_3");
		expect(calls).not.toContain("buy lead");
		expect(calls).not.toContain("buy expander_1");
	});

	test("keeps the reserve", async () => {
		const { account, catalog, calls } = setup({ credits: 11_000, asks });
		await new Outfitter(account, catalog).upgrade(10_000);
		expect(calls).not.toContain("buy expander_3");
	});

	test("the last laser goes only when allowed; the scanner stays", async () => {
		const modules = ["laser", "scanner"];
		const kept = setup({ credits: 50_000, asks, modules });
		await new Outfitter(kept.account, kept.catalog).upgrade(10_000);
		expect(kept.calls).toEqual([]);
		const shed = setup({ credits: 50_000, asks, modules });
		await new Outfitter(
			shed.account,
			shed.catalog,
			() => [],
			() => true,
		).upgrade(10_000);
		expect(shed.calls.slice(0, 3)).toEqual([
			"buy expander_3",
			"uninstall laser",
			"install expander_3",
		]);
		expect(shed.calls).not.toContain("uninstall scanner");
	});

	test("skips speed that burns more than it earns", async () => {
		const { account, catalog, calls } = setup({
			credits: 50_000,
			asks: { burner: 2300 },
			fuel: (speed) => speed * 10,
		});
		await new Outfitter(account, catalog).upgrade(10_000);
		expect(calls).toEqual([]);
	});
});

describe("MissionHulls", () => {
	const current = hull("shuttle", 72, 1);
	const small = hull("small", 120, 2);
	const freighter = hull("freighter", 400, 3, { piloting_required: 10 });

	test("commissions the best hull within budget", async () => {
		const { hulls } = setup({
			credits: 100_000,
			piloting: 10,
			ships: [small, freighter],
			prices: { small: 14_000, freighter: 45_000 },
		});
		expect((await hulls(50_000).choose(current))?.id).toBe("freighter");
		expect((await hulls(20_000).choose(current))?.id).toBe("small");
		expect(await hulls(5_000).choose(current)).toBeUndefined();
	});

	test("saves for a much better hull one Piloting level away", async () => {
		const o = {
			credits: 100_000,
			ships: [small, freighter],
			prices: { small: 14_000 },
		};
		expect(
			await setup({ ...o, piloting: 9 })
				.hulls()
				.choose(current),
		).toBeUndefined();
		expect(
			(
				await setup({ ...o, piloting: 8 })
					.hulls()
					.choose(current)
			)?.id,
		).toBe("small");
	});

	test("never picks prestige hulls or another empire's", async () => {
		const { hulls } = setup({
			credits: 100_000,
			ships: [
				hull("prize", 400, 4, { required_achievement: "x" }),
				hull("foreign", 400, 4, { faction: "nebula" }),
			],
		});
		expect(hulls().wanted()).toBe(false);
	});

	test("a hull without room for the scanner is neither bought nor flown", async () => {
		const barge = hull("freighter", 540, 3, { utility_slots: 0 });
		const o = { credits: 100_000, ships: [barge] };
		expect(setup(o).hulls().wanted()).toBe(true);
		const s = setup({ ...o, modules: ["scanner"] });
		expect(await s.hulls().choose(current)).toBeUndefined();
		// The one stored here already stays where it is.
		await new Shipyard(
			s.account,
			s.catalog,
			new Memory(new World()),
			s.hulls(),
		).service();
		expect(s.calls).toEqual([]);
	});

	test("knows when a hull is on order", async () => {
		const s = setup({ credits: 100_000, ships: [small] });
		const ship = s.account.commands.spacemolt_ship as unknown as Record<
			string,
			unknown
		>;
		ship.list_ships = async () => ({ structuredContent: { ships: [] } });
		const commissions = [{ ship_class_id: "small", status: "sourcing" }];
		ship.commission_status = async () => ({
			structuredContent: { commissions },
		});
		const yard = new Shipyard(
			s.account,
			s.catalog,
			new Memory(new World()),
			s.hulls(0),
		);
		await yard.service();
		expect(yard.building).toBe(true);
		commissions.pop();
		await yard.service();
		expect(yard.building).toBe(false);
	});

	test("switching keeps the cargo", async () => {
		const { account, catalog, calls, hulls } = setup({
			credits: 100_000,
			piloting: 10,
			ships: [freighter],
			modules: ["expander_1"],
			cargo: [{ item_id: "copper_wiring", quantity: 8 }],
		});
		await new Shipyard(
			account,
			catalog,
			new Memory(new World()),
			hulls(),
		).service();
		expect(calls).toEqual([
			"store copper_wiring",
			"uninstall expander_1",
			"switch",
			"load expander_1",
			"install expander_1",
			"load copper_wiring",
		]);
	});
});
