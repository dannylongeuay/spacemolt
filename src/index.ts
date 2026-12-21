import { SpacemoltClient } from "@spacemolt/lib";
import { MinerBot } from "./bot.ts";
import { CombatBot } from "./combat.ts";
import { config } from "./config.ts";
import { errMsg, log, shutdown, withPlayer } from "./log.ts";
import { Memory, World } from "./memory.ts";
import { MissionBot } from "./missions.ts";
import { Pilot } from "./pilot.ts";
import { Player } from "./player.ts";
import { bootstrapGoal, players } from "./players.ts";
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

/** One player's bot, with its own view of the shared memory. */
interface Seat {
	run: () => Promise<void>;
	/** Write out the player's pending state. */
	flush: () => Promise<void>;
}

/**
 * Persistent state (Neon Postgres) when DATABASE_URL is set; otherwise the bot
 * keeps what it learns in memory only. If the database is unreachable at
 * startup, carry on in memory rather than not playing at all. One pool and
 * one copy of the world serve every player in the process, so what one
 * learns the others use at once.
 */
async function openWorld(): Promise<{ world: World; store?: Store }> {
	const world = new World();
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl) {
		log.info("DATABASE_URL not set: state is kept in memory only");
		return { world };
	}
	let store: Store | undefined;
	try {
		store = await Store.open({
			url: databaseUrl,
			directUrl: process.env.DATABASE_URL_UNPOOLED,
		});
		const snapshot = await store.loadWorld();
		world.load(snapshot);
		world.attach(store);
		log.info(
			`loaded world: ${snapshot.systems.length} systems, ${snapshot.pois.length} POIs, ${snapshot.prices.length} prices`,
		);
		return { world, store };
	} catch (err) {
		log.warn(`state store unavailable, running in memory: ${errMsg(err)}`);
		await store?.close().catch(() => {});
		return { world };
	}
}

const { world, store } = await openWorld();

/** A player's view of the world, with its own state loaded from the store. */
async function openPlayer(player: string) {
	const memory = new Memory(world);
	let miningSpeed: Map<number, number> | undefined;
	if (store) {
		const own = store.forPlayer(player);
		try {
			miningSpeed = await own.loadMiningSpeed();
			memory.loadBoardReads(await own.loadBoardReads());
			memory.attach(own);
			log.info(`loaded ${miningSpeed.size} mining speeds`);
		} catch (err) {
			log.warn(`player state unavailable, kept in memory: ${errMsg(err)}`);
		}
	}
	return { memory, miningSpeed };
}

const seats: Seat[] = [];
/** Write out pending state and close the store. */
const closeStore = async () => {
	await Promise.all(seats.map((s) => s.flush()));
	await world.flush();
	await store?.close().catch(() => {});
};

// Ctrl+C: finish the current action, then stop cleanly.
const abort = shutdown;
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
	const { memory, miningSpeed } = await withPlayer(player, () =>
		openPlayer(player),
	);
	// What all of this account's bots share: memory, mission slots, ...
	const pilot = new Pilot(account, profile, memory, catalog, abort.signal);
	// Every player can mine: miners for good, the rest to bootstrap funds.
	const miner = new MinerBot(pilot, miningSpeed);
	const role =
		profile.role === "miner"
			? miner
			: profile.role === "hunter"
				? new CombatBot(pilot)
				: new MissionBot(pilot);
	/** Until when a mission runner mines as fallback work. */
	let fallbackUntil = 0;
	if (role !== miner) {
		// Mining contracts never take every slot: the role needs room.
		miner.contracts.keepFree = () => config.contractOpenSlots;
		// A hunter picks its hulls for combat (see CombatBot), not for cargo.
		if (profile.role === "hunter") miner.buyHulls = () => false;
		// Bootstrapping: reinvest in mining at first, then save towards the
		// goal once halfway there, so the player actually reaches it. Mining
		// as fallback work spends nothing on mining kit.
		const goal = bootstrapGoal(profile);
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
	const starter = new MissionBot(pilot, "starter");
	const bootstrap =
		role === miner
			? miner
			: {
					step: async () => {
						if (!(await starter.tryStep())) await miner.step();
					},
				};
	const p = new Player(account, profile, bootstrap, work, abort.signal);
	seats.push({
		run: () => withPlayer(player, () => p.run()),
		flush: () => memory.flush(),
	});
}

await Promise.all(seats.map((s) => s.run()));
await closeStore();
client.closeAll();
process.exit(0);
