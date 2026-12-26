import { SQL } from "bun";
import type { ActionEntry } from "./ledger.ts";
import { log } from "./log.ts";
import type {
	Deposit,
	PirateSighting,
	PoiInfo,
	Quote,
	SystemInfo,
} from "./memory.ts";
import { migrate } from "./migrations.ts";
import type { StatsSample } from "./stats.ts";

/** Everything the bot knows about the world, as loaded from the store. */
export interface WorldSnapshot {
	systems: SystemInfo[];
	pois: PoiInfo[];
	prices: { itemId: string; price: number; at: number }[];
	empires: Record<string, string>;
	markets: { baseId: string; at: number; quotes: Quote[] }[];
	fuelPrices: { baseId: string; perUnit: number }[];
	/** Where players last met pirates (from their action logs). */
	pirates?: PirateSighting[];
}

/** One finished mining run, for history. */
export interface MiningRun {
	poiId?: string;
	power: number;
	filterKey: string;
	startedAt: number;
	endedAt: number;
	units: number;
	mix: Record<string, number>;
	worth: number;
}

/** Writes to the shared world knowledge; see World. */
export interface WorldPersistence {
	saveSystem(sys: SystemInfo): Promise<void>;
	savePoiMeta(poi: PoiInfo): Promise<void>;
	saveDeposits(
		poiId: string,
		deposits: Deposit[],
		seenAt: number,
	): Promise<void>;
	addYield(
		poiId: string,
		filterKey: string,
		mined: Record<string, number>,
	): Promise<void>;
	savePrice(itemId: string, price: number, at: number): Promise<void>;
	saveEmpire(systemId: string, empire: string): Promise<void>;
	saveMarket(baseId: string, at: number, quotes: Quote[]): Promise<void>;
	saveFuelPrice(baseId: string, perUnit: number, at: number): Promise<void>;
}

/** Writes of one player's own state; see Memory and Perf. */
export interface PlayerPersistence {
	saveMiningSpeed(power: number, secsPerUnit: number): Promise<void>;
	saveRun(run: MiningRun): Promise<void>;
	saveBoardRead(key: string, at: number): Promise<void>;
	/** `value` is an object, by key (see `Memory.kept`). */
	saveState(key: string, value: object): Promise<void>;
	saveStats(s: StatsSample): Promise<void>;
	saveActions(entries: ActionEntry[]): Promise<void>;
}

const ts = (ms: number) => new Date(ms);
const ms = (d: Date | string | null | undefined) =>
	d ? new Date(d).getTime() : undefined;

/**
 * Postgres-backed store (Neon): one connection pool for the whole process.
 * World knowledge is shared by all players; per-player rows go through
 * `forPlayer` and are keyed by `player` (the game username).
 */
export class Store implements WorldPersistence {
	private constructor(private readonly sql: SQL) {}

	/**
	 * Migrate over the direct connection, then open a small pool on the
	 * pooled one. Prepared statements are off for the transaction-mode pooler.
	 */
	static async open(opts: { url: string; directUrl?: string }): Promise<Store> {
		const applied = await migrate(opts.directUrl ?? opts.url);
		if (applied.length) log.info(`applied migrations: ${applied.join(", ")}`);
		const sql = new SQL(opts.url, { max: 4, prepare: false, idleTimeout: 60 });
		return new Store(sql);
	}

	/** One player's own rows, over the same pool. */
	forPlayer(player: string): PlayerStore {
		return new PlayerStore(this.sql, player);
	}

	async close(): Promise<void> {
		await this.sql.close({ timeout: 5 });
	}

