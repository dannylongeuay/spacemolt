/**
 * Measured mining performance, used to judge what an upgrade is worth.
 *
 * Throughput model, units per second: C / (C * secsPerUnit(P) + T), with C the
 * cargo capacity, P the mining power, and T the time per trip spent off the
 * belt (travel, docking, selling). Mining time per unit is assumed to scale
 * as 1/P.
 */

/** Until measured: ~165 units in ~30 min at power 12 (seen in the logs). */
const DEFAULT_SECS_PER_UNIT_TIMES_POWER = 130;
/** Until measured: ~5.5 min from a full hold back to the belt. */
const DEFAULT_OVERHEAD_SECS = 330;
/** Gaps longer than this between mining runs (exploring, idling) aren't trips. */
const MAX_OVERHEAD_SECS = 30 * 60;
/** Mining runs shorter than this are too noisy to learn from. */
const MIN_UNITS = 20;
const SMOOTHING = 0.3;

export class Perf {
	/** Seconds per unit, times the mining power it was measured at. */
	private spuTimesPower?: number;
	private overhead?: number;
	private lastMineEnd?: number;

	/** Call when a mining run starts. */
	mineStart(): void {
		if (this.lastMineEnd !== undefined) {
			const gap = (Date.now() - this.lastMineEnd) / 1000;
			if (gap <= MAX_OVERHEAD_SECS) this.overhead = ema(this.overhead, gap);
		}
		this.lastMineEnd = undefined;
	}

	/** Call when a mining run ends. */
	mineEnd(units: number, secs: number, power: number): void {
		this.lastMineEnd = Date.now();
		if (units < MIN_UNITS || power <= 0) return;
		this.spuTimesPower = ema(this.spuTimesPower, (secs / units) * power);
	}

	secsPerUnit(power: number): number {
		return (
			(this.spuTimesPower ?? DEFAULT_SECS_PER_UNIT_TIMES_POWER) /
			Math.max(power, 1)
		);
	}

	overheadSecs(): number {
		return this.overhead ?? DEFAULT_OVERHEAD_SECS;
	}

	/** Units mined and delivered per hour with this cargo capacity and power. */
	unitsPerHour(cargo: number, power: number): number {
		if (cargo <= 0 || power <= 0) return 0;
		return (
			(3600 * cargo) / (cargo * this.secsPerUnit(power) + this.overheadSecs())
		);
	}
}

function ema(prev: number | undefined, x: number): number {
	return prev === undefined ? x : prev + SMOOTHING * (x - prev);
}
