/** Tunables for the mining/trading bot. */
export const config = {
	// Home system, empire and range are per player: see src/players.ts.

	/** Credits never spent on upgrades. Fuel and repairs may still dip into it. */
	creditReserve: 200,

	/** Refuel when docked and fuel is below this fraction of the tank. */
	refuelBelow: 0.8,
	/** Repair when docked and hull is below this fraction. */
	repairBelow: 1,

	/**
	 * Sell instantly when the best bid is at least this fraction of the item's
	 * reference price (lowest ask on the exchange, else catalog base value).
	 * Otherwise the remainder is listed as a sell order.
	 */
	fairBidRatio: 0.6,
	/** Undercut the current lowest ask by this many credits when listing. */
	undercutBy: 1,

	/** Re-visit a known belt after this long even if it looked depleted. */
	staleAfterMs: 2 * 60 * 60 * 1000,
	/** When there is nowhere worth mining, wait this long before re-checking. */
	idleWaitMs: 5 * 60 * 1000,
	/** Pause after an unexpected error before the next iteration. */
	errorBackoffMs: 30 * 1000,

	/**
	 * Upgrades are chosen dynamically at each dock: mining lasers and cargo
	 * expanders from the catalog, ranked by estimated throughput gain per credit
	 * (from measured mining speed and trip time), bought wherever they are
	 * cheapest among charted stations in range. Skip upgrades that add less
	 * than this fraction of throughput.
	 */
	upgradeMinGain: 0.05,
	/**
	 * Only buy an upgrade or hull that pays for itself within this many hours
	 * of mining, from the extra credits per hour it is estimated to add.
	 */
	maxPaybackHours: 12,
	/**
	 * Commission a bigger hull (bare, the bot moves its modules over) at a
	 * station with a shipyard when it adds at least this fraction of
	 * throughput. Hulls are limited to the player's empire or neutral classes the
	 * pilot's Piloting skill allows.
	 */
	hullMinGain: 0.25,

	/**
	 * Bootstrap: players whose role is not mining mine (and take mining
	 * contracts) until they hold this many credits...
	 */
	bootstrapCredits: 5000,
	/** ...and go back to it if credits fall below this fraction of that. */
	rebootstrapBelow: 0.4,

	/** Re-read a station's mission board at most this often. */
	boardRefreshMs: 10 * 60 * 1000,
	/** Mission runner: skip missions paying less than this many credits. */
	missionMinCredits: 200,
	/**
	 * Mission runner: skip missions with fewer than this many ticks left per
	 * jump to their farthest destination.
	 */
	missionTicksPerJump: 30,
};
