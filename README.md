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

## Mining/trading bot

`bun start` runs an autonomous loop for the first account your key owns:

1. **Find ore**: picks the most valuable known asteroid belt within
   `maxJumps` of `homeSystem`, only in `allowedEmpire` (policed) space. It
   charts unknown systems and belts as it goes. Without a survey scanner, ore
   is only visible on arrival. What it learns is held in memory only; nothing
   is written to disk, so after a restart it re-charts nearby space.
2. **Mine** until the hold is full or the deposit gives out.
3. **Dock** at the nearest station: repair, refuel, then **sell**. It sells
   instantly when a bid is fair (≥ `fairBidRatio` of the lowest ask); the rest
   is listed as a sell order, undercutting the lowest ask.
4. **Upgrade**: picks upgrades dynamically, never spending below
   `creditReserve`. Every mining laser and cargo expander in the catalog is
   valued by its estimated throughput gain (from the bot's measured mining
   speed and trip time) per credit, priced at the cheapest charted station in
   range. The best one that adds at least `upgradeMinGain` and passes the
   server's fit check (CPU, power, slots) is bought, making one trip to
   another station if needed. Replaced modules are sold. Mining power sums
   across fitted lasers, so a spare slot can take another laser.
5. **Hulls**: at a station with a shipyard, it quotes bare hulls of
   `allowedEmpire` (or neutral) classes its Piloting skill allows, valued by
   the mining power and cargo they could carry, and commissions the best
   affordable one that adds at least `hullMinGain`. The build runs while it
   mines; once built it flies there, moves its modules across (uninstall ->
   `switch_ship` -> withdraw from storage -> install) and leaves the old ship
   stored at that station.

Ctrl+C finishes the current action and stops. All tunables are in
`src/config.ts`.

## Docker

```sh
docker build -t spacemolt .
docker run -d --name spacemolt --restart unless-stopped \
  --env-file .env spacemolt
```

The container is stateless: no volume is needed. `docker stop` shuts it down
cleanly. Run only one instance per game account.

Images are published to `ghcr.io/dannylongeuay/spacemolt` by
`.github/workflows/release-and-publish.yml`. On each push to `main`,
semantic-release cuts a version from
[conventional commits](https://www.conventionalcommits.org/) (`feat:` → minor,
`fix:` → patch). When it publishes a release, the image is built for amd64 and
arm64 and tagged `latest`, `X.Y.Z`, `X.Y` and `main-<sha>`.
