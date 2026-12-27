# spacemolt
App to play spacemolt.com

## Development

Requires [Nix](https://nixos.org) (flakes enabled) and [direnv](https://direnv.net).

```sh
direnv allow                 # loads bun, node 22, biome from flake.nix
cp .env.example .env         # then set SPACEMOLT_CLERK_API_KEY
bun install
bun start                    # or: bun dev (watch mode)
bun run typecheck
```

Without direnv: `nix develop`.

Uses [`@spacemolt/lib`](https://github.com/SpaceMolt/spacemolt-lib).

## Players

`bun start` plays every account your key owns that has a profile in
`src/players.ts`, all at once; log lines are tagged with the player's name.
A profile sets the role (`miner`, `missions`, `smuggler`, `explorer` or
`hunter`),
starting empire,
home system and range (`maxJumps`). Goal: one player per starting empire.

| Player | Empire   | Role     | Bootstraps to |
| ------ | -------- | -------- | ------------- |
| Dean   | Nebula   | miner    | -             |
| Solo   | Solarian | missions | 5,000cr       |
| Dupe   | Voidborn | smuggler | 3,000cr       |
| Skip   | Outer Rim | explorer | -             |
| Cutt   | Crimson  | hunter   | 3,000cr       |

### Bootstrap

A new player has little money, so every player whose role isn't mining starts
by **bootstrapping**: it runs the mining bot (below), including mining
contracts, until it holds `bootstrapCredits` (5,000 by default, per profile
via `bootstrapCredits`). Whenever it is docked it also takes the **starter
jobs** on the board: market practice ("buy/sell 10 units of anything", worth
1,000cr each, done by buying and selling the item that costs least to
round-trip) and exploration jobs that only ask it to visit systems or dock
at stations within range; it flies those before going back to mining. It reinvests in mining until halfway there
(`bootstrapSaveFrom`), then stops buying upgrades and hulls and saves the
rest. Then it turns to its role. If its credits later fall
below `rebootstrapBelow` (40%) of that, it bootstraps again; a restart uses
the same 40% line, so restarting alone never sends it back to mining.

Mining contracts never fill a non-miner's last `contractOpenSlots` (2)
mission slots, and once it is back at its role it abandons mining
contracts (least progress first) until that many slots are free again, so
contracts left over from bootstrapping never lock its role out of the board.
All of a player's bots share its mission slots through one `MissionDesk`
(`src/desk.ts`).

Any player whose action is refused because it is in a battle (restarted
mid-fight, or attacked) deals with the battle first: the hunter fights it
out, everyone else flees.

To add one: add its profile, then register it with a code from
https://spacemolt.com/dashboard:

```sh
bun run register <username> <empire> <registration_code>
```

## Mission runner

Keeps its 5 mission slots full of contracts that point the same way:

1. **Dock** at a station: repair and refuel, then **turn in** every mission
   whose objectives are met (and accept the next one in a storyline chain).
2. **Read the board** (at most every `boardRefreshMs` per station) and accept
   the best doable missions: deliveries and visits to policed systems within
   `maxJumps`, paying at least `missionMinCredits`, with time to get there
   (`missionTicksPerJump`). Ranked by credits per jump, with a bonus for
   destinations already on the route. Mining, combat, smuggling, salvage,
   community and rescue jobs are skipped for now (market practice is taken
   while bootstrapping, see above).
   Cargo no active mission needs is sold.
3. **Stock up**: goods a delivery needs and does not provide are bought here,
   if they cost less than the reward. Goods not sold here are bought at the
   cheapest charted station in range seen selling them (within
   `sourceMarketMaxAgeMs`, 2h): it flies there first as a pickup stop, and
   the detour counts against the mission's deadline and pay. With no source
   at all, the mission is abandoned.
4. **Fly** to the nearest unfinished objective and dock there. With nothing
   doable, it checks the next known station's board in range, else charts the
   nearest uncharted policed system in range, else waits.

A stop it docks at that doesn't count (the server wants another stop of that
mission first) is skipped until another objective of the mission completes,
so it doesn't bounce between the nearest such stops. Missions it didn't take
from a board this run (storyline jobs accepted as "next in chain", or ones
held over from an earlier run) are checked once against the board rules and
dropped if it can't do them, so they don't hold a slot forever.

A delivery with goods for several stations is handed in at the last one:
at each earlier stop its goods are left in that station's storage, which the
server counts. (The server shows such a stop as completed while the ship is
docked there with the goods aboard, and as open again once it leaves.) In a mission with sequential objectives only the first open
one is flown for. As a safety net, a mission that sends the ship to the same
stop `maxFruitlessTrips` (3) times without getting any further is abandoned
(a smuggling job is only left out until it advances, since its cargo would
become debt). A system is re-charted on arrival when the station the bot came
for isn't known to be there, so mobile stations are found where they moved.

Wealth widens the range (`wealthRange`): +2 jumps from 25k credits, +4 from
100k, on top of `maxJumps` and reach (not while bootstrapping).

## Explorer

The mission runner with role `explorer` takes exploration jobs whose
objectives are visits, docking circuits and (with a survey scanner fitted)
system surveys, plus market practice; jobs that need wormholes or data
recovery are skipped. Between jobs it reads other boards in range and charts
uncharted policed systems, which also feeds the shared map the other players
use. It needs no capital, so it doesn't bootstrap.

## Hunter

The combat pilot (`src/combat.ts`). It bootstraps the price of a shield
booster and repair kits, then:

1. **Docked**: repairs, sells loot (keeping repair kits), hands in finished
   jobs and takes combat jobs: creature hunts and pirate bounties up to
   `maxPirateTier`, never bounties on leviathans (it doesn't attack them;
   one held from before is abandoned). It keeps `combatRepairKits` aboard
   when it can afford them, and sets its home station as its respawn point.
   **Refit** (`src/arms.ts`): every weapon and defense module sold there is
   rated by what it adds to the fit's strength (firepower x hull and
   shields), in a free slot or replacing the weakest fitted one; the best
   by strength per credit that adds `combatUpgradeMinGain` (10%) and passes
   the fit check is bought, and the old module sold. Ammo-fed weapons are
   skipped. Shields count `combatShieldWeight` (1.5) times their points,
   since they recharge for free and hull costs repairs, and a weapon's damage
   counts `combatReachWeight` (25%) more per point of reach above 1, since
   it starts hitting sooner. When nothing worth having that it can afford is
   sold where it docks, it checks the `armoryShops` (6) nearest charted
   stations in range and flies to the best one (once per station and module). At a shipyard it commissions a bare hull of its empire that
   carries its modules and adds `combatHullMinGain` (50%) strength, then
   fetches it and moves everything across, like the miner's hulls. It
   never spends below the line that would send it back to bootstrapping.
   (Its bootstrap mining buys no mining hulls.)
