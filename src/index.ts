import { SpacemoltClient } from "@spacemolt/lib";
import { MinerBot } from "./bot.ts";
import { log } from "./log.ts";
import { Memory } from "./memory.ts";
import { Store } from "./store.ts";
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
const player = account.player?.username ?? account.id ?? "unknown";

// Persistent state (Neon Postgres) when DATABASE_URL is set; otherwise the bot
// keeps what it learns in memory only. If the database is unreachable at
// startup, carry on in memory rather than not mining at all.
let store: Store | undefined;
let miningSpeed: Map<number, number> | undefined;
const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl) {
	try {
		store = await Store.open({
			url: databaseUrl,
			directUrl: process.env.DATABASE_URL_UNPOOLED,
			player,
		});
		const world = await store.loadWorld();
		memory.load(world);
		miningSpeed = await store.loadMiningSpeed();
		memory.attach(store);
		log.info(
			`loaded state: ${world.systems.length} systems, ${world.pois.length} POIs, ${world.prices.length} prices, ${miningSpeed.size} mining speeds`,
		);
	} catch (err) {
		log.warn(
			`state store unavailable, running in memory: ${err instanceof Error ? err.message : err}`,
		);
		await store?.close().catch(() => {});
		store = undefined;
	}
} else {
	log.info("DATABASE_URL not set: state is kept in memory only");
}

/** Write out pending state and close the store. */
const closeStore = async () => {
	await memory.flush();
	await store?.close().catch(() => {});
};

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
	// anyway, so don't outlast `docker stop`'s grace period (10s): give
	// pending state writes a moment, then exit.
	setTimeout(async () => {
		await Promise.race([closeStore(), Bun.sleep(1500)]);
		process.exit(0);
	}, 8_000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await new MinerBot(account, memory, catalog, abort.signal, miningSpeed).run();
await closeStore();
client.closeAll();
process.exit(0);
