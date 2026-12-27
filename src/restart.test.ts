import { expect, test } from "bun:test";
import { config } from "./config.ts";
import { HunterWork } from "./hunterwork.ts";
import { Memory, World } from "./memory.ts";
import { MinerWork } from "./minerwork.ts";
import { Reach } from "./reach.ts";
import type { PlayerPersistence } from "./store.ts";

/** A player's memory whose state goes to `db`, as a restart would load it. */
function boot(db: Map<string, object>): Memory {
	const memory = new Memory(new World());
	memory.loadState(new Map(db));
	memory.attach({
		saveState: async (key: string, value: object) => {
			// As jsonb would return it.
			db.set(key, JSON.parse(JSON.stringify(value)));
		},
	} as unknown as PlayerPersistence);
	return memory;
}

const missions = (did: string[]) => ({
	flying: false,
	takeJobs: () => true,
	step: async () => {
		did.push("mission");
	},
});

test("reach survives a restart, up to the maximum", async () => {
	const db = new Map<string, object>();
	const a = boot(db);
	new Reach("work", 5, a.kept("reach.x")).atLeast(4);
	await a.flush();
	expect(new Reach("work", 5, boot(db).kept("reach.x")).level).toBe(4);
	expect(new Reach("work", 2, boot(db).kept("reach.x")).level).toBe(2);
	expect(new Reach("work", 5, boot(db).kept("reach.y")).level).toBe(0);
});

test("a station that refused docking stays off limits over a restart, for a while", async () => {
	const db = new Map<string, object>();
	const a = boot(db);
	a.markNoDock("hub");
	a.markNoDock("den");
	expect(a.canDock("hub")).toBe(false);
	await a.flush();
	const b = boot(db);
	expect([b.canDock("hub"), b.canDock("den"), b.canDock("other")]).toEqual([
		false,
		false,
		true,
	]);
	db.set("nodock", { hub: Date.now() - config.noDockMs - 1 });
	expect(boot(db).canDock("hub")).toBe(true);
});

test("mission charges and what goods cost survive a restart", async () => {
	const db = new Map<string, object>();
	const a = boot(db);
	a.recordCharge("toll_job", 500);
	a.recordCost("gadget", 1000);
	await a.flush();
	const b = boot(db);
	expect(b.world.charge("toll_job")).toBe(500);
	expect(b.costFloor("gadget")).toBe(1000 * config.costFloorShare);
	db.set("costs", {
		gadget: { each: 1000, at: Date.now() - config.costFloorMs - 1 },
	});
	expect(boot(db).costFloor("gadget")).toBe(0);
});

test("a bad stored level is ignored", () => {
	const db = new Map<string, object>([["reach.x", { level: "4" }]]);
	expect(new Reach("work", 5, boot(db).kept("reach.x")).level).toBe(0);
});

test("missions kept from before hulls were noted, or in another one, end", async () => {
	const until = Date.now() + config.huntMissionsMs / 2;
	for (const [ship, label] of [
		[undefined, "hunter"],
		["skiff", "hunter"],
		["halberd", "fallback missions"],
	]) {
		const db = new Map<string, object>([
			["mode", { missionsUntil: until, ship }],
		]);
		const step = async () => {};
		const work = new HunterWork(
			{ step, scout: step, defend: step, dropIdleHunts: step },
			missions([]),
			() => 0,
			undefined,
			Date.now,
			boot(db).kept("mode"),
			() => "halberd",
		);
		await work.step();
		expect(work.label()).toBe(label as string);
	}
});

for (const kind of ["hunter", "miner"] as const)
	test(`a ${kind} on missions stays on them after a restart, until they end`, async () => {
		const db = new Map<string, object>();
		const clock = { now: 1_000 };
		const did: string[] = [];
		const start = (memory: Memory) => {
			const now = () => clock.now;
			const kept = memory.kept<{ missionsUntil: number | null }>("mode");
			const step = async () => {
				did.push("role");
			};
			return kind === "hunter"
				? new HunterWork(
						{ step, scout: step, defend: step, dropIdleHunts: async () => {} },
						missions(did),
						() => 0,
						undefined,
						now,
						kept,
					)
				: new MinerWork(
						{ step, hauling: false, outlook: () => "good" },
						missions(did),
						() => 0,
						undefined,
						now,
						kept,
					);
		};
		const first = boot(db);
		const work = start(first);
		await work.step();
		clock.now += Math.max(config.huntTrialMs, config.minerTrialMs);
		await work.step();
		await first.flush();
		expect(did).toEqual(["role", "mission"]);

		const second = boot(db);
		const again = start(second);
		expect(again.label()).toBe("fallback missions");
		await again.step();
		expect(did).toEqual(["role", "mission", "mission"]);

		// Time's up: back to its own work, and a restart then starts there.
		clock.now += Math.max(config.huntMissionsMs, config.minerMissionsMs);
		await again.step();
		await second.flush();
		expect(did.at(-1)).toBe("role");
		expect(start(boot(db)).label()).toBe(kind);
	});
