import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";

type Commands = Account["commands"]["spacemolt"];
type Offer = NonNullable<
	Awaited<ReturnType<Commands["get_missions"]>>["structuredContent"]
>["missions"][number];
interface Active {
	mission_id: string;
	template_id?: string;
	title: string;
	type: string;
	percent_complete: number;
	issuing_base_id?: string;
	rewards: { credits: number };
	objectives?: {
		completed: boolean;
		current: number;
		required: number;
		item_id?: string;
		type: string;
	}[];
}

/** A mining contract: every objective is "mine N units of an ore". */
export const isMining = (type: string) => /mining|(^|_)mine(_|$)/i.test(type);

/**
 * Mining contracts for a miner: at each dock, turns in finished ones and
 * accepts new ones for ores it can mine in range. Progress counts ore as it
 * is mined, so the ore can still be sold. While a contract is open, its ore
 * is worth its reward per unit on top of the market price (see `bonus`), so
 * the miner prefers belts that yield it.
 */
export class MiningContracts {
	private active: Active[] = [];
	private maxMissions = 5;
	/** When the miner last set out to read each station's board, by base id. */
	private readonly tourAt = new Map<string, number>();
	/** Contracts (template or mission ids) given up on. */
	private readonly skip = new Set<string>();

	constructor(
		private readonly account: Account,
		private readonly memory: Memory,
		/** Ores still to be had at belts in range. */
		private readonly minableOres: () => Set<string>,
	) {}

	/**
	 * When a station's board was last read for contracts. Kept in Memory (and
	 * the store), so a restart doesn't send the miner round every board again.
	 */
	private readAt(baseId: string): number | undefined {
		return this.memory.boardReadAt(`contracts:${baseId}`);
	}

	private get s(): Commands {
		return this.account.commands.spacemolt;
	}

	/**
	 * A station in `stations` (nearest first) whose board hasn't been read for
	 * `contractTourMs`, when contract slots are free; else undefined.
	 */
	boardToCheck(stations: PoiInfo[]): PoiInfo | undefined {
		if (this.active.length >= this.maxMissions) return undefined;
		const now = Date.now();
		const stale = (m: Map<string, number>, id: string) =>
			now - (m.get(id) ?? 0) >= config.contractTourMs;
		const pick = stations.find(
			(p) =>
				p.baseId &&
				p.baseId !== this.account.location?.docked_at &&
				now - (this.readAt(p.baseId) ?? 0) >= config.contractTourMs &&
				// Don't retry a station we couldn't reach until the next tour.
				stale(this.tourAt, p.baseId),
		);
		if (pick?.baseId) this.tourAt.set(pick.baseId, now);
		return pick;
	}

	/** Extra credits per unit of an ore that open contracts still need. */
	bonus(itemId: string): number {
		let extra = 0;
		for (const m of this.active) {
			if (!isMining(m.type)) continue;
			const open = (m.objectives ?? []).filter((o) => !o.completed);
			const left = open.reduce((n, o) => n + (o.required - o.current), 0);
			if (left > 0 && open.some((o) => o.item_id === itemId))
				extra += m.rewards.credits / left;
		}
		return extra;
	}

	private async refresh(): Promise<void> {
		const sc = (await this.s.get_active_missions()).structuredContent as
			| { missions?: { active: Active[]; max_missions: number } }
			| undefined;
		this.active = sc?.missions?.active ?? [];
		this.maxMissions = sc?.missions?.max_missions ?? 5;
	}

	/**
	 * Turn in, then take new contracts. Assumes docked. Returns a station to
	 * fly to when a finished contract must be handed in where it was issued.
	 */
	async service(): Promise<PoiInfo | undefined> {
		await this.refresh();
		const detour = await this.turnIn();
		await this.dropUnminable();
		await this.take();
		return detour;
	}

	/**
	 * Abandon open contracts for ore no belt in range has any more: they have
	 * no deadline and would hold a slot forever. Nothing was provided, so
	 * abandoning costs nothing.
	 */
	private async dropUnminable(): Promise<void> {
		const ores = this.minableOres();
		let dropped = false;
		for (const m of this.active) {
			if (!isMining(m.type)) continue;
			const missing = (m.objectives ?? []).find(
				(o) => !o.completed && o.item_id && !ores.has(o.item_id),
			);
			if (!missing) continue;
			log.info(
				`abandoning contract "${m.title}": no ${missing.item_id} at belts in range`,
			);
			this.skip.add(m.template_id ?? m.mission_id);
			await this.s
				.abandon_mission({ id: m.mission_id })
				.then(() => {
					dropped = true;
				})
				.catch((err) =>
					log.info(
						`abandon failed: ${err instanceof Error ? err.message : err}`,
					),
				);
		}
		if (dropped) await this.refresh();
	}

