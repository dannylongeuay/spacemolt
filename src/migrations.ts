import { SQL } from "bun";

/**
 * Schema migrations, applied in order and recorded in schema_migrations.
 * Never edit a migration once released; add a new one.
 *
 * World tables (systems, pois, poi_yields, prices, empires) are knowledge
 * shared by every player. Player tables are keyed by the player's username.
 */
export const migrations: { version: number; name: string; sql: string }[] = [
	{
		version: 1,
		name: "initial schema",
		sql: `
			CREATE TABLE systems (
				id          text PRIMARY KEY,
				empire      text,
				connections jsonb NOT NULL DEFAULT '[]',
				pois        jsonb NOT NULL DEFAULT '[]',
				charted_at  timestamptz NOT NULL
			);

			CREATE TABLE pois (
				id        text PRIMARY KEY,
				system_id text NOT NULL,
				type      text NOT NULL,
				name      text NOT NULL,
				base_id   text,
				deposits  jsonb,
				seen_at   timestamptz
			);
			CREATE INDEX pois_system_id_idx ON pois (system_id);

			-- Ore mix mined at a belt, per set of fitted extraction filters
			-- (filter_key: sorted filtered resource ids joined by ',').
			-- Older runs are decayed: each run halves the existing units.
			CREATE TABLE poi_yields (
				poi_id     text NOT NULL REFERENCES pois (id) ON DELETE CASCADE,
				filter_key text NOT NULL DEFAULT '',
				item_id    text NOT NULL,
				units      double precision NOT NULL,
				updated_at timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (poi_id, filter_key, item_id)
			);

			-- Latest lowest ask seen per item.
			CREATE TABLE prices (
				item_id     text PRIMARY KEY,
				price       double precision NOT NULL,
				observed_at timestamptz NOT NULL
			);

			-- Owning empire per system from the galaxy map ('' = unclaimed).
			CREATE TABLE empires (
				system_id text PRIMARY KEY,
				empire    text NOT NULL
			);

			-- Measured seconds per unit mined, per player and mining power.
			CREATE TABLE player_mining_speed (
				player        text NOT NULL,
				power         integer NOT NULL,
				secs_per_unit double precision NOT NULL,
				updated_at    timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (player, power)
			);

			-- One row per mining run, for history and earnings analysis.
			CREATE TABLE mining_runs (
				id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
				player     text NOT NULL,
				poi_id     text,
				power      integer NOT NULL,
				filter_key text NOT NULL DEFAULT '',
				started_at timestamptz NOT NULL,
				ended_at   timestamptz NOT NULL,
				units      integer NOT NULL,
				mix        jsonb NOT NULL,
				worth      double precision NOT NULL
			);
			CREATE INDEX mining_runs_player_ended_idx ON mining_runs (player, ended_at DESC);
		`,
	},
	{
		version: 2,
		name: "board reads",
		sql: `
			-- When each player last read a station's mission board, per purpose
			-- (key, e.g. 'contracts:<base_id>'), so a restart doesn't re-read
			-- every board in range.
			CREATE TABLE player_board_reads (
				player  text NOT NULL,
				key     text NOT NULL,
				read_at timestamptz NOT NULL,
				PRIMARY KEY (player, key)
			);
		`,
	},
	{
		version: 3,
		name: "player stats",
		sql: `
			-- Each player's earnings and time use, sampled about hourly (see
			-- src/stats.ts): to judge changes by credits per hour, not by logs.
			CREATE TABLE player_stats (
				player        text NOT NULL,
				sampled_at    timestamptz NOT NULL,
				period_ms     bigint NOT NULL,
				credits       bigint NOT NULL,
				credits_delta bigint NOT NULL,
				idle_ms       bigint NOT NULL,
				errors        integer NOT NULL,
				-- ms per activity, e.g. {"missions": 1800000, "fallback mining": 900000}
				activity      jsonb NOT NULL DEFAULT '{}',
				PRIMARY KEY (player, sampled_at)
			);
		`,
	},
	{
		version: 4,
		name: "station markets",
		sql: `
			-- Each station's last market read (best ask and bid per item, see
			-- Quote in src/memory.ts), so trading and goods sourcing have data
			-- right after a restart.
			CREATE TABLE station_markets (
				base_id text PRIMARY KEY,
				read_at timestamptz NOT NULL,
				quotes  jsonb NOT NULL
			);
		`,
	},
	{
		version: 5,
		name: "player actions, credits per activity",
		sql: `
			-- Each player's action log from the server (get_action_log): every
			-- trade, repair, fee, fine, tax and fight, to audit where credits went.
			CREATE TABLE player_actions (
				player     text NOT NULL,
				id         bigint NOT NULL,
				created_at timestamptz NOT NULL,
				category   text NOT NULL,
				event_type text NOT NULL,
				summary    text NOT NULL,
				data       jsonb,
				PRIMARY KEY (player, id)
			);
			CREATE INDEX player_actions_by_time ON player_actions (player, created_at);
			-- Credits gained or lost per activity, alongside the time per activity.
			ALTER TABLE player_stats
				ADD COLUMN activity_credits jsonb NOT NULL DEFAULT '{}';
		`,
	},
	{
		version: 6,
		name: "fuel prices",
		sql: `
			-- What a unit of fuel cost at each station, tax included, from the
			-- last refuel there by any player (tax varies a lot by station).
			CREATE TABLE fuel_prices (
				base_id  text PRIMARY KEY,
				per_unit double precision NOT NULL,
				paid_at  timestamptz NOT NULL
			);
			-- Seed from the refuels already in the action log: units bought from
			-- the station (not free faction or ally fuel) and what they cost.
			INSERT INTO fuel_prices (base_id, per_unit, paid_at)
			SELECT DISTINCT ON (base_id) base_id, cost / units, created_at
			FROM (
				SELECT data->>'base_id' AS base_id,
					(data->>'total_cost')::double precision AS cost,
					(data->>'fuel')::int
						- coalesce((data->>'faction_fuel')::int, 0)
						- coalesce((data->>'ally_fuel')::int, 0) AS units,
					created_at
				FROM player_actions
				WHERE event_type = 'ship.refuel' AND data ? 'base_id'
					AND data ? 'fuel' AND data ? 'total_cost'
			) r
			WHERE units > 0 AND cost > 0
			ORDER BY base_id, created_at DESC;
		`,
	},
	{
		version: 7,
		name: "player state",
		sql: `
			-- What a player was up to, by key (e.g. 'reach.quarry', 'mode.hunter'),
			-- so a restart carries on instead of finding out again.
			CREATE TABLE player_state (
				player     text NOT NULL,
				key        text NOT NULL,
				value      jsonb NOT NULL,
				updated_at timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (player, key)
			);
		`,
	},
];

