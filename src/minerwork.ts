import { config } from "./config.ts";
import { log } from "./log.ts";

/** What mining would pay now: see `MinerBot.outlook`. */
export type Outlook = "good" | "poor" | "unchecked";

interface Miner {
	step(): Promise<void>;
	outlook(): Outlook;
	/** Hauling stored ore to a buyer: finish that first. */
	readonly hauling: boolean;
}

interface Missions {
	step(): Promise<void>;
	/** Flying for a mission as of its last step. */
	readonly flying: boolean;
	/** Whether to take new missions. */
	takeJobs: () => boolean;
}

/**
 * A miner's work: it mines while that pays, and runs missions when every belt
 * in range was checked and none does. After `minerMissionsMs` it takes no new
 * missions, finishes the ones it flies for, and looks at the belts again.
 */
export class MinerWork {
	/** Until when it takes missions; undefined while mining. */
	private missionsUntil?: number;

	constructor(
		private readonly miner: Miner,
		private readonly missions: Missions,
		/** Reads markets in range now and then: missions source goods there. */
		private readonly survey: () => Promise<void> = async () => {},
		private readonly now: () => number = Date.now,
	) {
		missions.takeJobs = () => this.now() < (this.missionsUntil ?? 0);
	}

	get onMissions(): boolean {
		return this.missionsUntil !== undefined;
	}

	label(): string {
		return this.onMissions ? "fallback missions" : "miner";
	}

	async step(): Promise<void> {
		if (
			this.missionsUntil !== undefined &&
			this.now() >= this.missionsUntil &&
			!this.missions.flying
		) {
			this.missionsUntil = undefined;
			log.info("missions done for now; checking whether mining pays again");
		}
		if (
			this.missionsUntil === undefined &&
			!this.miner.hauling &&
			this.miner.outlook() === "poor"
		) {
			this.missionsUntil = this.now() + config.minerMissionsMs;
			log.info(
				`no belt in range pays ${config.minerMinIncome}cr/h; running missions for ${config.minerMissionsMs / 3_600_000}h`,
			);
		}
		if (this.missionsUntil === undefined) {
			await this.miner.step();
			return;
		}
		await this.survey();
		await this.missions.step();
	}
}
