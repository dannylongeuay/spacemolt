import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { errMsg, log } from "./log.ts";
import type { World } from "./memory.ts";

export type Commands = Account["commands"]["spacemolt"];

/** A mission offered on a station's board. */
export type Offer = NonNullable<
	Awaited<ReturnType<Commands["get_missions"]>>["structuredContent"]
>["missions"][number];

/** Progress on one objective of an accepted mission. */
export interface Objective {
	completed: boolean;
	current: number;
	required: number;
	description?: string;
	type: string;
	item_id?: string;
	in_cargo?: number;
	/** Units in our storage, where the server counts them. */
	in_storage?: number;
	system_id?: string;
	target_base?: string;
	target_player?: string;
	/** Pirate bounties: the tier of pirate wanted ("tier_2"). */
	pirate_tier?: string;
}

/** An accepted mission. */
export interface Active {
	mission_id: string;
	template_id?: string;
	title: string;
	type: string;
	percent_complete: number;
	expires_in_ticks?: number;
	no_expiry?: boolean;
	issuing_base_id?: string;
	/** Only the first incomplete objective advances. */
	sequential_objectives?: boolean;
	rewards: { credits: number };
	objectives?: Objective[];
}

export interface Missions {
	active: Active[];
	max_missions: number;
}

/** Shared fixer-network account: courier cargo is lent against it. */
export interface Fixer {
	/** Unpaid liability for courier cargo that was lost or never delivered. */
	debt: number;
	/** Allowance left for more courier cargo. */
	available: number;
}

/** A mining contract: every objective is "mine N units of an ore". */
export const isMining = (type: string) => /mining|(^|_)mine(_|$)/i.test(type);

/** Every objective met (the server may still refuse the hand-in here). */
export const isDone = (m: Active): boolean =>
	m.percent_complete >= 100 || (m.objectives ?? []).every((o) => o.completed);

/** The id a mission is given up under: its template, else the mission. */
export const skipKey = (m: { template_id?: string; mission_id: string }) =>
	m.template_id ?? m.mission_id;

/** Free mission slots. */
export const freeSlots = (m: Missions): number =>
	m.max_missions - m.active.length;

/** Counts reasons ("3 jumps away" and "5 jumps away" count as one). */
export class Tally {
	private readonly counts = new Map<string, number>();

	add(why: string): void {
		const key = why.replace(/\d+/g, "N");
		this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
	}

	/** "3 low pay; 1 community", most common first; "" when empty. */
	toString(): string {
		return [...this.counts]
			.sort((a, b) => b[1] - a[1])
			.map(([why, n]) => `${n} ${why}`)
			.join("; ");
	}
}

/**
 * One account's mission slots, shared by every bot that plays it (mining
 * contracts, starter jobs, the role's jobs): reads the active list and the
 * board, accepts, hands in and abandons.
 */
export class MissionDesk {
	/** Base each mission was accepted at, by mission id (this run). */
	readonly acceptedAt = new Map<string, string>();

	constructor(
		private readonly account: Account,
		/** Shares the boards it reads with the other players. */
		private readonly world?: World,
	) {}

	private get s(): Commands {
		return this.account.commands.spacemolt;
	}

	async missions(): Promise<Missions> {
		const sc = (await this.s.get_active_missions()).structuredContent as
			| { missions?: Partial<Missions> }
			| undefined;
		return {
			active: sc?.missions?.active ?? [],
			max_missions: sc?.missions?.max_missions ?? 5,
		};
	}

	/** The docked station's board (and fixer account), or undefined if none. */
	async readBoard(): Promise<{ offers: Offer[]; fixer?: Fixer } | undefined> {
		try {
			const sc = (await this.s.get_missions()).structuredContent;
			const fixer = (sc as { fixer?: Fixer } | undefined)?.fixer;
			const offers = sc?.missions ?? [];
			const here = this.account.location?.docked_at;
			if (here && sc) this.world?.recordBoard(here, offers);
			return {
				offers,
				fixer: fixer && { debt: fixer.debt, available: fixer.available },
			};
		} catch (err) {
			log.info(`no mission board: ${errMsg(err)}`);
			return undefined;
		}
	}

