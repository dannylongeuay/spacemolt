import { type Account, SpacemoltError } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log, sleep } from "./log.ts";
import { bootstrapGoal, type Profile } from "./players.ts";
import { logSample, noteError, type StatsSample, statsFor } from "./stats.ts";

/** Anything that plays one decision at a time. */
export interface Stepper {
	step(): Promise<void>;
	/** What the next step is spent on, for stats (default: the phase). */
	label?(): string;
	/** Fight a battle it got caught in (a hunter; others flee). */
	defend?(): Promise<void>;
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
		/** Stores an hourly stats sample (see src/stats.ts). */
		private readonly record: (s: StatsSample) => void = () => {},
		/** Mirrors the server's action log into the store (see src/ledger.ts). */
		private readonly ledger?: { sync(): Promise<unknown> },
	) {
		// On (re)start, the same threshold as going back to bootstrapping:
		// a restart alone must not send a player back to mining.
		this.phase =
			this.bootstrap === this.role ||
			this.credits >= this.goal * config.rebootstrapBelow
				? "role"
				: "bootstrap";
	}

	private get credits(): number {
		return this.account.credits ?? 0;
	}

	private get goal(): number {
		return bootstrapGoal(this.profile);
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

	/** Deal with a battle the current step ran into. */
	private async inBattle(): Promise<void> {
		try {
			if (this.role.defend) {
				await this.role.defend();
				return;
			}
			log.warn("caught in a battle: fleeing");
			await this.account.commands.spacemolt_battle.stance({ id: "flee" });
		} catch (err) {
			log.info(`battle: ${errMsg(err)}`);
		}
		await sleep(config.errorBackoffMs, this.signal);
		await this.account.refresh().catch(() => {});
	}

	/** The server hasn't placed the ship yet: wait a moment and re-read. */
	private async awaitPlacement(): Promise<void> {
		log.info(`no current system yet; waiting ${config.noSystemWaitMs / 1000}s`);
		await sleep(config.noSystemWaitMs, this.signal);
		await this.account.refresh().catch(() => {});
	}

	async run(): Promise<void> {
		log.info(
			`started: ${this.profile.role}, credits ${this.credits}${this.phase === "bootstrap" ? `, bootstrapping until ${this.goal}cr` : ""}`,
		);
		const name = this.account.player?.username ?? "unknown";
		const stats = statsFor(name, this.credits);
		let sampledAt = Date.now();
		let ledgerAt = 0;
		while (!this.signal.aborted) {
			if (this.ledger && Date.now() - ledgerAt >= config.ledgerEveryMs) {
				ledgerAt = Date.now();
				await this.ledger.sync();
			}
			// Not placed yet (just after login): a step now would only fail, and
			// count against whatever it tried to do.
			if (!this.account.location?.system_id) {
				await this.awaitPlacement();
				continue;
			}
			const started = Date.now();
			const creditsBefore = this.credits;
			this.updatePhase();
			const bot = this.phase === "bootstrap" ? this.bootstrap : this.role;
			const label =
				bot.label?.() ??
				(this.phase === "bootstrap" ? "bootstrap" : this.profile.role);
			try {
				await bot.step();
			} catch (err) {
				// E.g. after a restart mid-travel: wait for arrival instead of
				// retrying every errorBackoffMs.
				const transit =
					err instanceof Error
						? /mid-travel[^~]*~(\d+)\s*s/i.exec(err.message)
						: null;
				const code = err instanceof SpacemoltError ? ` [${err.code}]` : "";
				// Caught in a battle (e.g. restarted mid-fight, or attacked):
				// a hunter fights it out, anyone else flees.
				if (err instanceof Error && /in_battle/i.test(err.message)) {
					await this.inBattle();
					continue;
				}
				// Just after login (or a restart) the server may not have placed
				// the ship yet: wait and re-read rather than log an error.
				if (
					(err instanceof SpacemoltError && err.code === "no_current_system") ||
					(err instanceof Error && /no_current_system/i.test(err.message))
				) {
					await this.awaitPlacement();
					continue;
				}
				if (transit) {
					const secs = Number(transit[1]) + 5;
					log.info(`ship is in transit${code}; waiting ${secs}s for arrival`);
					await sleep(secs * 1000, this.signal);
					continue;
				}
				log.error(`${errMsg(err)}${code}`);
				noteError();
				await sleep(config.errorBackoffMs, this.signal);
				// The cached state may be stale (e.g. a tow moved the ship
				// without a push): re-read it so the next step isn't the same mistake.
				await this.account.refresh().catch(() => {});
			} finally {
				stats.addTime(
					label,
					Date.now() - started,
					this.credits - creditsBefore,
				);
				if (Date.now() - sampledAt >= config.statsEveryMs) {
					sampledAt = Date.now();
					const sample = stats.sample(this.credits);
					logSample(sample);
					this.record(sample);
				}
			}
		}
		log.info("stopped");
	}
}