	async loadWorld(): Promise<WorldSnapshot> {
		const [systems, pois, yields, prices, empires, markets, fuel, pirates] =
			await Promise.all([
				this.sql`SELECT id, empire, connections, pois, charted_at FROM systems`,
				this
					.sql`SELECT id, system_id, type, name, base_id, deposits, seen_at FROM pois`,
				this.sql`SELECT poi_id, filter_key, item_id, units FROM poi_yields`,
				this.sql`SELECT item_id, price, observed_at FROM prices`,
				this.sql`SELECT system_id, empire FROM empires`,
				this.sql`SELECT base_id, read_at, quotes FROM station_markets`,
				this.sql`SELECT base_id, per_unit FROM fuel_prices`,
				// The entry names no system: it is where the player last jumped to.
				this.sql`
					SELECT j.data->>'to_system' AS system_id,
						j.data->>'arrival_poi' AS poi_id, a.created_at
					FROM player_actions a
					CROSS JOIN LATERAL (
						SELECT data FROM player_actions b
						WHERE b.player = a.player AND b.event_type = 'navigation.jumped'
							AND b.created_at <= a.created_at
						ORDER BY b.created_at DESC, b.id DESC LIMIT 1
					) j
					WHERE a.event_type = 'combat.pirate_attacking'
						AND a.created_at > now() - interval '7 days'
						AND j.data->>'to_system' IS NOT NULL
					ORDER BY a.created_at`,
			]);

		const byPoi = new Map<string, Record<string, Record<string, number>>>();
		for (const y of yields) {
			const mixes = byPoi.get(y.poi_id) ?? {};
			mixes[y.filter_key] ??= {};
			(mixes[y.filter_key] as Record<string, number>)[y.item_id] = y.units;
			byPoi.set(y.poi_id, mixes);
		}

		return {
			systems: systems.map((s: Record<string, unknown>) => ({
				id: s.id as string,
				empire: (s.empire as string | null) ?? undefined,
				connections: s.connections as string[],
				pois: s.pois as string[],
				chartedAt: ms(s.charted_at as Date) ?? 0,
			})),
			pois: pois.map((p: Record<string, unknown>) => ({
				id: p.id as string,
				systemId: p.system_id as string,
				type: p.type as string,
				name: p.name as string,
				baseId: (p.base_id as string | null) ?? undefined,
				deposits: (p.deposits as Deposit[] | null) ?? undefined,
				seenAt: ms(p.seen_at as Date | null),
				yields: byPoi.get(p.id as string),
			})),
			prices: prices.map((r: Record<string, unknown>) => ({
				itemId: r.item_id as string,
				price: r.price as number,
				at: ms(r.observed_at as Date) ?? 0,
			})),
			empires: Object.fromEntries(
				empires.map((e: { system_id: string; empire: string }) => [
					e.system_id,
					e.empire,
				]),
			),
			markets: markets.map((m: Record<string, unknown>) => ({
				baseId: m.base_id as string,
				at: ms(m.read_at as Date) ?? 0,
				quotes: m.quotes as Quote[],
			})),
			fuelPrices: fuel.map((f: Record<string, unknown>) => ({
				baseId: f.base_id as string,
				perUnit: f.per_unit as number,
			})),
			pirates: pirates.map((p: Record<string, unknown>) => ({
				systemId: p.system_id as string,
				poiId: (p.poi_id as string | null) ?? undefined,
				at: ms(p.created_at as Date) ?? 0,
			})),
		};
	}

	async saveSystem(sys: SystemInfo): Promise<void> {
		await this.sql`
			INSERT INTO systems (id, empire, connections, pois, charted_at)
			VALUES (${sys.id}, ${sys.empire ?? null}, ${this.sql.json(sys.connections)},
				${this.sql.json(sys.pois)}, ${ts(sys.chartedAt)})
			ON CONFLICT (id) DO UPDATE SET
				empire = EXCLUDED.empire, connections = EXCLUDED.connections,
				pois = EXCLUDED.pois, charted_at = EXCLUDED.charted_at`;
	}

	/** Name, type and station of a POI; leaves its deposits alone. */
	async savePoiMeta(poi: PoiInfo): Promise<void> {
		await this.sql`
			INSERT INTO pois (id, system_id, type, name, base_id)
			VALUES (${poi.id}, ${poi.systemId}, ${poi.type}, ${poi.name}, ${poi.baseId ?? null})
			ON CONFLICT (id) DO UPDATE SET
				system_id = EXCLUDED.system_id, type = EXCLUDED.type,
				name = EXCLUDED.name, base_id = EXCLUDED.base_id`;
	}

	/** Latest deposits seen at a POI; an older observation never overwrites a newer one. */
	async saveDeposits(
		poiId: string,
		deposits: Deposit[],
		seenAt: number,
	): Promise<void> {
		await this.sql`
			UPDATE pois SET deposits = ${this.sql.json(deposits)}, seen_at = ${ts(seenAt)}
			WHERE id = ${poiId} AND (seen_at IS NULL OR seen_at <= ${ts(seenAt)})`;
	}

	/** Add a run to a belt's ore mix, halving what was there (same rule as World). */
	async addYield(
		poiId: string,
		filterKey: string,
		mined: Record<string, number>,
	): Promise<void> {
		await this.sql.begin(async (tx) => {
			await tx`
				UPDATE poi_yields SET units = units / 2, updated_at = now()
				WHERE poi_id = ${poiId} AND filter_key = ${filterKey}`;
			for (const [itemId, units] of Object.entries(mined))
				await tx`
					INSERT INTO poi_yields (poi_id, filter_key, item_id, units)
					VALUES (${poiId}, ${filterKey}, ${itemId}, ${units})
					ON CONFLICT (poi_id, filter_key, item_id) DO UPDATE SET
						units = poi_yields.units + EXCLUDED.units, updated_at = now()`;
		});
	}

	async savePrice(itemId: string, price: number, at: number): Promise<void> {
		await this.sql`
			INSERT INTO prices (item_id, price, observed_at)
			VALUES (${itemId}, ${price}, ${ts(at)})
			ON CONFLICT (item_id) DO UPDATE SET
				price = EXCLUDED.price, observed_at = EXCLUDED.observed_at
			WHERE prices.observed_at <= EXCLUDED.observed_at`;
	}

	async saveMarket(baseId: string, at: number, quotes: Quote[]): Promise<void> {
		await this.sql`
			INSERT INTO station_markets (base_id, read_at, quotes)
			VALUES (${baseId}, ${ts(at)}, ${this.sql.json(quotes)})
			ON CONFLICT (base_id) DO UPDATE SET
				read_at = EXCLUDED.read_at, quotes = EXCLUDED.quotes
			WHERE station_markets.read_at <= EXCLUDED.read_at`;
	}