/** Arbitrary constant for the migration advisory lock. */
const LOCK_KEY = 7_242_911_001;

/**
 * Apply pending migrations. Use a direct (unpooled) connection: the advisory
 * lock is session-level, which a transaction-mode pooler can't hold. The lock
 * keeps several bots starting at once from migrating concurrently.
 */
export async function migrate(url: string): Promise<number[]> {
	const sql = new SQL(url, { max: 1 });
	try {
		await sql`SELECT pg_advisory_lock(${LOCK_KEY})`;
		await sql`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				version    integer PRIMARY KEY,
				name       text NOT NULL,
				applied_at timestamptz NOT NULL DEFAULT now()
			)`;
		const done = new Set(
			(await sql`SELECT version FROM schema_migrations`).map(
				(r: { version: number }) => r.version,
			),
		);
		const applied: number[] = [];
		for (const m of migrations) {
			if (done.has(m.version)) continue;
			await sql.begin(async (tx) => {
				await tx.unsafe(m.sql);
				await tx`INSERT INTO schema_migrations (version, name) VALUES (${m.version}, ${m.name})`;
			});
			applied.push(m.version);
		}
		await sql`SELECT pg_advisory_unlock(${LOCK_KEY})`;
		return applied;
	} finally {
		await sql.close();
	}
}
