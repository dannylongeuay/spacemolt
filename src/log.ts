import { AsyncLocalStorage } from "node:async_hooks";

const ts = () => new Date().toISOString().slice(11, 19);

/** The player whose bot is running, so each log line says whose it is. */
const context = new AsyncLocalStorage<string>();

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

export const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			resolve();
		});
	});
