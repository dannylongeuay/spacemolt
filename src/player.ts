import { type Account, SpacemoltError } from "@spacemolt/lib";
import { config } from "./config.ts";
import { log, sleep } from "./log.ts";
import type { Profile } from "./players.ts";

/** Anything that plays one decision at a time. */
export interface Stepper {
	step(): Promise<void>;
}

type Phase = "bootstrap" | "role";

/**
 * Plays one account. A player whose role is not mining first bootstraps: it
 * mines (and takes mining contracts) until it holds `bootstrapCredits`, then
 * turns to its role. If its credits later fall below `rebootstrapBelow` of
 * that, it bootstraps again.
 */
export class Player {
	private phase: Phase;

	constructor(
		private readonly account: Account,
		private readonly profile: Profile,
		/** Grows funds: the mining bot. */
		private readonly bootstrap: Stepper,
		/** The player's calling (the same bot for miners). */
		private readonly role: Stepper,
		private readonly signal: AbortSignal,
	) {
		this.phase =
			this.bootstrap === this.role || this.credits >= this.goal
				? "role"
				: "bootstrap";
	}

	private get credits(): number {
		return this.account.credits ?? 0;
	}

	private get goal(): number {
		return this.profile.bootstrapCredits ?? config.bootstrapCredits;
	}

	/** Switch phase when credits cross the goal (with hysteresis). */
	private updatePhase(): void {
		if (this.bootstrap === this.role) return;
		if (this.phase === "bootstrap" && this.credits >= this.goal) {
			this.phase = "role";
			log.info(
				`bootstrap done (${this.credits}cr >= ${this.goal}cr): now ${this.profile.role}`,
			);
		} else if (
			this.phase === "role" &&
			this.credits < this.goal * config.rebootstrapBelow
		) {
			this.phase = "bootstrap";
			log.info(
				`credits low (${this.credits}cr): bootstrapping again until ${this.goal}cr`,
			);
		}
	}

	async run(): Promise<void> {
		log.info(
			`started: ${this.profile.role}, credits ${this.credits}${this.phase === "bootstrap" ? `, bootstrapping until ${this.goal}cr` : ""}`,
		);
		while (!this.signal.aborted) {
			try {
				this.updatePhase();
				await (this.phase === "bootstrap" ? this.bootstrap : this.role).step();
			} catch (err) {
				// E.g. after a restart mid-travel: wait for arrival instead of
				// retrying every errorBackoffMs.
				const transit =
					err instanceof Error
						? /mid-travel[^~]*~(\d+)\s*s/i.exec(err.message)
						: null;
				const code = err instanceof SpacemoltError ? ` [${err.code}]` : "";
				if (transit) {
					const secs = Number(transit[1]) + 5;
					log.info(`ship is in transit${code}; waiting ${secs}s for arrival`);
					await sleep(secs * 1000, this.signal);
					continue;
				}
				log.error(`${err instanceof Error ? err.message : err}${code}`);
				await sleep(config.errorBackoffMs, this.signal);
				// The cached state may be stale (e.g. a tow moved the ship
				// without a push): re-read it so the next step isn't the same mistake.
				await this.account.refresh().catch(() => {});
			}
		}
		log.info("stopped");
	}
}
