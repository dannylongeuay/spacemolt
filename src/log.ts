import { AsyncLocalStorage } from "node:async_hooks";

const ts = () => new Date().toISOString().slice(11, 19);

/** The player whose bot is running, so each log line says whose it is. */
const context = new AsyncLocalStorage<string>();

/** The player whose bot is running here, if any. */
export const currentPlayer = (): string | undefined => context.getStore();

/** Run `fn` with log lines tagged by `player`. */
export const withPlayer = <T>(player: string, fn: () => T): T =>
	context.run(player, fn);

const tag = () => {
	const p = context.getStore();
	return p ? [ts(), `[${p}]`] : [ts()];
};

export const log = {
	info: (...args: unknown[]) => console.log(...tag(), ...args),
	warn: (...args: unknown[]) => console.warn(...tag(), "WARN", ...args),
	error: (...args: unknown[]) => console.error(...tag(), "ERROR", ...args),
};

/** Last status line logged per player and topic (see `logChanged`). */
const lastLogged = new Map<string, string>();

/**
 * Log a status line only when it changed since this player last logged one
 * on `topic`, so repeats don't spam every dock (and one player's line never
 * hides another's).
 */
export function logChanged(topic: string, msg: string): void {
	const key = `${context.getStore() ?? ""}:${topic}`;
	if (lastLogged.get(key) === msg) return;
	lastLogged.set(key, msg);
	log.info(msg);
}

/** A thrown value's message. */
export const errMsg = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);

/** Aborted on Ctrl+C / SIGTERM: every wait ends early (see index.ts). */
export const shutdown = new AbortController();

/** Wait `ms`, or less if `signal` (by default the shutdown) aborts first. */
export const sleep = (ms: number, signal: AbortSignal = shutdown.signal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(t);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const t = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
