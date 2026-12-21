import { SpacemoltClient } from "@spacemolt/lib";
import { MinerBot } from "./bot.ts";
import { CombatBot } from "./combat.ts";
import { config } from "./config.ts";
import { log, withPlayer } from "./log.ts";
import { Memory } from "./memory.ts";
import { MissionBot } from "./missions.ts";
import { Player } from "./player.ts";
import { players } from "./players.ts";
import { Store } from "./store.ts";
import type { Catalog } from "./trade.ts";
import { miningPower } from "./upgrade.ts";

const clerkApiKey = process.env.SPACEMOLT_CLERK_API_KEY;
if (!clerkApiKey) {
	console.error(
		"Set SPACEMOLT_CLERK_API_KEY (e.g. in .env, loaded by direnv).",
	);
	process.exit(1);
}

const client = new SpacemoltClient({ clerkApiKey });
// Only accounts with a profile in src/players.ts are played; PLAYERS (comma
// separated usernames) narrows that down, e.g. PLAYERS=Solo bun start.
const only = process.env.PLAYERS?.split(",")
	.map((n) => n.trim())
	.filter(Boolean);
const accounts = await client.connectOwned({
	filter: (p) => {
		if (only?.length && !only.includes(p.username)) return false;
		if (p.username in players) return true;
		log.warn(`${p.username}: no profile in src/players.ts; skipping`);
		return false;
	},
});
if (!accounts.length) {
	console.error("No owned game account has a profile in src/players.ts.");
	process.exit(1);
}

const catalog: Catalog = await client.catalog();

/** One player's bot, with its own memory and (optionally) store. */
interface Seat {
	run: () => Promise<void>;
	close: () => Promise<void>;
}

/**
 * Persistent state (Neon Postgres) when DATABASE_URL is set; otherwise the bot
 * keeps what it learns in memory only. If the database is unreachable at
 * startup, carry on in memory rather than not playing at all. World
 * knowledge is shared through the database; each player keeps its own copy
 * in memory.
 */
async function openState(player: string) {
	const memory = new Memory();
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
			memory.loadBoardReads(await store.loadBoardReads());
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
	const close = async () => {
		await memory.flush();
		await store?.close().catch(() => {});
	};
	return { memory, miningSpeed, close };
}

const seats: Seat[] = [];
/** Write out every player's pending state and close the stores. */
const closeStore = () => Promise.all(seats.map((s) => s.close()));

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

for (const account of accounts) {
	const player = account.player?.username ?? account.id ?? "unknown";
	const profile = players[player];
	if (!profile) continue;
	const { memory, miningSpeed, close } = await withPlayer(player, () =>
		openState(player),
	);
	// Every player can mine: miners for good, the rest to bootstrap funds.
	const miner = new MinerBot(
		account,
		profile,
		memory,
		catalog,
		abort.signal,
		miningSpeed,
	);
	const role =
		profile.role === "miner"
			? miner
			: profile.role === "hunter"
				? new CombatBot(account, profile, memory, catalog, abort.signal)
				: new MissionBot(account, profile, memory, catalog, abort.signal);
	/** Until when a mission runner mines as fallback work. */
	let fallbackUntil = 0;
	if (role !== miner) {
		// Bootstrapping: reinvest in mining at first, then save towards the
		// goal once halfway there, so the player actually reaches it. Mining
		// as fallback work spends nothing on mining kit.
		const goal = profile.bootstrapCredits ?? config.bootstrapCredits;
		miner.reserve = () =>
			Date.now() < fallbackUntil
				? Number.POSITIVE_INFINITY
				: (account.credits ?? 0) >= goal * config.bootstrapSaveFrom
					? goal
					: config.creditReserve;
	}
	// A mission runner with no missions to run mines (and works mining
	// contracts) for a while instead of waiting.
	if (role instanceof MissionBot)
		role.fallback = () => {
			if (miningPower(account, catalog) === 0) return false;
			fallbackUntil = Date.now() + config.fallbackWorkMs;
			log.info(
				`no missions to run; mining for ${config.fallbackWorkMs / 60_000} min meanwhile`,
			);
			return true;
		};
	// Fallback mining just mines: no touring boards for mining contracts.
	if (role instanceof MissionBot)
		miner.tourBoards = () => Date.now() >= fallbackUntil;
	const work =
		role instanceof MissionBot
			? {
					step: () => (Date.now() < fallbackUntil ? miner.step() : role.step()),
				}
			: role;
	// Bootstrapping also takes the starter jobs (market practice, visits)
	// whenever it docks, and mines the rest of the time.
	const starter = new MissionBot(
		account,
		profile,
		memory,
		catalog,
		abort.signal,
		"starter",
	);
	const bootstrap =
		role === miner
			? miner
			: {
					step: async () => {
						if (!(await starter.tryStep())) await miner.step();
					},
				};
	const p = new Player(account, profile, bootstrap, work, abort.signal);
	seats.push({ run: () => withPlayer(player, () => p.run()), close });
}

await Promise.all(seats.map((s) => s.run()));
await closeStore();
client.closeAll();
process.exit(0);
