import { currentPlayer, log, sleep } from "./log.ts";

/** One player's hour (or so): what it earned and where its time went. */
export interface StatsSample {
	sampledAt: number;
	periodMs: number;
	credits: number;
	/** Credits gained (or lost) over the period. */
	creditsDelta: number;
	/** Time waited out with nothing to do (see `idle`). */
	idleMs: number;
	errors: number;
	/** Time per activity ("miner", "missions", "fallback mining", ...), idle included. */
	activity: Record<string, number>;
	/** Credits gained (or lost) during each activity's steps. */
	activityCredits: Record<string, number>;
}

/**
 * Running tallies for one player between samples. `Player` adds each step's
 * time under the activity it was spent on; `idle` and `noteError` add to the
 * player whose bot is running (see `withPlayer`).
 */
export class Stats {
	private since = Date.now();
	private idleMs = 0;
	private errors = 0;
	private readonly activity = new Map<string, number>();
	private readonly activityCredits = new Map<string, number>();

	constructor(private credits: number) {}

	/** A step of `label` took `ms` and changed credits by `credits`. */
	addTime(label: string, ms: number, credits = 0): void {
		this.activity.set(label, (this.activity.get(label) ?? 0) + ms);
		this.activityCredits.set(
			label,
			(this.activityCredits.get(label) ?? 0) + credits,
		);
	}

	addIdle(ms: number): void {
		this.idleMs += ms;
	}

	addError(): void {
		this.errors++;
	}

	/** Close the period at `credits` and start the next. */
	sample(credits: number): StatsSample {
		const now = Date.now();
		const s: StatsSample = {
			sampledAt: now,
			periodMs: now - this.since,
			credits,
			creditsDelta: credits - this.credits,
			idleMs: this.idleMs,
			errors: this.errors,
			activity: Object.fromEntries(this.activity),
			activityCredits: Object.fromEntries(this.activityCredits),
		};
		this.since = now;
		this.credits = credits;
		this.idleMs = 0;
		this.errors = 0;
		this.activity.clear();
		this.activityCredits.clear();
		return s;
	}
}

const byPlayer = new Map<string, Stats>();

/** The tallies of a player (created at its starting credits). */
export function statsFor(player: string, credits = 0): Stats {
	let s = byPlayer.get(player);
	if (!s) {
		s = new Stats(credits);
		byPlayer.set(player, s);
	}
	return s;
}

const running = () => {
	const p = currentPlayer();
	return p ? byPlayer.get(p) : undefined;
};

/** Wait with nothing to do: like `sleep`, and counted as idle time. */
export async function idle(ms: number, signal?: AbortSignal): Promise<void> {
	const started = Date.now();
	await sleep(ms, signal);
	running()?.addIdle(Date.now() - started);
}

/** Count an unexpected error against the running player. */
export function noteError(): void {
	running()?.addError();
}

const pct = (part: number, whole: number) =>
	`${Math.round((100 * part) / Math.max(whole, 1))}%`;

/** One log line for a sample. */
export function describeSample(s: StatsSample): string {
	const hours = s.periodMs / 3_600_000;
	const rate = hours > 0 ? Math.round(s.creditsDelta / hours) : 0;
	const time = Object.entries(s.activity)
		.sort((a, b) => b[1] - a[1])
		.map(([what, ms]) => {
			const cr = s.activityCredits[what] ?? 0;
			return `${what} ${pct(ms, s.periodMs)} (${cr >= 0 ? "+" : ""}${cr}cr)`;
		})
		.join(", ");
	return `stats: ${s.credits}cr (${s.creditsDelta >= 0 ? "+" : ""}${s.creditsDelta} in ${Math.round(s.periodMs / 60_000)} min, ${rate}cr/h), idle ${pct(s.idleMs, s.periodMs)}${time ? `; ${time}` : ""}; ${s.errors} error(s)`;
}

export const logSample = (s: StatsSample) => log.info(describeSample(s));