2. **Hunting ground**: the nearest asteroid belt in range not checked in
   `huntRecheckMs`. Wildlife lives at belts; with a pirate bounty open, belts in
   lawless systems (where pirates roam) come first, otherwise it stays in
   policed space. Uncharted systems in range are charted on the way. While
   neither pirates nor finished jobs turn up, its reach widens and policed
   belts rank lower, so it gets to the lawless ones farther out.
3. **Picks a fight** from `get_nearby`. A pirate crew fights as one, so it
   counts every ship of the crew at the POI: it attacks only crews with no
   boss, at most `maxPirateCrew` ships and hull plus shields at most
   `pirateHpRatio` times its own. Creatures must be wild, unprotected, not
   already fighting and at most `creatureHpRatio` times its strength. Species
   named by an open hunt come first; with no hunt open, any small game will do
   (it drops hide and meat).
4. **Battle**: it advances until the target is within weapon reach (lasers
   don't fire from the outer ring), uses a repair kit below `combatKitBelow`
   hull and flees below `combatFleeBelow`. Then it loots its kills' wrecks and
   stays at the belt while there is quarry, returning to dock below
   `combatRepairBelow` hull, with a full hold or a finished job.
   A target it can't bring into reach within `combatChaseMs`, or one that
   leaves the battle alive (no wreck) or stays unhurt, has got away: it
   breaks off and leaves that species alone for `elusiveMs`. A creature that
   breaks off wounded and stays is simply attacked again, and one down to
   `nearlyDeadShare` (a quarter) of its hull or one volley is always a target.
   Before each fight it waits for shields to recharge to `combatShieldMin`
   (90%) of full, for at most `combatShieldWaitMs` (5 min), then looks again;
   a nearly dead creature is attacked at once.

When `huntTrialMs` (1h) of hunting earned under `huntMinIncome` (1,000cr/h),
it drops the hunts and bounties that got nowhere and runs missions within
`missionJumps` for `huntMissionsMs` (6h), then hunts again
(`src/hunterwork.ts`). Only pirates pay, so it hunts (and takes pirate
bounties) only while some player met pirates within its full reach in the last
`pirateSeenMs` (48h), and goes there first; sightings come from every player's
action log. Otherwise it stays on missions, looking again every
`huntProspectMs` (30 min), and every `huntScoutEveryMs` (6h) scouts for
pirates for up to `huntScoutMs` (1h): older sightings first, then lawless
belts, taking no jobs and leaving wildlife alone. Meeting some starts a hunt.
On missions it flies to far boards for
`hunterTripMinProfit` (2,000cr) instead of `boardTripMinProfit`, takes nothing
under `missionMinCredits`, and each rest after a dry tour that follows
another without earnings is twice as long, up to `hunterRestMaxMs` (4h). Those missions buy no cargo modules or hulls: its
money goes into its combat fit when it is back at hunting. A new hull ends
the missions and starts the hour over: what the old one earned says nothing
about it. Attacked
meanwhile, it still fights.

## Smuggler

The mission runner with role `smuggler` takes smuggling jobs first:

- **Courier runs** ("Quiet Delivery", "Border Job"): the fixer provides the
  contraband on accept, lent against a shared allowance (2,500cr to start,
  +250 per delivery). It takes one only if its `cargo_liability` fits what is
  left of the allowance, and never abandons one while its cargo is aboard:
  lost or undelivered cargo becomes fixer debt. A run whose cargo is gone
  (seized) is dropped, and debt is repaid when the wallet allows.
- **Black-market orders**: deliver contraband it sources itself. Taken like
  any delivery; dropped (at no cost) if the goods aren't sold where it was
  accepted.

Customs fine contraband at twice its value (`customsFineMultiplier`; every
empire bans the same 8 items), so it only takes a job if it could pay the
fine for everything it would carry: a fine it can't pay means 24h detention.
About 3-6% of jobs are caught, depending on the cargo (`customsRisk`), and a
caught one costs the goods on top of the fine: that share of three times their
value counts as a cost, and a job must pay `missionMinCredits` (200cr) beyond
it. That rules out most Starshine, and the worst paid jobs with other goods.

**Fallback work**: smuggling jobs are scarce on some boards, so it fills
slots with the mission runner's ordinary deliveries and visits, but always
keeps `smugglerOpenSlots` (2) slots free for the next smuggling job.

Players whose profile says `smuggles` (Dean, Solo and Skip) take smuggling
jobs by the same rules, but only when they have no other mission to run or
take. Courier runs need smuggling level 2: starter jobs like "No Questions
Asked" and "Across the Line" lead there.

Black-market orders, creature-part requests and other one-off offers carry
no `template_id`; every player accepts those by `mission_id` (`id`), which
is the only way the server finds them.
When the server refuses a job for a missing skill ("Smuggling missions require
smuggling level 1"), that kind of job (the first two words of its id, e.g.
`smuggling_black`) is skipped until the pilot has the level. Smuggling skill
trains by selling items through unofficial market channels.

The mission runner only accepts a delivery whose goods (not provided, not
aboard) are sold at the station it is docked at for less than the reward.
Cargo room counts each item's size (modules take several units: an ore
hopper takes 5). A delivery whose goods are bought out from under it, so that
what is left costs more than it pays, is dropped. Jobs taken from one board are judged together: cargo room and the cost of
goods add up across them, and goods aboard count toward one job only, both
when buying and when handing in. Goods with a catalog value of at least
`bidFloorValue` are never sold into bids paying under `bidFloorShare` of it:
they're listed instead.

