import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Kept } from "./memory.ts";

interface Hunter {
	step(): Promise<void>;
	/** Fight a battle it got caught in. */
	defend(): Promise<void>;
	/** Abandon hunts and bounties without progress, to free their slots. */
	dropIdleHunts(): Promise<void>;
}

interface Missions {
	step(): Promise<void>;
	/** Flying for a mission as of its last step. */
	readonly flying: boolean;
	/** Whether to take new missions. */
	takeJobs: () => boolean;
}

/**
 * A hunter's work: it hunts, and every `huntTrialMs` looks at what that
 * earned. Below `huntMinIncome` it runs missions for `huntMissionsMs`, which
 * also pays for better weapons, then finishes the ones it flies for and
 * hunts again.
 */
export class HunterWork {
	/** Until when it takes missions; undefined while hunting. */
	private missionsUntil?: number;
	/** The current hunting trial: since when, and credits earned. */
	private since?: number;
	private earned = 0;

	constructor(
		private readonly hunter: Hunter,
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
			this.missionsUntil = Math.min(until, this.now() + config.huntMissionsMs);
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
		return this.onMissions ? "fallback missions" : "hunter";
	}

	defend(): Promise<void> {
		return this.hunter.defend();
	}

	async step(): Promise<void> {
		if (
			this.missionsUntil !== undefined &&
			this.now() >= this.missionsUntil &&
			!this.missions.flying
		) {
			this.setUntil(undefined);
			this.since = undefined;
			log.info("missions done for now; hunting again");
		}
		if (this.missionsUntil === undefined) {
			this.since ??= this.now();
			const ms = this.now() - this.since;
			if (ms < config.huntTrialMs) {
				await this.hunt();
				return;
			}
			const rate = Math.round(this.earned / (ms / 3_600_000));
			this.since = undefined;
			this.earned = 0;
			if (rate >= config.huntMinIncome) {
				await this.step();
				return;
			}
			this.setUntil(this.now() + config.huntMissionsMs);
			log.info(
				`hunting earned only ${rate}cr/h; running missions for ${config.huntMissionsMs / 3_600_000}h`,
			);
			await this.hunter.dropIdleHunts();
		}
		await this.survey();
		await this.missions.step();
	}

	/** One hunting step; what it spent (upgrades, repairs) isn't held against it. */
	private async hunt(): Promise<void> {
		const before = this.credits();
		try {
			await this.hunter.step();
		} finally {
			this.earned += Math.max(0, this.credits() - before);
		}
	}
}
