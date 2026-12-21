import { config } from "./config.ts";
import { log } from "./log.ts";

/**
 * How far afield a player looks for work. While it finds nothing to do, its
 * reach grows one level every `reachStepMs` (up to `max`); each level adds
 * `roamJumps` to its range and the bots relax their rules as it rises (see
 * README). Steady work brings it back one level every `reachDecayMs`, so a
 * player settles at the reach where it finds work.
 */
export class Reach {
	level = 0;
	private idleSince?: number;
	private busySince?: number;

	constructor(
		private readonly what: string,
		private readonly max = config.reachMaxLevel,
	) {}

	/** Extra jumps of range at this level. */
	get jumps(): number {
		return this.level * config.roamJumps;
	}

	/** Nothing to do this time round. */
	idle(): void {
		const now = Date.now();
		this.busySince = undefined;
		this.idleSince ??= now;
		if (this.level < this.max && now - this.idleSince >= config.reachStepMs) {
			this.level++;
			this.idleSince = now;
			log.info(
				`no ${this.what} for a while: reach ${this.level}/${this.max} (+${this.jumps} jumps)`,
			);
		}
	}

	/** Raise the level to at least `level` now (e.g. after a dry tour). */
	atLeast(level: number): void {
		if (this.level >= level) return;
		this.level = Math.min(level, this.max);
		this.idleSince = Date.now();
		log.info(
			`no ${this.what} for a while: reach ${this.level}/${this.max} (+${this.jumps} jumps)`,
		);
	}

	/** Found work. */
	busy(): void {
		const now = Date.now();
		this.idleSince = undefined;
		this.busySince ??= now;
		if (this.level > 0 && now - this.busySince >= config.reachDecayMs) {
			this.level--;
			this.busySince = now;
			log.info(
				`steady ${this.what}: reach back to ${this.level}/${this.max} (+${this.jumps} jumps)`,
			);
		}
	}
}
