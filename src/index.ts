import { SpacemoltClient } from "@spacemolt/lib";
import { MinerBot } from "./bot.ts";
import { log } from "./log.ts";
import { Memory } from "./memory.ts";
import type { Catalog } from "./trade.ts";

const clerkApiKey = process.env.SPACEMOLT_CLERK_API_KEY;
if (!clerkApiKey) {
	console.error(
		"Set SPACEMOLT_CLERK_API_KEY (e.g. in .env, loaded by direnv).",
	);
	process.exit(1);
}

const client = new SpacemoltClient({ clerkApiKey });
const [account] = await client.connectOwned();
if (!account) {
	console.error("No game accounts are owned by this Clerk API key.");
	process.exit(1);
}

const catalog: Catalog = await client.catalog();
const memory = new Memory();

// Ctrl+C: finish the current action, then stop cleanly.
const abort = new AbortController();
let stopping = false;
// SIGTERM is what `docker stop` sends.
const stop = () => {
	if (stopping) process.exit(130);
	stopping = true;
	log.info("stopping after the current action (Ctrl+C again to force)");
	abort.abort();
	// Jumps can take over a minute; in-flight actions complete server-side
	// anyway, so don't outlast `docker stop`'s grace period.
	setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await new MinerBot(account, memory, catalog, abort.signal).run();
client.closeAll();
process.exit(0);
