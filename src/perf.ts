/**
 * Measured mining speed, used to estimate earnings at a belt and what an
 * upgrade is worth.
 *
 * Units per hour for a trip: C / (C * secsPerUnit(P) + T), with C the cargo
 * capacity, P the mining power and T the time per trip spent off the belt
 * (travel, docking, selling; see Economy).
 *
 * Mining speed is measured per mining power. Yield is not proportional to
 * power (going 12 -> 22 mined ~5x faster per unit), so an unmeasured power is
 * estimated from the nearest measured one, scaled by power.
 */

/** Until measured: ~2 s/unit at power 22 (seen in the logs). */
const DEFAULT_SECS_PER_UNIT_TIMES_POWER = 44;
/** Mining runs shorter than this are too noisy to learn from. */
const MIN_UNITS = 20;
const SMOOTHING = 0.3;

export class Perf {
	/** Mining power -> seconds per unit (smoothed). */
	private readonly spu = new Map<number, number>();

	/** @param save persists an updated measurement (optional). */
	constructor(
		private readonly save?: (power: number, secsPerUnit: number) => void,
	) {}

	/** Restore measurements from a previous run. */
	load(spu: Map<number, number>): void {
		for (const [power, s] of spu) this.spu.set(power, s);
	}

	/** Call when a mining run ends. */
	mineEnd(units: number, secs: number, power: number): void {
		if (units < MIN_UNITS || power <= 0) return;
		const x = secs / units;
		const prev = this.spu.get(power);
		const next = prev === undefined ? x : prev + SMOOTHING * (x - prev);
		this.spu.set(power, next);
		this.save?.(power, next);
	}

	secsPerUnit(power: number): number {
		const p = Math.max(power, 1);
		const known = this.spu.get(p);
		if (known !== undefined) return known;
		// Nearest measured power, scaled; else the default.
		let near: [number, number] | undefined;
		for (const [kp, s] of this.spu)
			if (!near || Math.abs(kp - p) < Math.abs(near[0] - p)) near = [kp, s];
		return near
			? (near[1] * near[0]) / p
			: DEFAULT_SECS_PER_UNIT_TIMES_POWER / p;
	}

	/** Units mined and delivered per hour, given the off-belt time per trip. */
	unitsPerHour(cargo: number, power: number, overheadSecs: number): number {
		if (cargo <= 0 || power <= 0) return 0;
		return (3600 * cargo) / (cargo * this.secsPerUnit(power) + overheadSecs);
	}
}
