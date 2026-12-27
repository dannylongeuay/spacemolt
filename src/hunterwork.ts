import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Kept } from "./memory.ts";

interface Hunter {
	step(): Promise<void>;
	/** Look for pirates, taking no jobs and leaving wildlife alone. */
	scout(): Promise<void>;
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

interface Runs {
	/** The trade run under way. */
	readonly plan?: unknown;
	/** Have a run, finding one if needed? */
	ready(): Promise<boolean>;
	step(): Promise<unknown>;
}

/**
 * Missions that trade while there are none to run. A run under way counts as
 * flying and comes first: its goods are aboard.
 */
export class TradingMissions implements Missions {
	constructor(
		private readonly missions: Missions & {
			fallback?: (tradeOnly?: boolean) => Promise<boolean>;
		},
		private readonly trader: Runs,
	) {
		missions.fallback = () => trader.ready();
	}

	get flying(): boolean {
		return !!this.trader.plan || this.missions.flying;
	}

	get takeJobs(): () => boolean {
		return this.missions.takeJobs;
	}

	set takeJobs(take: () => boolean) {
		this.missions.takeJobs = take;
	}

	async step(): Promise<void> {
		if (this.trader.plan) await this.trader.step();
		else await this.missions.step();
	}
}

/**
 * A hunter's work: it hunts, and every `huntTrialMs` looks at what that
 * earned. Below `huntMinIncome` it runs missions for `huntMissionsMs`, which
 * also pays for better weapons, then finishes the ones it flies for and
 * hunts again. With no pirates to hunt it stays on missions, looking again
 * every `huntProspectMs`, and every `huntScoutEveryMs` goes out to find some
 * for `huntScoutMs`.
 */
export class HunterWork {
	/** Until when it takes missions; undefined while hunting. */
	private missionsUntil?: number;
	/** The hull it stopped hunting in. */
	private missionsShip?: string;
	/** The current hunting trial: since when, and credits earned. */
	private since?: number;
	private earned = 0;
	/** The hull that trial is of. */
	private trialShip?: string;
	/** Out looking for pirates until then, and when it last set out. */
	private scoutUntil?: number;
	private scoutedAt: number;

	constructor(
		private readonly hunter: Hunter,
		private readonly missions: Missions,
		private readonly credits: () => number,
		/** Reads markets in range now and then: missions source goods there. */
		private readonly survey: () => Promise<void> = async () => {},
		private readonly now: () => number = Date.now,
		/** Carries the mode over a restart. */
		private readonly kept?: Kept<{
			missionsUntil: number | null;
			ship?: string;
			scoutedAt?: number;
		}>,
		/** The hull it flies: a new one gets a hunting trial of its own. */
		private readonly ship: () => string | undefined = () => undefined,
		/** Were pirates met within its reach lately? */
		private readonly prospects: () => boolean = () => true,
	) {
		const old = kept?.get();
		// Kept from before it scouted: that is overdue.
		this.scoutedAt = old ? (old.scoutedAt ?? 0) : this.now();
		const until = old?.missionsUntil;
		if (typeof until === "number" && until > this.now()) {
			// Kept from before hulls were noted: any hull counts as a new one.
			this.missionsShip = old?.ship ?? "an earlier hull";
			this.missionsUntil = Math.min(until, this.now() + config.huntMissionsMs);
			log.info(
				`still running missions for ${((this.missionsUntil - this.now()) / 3_600_000).toFixed(1)}h, as before the restart`,
			);
		}
		missions.takeJobs = () =>
			this.scoutUntil === undefined && this.now() < (this.missionsUntil ?? 0);
	}

	private setUntil(until: number | undefined): void {
		this.missionsUntil = until;
		this.missionsShip = until === undefined ? undefined : this.ship();
		this.kept?.set({
			missionsUntil: until ?? null,
			ship: this.missionsShip,
			scoutedAt: this.scoutedAt,
		});
	}

	/** One step of scouting, if it is under way or due. */
	private async scout(): Promise<boolean> {
		if (this.missionsUntil === undefined) return false;
		const now = this.now();
		if (this.scoutUntil === undefined) {
			if (now - this.scoutedAt < config.huntScoutEveryMs) return false;
			if (this.missions.flying) return false;
			this.scoutedAt = now;
			this.scoutUntil = now + config.huntScoutMs;
			this.setUntil(this.scoutUntil);
			log.info(
				`scouting for pirates, for up to ${config.huntScoutMs / 60_000} min`,
			);
		} else if (now >= this.scoutUntil) {
			log.info("scouting found no pirates; back to missions");
			this.scoutUntil = undefined;
			this.setUntil(now + config.huntProspectMs);
			return false;
		}
		await this.hunter.scout();
		return true;
	}

	/** Flying another hull than `was`, as far as both are known. */
	private newHull(was: string | undefined): boolean {
		const now = this.ship();
		return !!was && !!now && was !== now;
	}

	get onMissions(): boolean {
		return this.missionsUntil !== undefined && this.scoutUntil === undefined;
	}

	label(): string {
		if (this.scoutUntil !== undefined) return "scouting";
		return this.onMissions ? "fallback missions" : "hunter";
	}

	defend(): Promise<void> {
		return this.hunter.defend();
	}

	async step(): Promise<void> {
		if (!this.prospects()) {
			if (await this.scout()) return;
			if (this.missionsUntil === undefined) {
				log.info(
					"no pirates met within reach lately; running missions until some are",
				);
				this.since = undefined;
				this.earned = 0;
				this.setUntil(this.now() + config.huntProspectMs);
				await this.hunter.dropIdleHunts();
			} else if (this.now() >= this.missionsUntil)
				this.setUntil(this.now() + config.huntProspectMs);
		} else if (this.scoutUntil !== undefined) {
			log.info("met pirates while scouting; hunting again");
			this.scoutUntil = undefined;
			this.since = undefined;
			this.setUntil(undefined);
		} else if (
			this.missionsUntil !== undefined &&
			(this.now() >= this.missionsUntil || this.newHull(this.missionsShip)) &&
			!this.missions.flying
		) {
			log.info(
				this.now() >= this.missionsUntil
					? "missions done for now; hunting again"
					: `hunting hasn't been tried in the ${this.ship()} yet; hunting again`,
			);
			this.setUntil(undefined);
			this.since = undefined;
		}
		if (this.missionsUntil === undefined) {
			// What the old hull earned says nothing about the new one.
			if (this.since !== undefined && this.newHull(this.trialShip)) {
				log.info(`now in the ${this.ship()}: starting the hunting trial over`);
				this.since = undefined;
				this.earned = 0;
			}
			if (this.since === undefined) this.trialShip = this.ship();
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
