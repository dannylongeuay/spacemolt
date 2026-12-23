import { expect, test } from "bun:test";
import type { Account } from "@spacemolt/lib";
import { Memory, World } from "./memory.ts";
import { goToSystem, UnreachableError } from "./nav.ts";

/** Systems s0..s9 in a line, 10 fuel a jump, tank 40, stations as given. */
function line(stations: number[], fuel = 40) {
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
			throw new Error("called a tow");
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
	expect(w.calls).toEqual(["dock 4", "dock 7"]);
});

test("gives up at once with a full tank and no station in reach", async () => {
	const w = line([0, 6]);
	expect(goToSystem(w.account, w.memory, "s9")).rejects.toBeInstanceOf(
		UnreachableError,
	);
	expect(w.calls).toEqual([]);
});

test("short of fuel, fills up here first", async () => {
	const w = line([0, 4], 10);
	await goToSystem(w.account, w.memory, "s4");
	expect(w.calls).toEqual(["dock 0"]);
});
