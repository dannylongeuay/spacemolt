import { config } from "./config.ts";

/**
 * Who plays what. Every account the Clerk key owns is run by the bot for its
 * role; an account without a profile here is skipped.
 */
export type Role = "miner" | "missions" | "smuggler" | "explorer" | "hunter";

export interface Profile {
	role: Role;
	/** Starting empire: miners stay in its space and buy its hulls. */
	empire: string;
	/**
	 * Home system: range is measured from here and the bot falls back to it
	 * for docking. Omit to use wherever the ship is when the bot starts.
	 */
	homeSystem?: string;
	/** Operate in systems at most this many jumps from home. */
	maxJumps: number;
	/** Miner and hunter: range for the missions run when their work doesn't pay. */
	missionJumps?: number;
	/**
	 * Mine until holding this many credits before turning to the role
	 * (default `config.bootstrapCredits`; miners never switch).
	 */
	bootstrapCredits?: number;
	/**
	 * Takes smuggling jobs too, when it has no other mission to run (the role
	 * "smuggler" takes them first).
	 */
	smuggles?: boolean;
	/** Hunter: take bounties on and attack pirates up to this tier (default 1). */
	maxPirateTier?: number;
}

export const players: Record<string, Profile> = {
	/**
	 * Nebula miner: mines and sells ore, reinvests in lasers, cargo and hulls.
	 * Runs missions while no belt in range pays.
	 */
	Dean: {
		role: "miner",
		empire: "nebula",
		homeSystem: "haven",
		maxJumps: 2,
		missionJumps: 4,
		smuggles: true,
	},
	/**
	 * Solarian mission runner: keeps mission slots full of deliveries and
	 * visits that point the same way, and works the storyline chains.
	 */
	Solo: {
		role: "missions",
		empire: "solarian",
		homeSystem: "sol",
		maxJumps: 4,
		smuggles: true,
	},
	/**
	 * Voidborn smuggler: courier runs and black-market orders, carrying
	 * contraband past customs. Bootstraps a cushion first, so a customs fine
	 * never lands it in detention.
	 */
	Dupe: {
		role: "smuggler",
		empire: "voidborn",
		homeSystem: "nexus_prime",
		maxJumps: 4,
		bootstrapCredits: 3000,
	},
	/**
	 * Outer Rim explorer: flies exploration jobs (visits and docking circuits
	 * around the frontier) and charts uncharted systems between them. Needs
	 * no capital, so it skips bootstrapping.
	 */
	Skip: {
		role: "explorer",
		empire: "outerrim",
		homeSystem: "horizon",
		maxJumps: 6,
		bootstrapCredits: 0,
		smuggles: true,
	},
	/**
	 * Crimson hunter: hunts wildlife and NPC pirates for bounties and loot,
	 * picking only fights it can win and fleeing when the hull gets low.
	 * Bootstraps the price of a shield booster and repair kits first, and
	 * runs missions while hunting doesn't pay.
	 */
	Cutt: {
		role: "hunter",
		empire: "crimson",
		homeSystem: "krynn",
		maxJumps: 3,
		missionJumps: 5,
		bootstrapCredits: 3000,
		maxPirateTier: 1,
	},
};

/** Each empire's capital station: its shipyard builds the empire's hulls. */
export const capitals: Record<string, string> = {
	solarian: "confederacy_central_command",
	voidborn: "central_nexus",
	crimson: "crimson_war_citadel",
	nebula: "grand_exchange_station",
	outerrim: "frontier_station",
};

/** Credits a player bootstraps to before turning to its role. */
export const bootstrapGoal = (p: Profile): number =>
	p.bootstrapCredits ?? config.bootstrapCredits;
