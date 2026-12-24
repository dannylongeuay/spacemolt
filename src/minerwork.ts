import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Kept } from "./memory.ts";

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
 * in range was checked and none does, or when `minerTrialMs` of mining earned
 * less than `minerMinIncome` whatever the belts promised. After `minerMissionsMs` it takes no new
 * missions, finishes the ones it flies for, and looks at the belts again.
 */
export class MinerWork {
	/** Until when it takes missions; undefined while mining. */
	private missionsUntil?: number;
	/** The current mining trial: since when, and credits earned. */
	private since?: number;
	private earned = 0;

	constructor(
		private readonly miner: Miner,
		private readonly missions: Missions,
		private readonly credits: () => number,
		/** Reads markets in range now and then: missions source goods there. */
		private readonly survey: () => Promise<void> = async () => {},
		private readonly now: () => number = Date.now,
		/** Carries the mode over a restart. */
		private readonly kept?: Kept<{ missionsUntil: number | null }>,
	) {
		const until = kept?.get()?.missionsUntil;
		if (typeof until === "number" && until > this.now()) {
			this.missionsUntil = Math.min(until, this.now() + config.minerMissionsMs);
			log.info(
				`still running missions for ${((this.missionsUntil - this.now()) / 3_600_000).toFixed(1)}h, as before the restart`,
			);
		}
		missions.takeJobs = () => this.now() < (this.missionsUntil ?? 0);
	}

	private setUntil(until: number | undefined): void {
		this.missionsUntil = until;
		this.kept?.set({ missionsUntil: until ?? null });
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
			this.setUntil(undefined);
			log.info("missions done for now; checking whether mining pays again");
		}
		if (this.missionsUntil === undefined) {
			const why = this.miner.hauling ? undefined : this.whyNotMine();
			if (!why) {
				await this.mine();
				return;
			}
			this.since = undefined;
			this.setUntil(this.now() + config.minerMissionsMs);
			log.info(
				`${why}; running missions for ${config.minerMissionsMs / 3_600_000}h`,
			);
		}
		await this.survey();
		await this.missions.step();
	}

	/** Why mining doesn't pay now, or undefined if it does (or may). */
	private whyNotMine(): string | undefined {
		if (this.miner.outlook() === "poor")
			return `no belt in range pays ${config.minerMinIncome}cr/h`;
		if (this.since === undefined) return undefined;
		const ms = this.now() - this.since;
		if (ms < config.minerTrialMs) return undefined;
		const rate = Math.round(this.earned / (ms / 3_600_000));
		this.since = undefined;
		return rate < config.minerMinIncome
			? `mining earned only ${rate}cr/h`
			: undefined;
	}

	/** One mining step; what it spent (upgrades, fuel) isn't held against it. */
	private async mine(): Promise<void> {
		if (this.since === undefined) {
			this.since = this.now();
			this.earned = 0;
		}
		const before = this.credits();
		try {
			await this.miner.step();
		} finally {
			this.earned += Math.max(0, this.credits() - before);
		}
	}
}
