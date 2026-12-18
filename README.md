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
   is only visible on arrival, so what it learns is kept in `data/memory.json`.
2. **Mine** until the hold is full or the deposit gives out.
3. **Dock** at the nearest station: repair, refuel, then **sell**. It sells
   instantly when a bid is fair (≥ `fairBidRatio` of the lowest ask); the rest
   is listed as a sell order, undercutting the lowest ask.
4. **Upgrade**: works through the `upgrades` plan in order, never spending
   below `creditReserve`. Replaced modules are sold.

Ctrl+C finishes the current action and stops. All tunables are in
`src/config.ts`.