Some missions charge credits on acceptance, which the board doesn't say. What
a player is charged is remembered by template for all players (also over a
restart, starting from `missionCharges`) and counts as a cost of the job.

Every player short of fuel for a jump refuels at a station in the system it
is in, or, with none there or no fuel left to fly to it, calls a Salvage Authority tow (`distress_signal`
type `tow`: a fee, and about 5 minutes waiting in place) and refuels where
the tug docks it. In-system flights take fuel too, so a route that would
leave under `arrivalFuelJumps` (one jump's worth) also gets a fuel stop, where
there is one. A route longer than a full tank lasts is flown in legs,
refuelling at charted stations on the way (or a short detour off it); when
none is in reach, a mission runner abandons the mission (a smuggling job is
left out instead) and leaves boards and systems there alone. It works this
out over the chart first (`fuelAfter`): missions with a stop or a pickup the
tank doesn't last for aren't taken, and such boards aren't flown to. Fuel
stops in lawless space, which may refuse a ship, count only if a player has
refuelled there. The hunter also heads back to dock below
`huntRefuelBelow` (half a tank). A station that refuses a player docking is
left out for `noDockMs` (7 days), also after a restart.

A POI that isn't where it was charted (mobile stations move between systems)
is left out for `poiGoneMs` or until a chart shows it again; with no station
left in the system or at home, it docks at the nearest known one.

Players share the boards they read: one that another player read within
`sharedBoardMs` (20 min) is judged without going there, and counts as read
when it has nothing for this player. A board with a likely job comes first; if
another player is on its way there, it is left to that player, and an unread
one comes later. A player's claim lasts `boardClaimMs` plus `boardClaimJumpMs`
per jump, or until it has read the board. After `tradeDryBoards` (2) empty
boards it takes a trade run if one is worth it.
After a dry tour (below), or with no board left to read, it also looks beyond
its range: it flies up to `boardTripJumps` (30) to a board another player read
within `sharedBoardMs`, at most every `boardTripMs` (30 min), when the jobs it
could take there should clear `boardTripMinProfit` after their goods and
`tradeJumpCost` per jump. It then works from there. Finding nothing after
all, it won't make such a trip to that board again for `boardTripRetryMs` (3h).
When a dry tour goes on for `dryTourBoards` more boards, it rests for `restMs`
(40 min) at the station within `restTripJumps` where players found most jobs,
instead of burning fuel: it re-reads that board, and leaves for a job another
player saw (clearing `restMinProfit`) or a trade run.

After `dryTourBoards` (6) boards in a row with nothing doable (mining
contracts and market practice left from bootstrapping don't count as work),
the tour is dry: it charts unknown systems out to its widened range first,
re-reads boards only every `dryBoardRefreshMs` (45 min) instead of circling
the same empty ones, and in between mines (and works mining contracts) for
`fallbackWorkMs` (30 min) at a time instead of waiting. Fallback work is
**trading** if a run is worth it (see below), else mining. Mining as fallback
work buys no mining kit (mission runners outfit for missions, see below) and
skips the miner's tours of other boards for mining contracts:
it just mines, and only ore some station in range bids for (other ore is
worth nothing to it). With no bid for any ore in range it waits instead.

## Ships and equipment

Every player reinvests what it earns. Miners and hunters are described in
their sections; **mission runners, explorers and smugglers** (`src/outfit.ts`)
look for upgrades when docked, at most every `refitEveryMs` (30 min) per
station, keeping `missionFloat` (10,000cr) as working capital:

- **Value**: a fit is worth the credits per hour it should earn
  (`missionRate`): more cargo takes more of the jobs on offer (with
  diminishing returns, up to `missionCargoCap`), more speed shortens jumps
  (`7 - speed` ticks each), less the fuel it burns. A purchase must pay for
  itself within `missionPaybackHours` (120h).
- **Modules**: cargo expanders and afterburners, sold here or up to
  `refitTripJumps` (3) jumps away. The server's fit preview gives the exact
  cargo, speed and fuel per jump. They go in a free slot, or replace an ore
  filter, a spare laser or a smaller module of their kind; the last mining
  laser goes too once the player holds `shedLasersAt` (5) times its bootstrap
  goal. Survey scanners stay.
- **Hulls**: bare hulls of its empire with at least as big a hold, for at most `missionHullShare` (half)
  of its credits. If a much better one is a single Piloting level away it
  saves up for that instead. A finished hull is fetched, and its empire's
  capital shipyard visited every `shipyardTripMs` (12h) when a better hull
  seems affordable, also with missions under way: not if one would expire
  meanwhile, and only after finishing any smuggling or courier jobs.
  A hull must have room for a fitted survey scanner (and a miner's laser).
  No modules are bought while a hull is on order, for up to `orderDragMs`
  (3h).
- **Orders** (`src/orders.ts`): a yard can stall on a material nobody sells
  there. After `orderPartsAfterMs` (30 min) mission runners buy missing parts
  sold nearby, for at most `orderPartsMarkup` (3) times their catalog value
  and `orderPartsShare` (half) of the ship's price, and bring them to the
  yard. With no mission to fly for, a player far away goes back to help when
  a missing part was on sale at the yard or nearby in the last day, at most
  every `orderReturnMs` (6h). An order that got no part for `orderStallMs` (12h) is cancelled, and
  that class isn't ordered again for a week.
- **Switching**: cargo is stored during the switch and taken aboard again.
  Nothing is bought while a smuggling job is open.

## Trading

`src/trader.ts` plans station-to-station runs from the markets every player
has read (the shared `World` keeps each station's best ask and bid per item),
reading charted stations' markets remotely when it has nothing recent
(`tradeMarketMaxAgeMs`, 20 min) among the `tradeStations` (12) nearest
stations in range. A run buys at one station's ask and sells into a bid at
another, or hauls goods the player stored earlier to a station that bids for
them, and must clear `tradeMinProfit` (500cr) after `tradeJumpCost` (100cr)
per jump; the best profit per jump wins. Contraband is never traded. Each
step flies one leg: buy (re-checking the ask on arrival) or withdraw, then
sell into the bid; anything the bid no longer takes is listed or stored.
When no run is worth it, it logs why (markets read, spreads, budget, and the
best run short of the threshold).

Goods are bought only for bids wanting `tradeMinBidQty` (3) units or more, not
counting what other players are already bringing there (`claimBuyer`).
The bid is read again just before buying. If it is gone on arrival, the goods
go to another bid in range (twice at most) or are listed: for `costFloorMs`
(3 days) they aren't sold under `costFloorShare` (90%) of what they cost.
A margin under `tradeFullMargin` (50%) gets only its share of the budget (at
10%, a fifth), so a vanished bid can't tie up much. Goods are listed at no more
than the median ask of other stations (`fairAsk`), and every `ordersTidyMs`
orders where a player docks that ask over `overpricedBy` times that are marked
down.

Mission runners also **survey** markets ahead of need: every
`tradeSurveyMs` (10 min) they read up to `tradeSurveyReads` (4) markets in
range not read lately, least recently read first. Station markets are kept
in the store (`station_markets`), so trading and goods sourcing have data
right after a restart.

- **Mission runners** trade as fallback work, spending at most
  `tradeBudgetShare` (25%) of their credits on a load and never going below
  the line that would send them back to bootstrapping. A run under way is
  finished even past the fallback window.
- **Hunters** do the same while on missions, and finish a run before they
  hunt again.
- **Miners** haul only stored ore (no buying): with an empty hold, every
  `haulCheckMs` (30 min) they look for a station in range that now bids for
  what they stored.

## Fuel

Fuel tax differs a lot by station: from half the fuel price to more than
the fuel itself. Every refuel records what a unit cost at that station, tax
included, shared by all players and kept in the store (`fuel_prices`,
first filled from the refuels already in `player_actions`). Each refuel
logs the station and the price per unit. Docked below `refuelBelow` (80%)
of the tank, a player fills up, unless fuel here costs over
`fuelPriceMargin` (25%) more than at another station within `maxJumps`:
then it doesn't refuel above `fuelReserve` (half a tank) and tops up only to
it below, leaving the rest for the cheap station. Stations it never refuelled
at are tried, so their price becomes known. Running short mid-route still
refuels in full wherever it is.

## Reach

A player that finds nothing to do looks further afield, and gets less picky,
the longer it lasts (`src/reach.ts`). Every `reachStepMs` (30 min) idle its
reach rises a level, each adding `roamJumps` (2) to its range; every
`reachDecayMs` (3h) of steady work brings it down one level again, so it
settles at the reach where there is work. A restart keeps the reach.

- **Mission runners** (up to `reachMaxLevel`, 5: +10 jumps) are idle while
  boards have nothing doable; a dry tour starts them at level 1. From level 1
  they take jobs paying half of `missionMinCredits` and the explorer takes
  ordinary deliveries and visits too; from level 2 any pay and the smuggler
  stops keeping slots free for smuggling jobs; from level 3 deliveries into
  lawless systems.
- **Miners** (up to `reachMaxLevelOther`, 2) are idle while their loads find
  no bids (they go to storage) or there is no ore to mine: belts, stations
  and contract boards further out come into range.
- **The hunter** (up to 2) is idle while every hunting ground in range was
  checked lately.

## Mining/trading bot

For a `miner` profile. While no belt in range is expected to pay
`minerMinIncome` (1,000cr/h) and all were checked lately, it runs missions
instead (`src/minerwork.ts`), like a mission runner with range
`missionJumps`, keeping its mining kit fitted. It does the same when `minerTrialMs` (1h) of
mining really earned less than `minerMinIncome`. After `minerMissionsMs` (6h) it
takes no new ones, finishes those it flies for and checks the belts again.


1. **Find ore**: picks the known asteroid belt within `maxJumps` of its home
   system (only in its empire's policed space) with the best
   expected credits per hour: measured mining speed and the belt's round trip
   to a station, times the value of the ore mix actually mined there, minus
   ores the fitted filters reject. Ore is priced at the best bid seen at a
   station in range (`sellBidsMaxAgeMs`), and a miner counts only as many units
   as that bid takes, less `sellJumpCost` per jump there; ore none of those markets bids for
   is worth nothing to a miner, so it leaves that ore alone (and waits docked
   if there is no other) unless a mining contract wants it; to a bootstrapping
   player it is worth `unbidValueShare` (20%) of its last price. It
   charts unknown systems and belts as it goes. Without a survey scanner, ore
   is only visible on arrival. What it learns is persisted when a database is
   configured (see [State](#state)); otherwise it re-charts after a restart.
2. **Mine** until the hold is full or the deposit gives out.
   **Mining contracts**: at each dock it turns in finished ones, then takes
   board missions to mine ores seen at belts in range (they count ore as it
   is mined, so it is still sold). While one is open, its ore is valued at
   the market price plus the reward per unit still owed, so the bot prefers
   belts that yield it. A contract the station won't take is flown back to
   the station that issued it. Contracts for ore no belt in range still has
   are abandoned (they have no deadline and would hold a slot forever), and
   with slots free it flies to read the board at another station in range
   every `contractTourMs` (30 min). When it last read each board is kept
   in the store (`player_board_reads`), so a restart doesn't send it round
   every board again. Each board read is logged with how many
   mining contracts it had and why any were skipped.
3. **Dock** where the cargo sells: the station in range seen bidding the most
   for it (bids seen at each dock in the last `sellBidsMaxAgeMs`, 3h), less
   `sellJumpCost` (100cr) per jump; with no bids known, the nearest station.
   There it repairs, refuels, then **sells**. It sells
   into buy orders at whatever they pay; the rest is listed as one sell order
   per item (undercutting the lowest ask), and anything more while that order
   is unsold goes to station storage, so the market isn't flooded. The first
   time it docks at a station each run, it cancels any older extra sell
   orders there, keeping the newest one per item.
4. **Upgrade**: picks upgrades dynamically, never spending below
   `creditReserve`. Every mining laser, cargo expander and ore extraction
   filter in the catalog is valued by the credits per hour it adds at the best
   belt in range, priced at the cheapest charted station in range. Filters
   (e.g. a magnetic ore separator, which skips iron) make each mining cycle
   take a more valuable ore at the same belt. The best one that adds at least
   `upgradeMinGain`, pays for itself within `maxPaybackHours` and passes the
   server's fit check (CPU, power, slots) is bought, making one trip to
   another station if needed. Replaced modules are sold. Mining power sums
   across fitted lasers, so a spare slot can take another laser.
5. **Hulls**: at a station with a shipyard, it quotes bare hulls of its
   empire (or neutral) classes its Piloting skill allows, valued by
   the credits per hour they would earn with the mining power and cargo they
   could carry, and commissions the best affordable one that adds at least
   `hullMinGain` and pays back within `maxPaybackHours`. The build runs while
   it mines; once built it flies there, moves its modules across (uninstall ->
   `switch_ship` -> withdraw from storage -> install) and leaves the old ship
   stored at that station. A finished ship is found in the fleet (`list_ships`:
   any stored hull bigger than the current one), not the commission list,
   which drops delivered commissions.

Ctrl+C finishes the current action and stops. Shared tunables are in
`src/config.ts`; per-player settings in `src/players.ts`.

## State

With `DATABASE_URL` set (Neon Postgres; `neon env pull` writes it to `.env`),
the bot loads what it has learned at startup and writes changes in the
background: charted systems, stations and belts, deposits, the ore mix mined at
each belt (per set of extraction filters), market prices, each station's
last market read (best ask and bid per item), and its measured mining speed. Every mining run is also recorded in `mining_runs`.

Every `statsEveryMs` (1h) each player logs a `stats:` line and writes a row
to `player_stats`: credits, credits gained in the period (and per hour),
idle time (waits with nothing to do), errors, and the time spent and credits
gained or lost per activity (`activity`, `activity_credits`; e.g.
`missions`, `trading`, `fallback mining`, `bootstrap`), to judge changes by
credits per hour:

```sql
SELECT player, date_trunc('day', sampled_at) AS day,
       sum(credits_delta) * 3600000 / sum(period_ms) AS credits_per_hour,
       sum(idle_ms)::float / sum(period_ms) AS idle_share, sum(errors) AS errors
FROM player_stats GROUP BY 1, 2 ORDER BY 2 DESC, 1;
```

Every `ledgerEveryMs` (15 min) each player's action log from the server
(`get_action_log`: trades, repairs, fees, fines, taxes, fights, missions) is
mirrored into `player_actions`; the first sync backfills the newest 1000
entries. It records what the server did to the player, not only what the bots
decided, so unexplained credit changes can be traced. Taxes, fines and
losses (a destroyed ship) also get a log line each; routine refuels and
repairs don't.

```sql
SELECT created_at, event_type, summary, data FROM player_actions
WHERE player = 'Cutt' AND created_at > now() - interval '1 day'
ORDER BY id;
```

- World knowledge is shared by all players, live: one in-process `World`
  (and one connection pool) serves every player, so a system one charts or
  a bid one sees is known to the others at once, with or without a
  database. Mining speed, runs, board reads and stations that refused
  docking are per player (the game username).
- What a player was up to is kept in `player_state`: its reach, and until when
  a miner or hunter runs missions instead. A restart carries on from there.
- Schema migrations live in `src/migrations.ts` and run at startup over
  `DATABASE_URL_UNPOOLED` (direct connection, advisory-locked so several bots
  can start at once). Normal queries use the pooled `DATABASE_URL`.
- If the database is unreachable at startup, the bot logs a warning and runs
  in memory. Failed writes are logged and don't stop the bot.

Without `DATABASE_URL` it behaves as before: everything in memory.

## Docker

```sh
docker build -t spacemolt .
docker run -d --name spacemolt --restart unless-stopped \
  --env-file .env spacemolt
```

The container is stateless: no volume is needed. Pass `DATABASE_URL` and
`DATABASE_URL_UNPOOLED` to persist state in Neon. `docker stop` shuts it down
cleanly. Run only one instance per key: it plays every profiled account.

Images are published to `ghcr.io/dannylongeuay/spacemolt` by
`.github/workflows/release-and-publish.yml`. On each push to `main`,
semantic-release cuts a version from
[conventional commits](https://www.conventionalcommits.org/) (`feat:` → minor,
`fix:` → patch). When it publishes a release, the image is built for amd64 and
arm64 and tagged `latest`, `X.Y.Z`, `X.Y` and `main-<sha>`.