	async saveFuelPrice(
		baseId: string,
		perUnit: number,
		at: number,
	): Promise<void> {
		await this.sql`
			INSERT INTO fuel_prices (base_id, per_unit, paid_at)
			VALUES (${baseId}, ${perUnit}, ${ts(at)})
			ON CONFLICT (base_id) DO UPDATE SET
				per_unit = EXCLUDED.per_unit, paid_at = EXCLUDED.paid_at
			WHERE fuel_prices.paid_at <= EXCLUDED.paid_at`;
	}

	async saveEmpire(systemId: string, empire: string): Promise<void> {
		await this.sql`
			INSERT INTO empires (system_id, empire) VALUES (${systemId}, ${empire})
			ON CONFLICT (system_id) DO UPDATE SET empire = EXCLUDED.empire`;
	}
}

/** One player's rows (mining speed, runs, board reads), over the shared pool. */
export class PlayerStore implements PlayerPersistence {
	constructor(
		private readonly sql: SQL,
		readonly player: string,
	) {}

	async loadMiningSpeed(): Promise<Map<number, number>> {
		const rows = await this.sql`
			SELECT power, secs_per_unit FROM player_mining_speed
			WHERE player = ${this.player}`;
		return new Map(
			rows.map((r: { power: number; secs_per_unit: number }) => [
				r.power,
				r.secs_per_unit,
			]),
		);
	}

	/** When this player last read each mission board, by key (see Memory). */
	/** Highest action log id stored for this player (0: none). */
	async loadLastActionId(): Promise<number> {
		const [r] = await this.sql`
			SELECT coalesce(max(id), 0) AS id FROM player_actions WHERE player = ${this.player}`;
		return Number(r?.id ?? 0);
	}

	async saveActions(entries: ActionEntry[]): Promise<void> {
		for (const e of entries)
			await this.sql`
				INSERT INTO player_actions
					(player, id, created_at, category, event_type, summary, data)
				VALUES (${this.player}, ${e.id}, ${e.createdAt}, ${e.category},
					${e.eventType}, ${e.summary}, ${e.data ? this.sql.json(e.data) : null})
				ON CONFLICT (player, id) DO NOTHING`;
	}

	async loadBoardReads(): Promise<Map<string, number>> {
		const rows = await this.sql`
			SELECT key, read_at FROM player_board_reads WHERE player = ${this.player}`;
		return new Map(
			rows.map((r: { key: string; read_at: Date }) => [
				r.key,
				ms(r.read_at) ?? 0,
			]),
		);
	}

	async saveBoardRead(key: string, at: number): Promise<void> {
		await this.sql`
			INSERT INTO player_board_reads (player, key, read_at)
			VALUES (${this.player}, ${key}, ${ts(at)})
			ON CONFLICT (player, key) DO UPDATE SET read_at = EXCLUDED.read_at`;
	}

	async loadState(): Promise<Map<string, object>> {
		const rows = await this.sql`
			SELECT key, value FROM player_state WHERE player = ${this.player}`;
		return new Map(
			rows.map((r: { key: string; value: object }) => [r.key, r.value]),
		);
	}

	async saveState(key: string, value: object): Promise<void> {
		await this.sql`
			INSERT INTO player_state (player, key, value)
			VALUES (${this.player}, ${key}, ${this.sql.json(value)})
			ON CONFLICT (player, key) DO UPDATE SET
				value = EXCLUDED.value, updated_at = now()`;
	}

	async saveMiningSpeed(power: number, secsPerUnit: number): Promise<void> {
		await this.sql`
			INSERT INTO player_mining_speed (player, power, secs_per_unit)
			VALUES (${this.player}, ${power}, ${secsPerUnit})
			ON CONFLICT (player, power) DO UPDATE SET
				secs_per_unit = EXCLUDED.secs_per_unit, updated_at = now()`;
	}

	async saveStats(s: StatsSample): Promise<void> {
		await this.sql`
			INSERT INTO player_stats
				(player, sampled_at, period_ms, credits, credits_delta, idle_ms, errors,
				 activity, activity_credits)
			VALUES (${this.player}, ${ts(s.sampledAt)}, ${s.periodMs}, ${s.credits},
				${s.creditsDelta}, ${s.idleMs}, ${s.errors}, ${this.sql.json(s.activity)},
				${this.sql.json(s.activityCredits)})
			ON CONFLICT (player, sampled_at) DO NOTHING`;
	}

	async saveRun(run: MiningRun): Promise<void> {
		await this.sql`
			INSERT INTO mining_runs
				(player, poi_id, power, filter_key, started_at, ended_at, units, mix, worth)
			VALUES (${this.player}, ${run.poiId ?? null}, ${run.power}, ${run.filterKey},
				${ts(run.startedAt)}, ${ts(run.endedAt)}, ${run.units},
				${this.sql.json(run.mix)}, ${run.worth})`;
	}
}
