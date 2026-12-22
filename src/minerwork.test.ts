import { expect, test } from "bun:test";
import { config } from "./config.ts";
import { MinerWork, type Outlook } from "./minerwork.ts";

function setup(outlook: Outlook) {
	const did: string[] = [];
	const clock = { now: 0 };
	const miner = {
		hauling: false,
		view: outlook,
		outlook: () => miner.view,
		step: async () => {
			did.push("mine");
		},
	};
	const missions = {
		flying: false,
		takeJobs: () => true,
		step: async () => {
			did.push(missions.takeJobs() ? "mission" : "wind down");
		},
	};
	const work = new MinerWork(miner, missions, undefined, () => clock.now);
	return { did, clock, miner, missions, work };
}

test("mines while it pays, and checks belts before giving up on it", async () => {
	for (const view of ["good", "unchecked"] as const) {
		const s = setup(view);
		await s.work.step();
		expect(s.did).toEqual(["mine"]);
	}
});

test("finishes a haul before turning to missions", async () => {
	const s = setup("poor");
	s.miner.hauling = true;
	await s.work.step();
	s.miner.hauling = false;
	await s.work.step();
	expect(s.did).toEqual(["mine", "mission"]);
});

test("runs missions for a while, winds them down, then mines again", async () => {
	const s = setup("poor");
	await s.work.step();
	expect(s.work.label()).toBe("fallback missions");
	s.miner.view = "good";
	await s.work.step();
	s.clock.now = config.minerMissionsMs;
	s.missions.flying = true;
	await s.work.step();
	s.missions.flying = false;
	await s.work.step();
	expect(s.did).toEqual(["mission", "mission", "wind down", "mine"]);
	expect(s.work.label()).toBe("miner");
});
