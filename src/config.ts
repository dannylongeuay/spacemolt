/** Tunables for the mining/trading bot. */
export const config = {
	// Home system, empire and range are per player: see src/players.ts.

	/** Credits never spent on upgrades. Fuel and repairs may still dip into it. */
	creditReserve: 200,

	/** Refuel when docked and fuel is below this fraction of the tank. */
	refuelBelow: 0.8,
	/**
	 * Fuel tax differs a lot by station. Where fuel (tax included) costs over
	 * `fuelPriceMargin` more than at another station within `maxJumps`, only
	 * top up to `fuelReserve` of the tank (nothing if above it).
	 */
	fuelPriceMargin: 0.25,
	fuelReserve: 0.5,
	/**
	 * Fuel to arrive in a system with, in jumps' worth: the flight to a station
	 * there takes some too. A route that leaves less gets a fuel stop.
	 */
	arrivalFuelJumps: 1,
	/** Repair when docked and hull is below this fraction. */
	repairBelow: 1,

	/**
	 * Cargo is sold into bids at whatever they pay; the rest is listed once per
	 * item (undercutting the lowest ask by this many credits), and anything
	 * beyond an existing listing goes to station storage.
	 */
	undercutBy: 1,

	/**
	 * Miners sell where stations were seen bidding for the cargo (bids seen
	 * within `sellBidsMaxAgeMs`), counting each jump there as costing
	 * `sellJumpCost` credits; with no bids known they dock at the nearest.
	 */
	sellBidsMaxAgeMs: 3 * 60 * 60 * 1000,
	sellJumpCost: 100,
	/**
	 * Ore is valued at the best bid seen at stations in range; to a
	 * bootstrapping player, ore nobody there bids for (when their markets were
	 * read lately) is worth this share of its last price. To miners and in
	 * fallback mining it is worth nothing.
	 */
	unbidValueShare: 0.2,

	/**
	 * A miner runs missions when no belt in range is expected to pay this many
	 * credits per hour, for `minerMissionsMs` before it checks belts again.
	 */
	minerMinIncome: 1000,
	minerMissionsMs: 6 * 60 * 60 * 1000,
	/** ...or when mining for this long really earned less than that. */
	minerTrialMs: 60 * 60 * 1000,

	/** Re-visit a known belt after this long even if it looked depleted. */
	staleAfterMs: 2 * 60 * 60 * 1000,
	/** When there is nowhere worth mining, wait this long before re-checking. */
	idleWaitMs: 5 * 60 * 1000,
	/** Log and record each player's earnings and time use this often. */
	statsEveryMs: 60 * 60 * 1000,
	/**
	 * Mirror each player's action log into `player_actions` this often; the
	 * first sync backfills the newest `ledgerBackfillPages` pages of 100, later
	 * ones fetch at most `ledgerMaxPages` new pages.
	 */
	ledgerEveryMs: 15 * 60 * 1000,
	ledgerBackfillPages: 10,
	ledgerMaxPages: 10,
	/** Wait this long when the server has no current system for the ship yet (just after login). */
	noSystemWaitMs: 15_000,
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
	/**
	 * ...reinvesting in mining until they hold this fraction of the goal, then
	 * saving the rest (no more upgrades or hulls)...
	 */
	bootstrapSaveFrom: 0.5,
	/** ...and go back to it if credits fall below this fraction of that. */
	rebootstrapBelow: 0.4,

	/**
	 * Miners with free contract slots fly to read the board at another station
	 * in range when it hasn't been read for this long.
	 */
	contractTourMs: 30 * 60 * 1000,
	/** Try a station that refused a player docking again after this long. */
	noDockMs: 7 * 24 * 60 * 60 * 1000,
	/** Leave a POI that wasn't where it was charted (it moves) out this long. */
	poiGoneMs: 60 * 60 * 1000,
	/**
	 * Non-miners never fill these many mission slots with mining contracts
	 * (taken while bootstrapping or mining as fallback work), and their role
	 * abandons mining contracts to free that many again, so a slot is always
	 * left for the role's own jobs.
	 */
	contractOpenSlots: 2,
	/** Re-read a station's mission board at most this often. */
	boardRefreshMs: 10 * 60 * 1000,
	/**
	 * Mission runners judge a board another player read within `sharedBoardMs`
	 * without going there. One with a likely job is worth flying
	 * `boardDetourJumps` farther for; one another player set out for within
	 * `boardClaimMs` counts as that much farther.
	 */
	sharedBoardMs: 20 * 60 * 1000,
	boardDetourJumps: 3,
	boardClaimMs: 5 * 60 * 1000,
	/** ...and for this much longer per jump it has to fly there. */
	boardClaimJumpMs: 60 * 1000,
	/**
	 * A mission runner with nothing to do in its range flies up to
	 * `boardTripJumps` to a board another player read within `sharedBoardMs`,
	 * at most every `boardTripMs`, if the jobs it could take there should clear
	 * `boardTripMinProfit` after goods and `tradeJumpCost` per jump. (On
	 * 2026-12-24 Skip sat idle with 600,000cr while Dean found boards with 21
	 * doable jobs, some paying over 100,000cr, 24 jumps away.)
	 */
	boardTripJumps: 30,
	boardTripMs: 30 * 60 * 1000,
	boardTripMinProfit: 5000,
	/** A hunter on missions has little else to do: it goes for less. */
	hunterTripMinProfit: 2000,
	/** ...and not to a board it flew to for nothing within this time. */
	boardTripRetryMs: 3 * 60 * 60 * 1000,
	/** Mission runner: ask the server what a jump burns this often. */
	jumpFuelMs: 10 * 60 * 1000,
	/**
	 * Mission runner on a dry tour (below): after flying to `dryTourBoards`
	 * more boards for nothing it rests this long at the station in
	 * `restTripJumps` where players found most jobs, instead of touring on. (On
	 * 2026-12-25 Solo burned 40,000cr of fuel on 298 boards, 23 with a job.)
	 * Known jobs clearing `restMinProfit`, trade runs and new jobs on the
	 * board there end the wait.
	 */
	restMs: 40 * 60 * 1000,
	/**
	 * A hunter on missions rests twice as long each time it earned less than
	 * `restMinProfit` since the last rest, up to this. (On 2026-12-27 Cutt
	 * toured the same six boards hourly, for 6,393cr of fuel and 5,332cr of
	 * pay in 18 hours.)
	 */
	hunterRestMaxMs: 4 * 60 * 60 * 1000,
	restTripJumps: 5,
	restMinProfit: 1000,
	/**
	 * What accepting a mission was seen to cost, by template: the board doesn't
	 * say. Charges paid since are added (see `World.recordCharge`).
	 */
	missionCharges: {
		federation_payment: 23_830,
		sensor_data_exchange: 4_305,
		perfectly_legal_goods: 856,
	} as Record<string, number>,
	/** Mission runner: look for a trade run after this many empty boards. */
	tradeDryBoards: 2,
	/**
	 * Mission runner: after this many boards in a row with nothing doable
	 * (and no missions it can work running), the tour is dry: its reach is at
	 * least 1 (below), it charts unknown systems out to its widened range
	 * first, mines between tours, and re-reads boards only every
	 * `dryBoardRefreshMs`.
	 */
	dryTourBoards: 6,
	roamJumps: 2,
	dryBoardRefreshMs: 45 * 60 * 1000,
	/**
	 * Reach (src/reach.ts): a player with nothing to do widens its range by
	 * `roamJumps` every `reachStepMs`, up to `reachMaxLevel` levels for
	 * mission runners and `reachMaxLevelOther` for miners and hunters, relaxing
	 * its rules as it goes. Each `reachDecayMs` of steady work narrows it one
	 * level again.
	 */
	reachStepMs: 30 * 60 * 1000,
	reachDecayMs: 3 * 60 * 60 * 1000,
	reachMaxLevel: 5,
	reachMaxLevelOther: 2,
	/**
	 * Mission runner with nothing doable after a dry tour: mines (and works
	 * mining contracts) this long at a time before reading boards again, at
	 * most once per `dryBoardRefreshMs`.
	 */
	fallbackWorkMs: 30 * 60 * 1000,
	/**
	 * Mission runners' ships and modules (src/outfit.ts). A fit is valued at
	 * the credits per hour it should earn: `missionIncome` for a hold of 100
	 * at speed 2, growing with cargo to the power `missionCargoWeight` (up to
	 * `missionCargoCap`) and with jobs per hour (`missionJumps` jumps and
	 * `missionDockSecs` docked each), less fuel at `missionFuelPrice`.
	 * Rough figures from the runs of 2026-12-21; they only have to rank fits.
	 */
	missionIncome: 3000,
	missionCargoWeight: 0.3,
	missionCargoCap: 400,
	missionJumps: 3,
	missionDockSecs: 60,
	missionFuelPrice: 4,
	/** A purchase must pay for itself within this many hours... */
	missionPaybackHours: 120,
	/** ...and add at least this share of income (module, hull). */
	missionUpgradeMinGain: 0.03,
	missionHullMinGain: 0.1,
	/** Never fit a ship so thirsty that a full tank covers fewer jumps. */
	missionMinJumpRange: 12,
	/** Save up when a hull one Piloting level away adds this many times more. */
	missionHullWaitGain: 1.5,
	/** A hull may cost at most this share of its credits. */
	missionHullShare: 0.5,
	/** Credits kept as working capital (goods for deliveries). */
	missionFloat: 10_000,
	/** Look for upgrades at a station at most this often. */
	refitEveryMs: 30 * 60 * 1000,
	/** Fly at most this many jumps out of the way for a module or built hull. */
	refitTripJumps: 3,
	/**
	 * Visit the empire's capital shipyard, at most this many jumps away, this
	 * often, when a better hull is within reach; missions wait meanwhile.
	 * Players roam far: on 2026-12-22 Solo worked 13 jumps from its capital,
	 * Dupe 20.
	 */
	shipyardTripJumps: 25,
	shipyardTripMs: 12 * 60 * 60 * 1000,
	/**
	 * Smuggling and courier jobs are finished before that trip, taking no new ones; if
	 * that takes longer than this the trip is put off to the next time.
	 */
	shipyardHoldMs: 2 * 60 * 60 * 1000,
	/**
	 * A ship on order (src/orders.ts). The yard gathers materials alone at
	 * first; then missing parts sold within `refitTripJumps` are bought and
	 * brought, when the yard is at most `orderTripJumps` away, for at most
	 * `orderPartsMarkup` times their catalog value and `orderPartsShare` of
	 * the ship's price in all.
	 */
	orderPartsAfterMs: 30 * 60 * 1000,
	orderTripJumps: 8,
	orderPartsMarkup: 3,
	orderPartsShare: 0.5,
	/**
	 * With no mission to fly for: go back to the yard to help, this often, if
	 * a missing part was on sale there or nearby at most this long ago.
	 */
	orderReturnMs: 6 * 60 * 60 * 1000,
	orderMarketAgeMs: 24 * 60 * 60 * 1000,
	/** Still short of parts after this long: buy modules meanwhile. */
	orderDragMs: 3 * 60 * 60 * 1000,
	/** No part arrived for this long: cancel, and don't order it again for... */
	orderStallMs: 12 * 60 * 60 * 1000,
	orderRetryMs: 7 * 24 * 60 * 60 * 1000,
	/**
	 * A hull costs at least this many times its materials' catalog value
	 * (quotes of 2026-12-21: 1.4 to 2.4 times).
	 */
	hullPriceFactor: 1.3,
	/**
	 * A mission runner with this many times its bootstrap goal gives up its
	 * mining laser's slot (it won't need to bootstrap again).
	 */
	shedLasersAt: 5,
	/**
	 * Trading (src/trader.ts): a player with nothing else to do buys where an
	 * item's ask is low and sells into a richer bid at another station in
	 * range (or hauls its stored goods to a bid), among the `tradeStations`
	 * nearest stations, using markets read within `tradeMarketMaxAgeMs`. A
	 * run must clear `tradeMinProfit` after `tradeJumpCost` per jump, and a
	 * load costs at most `tradeBudgetShare` of its credits.
	 */
	tradeStations: 12,
	tradeMarketMaxAgeMs: 20 * 60 * 1000,
	tradeJumpCost: 100,
	tradeMinProfit: 500,
	tradeBudgetShare: 0.25,
	/**
	 * A run with a thinner margin (bid over ask) than this may spend only its
	 * share of that budget: at 10%, a fifth. The bid may be gone on arrival, and
	 * then the load is stuck. (On 2026-12-26 Solo put 30,602cr into alloy to
	 * make 2,000cr; the buyer left while it flew there.)
	 */
	tradeFullMargin: 0.5,
	/**
	 * Goods are bought only for bids wanting at least this many units: smaller
	 * ones tend to be gone on arrival. (On 2026-12-26 three such runs, for one
	 * or two alloys each, all found the buyer gone.) Units other players are
	 * bringing are left out: theirs for `buyerClaimMs`, and `buyerClaimJumpMs`
	 * more per jump.
	 */
	tradeMinBidQty: 3,
	buyerClaimMs: 5 * 60 * 1000,
	buyerClaimJumpMs: 60 * 1000,
	/**
	 * Goods are listed at no more than the usual (median) ask of the other
	 * stations read within `fairAskMaxAgeMs`, given `fairAskStations` of them.
	 * Every `ordersTidyMs` a player looks over its orders where it docks, and
	 * marks down those over `overpricedBy` times that.
	 */
	fairAskMaxAgeMs: 24 * 60 * 60 * 1000,
	fairAskStations: 3,
	ordersTidyMs: 6 * 60 * 60 * 1000,
	overpricedBy: 1.25,
	/**
	 * Goods bought to trade aren't sold for less than this share of their cost
	 * for `costFloorMs`: they go to a better bid in range, or are listed.
	 */
	costFloorShare: 0.9,
	costFloorMs: 3 * 24 * 60 * 60 * 1000,
	/**
	 * Mission runners survey markets ahead of need: every `tradeSurveyMs`
	 * (while docked) they read up to `tradeSurveyReads` stale markets in range.
	 */
	tradeSurveyMs: 10 * 60 * 1000,
	tradeSurveyReads: 4,
	/**
	 * Mission runner: delivery goods not sold where the job is offered are
	 * bought at the cheapest station in range seen selling them within this
	 * long (a pickup stop on the way).
	 */
	sourceMarketMaxAgeMs: 2 * 60 * 60 * 1000,
	/**
	 * Mission runner: extra range by wealth, [credits at least, extra jumps],
	 * richest first.
	 */
	wealthRange: [
		[100_000, 4],
		[25_000, 2],
	] as [number, number][],
	/** Miner: look for stored ore to haul to a bid this often. */
	haulCheckMs: 30 * 60 * 1000,
	/**
	 * Don't dump goods worth at least `bidFloorValue` (catalog base value)
	 * into bids paying under this share of it: list them instead.
	 */
	bidFloorShare: 0.25,
	bidFloorValue: 50,
	/**
	 * Mission runner: drop a mission after this many trips to the same stop
	 * without it getting any further.
	 */
	maxFruitlessTrips: 3,
	/** Mission runner: skip missions paying less than this many credits. */
	missionMinCredits: 200,
	/**
	 * Mission runner: skip missions with fewer than this many ticks left per
	 * jump to their farthest destination.
	 */
	missionTicksPerJump: 30,
	/**
	 * Customs fines are this multiple of the seized contraband's value (2x in
	 * every empire): a smuggler only carries what it could pay the fine for.
	 */
	customsFineMultiplier: 2,
	/**
	 * Share of smuggling jobs customs catch, by cargo (else `default`). A
	 * caught one costs the fine and the goods, whose value the fixer adds to
	 * its debt; a job must pay `missionMinCredits` beyond this share of that.
	 * (Dupe's jobs to 2026-12-27, pulled towards the 4.6% average as if by 50
	 * more each: Hot Cell 9 of 123 lost, Gutter Flux 7 of 106, Starshine 4 of
	 * 77, Void Dust 1 of 66, Pirate Moonshine 2 of 108. The four Starshine
	 * seizures cost 83,000cr; all Starshine jobs together paid 62,700cr.)
	 */
	customsRisk: {
		default: 0.046,
		hot_cell: 0.065,
		gutter_flux: 0.06,
		starshine: 0.05,
		void_dust: 0.028,
		pirate_moonshine: 0.027,
	} as Record<string, number> & { default: number },
	/**
	 * Smuggler: with no smuggling job to take it does ordinary deliveries and
	 * visits as fallback work, but keeps this many mission slots free for
	 * smuggling jobs.
	 */
	smugglerOpenSlots: 2,

	/**
	 * Hunter: when `huntTrialMs` of hunting earned less than `huntMinIncome`
	 * credits per hour, it runs missions for `huntMissionsMs` before it hunts
	 * again.
	 */
	huntTrialMs: 60 * 60 * 1000,
	huntMinIncome: 1000,
	huntMissionsMs: 6 * 60 * 60 * 1000,
	/**
	 * Only pirates pay: it hunts while a player met some within its reach in
	 * the last `pirateSeenMs`, and otherwise runs missions, looking again every
	 * `huntProspectMs`. (By 2026-12-26 Cutt had taken pirate bounties ten times
	 * without meeting one.)
	 */
	pirateSeenMs: 48 * 60 * 60 * 1000,
	huntProspectMs: 30 * 60 * 1000,
	/**
	 * With no pirates met lately it scouts for some this often, for at most
	 * `huntScoutMs`: otherwise only another player running into them would
	 * ever get it hunting again.
	 */
	huntScoutEveryMs: 6 * 60 * 60 * 1000,
	huntScoutMs: 60 * 60 * 1000,
	/** Hunter: re-check a hunting ground for quarry after this long. */
	huntRecheckMs: 20 * 60 * 1000,
	/** Hunter: give up charting a system after this many failed trips. */
	chartTries: 3,
	/** Hunter: dock for repairs when the hull falls below this fraction. */
	combatRepairBelow: 0.7,
	/** Hunter: use a repair kit in battle below this hull fraction... */
	combatKitBelow: 0.5,
	/** ...and flee below this one. */
	combatFleeBelow: 0.35,
	/** Hunter: repair kits kept aboard (bought when affordable). */
	combatRepairKits: 2,
	/** Hunter: check the battle this often. */
	combatPollMs: 4000,
	/** Hunter: flee a battle that has lasted this long. */
	combatMaxMs: 10 * 60 * 1000,
	/**
	 * Hunter: break off a chase after this long without the target in
	 * weapon reach, and leave a species that got away alone for `elusiveMs`.
	 */
	combatChaseMs: 2 * 60 * 1000,
	/** Hunter: go back to dock when fuel falls below this share of the tank. */
	huntRefuelBelow: 0.5,
	elusiveMs: 2 * 60 * 60 * 1000,
	/**
	 * Hunter: a creature down to this share of its hull (or one volley) is
	 * nearly dead: always a target, never written off as got away.
	 */
	nearlyDeadShare: 0.25,
	/**
	 * Hunter: before a fight, wait for shields to recharge to this share of
	 * full (not for a nearly dead creature), for at most `combatShieldWaitMs`.
	 */
	combatShieldMin: 0.9,
	combatShieldWaitMs: 5 * 60 * 1000,
	/**
	 * Hunter: attack a pirate crew (every ship of it at the POI joins) only
	 * if it has at most this many ships...
	 */
	maxPirateCrew: 2,
	/** ...and their hull plus shields is at most this multiple of ours. */
	pirateHpRatio: 1.2,
	/** Hunter: hunt creatures with up to this multiple of our hull + shields. */
	creatureHpRatio: 3,
	/**
	 * Hunter: buy a weapon or defense module that adds at least this share of
	 * combat strength (firepower x hull and shields)...
	 */
	combatUpgradeMinGain: 0.1,
	/** ...and commission a hull that adds at least this share. */
	combatHullMinGain: 0.5,
	/**
	 * Hunter fit rating: shields count this many times their points (they
	 * recharge for free, hull costs repairs), and a weapon's damage counts
	 * `combatReachWeight` more per point of reach above 1 (it hits sooner).
	 */
	combatShieldWeight: 1.5,
	combatReachWeight: 0.25,
	/** Hunter: charted stations in range (nearest first) it checks for upgrades not sold where it docks. */
	armoryShops: 6,
};
