import { expect, test } from "bun:test";
import { config } from "./config.ts";
import { HunterWork, TradingMissions } from "./hunterwork.ts";

function setup(pay: number) {
	const did: string[] = [];
	const clock = { now: 0 };
	const purse = { credits: 5000 };
	const hunter = {
		step: async () => {
			did.push("hunt");
			purse.credits += pay;
		},
		scout: async () => {
			did.push("scout");
		},
		defend: async () => {
			did.push("defend");
		},
		dropIdleHunts: async () => {
			did.push("drop");
		},
	};
	const missions = {
		flying: false,
		takeJobs: () => true,
		step: async () => {
			did.push(missions.takeJobs() ? "mission" : "wind down");
		},
	};
	const work = new HunterWork(
		hunter,
		missions,
		() => purse.credits,
		undefined,
		() => clock.now,
	);
	return { did, clock, missions, work };
}

test("keeps hunting while it pays", async () => {
	const s = setup(config.huntMinIncome * 2);
	await s.work.step();
	s.clock.now = config.huntTrialMs;
	await s.work.step();
	expect(s.did).toEqual(["hunt", "hunt"]);
	expect(s.work.label()).toBe("hunter");
});

test("runs missions when hunting earns nothing, then hunts again", async () => {
	const s = setup(-10);
	await s.work.step();
	s.clock.now = config.huntTrialMs;
	await s.work.step();
	expect(s.work.label()).toBe("fallback missions");
	s.clock.now += config.huntMissionsMs;
	s.missions.flying = true;
	await s.work.step();
	s.missions.flying = false;
	await s.work.step();
	expect(s.did).toEqual(["hunt", "drop", "mission", "wind down", "hunt"]);
});

test("a new hull gets a full hunting trial of its own", async () => {
	const s = setup(-10);
	const flown = { ship: "skiff" };
	const work = new HunterWork(
		{
			step: async () => {
				s.did.push("hunt");
			},
			scout: async () => {
				s.did.push("scout");
			},
			defend: async () => {},
			dropIdleHunts: async () => {},
		},
		s.missions,
		() => 0,
		undefined,
		() => s.clock.now,
		undefined,
		() => flown.ship,
	);
	await work.step();
	s.clock.now = config.huntTrialMs - 1;
	flown.ship = "halberd";
	await work.step();
	s.clock.now += config.huntTrialMs - 1;
	await work.step();
	expect(s.did).toEqual(["hunt", "hunt", "hunt"]);
	s.clock.now += 1;
	await work.step();
	expect(work.onMissions).toBe(true);
	flown.ship = "glaive";
	await work.step();
	expect(work.onMissions).toBe(false);
});

test("fights when caught in a battle on a mission", async () => {
	const s = setup(0);
	await s.work.defend();
	expect(s.did).toEqual(["defend"]);
});

test("with no pirates in reach it runs missions, and hunts once some are met", async () => {
	const did: string[] = [];
	const clock = { now: 0 };
	let pirates = false;
	const work = new HunterWork(
		{
			step: async () => {
				did.push("hunt");
			},
			scout: async () => {
				did.push("scout");
			},
			defend: async () => {},
			dropIdleHunts: async () => {
				did.push("drop");
			},
		},
		{
			flying: false,
			takeJobs: () => true,
			step: async () => {
				did.push("mission");
			},
		},
		() => 0,
		undefined,
		() => clock.now,
		undefined,
		undefined,
		() => pirates,
	);
	await work.step();
	clock.now += config.huntProspectMs;
	await work.step();
	expect(did).toEqual(["drop", "mission", "mission"]);
	expect(work.onMissions).toBe(true);
	pirates = true;
	clock.now += config.huntProspectMs;
	await work.step();
	expect(did.at(-1)).toBe("hunt");
});

test("on missions it trades when there are none, and ends a run before hunting", async () => {
	const did: string[] = [];
	const clock = { now: 0 };
	let pirates = false;
	const missions = {
		flying: false,
		takeJobs: () => true,
		fallback: undefined as (() => Promise<boolean>) | undefined,
		step: async () => {
			did.push("mission");
			await missions.fallback?.();
		},
	};
	const trader = {
		plan: undefined as string | undefined,
		ready: async () => {
			trader.plan = "run";
			return true;
		},
		step: async () => {
			did.push("trade");
			if (did.length > 2) trader.plan = undefined;
		},
	};
	const work = new HunterWork(
		{
			step: async () => {
				did.push("hunt");
			},
			scout: async () => {
				did.push("scout");
			},
			defend: async () => {},
			dropIdleHunts: async () => {},
		},
		new TradingMissions(missions, trader),
		() => 0,
		undefined,
		() => clock.now,
		undefined,
		undefined,
		() => pirates,
	);
	await work.step();
	// Missions are over, but the goods are aboard.
	pirates = true;
	clock.now = config.huntMissionsMs;
	await work.step();
	expect(missions.takeJobs()).toBe(false);
	await work.step();
	await work.step();
	expect(did).toEqual(["mission", "trade", "trade", "hunt"]);
});

test("with no pirates met it scouts now and then, and hunts if it finds some", async () => {
	const s = setup(0);
	let pirates = false;
	const work = new HunterWork(
		{
			step: async () => {
				s.did.push("hunt");
			},
			scout: async () => {
				s.did.push("scout");
			},
			defend: async () => {},
			dropIdleHunts: async () => {},
		},
		s.missions,
		() => 0,
		undefined,
		() => s.clock.now,
		undefined,
		undefined,
		() => pirates,
	);
	await work.step();
	s.clock.now = config.huntScoutEveryMs;
	s.missions.flying = true;
	await work.step();
	s.missions.flying = false;
	await work.step();
	expect(s.did).toEqual(["mission", "mission", "scout"]);
	expect(work.label()).toBe("scouting");
	expect(work.onMissions).toBe(false);
	// Nothing found in time: back to missions until the next one is due.
	s.clock.now += config.huntScoutMs;
	await work.step();
	expect(s.did.at(-1)).toBe("mission");
	s.clock.now += config.huntScoutEveryMs;
	await work.step();
	expect(s.did.at(-1)).toBe("scout");
	pirates = true;
	await work.step();
	expect(s.did.at(-1)).toBe("hunt");
	expect(work.label()).toBe("hunter");
});
