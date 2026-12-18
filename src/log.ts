const ts = () => new Date().toISOString().slice(11, 19);

export const log = {
	info: (...args: unknown[]) => console.log(ts(), ...args),
	warn: (...args: unknown[]) => console.warn(ts(), "WARN", ...args),
	error: (...args: unknown[]) => console.error(ts(), "ERROR", ...args),
};

export const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			resolve();
		});
	});