	private async turnIn(): Promise<PoiInfo | undefined> {
		let detour: PoiInfo | undefined;
		let done = false;
		for (const m of this.active) {
			if (!isMining(m.type)) continue;
			const ready =
				m.percent_complete >= 100 ||
				(m.objectives ?? []).every((o) => o.completed);
			if (!ready) continue;
			try {
				const r = (await this.s.complete_mission({ id: m.mission_id })).delta
					?.details;
				done = true;
				log.info(
					`contract "${m.title}" done: +${r?.credits_earned ?? 0}cr (credits ${this.account.credits})`,
				);
			} catch (err) {
				log.info(
					`contract "${m.title}" not handed in: ${err instanceof Error ? err.message : err}`,
				);
				// Probably has to be handed in where it was issued.
				const issuer = m.issuing_base_id
					? this.memory.pois().find((p) => p.baseId === m.issuing_base_id)
					: undefined;
				if (issuer && issuer.baseId !== this.account.location?.docked_at)
					detour ??= issuer;
			}
		}
		if (done) await this.refresh();
		return detour;
	}

	private baseName(baseId: string): string {
		return this.memory.pois().find((p) => p.baseId === baseId)?.name ?? baseId;
	}

	private async take(): Promise<void> {
		const baseId = this.account.location?.docked_at;
		if (!baseId) return;
		const free = this.maxMissions - this.active.length;
		if (free <= 0) return;
		if (Date.now() - (this.readAt(baseId) ?? 0) < config.boardRefreshMs) return;
		this.memory.recordBoardRead(`contracts:${baseId}`);

		let offers: Offer[];
		try {
			offers = (await this.s.get_missions()).structuredContent?.missions ?? [];
		} catch (err) {
			log.info(
				`no mission board at ${this.baseName(baseId)}: ${err instanceof Error ? err.message : err}`,
			);
			return;
		}
		const ores = this.minableOres();
		/** Why a contract won't do, or undefined if it will. */
		const reject = (o: Offer): string | undefined => {
			if (this.skip.has(o.template_id ?? o.mission_id)) return "given up";
			if (o.community) return "community";
			if (o.cargo_liability) return "cargo liability";
			if (o.required_modules?.length) return "needs modules";
			if (o.rewards.credits < config.missionMinCredits) return "low pay";
			const objs = o.objectives ?? [];
			if (!objs.length) return "no objectives";
			const ore = objs.find((x) => !x.item_id || !ores.has(x.item_id));
			if (ore) return `no ${ore.item_id ?? "ore"} in range`;
			return undefined;
		};
		const mining = offers.filter((o) => isMining(o.type));
		const reasons = new Map<string, number>();
		const doable: Offer[] = [];
		for (const o of mining) {
			const why = reject(o);
			if (why) reasons.set(why, (reasons.get(why) ?? 0) + 1);
			else doable.push(o);
		}
		const picks = doable
			.sort((a, b) => b.rewards.credits - a.rewards.credits)
			.slice(0, free);
		const skipped = [...reasons].map(([r, n]) => `${n} ${r}`).join(", ");
		log.info(
			`board at ${this.baseName(baseId)}: ${offers.length} missions, ${mining.length} mining, ${doable.length} doable, ${free} slot(s) free${skipped ? ` (skipped: ${skipped})` : ""}`,
		);
		for (const o of picks) {
			const id = o.template_id ?? o.mission_id;
			try {
				// One-off offers have no template id: the server finds them by id.
				await this.s.accept_mission(
					o.template_id ? { template_id: id } : { id },
				);
				const what = (o.objectives ?? [])
					.map((x) => `${x.quantity ?? "?"} ${x.item_id}`)
					.join(", ");
				log.info(
					`took contract "${o.title}": mine ${what} for ${o.rewards.credits}cr (${o.expires_in_ticks} ticks)`,
				);
			} catch (err) {
				this.skip.add(id);
				log.info(
					`could not take "${o.title}": ${err instanceof Error ? err.message : err}`,
				);
			}
		}
		if (picks.length) await this.refresh();
	}
}
