import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log } from "./log.ts";
import type { PirateSighting } from "./memory.ts";

/** One entry of the game's action log (see `get_action_log`). */
export interface ActionEntry {
	id: number;
	createdAt: string;
	category: string;
	eventType: string;
	summary: string;
	data?: Record<string, unknown>;
}

/**
 * Entry types worth a log line of their own: money going out that no bot
 * decision accounts for (taxes, fines, losses), matched on the type only:
 * routine summaries mention tax too (every refuel does).
 */
const NOTABLE =
	/^tax\.|fine|insur|upkeep|debt|seiz|confiscat|penalt|destroyed|respawn/i;
/** Routine costs the bots log themselves. */
const ROUTINE = new Set(["ship.refuel", "credits.service_fee"]);

/**
 * Mirrors a player's action log (every trade, repair, fee, fine, tax and
 * fight the server records) into the store, so where credits went can be
 * answered from Neon (`player_actions`) rather than from the bots' own
 * logs, which only cover what the bots decided. The first sync backfills
 * the newest `ledgerBackfillPages` pages; later ones fetch what is new.
 */
export class Ledger {
	/** The last jump in the log: where what follows happened. */
	private jumped?: { systemId: string; poiId?: string };

	constructor(
		private readonly account: Account,
		private readonly save: (entries: ActionEntry[]) => void,
		/** Highest id stored already (0: none). */
		private lastId: number,
		/** Told where pirates attacked this player. */
		private readonly onPirates?: (seen: PirateSighting) => void,
	) {}

	private notePirates(e: ActionEntry): void {
		const to = e.data?.to_system;
		if (e.eventType === "navigation.jumped" && typeof to === "string") {
			const poi = e.data?.arrival_poi;
			this.jumped = {
				systemId: to,
				poiId: typeof poi === "string" ? poi : undefined,
			};
		} else if (e.eventType === "combat.pirate_attacking" && this.jumped)
			this.onPirates?.({ ...this.jumped, at: Date.parse(e.createdAt) });
	}

	private async page(params: { since_id?: number; page?: number }): Promise<
		| {
				entries: ActionEntry[];
				hasMore: boolean;
				nextSinceId?: number;
		  }
		| undefined
	> {
		const sc = (
			await this.account.commands.spacemolt_social.get_action_log({
				...params,
				page_size: 100,
			})
		).structuredContent;
		if (!sc) return undefined;
		return {
			entries: sc.entries.map((e) => ({
				id: e.id,
				createdAt: e.created_at,
				category: e.category,
				eventType: e.event_type,
				summary: e.summary,
				data: e.data,
			})),
			hasMore: sc.has_more,
			nextSinceId: sc.next_since_id,
		};
	}

	/** Fetch and store what is new since the last sync. Returns the new entries. */
	async sync(): Promise<ActionEntry[]> {
		const got: ActionEntry[] = [];
		try {
			if (this.lastId === 0) {
				// Newest first: the recent past, page by page.
				for (let p = 1; p <= config.ledgerBackfillPages; p++) {
					const r = await this.page({ page: p });
					if (!r) break;
					got.push(...r.entries);
					if (!r.hasMore) break;
				}
			} else {
				let since = this.lastId;
				for (let i = 0; i < config.ledgerMaxPages; i++) {
					const r = await this.page({ since_id: since });
					if (!r?.entries.length) break;
					got.push(...r.entries);
					since = r.nextSinceId ?? Math.max(...r.entries.map((e) => e.id));
					if (!r.hasMore) break;
				}
			}
		} catch (err) {
			log.info(`action log: ${errMsg(err)}`);
		}
		const fresh = got.filter((e) => e.id > this.lastId);
		if (!fresh.length) return [];
		fresh.sort((a, b) => a.id - b.id);
		this.lastId = fresh[fresh.length - 1]?.id ?? this.lastId;
		this.save(fresh);
		log.info(`action log: ${fresh.length} new entries (${tally(fresh)})`);
		for (const e of fresh) this.notePirates(e);
		for (const e of fresh)
			if (!ROUTINE.has(e.eventType) && NOTABLE.test(e.eventType))
				log.info(`action log: ${e.createdAt} ${e.eventType}: ${e.summary}`);
		return fresh;
	}
}

/** "trading.sell 5, ship.repair 1", most frequent first. */
function tally(entries: ActionEntry[]): string {
	const n = new Map<string, number>();
	for (const e of entries) n.set(e.eventType, (n.get(e.eventType) ?? 0) + 1);
	return [...n]
		.sort((a, b) => b[1] - a[1])
		.map(([t, c]) => `${t} ${c}`)
		.join(", ");
}
