import { SpacemoltClient } from "@spacemolt/lib";
import { MinerBot } from "./bot.ts";
import { CombatBot } from "./combat.ts";
import { config } from "./config.ts";
import { errMsg, log, logChanged, shutdown, withPlayer } from "./log.ts";
import { Memory, World } from "./memory.ts";
import { MinerWork } from "./minerwork.ts";
import { MissionBot } from "./missions.ts";
import { Pilot } from "./pilot.ts";
import { Player } from "./player.ts";
import { bootstrapGoal, players } from "./players.ts";
import { HunterWork, TradingMissions } from "./hunterwork.ts";
import { Ledger } from "./ledger.ts";
import { Store } from "./store.ts";
import { Trader } from "./trader.ts";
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
	let lastActionId: number | undefined;
	if (store) {
		const own = store.forPlayer(player);
		try {
			miningSpeed = await own.loadMiningSpeed();
			lastActionId = await own.loadLastActionId();
			memory.loadBoardReads(await own.loadBoardReads());
			memory.loadState(await own.loadState());
			memory.attach(own);
			log.info(`loaded ${miningSpeed.size} mining speeds`);
		} catch (err) {
			log.warn(`player state unavailable, kept in memory: ${errMsg(err)}`);
		}
	}
	return { memory, miningSpeed, lastActionId };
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

