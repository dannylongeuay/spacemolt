import { expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { Memory, World } from "./memory.ts";
import {
	addLinks,
	fuelAfter,
	type Links,
	goToPoi,
	goToSystem,
	UnreachableError,
} from "./nav.ts";

/** Systems s0..s9 in a line, 10 fuel a jump, tank 40, stations as given. */
function line(stations: number[], fuel = 40, towTo?: number) {
	const world = new World();
	for (let i = 0; i < 10; i++)
		world.recordSystem(
			{
				id: `s${i}`,
				connections: [i - 1, i + 1]
					.filter((n) => n >= 0 && n < 10)
					.map((n) => `s${n}`),
				pois: [],
				chartedAt: 1,
				empire: "solarian",
			},
			stations.includes(i)
				? [
						{
							id: `st${i}`,
							systemId: `s${i}`,
							type: "station",
							name: `Station ${i}`,
							baseId: `base${i}`,
						},
					]
				: [],
		);
	const calls: string[] = [];
	const ship = { fuel, max_fuel: 40 };
	const location: Record<string, string | undefined> = { system_id: "s0" };
	const at = () => Number(location.system_id?.slice(1));
	const spacemolt = {
		find_route: async ({ id }: { id: string }) => {
			const to = Number(id.slice(1));
			const step = to >= at() ? 1 : -1;
			const route = [];
			for (let n = at(); n !== to + step; n += step)
				route.push({ system_id: `s${n}`, name: `S${n}` });
			return {
				structuredContent: {
					found: true,
					route,
					fuel_per_jump: 10,
					estimated_fuel: 10 * (route.length - 1),
					fuel_available: ship.fuel,
				},
			};
		},
		jump: async ({ id }: { id: string }) => {
			ship.fuel -= 10;
			if (ship.fuel < 0) throw new Error("out of fuel");
			location.system_id = id;
			location.poi_id = undefined;
		},
		travel: async ({ id }: { id: string }) => {
			if (ship.fuel <= 0)
				throw Object.assign(new Error("Insufficient fuel"), {
					code: "no_fuel",
				});
			location.poi_id = id;
		},
		dock: async () => {
			location.docked_at = `base${at()}`;
			calls.push(`dock ${at()}`);
		},
		undock: async () => {
			location.docked_at = undefined;
		},
		refuel: async () => {
			if (ship.fuel >= ship.max_fuel)
				throw Object.assign(new Error("full"), { code: "tank_full" });
			ship.fuel = ship.max_fuel;
			return {};
		},
		distress_signal: async () => {
			if (towTo === undefined) throw new Error("called a tow");
			calls.push(`tow to ${towTo}`);
			location.system_id = `s${towTo}`;
			location.poi_id = `st${towTo}`;
			location.docked_at = `base${towTo}`;
			return { delta: { details: { tow_arrives_seconds: -20 } } };
		},
	};
	const account = {
		ship,
		location,
		refresh: async () => {},
		commands: { spacemolt },
	} as unknown as Account;
	return { account, memory: new Memory(world), calls, location };
}

test("refuels on the way when the route is longer than a tank", async () => {
	const w = line([0, 2, 4, 7]);
	await goToSystem(w.account, w.memory, "s9");
	expect(w.location.system_id).toBe("s9");
	// Not at 4, which it would reach with nothing left to fly to the station.
	expect(w.calls).toEqual(["dock 2", "dock 4", "dock 7"]);
});

test("gives up at once with a full tank and no station in reach", async () => {
	const w = line([0, 6]);
	expect(goToSystem(w.account, w.memory, "s9")).rejects.toBeInstanceOf(
		UnreachableError,
	);
	expect(w.calls).toEqual([]);
});

test("works out ahead of time whether it can get there", () => {
	const tank = { fuel: 40, max: 40, perJump: 10 };
	const after = (stations: number[], to: string, fuel = 40) =>
		fuelAfter(line(stations).memory, "s0", to, { ...tank, fuel });
	expect(after([0], "s3")).toBe(10);
	expect(after([0], "s4")).toBe(0);
	expect(after([0, 6], "s9")).toBeUndefined();
	expect(after([0, 2, 4, 7], "s9")).toBe(20);
	expect(after([0], "s3", 10)).toBe(10);
	expect(after([], "s3", 10)).toBeUndefined();
	// Off the chart: only the server knows.
	expect(after([0], "elsewhere")).toBe(40);
	// ...until it gives a route there: s1 to x1, x2, x3 and elsewhere.
	const links: Links = new Map();
	addLinks(
		links,
		["s0", "s1", "x1", "x2", "x3", "elsewhere"].map((system_id) => ({
			system_id,
		})),
	);
	const over = (stations: number[]) =>
		fuelAfter(line(stations).memory, "s0", "elsewhere", tank, links);
	expect(over([0])).toBeUndefined();
	expect(over([0, 1])).toBe(0);
});

test("a station in lawless space is no sure fuel stop until it served one", async () => {
	const w = line([0, 2, 3, 6]);
	const tank = { fuel: 40, max: 40, perJump: 10 };
	const ok = () => fuelAfter(w.memory, "s0", "s6", tank) !== undefined;
	w.memory.recordEmpire("s3", "");
	expect(ok()).toBe(true);
	await goToSystem(w.account, w.memory, "s6");
	// 3 is nearer the goal, but may turn it away.
	expect(w.calls[0]).toBe("dock 2");
	w.memory.recordEmpire("s2", "");
	expect(ok()).toBe(false);
	w.memory.recordFuelPrice("base3", 2);
	expect(ok()).toBe(true);
});

test("short of fuel, fills up here first", async () => {
	const w = line([0, 4], 10);
	await goToSystem(w.account, w.memory, "s4");
	expect(w.calls).toEqual(["dock 0"]);
});

test("a tank that just covers the jumps is still enough without a stop", async () => {
	const w = line([4]);
	await goToSystem(w.account, w.memory, "s4");
	expect(w.location.system_id).toBe("s4");
	expect(w.calls).toEqual([]);
});

test("tops up first when it would arrive with an empty tank", async () => {
	const w = line([0, 2], 20);
	await goToPoi(w.account, w.memory, "st2");
	expect(w.location.poi_id).toBe("st2");
	expect(w.calls).toEqual(["dock 0"]);
});

test("too little fuel for the last flight: towed, refuels, goes on", async () => {
	const w = line([0, 3], 0, 3);
	await goToPoi(w.account, w.memory, "st0");
	expect(w.calls).toEqual(["tow to 3"]);
	expect(w.location.poi_id).toBe("st0");
	expect(w.location.system_id).toBe("s0");
});
