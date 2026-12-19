/** Tunables for the mining/trading bot. */
export const config = {
	/** Home system: the range is measured from here, and it is the fallback for docking. */
	homeSystem: "haven",
	/** Operate in systems at most this many jumps from home... */
	maxJumps: 2,
	/** ...and only in systems owned (policed) by this empire. */
	allowedEmpire: "nebula",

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
	 * Upgrade plan, applied in order whenever the bot is docked. A step with
	 * `replace` swaps out that module; a step without it needs a free slot.
	 * The Prospect has 2 utility slots (mining laser + cargo expander), so the
	 * survey scanner only fits once a hull with more utility slots is flown.
	 * Steps that can't apply are skipped, not waited on. A step not sold at the
	 * docked station is bought at another charted station in range.
	 */
	upgrades: [
		{ install: "cargo_expander_i" },
		{ install: "cargo_expander_ii", replace: "cargo_expander_i" },
		// Mining power 5 -> 12: fills the hold more than twice as fast.
		{ install: "mining_laser_ii", replace: "mining_laser_i" },
		{ install: "cargo_expander_iii", replace: "cargo_expander_ii" },
		// Mining power 12 -> 22.
		{ install: "mining_laser_iii", replace: "mining_laser_ii" },
		{ install: "survey_scanner_i" },
	] as UpgradeStep[],
};

export interface UpgradeStep {
	/** Catalog item id of the module to buy and install. */
	install: string;
	/** Catalog item id of the installed module it replaces, if any. */
	replace?: string;
}