/** Set up a player's bots. */
async function openSeat(
	account: (typeof accounts)[number],
	player: string,
): Promise<void> {
	const profile = players[player];
	if (!profile) return;
	const { memory, miningSpeed, lastActionId } = await openPlayer(player);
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
	/** Until when a mission runner does fallback work, and which. */
	let fallbackUntil = 0;
	let fallbackKind: "trading" | "mining" = "mining";
	const fallbackMining = () =>
		fallbackKind === "mining" && Date.now() < fallbackUntil;
	const credits = () => account.credits ?? 0;
	const goal = bootstrapGoal(profile);
	/** Credits a role never trades below: less would send it back to bootstrapping. */
	const floor =
		config.creditReserve + Math.ceil(goal * config.rebootstrapBelow);
	/**
	 * Missions a miner or hunter runs while its own work doesn't pay (see
	 * MinerWork and HunterWork).
	 */
	const sideMissions =
		role instanceof MissionBot ? undefined : new MissionBot(pilot, "missions");
	if (sideMissions && profile.role === "hunter") {
		sideMissions.tripMinProfit = config.hunterTripMinProfit;
		// Tiny jobs cut its rests short for another round of the boards.
		sideMissions.leastPay = config.missionMinCredits;
		sideMissions.maxRestMs = config.hunterRestMaxMs;
	}
	const trader = new Trader(pilot, {
		range: () =>
			role instanceof MissionBot
				? role.workRange
				: (minerWork ?? hunterWork)?.onMissions && sideMissions
					? sideMissions.workRange
					: profile.maxJumps,
		budget: () =>
			// A miner only hauls what it stored.
			role instanceof MissionBot || hunterWork?.onMissions
				? Math.min(credits() - floor, credits() * config.tradeBudgetShare)
				: 0,
	});
	// A miner hauls the ore it stored to stations that start bidding for it.
	if (role === miner) {
		miner.hauler = trader;
		// Ore nobody in range bids for only fills storage and burns fuel.
		miner.bidsOnly = () => true;
	}
	let surveyedAt = 0;
	/** Read stale markets in range ahead of need, now and then. */
	const survey = async () => {
		if (Date.now() - surveyedAt < config.tradeSurveyMs) return;
		surveyedAt = Date.now();
		await trader.survey().catch(() => 0);
	};
	const minerWork =
		sideMissions && role === miner
			? new MinerWork(
					miner,
					sideMissions,
					credits,
					survey,
					Date.now,
					memory.kept("mode.miner"),
				)
			: undefined;
	const hunterWork =
		sideMissions && role instanceof CombatBot
			? new HunterWork(
					role,
					new TradingMissions(sideMissions, trader),
					credits,
					survey,
					Date.now,
					memory.kept("mode.hunter"),
					() => account.ship?.class_id,
					() => role.piratesInReach(),
				)
			: undefined;
	const trading = () =>
		!!trader.plan || (fallbackKind === "trading" && Date.now() < fallbackUntil);
	if (role !== miner) {
		// Mining contracts never take every slot: the role needs room.
		miner.contracts.keepFree = () => config.contractOpenSlots;
		// A hunter picks its hulls for combat (see CombatBot), not for cargo.
		if (profile.role === "hunter") miner.buyHulls = () => false;
		// Bootstrapping: reinvest in mining at first, then save towards the
		// goal once halfway there, so the player actually reaches it. Mining
		// as fallback work buys nothing: a mission runner outfits its ship for
		// missions instead (src/outfit.ts).
		miner.reserve = () =>
			fallbackMining()
				? credits()
				: credits() >= goal * config.bootstrapSaveFrom
					? goal
					: config.creditReserve;
	}
	if (role instanceof MissionBot) {
		miner.buyHulls = () => !fallbackMining();
		// A mission runner with no missions to run trades for a while, else
		// mines (and works mining contracts), instead of waiting.
		role.fallback = async (tradeOnly) => {
			const minutes = config.fallbackWorkMs / 60_000;
			if (await trader.ready()) {
				fallbackKind = "trading";
				fallbackUntil = Date.now() + config.fallbackWorkMs;
				log.info(
					`no missions to run; trading for up to ${minutes} min meanwhile`,
				);
				return true;
			}
			if (tradeOnly || miningPower(account, catalog) === 0) return false;
			// Mining ore nobody buys only fills storage: wait instead.
			if (miner.oreBuyers() === false) {
				logChanged(
					"fallback",
					"no missions to run, no trade run, and no station in range bids for ore here; waiting",
				);
				return false;
			}
			fallbackKind = "mining";
			fallbackUntil = Date.now() + config.fallbackWorkMs;
			log.info(`no missions to run; mining for ${minutes} min meanwhile`);
			return true;
		};
		// Fallback mining just mines (no touring boards for mining
		// contracts), and only ore some station in range bids for.
		miner.tourBoards = () => !fallbackMining();
		miner.bidsOnly = fallbackMining;
	}
	const work =
		role instanceof MissionBot
			? {
					step: async () => {
						// Read stale markets in range ahead of need: trading and
						// goods sourcing (and every other player) use them.
						await survey();
						// A run under way is finished even past the window: its
						// goods are aboard. Then the next run, while the window lasts.
						if (trading()) {
							if (await trader.ready()) {
								await trader.step();
								return;
							}
							fallbackUntil = 0;
							log.info("no trade runs worth making; back to missions");
						}
						await (fallbackMining() ? miner.step() : role.step());
					},
					label: () =>
						trading()
							? "trading"
							: fallbackMining()
								? "fallback mining"
								: profile.role,
				}
			: (minerWork ?? hunterWork ?? role);
	// Bootstrapping also takes the starter jobs (market practice, visits)
	// whenever it docks, and mines the rest of the time.
	const starter = new MissionBot(pilot, "starter");
	const bootstrap =
		role === miner
			? work
			: {
					step: async () => {
						if (!(await starter.tryStep())) await miner.step();
					},
				};
	// Without a store there is nowhere to keep the action log.
	const ledger =
		lastActionId === undefined
			? undefined
			: new Ledger(
					account,
					(entries) => memory.enqueue((st) => st.saveActions(entries)),
					lastActionId,
					(seen) => world.recordPirates(seen),
				);
	const p = new Player(
		account,
		profile,
		bootstrap,
		work,
		abort.signal,
		(s) => memory.enqueue((st) => st.saveStats(s)),
		ledger,
	);
	seats.push({
		run: () => withPlayer(player, () => p.run()),
		flush: () => memory.flush(),
	});
}

for (const account of accounts) {
	const player = account.player?.username ?? account.id ?? "unknown";
	await withPlayer(player, () => openSeat(account, player));
}

await Promise.all(seats.map((s) => s.run()));
await closeStore();
client.closeAll();
process.exit(0);