	/** Log what a board offered and why the rest was skipped. */
	logBoard(
		what: string,
		offers: number,
		doable: number,
		free: number,
		skipped: Tally,
		/** Station name, when worth saying. */
		where?: string,
	): void {
		const why = skipped.toString();
		log.info(
			`board${where ? ` at ${where}` : ""}: ${offers} missions, ${doable}${what ? ` ${what}` : ""} doable, ${free} slot(s) free${why ? ` (skipped: ${why})` : ""}`,
		);
	}

	/**
	 * Accept an offer, or a template id (e.g. the next job in a chain).
	 * One-off offers (black-market orders, creature-part requests) carry no
	 * template id: the server only finds them by mission id. Returns the
	 * accepted mission's id, or the server's refusal.
	 */
	async accept(
		offer: Pick<Offer, "template_id" | "mission_id"> | string,
		why: string,
	): Promise<{ missionId: string } | { error: string }> {
		const args =
			typeof offer === "string"
				? { template_id: offer }
				: offer.template_id
					? { template_id: offer.template_id }
					: { id: offer.mission_id };
		const id = typeof offer === "string" ? offer : skipKey(offer);
		try {
			const r = (await this.s.accept_mission(args)).delta?.details;
			log.info(`accepted "${r?.title ?? id}" (${why})`);
			const missionId = r?.mission_id ?? id;
			const here = this.account.location?.docked_at;
			if (here) this.acceptedAt.set(missionId, here);
			if (here) this.world?.recordJob(here);
			if (here && typeof offer !== "string" && !offer.template_id)
				this.world?.takeOffer(here, offer.mission_id);
			return { missionId };
		} catch (err) {
			log.info(`could not accept ${id}: ${errMsg(err)}`);
			return { error: errMsg(err) };
		}
	}

	/** Hand a mission in here. Returns the server's details, or undefined if refused. */
	async complete(m: Active) {
		try {
			const r = (await this.s.complete_mission({ id: m.mission_id })).delta
				?.details;
			const xp = Object.entries(r?.skill_xp_gained ?? {})
				.map(([k, v]) => `${v} ${k}`)
				.join(", ");
			log.info(
				`completed "${m.title}": +${r?.credits_earned ?? 0}cr${xp ? `, xp ${xp}` : ""} (credits ${this.account.credits})`,
			);
			this.acceptedAt.delete(m.mission_id);
			return r ?? ({} as NonNullable<typeof r>);
		} catch (err) {
			log.info(`"${m.title}" not handed in here: ${errMsg(err)}`);
			return undefined;
		}
	}

	/** Abandon a mission. Returns whether the server took it. */
	async abandon(m: Active, why: string): Promise<boolean> {
		log.info(`abandoning "${m.title}": ${why}`);
		try {
			await this.s.abandon_mission({ id: m.mission_id });
			this.acceptedAt.delete(m.mission_id);
			return true;
		} catch (err) {
			log.info(`abandon failed: ${errMsg(err)}`);
			return false;
		}
	}

	/**
	 * Mining contracts (taken while bootstrapping or mining as fallback work)
	 * only progress while mining: abandon them, least progress first, until
	 * `contractOpenSlots` slots are free for the role's jobs (`what`).
	 * Nothing was provided, so abandoning costs nothing. Returns whether it
	 * dropped any.
	 */
	async freeMiningSlots(missions: Missions, what: string): Promise<boolean> {
		let free = freeSlots(missions);
		const mining = missions.active
			.filter((m) => isMining(m.type))
			.sort((a, b) => a.percent_complete - b.percent_complete);
		let dropped = false;
		for (const m of mining) {
			if (free >= config.contractOpenSlots) break;
			if (
				await this.abandon(
					m,
					`mining contract at ${m.percent_complete}%; the slot is needed for ${what}`,
				)
			) {
				free++;
				dropped = true;
			}
		}
		return dropped;
	}
}
