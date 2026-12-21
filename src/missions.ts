import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { isMining } from "./contracts.ts";
import { log, sleep } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import { chartCurrentSystem, dockAt, goToPoi, goToSystem } from "./nav.ts";
import type { Profile } from "./players.ts";
import { Reach } from "./reach.ts";
import { type Catalog, recordMarketPrices, sellCargo } from "./trade.ts";

type Commands = Account["commands"]["spacemolt"];
type Offer = NonNullable<
	Awaited<ReturnType<Commands["get_missions"]>>["structuredContent"]
>["missions"][number];
type Missions = {
	active: Active[];
	max_missions: number;
};
type Active = {
	mission_id: string;
	template_id?: string;
	title: string;
	type: string;
	percent_complete: number;
	expires_in_ticks: number;
	no_expiry?: boolean;
	rewards: { credits: number };
	objectives?: Progress[];
};
type Progress = {
	completed: boolean;
	current: number;
	required: number;
	description: string;
	type: string;
	item_id?: string;
	in_cargo?: number;
	system_id?: string;
	target_base?: string;
	target_player?: string;
};

/** Mission kinds the runner does not take: combat, smuggling, salvage, pooled. */
const UNSUPPORTED =
	/mining|(^|_)mine(_|$)|kill|bounty|patrol|combat|cull|hunt|pirate|smuggl|salvage|wreck|community|escort|rescue|distress/i;

/**
 * What the runner takes: "missions" (deliveries and visits), "smuggler"
 * (smuggling jobs only), "explorer" (exploration jobs: visits, docking
 * circuits and, with a survey scanner, surveys; plus market practice) or
 * "starter" (while bootstrapping: market practice and visit-only exploration
 * jobs, nothing that needs capital or kit).
 */
export type MissionMode = "missions" | "smuggler" | "explorer" | "starter";

/** Objective types of the market-practice jobs: trade any N units here. */
const MARKET_OBJECTIVE = /^(buy|sell)_item$/;
/** Objective types a starter exploration job may have: just go places. */
const VISIT_OBJECTIVE = /visit|dock_at_base/;
/** Objective types an explorer flies: visits, docking and system surveys. */
const EXPLORE_OBJECTIVE = /visit|dock_at_base|survey_system/;

/** Shared fixer-network account: courier cargo is lent against it. */
interface Fixer {
	/** Unpaid liability for courier cargo that was lost or never delivered. */
	debt: number;
	/** Allowance left for more courier cargo. */
	available: number;
}

/** Where an objective sends the ship. */
interface Destination {
	systemId?: string;
	baseId?: string;
}

/**
 * Mission runner: keeps mission slots full of deliveries and visits that point
 * the same way, flies the nearest unfinished objective, and turns missions in
 * at their destination. Combat, smuggling, salvage and community jobs are
 * skipped; a delivery's goods are bought at the station it was accepted at
 * when the mission does not provide them.
 *
 * As a smuggler (role "smuggler") it takes smuggling jobs first:
 * courier runs, whose contraband the fixer lends against a shared allowance,
 * and black-market orders, whose goods it must source. A courier run is never
 * abandoned while its cargo is aboard (lost cargo becomes fixer debt), only
 * jobs whose customs fine it could pay if caught are taken, and fixer debt is
 * repaid when it can afford to. With no smuggling job to take, it does
 * ordinary deliveries and visits as fallback work, keeping
 * `smugglerOpenSlots` mission slots free for smuggling jobs.
 */
export class MissionBot {
	private readonly home: string;
	/** When each station's board was last read, by base id. */
	private readonly boardReadAt = new Map<string, number>();
	/** Base each mission was accepted at, by mission id (this run). */
	private readonly acceptedAt = new Map<string, string>();
	/** Missions (template or mission ids) given up on: never re-accepted. */
	private readonly skip = new Set<string>();
	/** Jumps to systems from the current one, cleared every step. */
	private readonly routeCache = new Map<string, number | null>();
	/** Starter mode: visit jobs still have somewhere to go. */
	private starterPending = true;
	/** Takes smuggling jobs only (role "smuggler"). */
	private readonly smuggler: boolean;
	/** Fixer account as of the last board read. */
	private fixer: Fixer = { debt: 0, available: 0 };
	/** Courier runs whose cargo the fixer provided, by mission id (this run). */
	private readonly couriers = new Set<string>();
	/**
	 * Stops docked at that didn't count (the server wants another stop of the
	 * mission first): "mission:objective index" -> how many of the mission's
	 * objectives were complete then. Skipped until that number changes.
	 */
	private readonly stalled = new Map<string, number>();
	/** Active missions already checked against the board rules this run. */
	private readonly vetted = new Set<string>();
	/**
	 * Skill levels the server demanded, by kind of job (see `kindOf`): those
	 * jobs are skipped until the pilot has the level.
	 */
	private readonly skillGates = new Map<
		string,
		{ skill: string; level: number }
	>();
	/** Skill levels as of the last board read (only read once a gate exists). */
	private skills = new Map<string, number>();
	/**
	 * While filling slots: goods aboard already promised to accepted missions,
	 * cargo room their goods still need, and credits their goods will cost.
	 * (Offers were judged one at a time, so three deliveries could together
	 * need twice the hold.)
	 */
	private readonly reserved = new Map<string, number>();
	private pendingCargo = 0;
	private pendingCost = 0;
	/** Boards read in a row with nothing doable and no missions running. */
	private dryBoards = 0;
	/** How far afield it looks, and how picky it is (see `Reach`). */
	readonly reach = new Reach("doable missions");
	/**
	 * Other work for when there are no missions to run (index.ts: mining).
	 * Returns whether it took it up.
	 */
	fallback?: () => boolean;
	/** When it last turned to fallback work. */
	private lastFallback = 0;

	constructor(
		private readonly account: Account,
		private readonly profile: Profile,
		private readonly memory: Memory,
		private readonly catalog: Catalog,
		private readonly signal: AbortSignal,
		private readonly mode: MissionMode = profile.role === "smuggler" ||
		profile.role === "explorer"
			? profile.role
			: "missions",
	) {
		this.home = profile.homeSystem ?? account.location?.system_id ?? "unknown";
		this.smuggler = mode === "smuggler";
	}

	/** A market-practice job: buy or sell N units of anything here. */
	private isMarketJob(m: {
		objectives?: { type: string; item_id?: string }[];
	}): boolean {
		const objs = m.objectives ?? [];
		return (
			objs.length > 0 &&
			objs.every((o) => MARKET_OBJECTIVE.test(o.type) && !o.item_id)
		);
	}

	/** A job the starter mode takes: market practice or visits only. */
	private isStarterJob(m: {
		type: string;
		objectives?: { type: string; item_id?: string }[];
	}): boolean {
		if (isMining(m.type)) return false;
		const objs = m.objectives ?? [];
		return (
			this.isMarketJob(m) ||
			(objs.length > 0 && objs.every((o) => VISIT_OBJECTIVE.test(o.type)))
		);
	}

	private isSmuggling(m: { type: string }): boolean {
		return /smuggl/i.test(m.type);
	}

	/**
	 * Kind of job, for skill gates: the first two words of the mission id,
	 * e.g. "smuggling_black" for every black-market order whatever its station
	 * or goods ("smuggling_black_central_nexus_hot_cell~...").
	 */
	private kindOf(m: { mission_id: string }): string {
		return (m.mission_id.split("~")[0] ?? "").split("_").slice(0, 2).join("_");
	}

	private isContraband(itemId: string): boolean {
		const item = this.catalog.item(itemId);
		return !!item && "category" in item && item.category === "contraband";
	}

	/** What customs would fine for contraband aboard plus `extra` units. */
	private customsFine(extra: Record<string, number> = {}): number {
		let value = 0;
		const add = (id: string, n: number) => {
			if (this.isContraband(id))
				value += n * (this.catalog.item(id)?.base_value ?? 0);
		};
		for (const c of this.account.cargo ?? []) add(c.item_id, c.quantity);
		for (const [id, n] of Object.entries(extra)) add(id, n);
		return value * config.customsFineMultiplier;
	}

	private get s(): Commands {
		return this.account.commands.spacemolt;
	}

	private get here(): string | undefined {
		return this.account.location?.system_id ?? undefined;
	}

	private get dockedBase(): string | undefined {
		return this.account.location?.docked_at ?? undefined;
	}

	private freeCargo(): number {
		const s = this.account.ship;
		return s ? s.cargo_capacity - s.cargo_used : 0;
	}

	private inCargo(itemId: string): number {
		return (this.account.cargo ?? [])
			.filter((c) => c.item_id === itemId)
			.reduce((n, c) => n + c.quantity, 0);
	}

	/** Cargo space one unit of an item takes (modules take several). */
	private sizeOf(itemId: string): number {
		return this.catalog.item(itemId)?.size ?? 1;
	}

	/** Goods aboard not already promised to an accepted mission. */
	private spareInCargo(itemId: string): number {
		return Math.max(0, this.inCargo(itemId) - (this.reserved.get(itemId) ?? 0));
	}

	private clearReservations(): void {
		this.reserved.clear();
		this.pendingCargo = 0;
		this.pendingCost = 0;
	}

	/**
	 * Promise goods to a mission: what is aboard and spare first, the rest
	 * needs cargo room.
	 */
	private reserve(goods: { item: string; qty: number }[]): void {
		for (const { item, qty } of goods) {
			if (qty <= 0) continue;
			const aboard = Math.min(this.spareInCargo(item), qty);
			this.reserved.set(item, (this.reserved.get(item) ?? 0) + aboard);
			this.pendingCargo += (qty - aboard) * this.sizeOf(item);
		}
	}

	/**
	 * Systems this far from here are in range: the profile's range, widened
	 * as its reach grows while it finds nothing to do.
	 */
	private get range(): number {
		return this.profile.maxJumps + this.reach.jumps;
	}

	/** Least pay worth taking: halved at reach 1, anything from reach 2. */
	private get minPay(): number {
		const level = this.mode === "starter" ? 0 : this.reach.level;
		return level >= 2
			? 1
			: level >= 1
				? Math.round(config.missionMinCredits / 2)
				: config.missionMinCredits;
	}

	private stationOfBase(baseId: string): PoiInfo | undefined {
		return this.memory.pois().find((p) => p.baseId === baseId);
	}

	/** Jumps from here to a system (charted connections, else find_route). */
	private async jumps(systemId: string): Promise<number | null> {
		const here = this.here;
		if (!here || here === systemId) return 0;
		const key = `${here}>${systemId}`;
		if (this.routeCache.has(key)) return this.routeCache.get(key) ?? null;
		let n: number | null = null;
		try {
			const plan = (await this.s.find_route({ id: systemId }))
				.structuredContent;
			if (plan?.found)
				n = plan.route.filter((h) => h.system_id !== here).length;
		} catch {
			n = null;
		}
		this.routeCache.set(key, n);
		return n;
	}

	/** Owning empire of a system ("" = unclaimed, lawless). */
	private async empireOf(systemId: string): Promise<string> {
		const known =
			this.memory.empire(systemId) ?? this.memory.system(systemId)?.empire;
		if (known !== undefined) return known;
		const sc = (await this.s.inspect({ id: systemId }).catch(() => undefined))
			?.structuredContent as { system?: { empire?: string } } | undefined;
		const empire = sc?.system?.empire ?? "";
		this.memory.recordEmpire(systemId, empire);
		return empire;
	}

	private destOf(o: {
		system_id?: string;
		target_base?: string;
		target_base_id?: string;
	}): Destination {
		const baseId = o.target_base_id ?? o.target_base;
		const systemId =
			o.system_id ??
			(baseId ? this.stationOfBase(baseId)?.systemId : undefined);
		return { systemId, baseId };
	}

	private async missions(): Promise<Missions> {
		const sc = (await this.s.get_active_missions()).structuredContent as
			| { missions?: Missions }
			| undefined;
		return sc?.missions ?? { active: [], max_missions: 5 };
	}

	/** Why an offer is not taken, or undefined to take it. */
	private async rejectReason(offer: Offer): Promise<string | undefined> {
		if (this.skip.has(offer.template_id ?? offer.mission_id))
			return "given up before";
		const gate = this.skillGates.get(this.kindOf(offer));
		if (gate && (this.skills.get(gate.skill) ?? 0) < gate.level)
			return `needs ${gate.skill} ${gate.level}`;
		// A smuggler takes smuggling jobs by its own rules, and other jobs (its
		// fallback work) by the mission runner's.
		const smuggling = this.smuggler && this.isSmuggling(offer);
		if (this.mode === "starter") {
			if (!this.isStarterJob(offer)) return "not a starter job";
			if (offer.required_modules?.length)
				return `needs ${offer.required_modules.join(", ")}`;
			if (offer.rewards.credits < this.minPay)
				return `pays ${offer.rewards.credits}cr`;
			// Market practice needs no destination: it is done at any market.
			if (this.isMarketJob(offer)) return undefined;
		} else if (
			this.mode === "explorer" &&
			// From reach 1 an explorer takes ordinary deliveries and visits too.
			(this.reach.level < 1 ||
				this.isMarketJob(offer) ||
				/explor/i.test(offer.type))
		) {
			if (this.isMarketJob(offer))
				return offer.rewards.credits < this.minPay
					? `pays ${offer.rewards.credits}cr`
					: undefined;
			if (!/explor/i.test(offer.type)) return "not exploration";
			const objs = offer.objectives ?? [];
			const other = objs.find((o) => !EXPLORE_OBJECTIVE.test(o.type));
			if (other) return `objective ${other.type}`;
		} else if (
			!smuggling &&
			(UNSUPPORTED.test(offer.type) || UNSUPPORTED.test(offer.title))
		)
			return `type ${offer.type}`;
		if (offer.community) return "community";
		if (offer.cargo_liability) {
			if (!smuggling) return "smuggling";
			if (offer.cargo_liability > this.fixer.available)
				return "liability over fixer allowance";
		}
		if (offer.required_modules?.length)
			return `needs ${offer.required_modules.join(", ")}`;
		if (offer.rewards.credits < this.minPay)
			return `pays ${offer.rewards.credits}cr`;
		const objectives = offer.objectives ?? [];
		if (!objectives.length) return "no objectives";

		let units = 0;
		let farthest = 0;
		for (const o of objectives) {
			if (o.target_player) return "targets a player";
			if (!smuggling && UNSUPPORTED.test(o.type)) return `objective ${o.type}`;
			const dest = this.destOf(o);
			// Goods already aboard (e.g. left from an earlier run) need no room.
			if (o.item_id)
				units +=
					Math.max(0, (o.quantity ?? 0) - this.spareInCargo(o.item_id)) *
					this.sizeOf(o.item_id);
			// Goods are delivered to a station; anything else needs a system.
			if (o.item_id && !dest.baseId)
				return `objective ${o.type} has no target station`;
			if (!dest.systemId) return `objective ${o.type} has no destination`;
			const n = await this.jumps(dest.systemId);
			if (n === null) return `no route to ${dest.systemId}`;
			if (n > this.range) return `${n} jumps away`;
			// From reach 3 lawless destinations are fair game too.
			if (
				dest.systemId !== this.here &&
				this.reach.level < 3 &&
				!(await this.empireOf(dest.systemId))
			)
				return `${dest.systemId} is lawless`;
			farthest = Math.max(farthest, n);
		}
		// Provided goods also take cargo space.
		for (const [item, q] of Object.entries(offer.provided_items ?? {}))
			units += q * this.sizeOf(item);
		if (units > this.freeCargo() - this.pendingCargo)
			return `needs ${units} cargo space`;
		const goods = await this.goodsCost(offer);
		if (typeof goods === "string") return goods;
		if (this.smuggler) {
			// Contraband it would carry: provided, or bought for the order.
			const goods: Record<string, number> = { ...offer.provided_items };
			if (!offer.provided_items)
				for (const o of objectives)
					if (o.item_id)
						goods[o.item_id] = (goods[o.item_id] ?? 0) + (o.quantity ?? 0);
			const fine = this.customsFine(goods);
			if (fine > (this.account.credits ?? 0))
				return `customs fine ${fine}cr unaffordable`;
		}
		// 0 ticks means the offer never expires.
		if (
			offer.expires_in_ticks > 0 &&
			offer.expires_in_ticks < farthest * config.missionTicksPerJump
		)
			return "not enough time";
		return undefined;
	}

	/** Credits per jump, with a bonus for destinations already on the route. */
	private async score(
		offer: Offer,
		activeSystems: Set<string>,
	): Promise<number> {
		let jumps = 0;
		let shared = false;
		for (const o of offer.objectives ?? []) {
			const sys = this.destOf(o).systemId;
			if (!sys) continue;
			jumps = Math.max(jumps, (await this.jumps(sys)) ?? 0);
			if (activeSystems.has(sys)) shared = true;
		}
		return (offer.rewards.credits / (1 + jumps)) * (shared ? 1.5 : 1);
	}

	/** Destination systems of active missions' unfinished objectives. */
	private activeSystems(active: Active[]): Set<string> {
		const out = new Set<string>();
		for (const m of active)
			for (const o of m.objectives ?? [])
				if (!o.completed) {
					const sys = this.destOf(o).systemId;
					if (sys) out.add(sys);
				}
		return out;
	}

	/** Repair and refuel. Assumes docked. */
	private async service(): Promise<void> {
		const ship = this.account.ship;
		if (ship && ship.hull < ship.max_hull * config.repairBelow) {
			const r = await this.s.repair({}).catch(() => undefined);
			if (r) log.info(`repaired hull (${r.delta?.details?.cost ?? "?"}cr)`);
		}
		if (ship && ship.fuel < ship.max_fuel * config.refuelBelow) {
			const r = await this.s.refuel({}).catch(() => undefined);
			if (r) log.info(`refuelled (${r.delta?.details?.cost ?? "?"}cr)`);
		}
	}

	/** Sell cargo no active mission needs (e.g. leftovers of dropped ones). */
	private async sellSpare(missions: Missions): Promise<void> {
		const keep = new Set<string>();
		for (const m of missions.active)
			for (const o of m.objectives ?? []) if (o.item_id) keep.add(o.item_id);
		const spare = (this.account.cargo ?? []).some(
			(c) => c.quantity > 0 && !keep.has(c.item_id),
		);
		if (!spare) return;
		await sellCargo(this.account, this.memory, this.catalog, keep).catch(
			(err) =>
				log.info(
					`selling spare cargo: ${err instanceof Error ? err.message : err}`,
				),
		);
	}

	/** Turn in every mission that can be completed here. Returns how many. */
	private async turnIn(active: Active[]): Promise<number> {
		let done = 0;
		// Goods aboard count toward one mission only (see stockUp).
		const used = new Map<string, number>();
		for (const m of active) {
			const open = (m.objectives ?? []).filter((o) => !o.completed);
			const ready =
				m.percent_complete >= 100 ||
				open.every(
					(o) =>
						o.item_id &&
						(o.in_cargo ?? 0) - (used.get(o.item_id) ?? 0) >=
							o.required - o.current &&
						(!o.target_base || o.target_base === this.dockedBase),
				);
			if (!ready) continue;
			for (const o of open)
				if (o.item_id)
					used.set(
						o.item_id,
						(used.get(o.item_id) ?? 0) + o.required - o.current,
					);
			try {
				const r = (await this.s.complete_mission({ id: m.mission_id })).delta
					?.details;
				done++;
				const xp = Object.entries(r?.skill_xp_gained ?? {})
					.map(([k, v]) => `${v} ${k}`)
					.join(", ");
				log.info(
					`completed "${m.title}": +${r?.credits_earned ?? 0}cr${xp ? `, xp ${xp}` : ""} (credits ${this.account.credits})`,
				);
				if (r?.chain_next && this.mode !== "starter")
					await this.accept(r.chain_next, "next in chain");
				this.couriers.delete(m.mission_id);
			} catch (err) {
				// Not actually done yet (e.g. progress lags): try again later.
				log.info(
					`"${m.title}" not ready: ${err instanceof Error ? err.message : err}`,
				);
			}
		}
		return done;
	}

	/**
	 * Accept a mission by template id, or by mission id for one-off offers
	 * (`instance`: generated jobs like black-market orders and creature-part
	 * requests carry no template id, and the server only finds them by `id`).
	 * Returns the accepted mission's id, or undefined if it was refused.
	 */
	private async accept(
		id: string,
		why: string,
		instance = false,
		/** Kind of job (see `kindOf`), to remember a skill it turns out to need. */
		kind?: string,
	): Promise<string | undefined> {
		try {
			const r = (
				await this.s.accept_mission(instance ? { id } : { template_id: id })
			).delta?.details;
			log.info(`accepted "${r?.title ?? id}" (${why})`);
			if (r?.mission_id && this.dockedBase)
				this.acceptedAt.set(r.mission_id, this.dockedBase);
			return r?.mission_id ?? id;
		} catch (err) {
			log.info(
				`could not accept ${id}: ${err instanceof Error ? err.message : err}`,
			);
			const need = /require[sd]? (\w+) level (\d+)/i.exec(
				err instanceof Error ? err.message : String(err),
			);
			if (kind && need?.[1] && need[2]) {
				const gate = { skill: need[1].toLowerCase(), level: Number(need[2]) };
				this.skillGates.set(kind, gate);
				log.info(
					`skipping "${kind}" jobs until ${gate.skill} reaches level ${gate.level}`,
				);
			}
			this.skip.add(id);
			return undefined;
		}
	}

	/**
	 * Work open market-practice jobs at the docked station: buy the units the
	 * buy jobs need and sell the units the sell jobs need into bids, using the
	 * item that costs least to round-trip. Returns whether it traded.
	 */
	private async marketPractice(active: Active[]): Promise<boolean> {
		let buy = 0;
		let sell = 0;
		for (const m of active) {
			if (!this.isMarketJob(m)) continue;
			for (const o of m.objectives ?? []) {
				if (o.completed) continue;
				const left = o.required - o.current;
				if (o.type.startsWith("buy")) buy = Math.max(buy, left);
				else sell = Math.max(sell, left);
			}
		}
		if (!buy && !sell) return false;
		const market = this.account.commands.spacemolt_market;
		const items =
			(await market.view_market({}).catch(() => undefined))?.structuredContent
				?.items ?? [];
		const credits = this.account.credits ?? 0;

		// Cargo we already hold that someone bids for covers the sale.
		const held = sell
			? items.find(
					(i) => i.buy_quantity >= sell && this.inCargo(i.item_id) >= sell,
				)
			: undefined;
		const n = held ? buy : Math.max(buy, sell);
		const sellHere = held ? 0 : sell;
		let pick: { id: string; cost: number } | undefined;
		if (n > 0)
			for (const i of items) {
				if (i.best_sell <= 0 || i.sell_quantity < n) continue;
				if (sellHere && (i.best_buy <= 0 || i.buy_quantity < sellHere))
					continue;
				const size = this.catalog.item(i.item_id)?.size ?? 1;
				if (size * n > this.freeCargo()) continue;
				const cost = i.best_sell * n - i.best_buy * sellHere;
				if (i.best_sell * n > credits) continue;
				if (!pick || cost < pick.cost) pick = { id: i.item_id, cost };
			}
		if (n > 0 && !pick) {
			log.info(
				`market practice: nothing here to ${sellHere ? "buy and sell" : "buy"} ${n} of within ${credits}cr`,
			);
			return false;
		}
		try {
			if (pick) {
				await this.s.buy({ id: pick.id, quantity: n });
				log.info(`market practice: bought ${n} ${pick.id}`);
			}
			const sellId = held?.item_id ?? (sellHere ? pick?.id : undefined);
			if (sellId) {
				const r = await this.s.sell({ id: sellId, quantity: sell });
				log.info(
					`market practice: sold ${sell} ${sellId} (+${r.delta?.details?.total_earned ?? "?"}cr)`,
				);
			}
			return true;
		} catch (err) {
			log.info(`market practice: ${err instanceof Error ? err.message : err}`);
			return false;
		}
	}

	/**
	 * Starter jobs while bootstrapping, between mining steps. Docked, it turns
	 * in, reads the board, takes market-practice and visit-only jobs and works
	 * the market ones; then flies to the nearest open visit. Returns false
	 * when there is nothing for it to do, so the miner takes the step.
	 */
	private async starterStep(): Promise<boolean> {
		// Only look when docked anyway, or when visits are under way.
		if (!this.dockedBase && !this.starterPending) return false;
		let missions = await this.missions();
		if (this.dockedBase) {
			if (await this.turnIn(missions.active)) missions = await this.missions();
			if (await this.fillSlots(missions)) missions = await this.missions();
			if (await this.marketPractice(missions.active)) {
				missions = await this.missions();
				if (await this.turnIn(missions.active))
					missions = await this.missions();
			}
		}
		const visits = missions.active.filter(
			(m) => this.isStarterJob(m) && !this.isMarketJob(m),
		);
		const dest = await this.nextDestination(visits);
		this.starterPending = !!dest;
		if (!dest) return false;
		log.info(
			`starter job: heading to ${dest.baseId ? (this.stationOfBase(dest.baseId)?.name ?? dest.baseId) : dest.systemId}`,
		);
		await this.goTo(dest);
		return true;
	}

	/**
	 * Courier runs whose provided cargo is gone (seized by customs) can't be
	 * finished: abandon them now to free the slot. The loss is fixer debt
	 * either way.
	 */
	private async dropSeized(active: Active[]): Promise<boolean> {
		let dropped = false;
		for (const m of active) {
			if (!this.couriers.has(m.mission_id)) continue;
			const lost = (m.objectives ?? []).find(
				(o) =>
					!o.completed &&
					o.item_id &&
					o.current + this.inCargo(o.item_id) < o.required,
			);
			if (!lost) continue;
			log.warn(
				`"${m.title}": ${lost.item_id} no longer aboard (seized?); abandoning, the loss becomes fixer debt`,
			);
			this.couriers.delete(m.mission_id);
			this.skip.add(m.template_id ?? m.mission_id);
			await this.s.abandon_mission({ id: m.mission_id }).catch(() => {});
			dropped = true;
		}
		return dropped;
	}

	/** Repay fixer debt from the wallet when it leaves the reserve intact. */
	private async repayFixer(): Promise<void> {
		const debt = this.fixer.debt;
		if (debt <= 0 || (this.account.credits ?? 0) - debt < config.creditReserve)
			return;
		try {
			await this.account.commands.spacemolt_storage.deposit({
				target: "fixer:tab",
				item_id: "credits",
				quantity: debt,
			});
			log.info(`repaid ${debt}cr fixer debt`);
			this.fixer = { ...this.fixer, debt: 0 };
		} catch (err) {
			log.info(
				`repaying fixer debt: ${err instanceof Error ? err.message : err}`,
			);
		}
	}

	/**
	 * Buy goods that accepted deliveries need and the mission did not provide.
	 * A mission whose goods cannot be bought here at a profit is abandoned.
	 */
	private async stockUp(active: Active[]): Promise<void> {
		const market = this.account.commands.spacemolt_market;
		// Goods aboard go to one mission each: two jobs wanting the same item
		// must not both count the same units.
		const used = new Map<string, number>();
		for (const m of active) {
			for (const o of m.objectives ?? []) {
				// Only deliveries (goods to a station) are bought for.
				if (o.completed || !o.item_id || !o.target_base) continue;
				const want = o.required - o.current;
				const aboard = Math.min(
					want,
					Math.max(0, this.inCargo(o.item_id) - (used.get(o.item_id) ?? 0)),
				);
				used.set(o.item_id, (used.get(o.item_id) ?? 0) + want);
				const need = want - aboard;
				if (need <= 0) continue;
				let ok = false;
				if (need * this.sizeOf(o.item_id) > this.freeCargo())
					log.info(
						`no room for ${need} ${o.item_id} (size ${this.sizeOf(o.item_id)} each, ${this.freeCargo()} free)`,
					);
				else
					try {
						const est = (
							await market.estimate_purchase({
								item_id: o.item_id,
								quantity: need,
							})
						).structuredContent;
						if (
							est &&
							est.unfilled === 0 &&
							est.total_cost < m.rewards.credits &&
							(this.account.credits ?? 0) - est.total_cost >=
								config.creditReserve
						) {
							const before = this.inCargo(o.item_id);
							await this.s.buy({ id: o.item_id, quantity: need });
							const got = this.inCargo(o.item_id) - before;
							log.info(
								`bought ${got > 0 && got < need ? `${got} of ${need}` : need} ${o.item_id} for "${m.title}" (${est.total_cost}cr)`,
							);
							ok = true;
						}
					} catch (err) {
						log.info(
							`buying ${o.item_id}: ${err instanceof Error ? err.message : err}`,
						);
					}
				// Only give up where it was accepted: another station on the way
				// may simply not sell these goods.
				if (!ok && this.acceptedAt.get(m.mission_id) === this.dockedBase) {
					log.info(
						`abandoning "${m.title}": can't source ${need} ${o.item_id} here`,
					);
					this.skip.add(m.template_id ?? m.mission_id);
					await this.s.abandon_mission({ id: m.mission_id }).catch(() => {});
					break;
				}
			}
		}
	}

	/** Read the board here and fill free slots with the best missions. */
	private async fillSlots(missions: Missions): Promise<number> {
		const baseId = this.dockedBase;
		if (!baseId) return 0;
		const free = missions.max_missions - missions.active.length;
		if (free <= 0) return 0;
		const last = this.boardReadAt.get(baseId) ?? 0;
		if (Date.now() - last < config.boardRefreshMs) return 0;
		this.boardReadAt.set(baseId, Date.now());

		let offers: Offer[];
		try {
			const sc = (await this.s.get_missions()).structuredContent;
			offers = sc?.missions ?? [];
			const fixer = (sc as { fixer?: Fixer } | undefined)?.fixer;
			if (fixer) this.fixer = { debt: fixer.debt, available: fixer.available };
		} catch (err) {
			log.info(`no mission board: ${err instanceof Error ? err.message : err}`);
			return 0;
		}
		if (this.skillGates.size) await this.readSkills();
		// Goods already promised to running missions aren't spare.
		this.clearReservations();
		for (const m of missions.active)
			this.reserve(
				this.goodsOf(
					(m.objectives ?? [])
						.filter((o) => !o.completed)
						.map((o) => ({ ...o, quantity: o.required - o.current })),
				),
			);
		const route = this.activeSystems(missions.active);
		const doable: { offer: Offer; score: number }[] = [];
		const skipped = new Map<string, number>();
		for (const offer of offers) {
			const why = await this.rejectReason(offer);
			if (why) {
				// Group "3 jumps away", "pays 150cr" etc. by their wording.
				const key = why.replace(/\d+/g, "N");
				skipped.set(key, (skipped.get(key) ?? 0) + 1);
				continue;
			}
			doable.push({ offer, score: await this.score(offer, route) });
		}
		// A smuggler takes smuggling jobs first; other jobs are fallback work.
		doable.sort(
			(a, b) =>
				(this.smuggler
					? Number(this.isSmuggling(b.offer)) -
						Number(this.isSmuggling(a.offer))
					: 0) || b.score - a.score,
		);
		const reasons = [...skipped]
			.sort((a, b) => b[1] - a[1])
			.map(([why, n]) => `${n} ${why}`)
			.join("; ");
		log.info(
			`board: ${offers.length} missions, ${doable.length} doable, ${free} slot(s) free${reasons ? ` (skipped: ${reasons})` : ""}`,
		);
		let taken = 0;
		// Fallback work never fills the slots kept open for smuggling jobs
		// (until reach 2: then any job beats an empty slot).
		const kept = this.reach.level >= 2 ? 0 : config.smugglerOpenSlots;
		let fallbackRoom = Math.max(0, free - kept);
		for (const { offer } of doable) {
			if (taken >= free) break;
			const fallback = this.smuggler && !this.isSmuggling(offer);
			if (fallback && fallbackRoom <= 0) continue;
			// Each courier run takes its share of the fixer allowance.
			const liability = offer.cargo_liability ?? 0;
			if (liability > this.fixer.available) continue;
			// Judged alone it fit; with the jobs taken since, it may not.
			if (taken) {
				const why = await this.rejectReason(offer);
				if (why) {
					log.info(`passing on "${offer.title}" after all: ${why}`);
					continue;
				}
			}
			const cost = await this.goodsCost(offer);
			const id = offer.template_id ?? offer.mission_id;
			const missionId = await this.accept(
				id,
				`${offer.rewards.credits}cr, ${offer.type}${liability ? `, ${liability}cr liability` : ""}`,
				!offer.template_id,
				this.kindOf(offer),
			);
			if (!missionId) continue;
			this.vetted.add(missionId);
			taken++;
			this.reserve(this.goodsOf(offer.objectives ?? []));
			if (offer.provided_items)
				for (const [item, q] of Object.entries(offer.provided_items))
					this.pendingCargo += q * this.sizeOf(item);
			if (typeof cost === "number") this.pendingCost += cost;
			if (fallback) fallbackRoom--;
			if (offer.provided_items) {
				this.couriers.add(missionId);
				this.fixer.available -= liability;
			}
		}
		this.clearReservations();
		// A board with nothing for it while idle counts toward a dry tour.
		// Mining contracts and market practice left from bootstrapping are not
		// work it does: holding them still leaves it idle.
		const working = missions.active.filter(
			(m) => !isMining(m.type) && !this.isMarketJob(m),
		).length;
		this.dryBoards = taken || working ? 0 : this.dryBoards + 1;
		if (taken || working) this.reach.busy();
		else this.reach.idle();
		if (this.dryBoards === config.dryTourBoards) {
			this.reach.atLeast(1);
			log.info(
				`${this.dryBoards} boards in a row with nothing doable; roaming up to ${this.range} jumps`,
			);
		}
		return taken;
	}

	/** Refresh skill levels (for skill-gated kinds of job). */
	private async readSkills(): Promise<void> {
		const sc = (await this.s.get_skills().catch(() => undefined))
			?.structuredContent as
			| { skills?: Record<string, { level?: number }> }
			| undefined;
		for (const [id, s] of Object.entries(sc?.skills ?? {}))
			this.skills.set(id, s.level ?? 0);
	}

	/**
	 * What a delivery's goods cost here, or why it can't be stocked: goods it
	 * needs that it neither provides nor finds spare aboard must be for sale
	 * at this station for less than the reward, leaving the reserve after the
	 * goods of jobs already taken. (Unsourceable deliveries were otherwise
	 * accepted and dropped again at once.)
	 */
	private async goodsCost(offer: Offer): Promise<number | string> {
		if (offer.provided_items || !this.dockedBase) return 0;
		const need = new Map<string, number>();
		for (const o of offer.objectives ?? []) {
			if (!o.item_id || !o.target_base_id) continue;
			need.set(o.item_id, (need.get(o.item_id) ?? 0) + (o.quantity ?? 0));
		}
		let cost = 0;
		for (const [item, qty] of need) {
			const n = qty - this.spareInCargo(item);
			if (n <= 0) continue;
			const est = (
				await this.account.commands.spacemolt_market
					.estimate_purchase({ item_id: item, quantity: n })
					.catch(() => undefined)
			)?.structuredContent;
			if (!est || est.unfilled > 0) return "goods not sold here";
			cost += est.total_cost;
		}
		if (cost >= offer.rewards.credits) return "goods cost more than it pays";
		if (
			(this.account.credits ?? 0) - this.pendingCost - cost <
			config.creditReserve
		)
			return "can't afford its goods";
		return cost;
	}

	/** Goods an offer or mission has to deliver to a station, by item. */
	private goodsOf(
		objectives: {
			item_id?: string | null;
			quantity?: number;
			target_base?: string | null;
			target_base_id?: string | null;
		}[],
	): { item: string; qty: number }[] {
		return objectives
			.filter((o) => o.item_id && (o.target_base || o.target_base_id))
			.map((o) => ({ item: o.item_id as string, qty: o.quantity ?? 0 }));
	}

	/**
	 * Check active missions not taken from a board this run (storyline jobs
	 * accepted as "next in chain", and ones held over from an earlier run)
	 * against the board rules once, and drop those it can't do: they would
	 * otherwise hold a slot forever. Where goods come from isn't judged here
	 * (`stockUp` handles that), nor are pay, mining contracts and market
	 * practice from bootstrapping, or smuggling jobs (cargo aboard would
	 * become fixer debt). Returns whether it dropped any.
	 */
	private async vet(active: Active[]): Promise<boolean> {
		let dropped = false;
		for (const m of active) {
			if (this.vetted.has(m.mission_id)) continue;
			this.vetted.add(m.mission_id);
			const open = (m.objectives ?? []).filter((o) => !o.completed);
			if (!open.length || isMining(m.type) || this.isMarketJob(m)) continue;
			if (this.couriers.has(m.mission_id) || this.isSmuggling(m)) continue;
			const asOffer = {
				...m,
				objectives: open.map((o) => ({
					...o,
					quantity: o.required - o.current,
					target_base_id: o.target_base,
				})),
			} as unknown as Offer;
			this.clearReservations();
			const why = await this.rejectReason(asOffer);
			if (!why || /^(pays |given up|goods |can't afford)/.test(why)) continue;
			log.info(`abandoning "${m.title}": ${why}`);
			this.skip.add(m.template_id ?? m.mission_id);
			await this.s.abandon_mission({ id: m.mission_id }).catch(() => {});
			dropped = true;
		}
		return dropped;
	}

	/** The nearest unfinished objective's destination. */
	private async nextDestination(
		active: Active[],
	): Promise<Destination | undefined> {
		let best: { dest: Destination; n: number } | undefined;
		for (const m of active) {
			const objs = m.objectives ?? [];
			const done = objs.filter((o) => o.completed).length;
			for (const [i, o] of objs.entries()) {
				if (o.completed) continue;
				const dest = this.destOf(o);
				if (!dest.systemId) continue;
				const key = `${m.mission_id}:${i}`;
				// Docked at a stop (not a delivery) that still didn't count: the
				// server wants another stop first. Without this it would bounce
				// between the nearest such stops forever.
				if (!o.item_id && dest.baseId && dest.baseId === this.dockedBase) {
					if (this.stalled.get(key) !== done)
						log.info(
							`"${m.title}": docking at ${this.stationOfBase(dest.baseId)?.name ?? dest.baseId} didn't count yet; trying its other stops first`,
						);
					this.stalled.set(key, done);
				}
				if (this.stalled.get(key) === done) continue;
				const n = (await this.jumps(dest.systemId)) ?? Number.POSITIVE_INFINITY;
				// Already docked at a delivery's station: nothing more to fly to.
				if (dest.baseId && dest.baseId === this.dockedBase) continue;
				if (!best || n < best.n) best = { dest, n };
			}
		}
		return best?.dest;
	}

	/** Fly to a destination and dock at its station (or any station there). */
	private async goTo(dest: Destination): Promise<void> {
		if (!dest.systemId) return;
		if (this.here !== dest.systemId) {
			if (this.dockedBase) await this.s.undock();
			await goToSystem(this.account, this.memory, dest.systemId);
		}
		if (this.here && !this.memory.system(this.here))
			await chartCurrentSystem(this.account, this.memory);
		const station =
			(dest.baseId && this.stationOfBase(dest.baseId)) ||
			this.memory.stationsIn(dest.systemId)[0];
		if (!station) {
			log.info(`no station in ${dest.systemId}; objective reached in space`);
			return;
		}
		if (this.dockedBase === station.baseId) return;
		await goToPoi(this.account, this.memory, station.id);
		await dockAt(this.account, this.memory, station);
	}

	/**
	 * Nearest charted station in range whose board has not been read lately.
	 * After a dry tour, "lately" stretches to `dryBoardRefreshMs` so it stops
	 * circling the same empty boards.
	 */
	private async staleBoard(): Promise<PoiInfo | undefined> {
		const now = Date.now();
		const refresh =
			this.dryBoards >= config.dryTourBoards
				? config.dryBoardRefreshMs
				: config.boardRefreshMs;
		let best: { poi: PoiInfo; n: number } | undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || poi.baseId === this.dockedBase) continue;
			if (!this.memory.canDock(poi.baseId)) continue;
			if (now - (this.boardReadAt.get(poi.baseId) ?? 0) < refresh) continue;
			const n = await this.jumps(poi.systemId);
			if (n === null || n > this.range) continue;
			if (!(await this.empireOf(poi.systemId))) continue;
			if (!best || n < best.n) best = { poi, n };
		}
		return best?.poi;
	}

	/** Nearest known station it may dock at, in policed space. */
	private async nearestStation(): Promise<PoiInfo | undefined> {
		let best: { poi: PoiInfo; n: number } | undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || !this.memory.canDock(poi.baseId)) continue;
			const n = await this.jumps(poi.systemId);
			if (n === null || (best && n >= best.n)) continue;
			if (!(await this.empireOf(poi.systemId))) continue;
			best = { poi, n };
		}
		return best?.poi;
	}

	private async dockHere(): Promise<boolean> {
		if (this.dockedBase) return true;
		const here = this.here;
		if (here && !this.memory.system(here))
			await chartCurrentSystem(this.account, this.memory);
		const station =
			(here && this.memory.stationsIn(here)[0]) ||
			this.memory.stationsIn(this.home)[0] ||
			(await this.nearestStation());
		if (!station) return false;
		await goToPoi(this.account, this.memory, station.id);
		await dockAt(this.account, this.memory, station);
		return true;
	}

	/** One decision: hand in, take missions, fly, explore or wait. */
	async step(): Promise<void> {
		await this.tryStep();
	}

	/**
	 * One decision. In starter mode, returns false without acting when no
	 * starter job needs it (see `starterStep`).
	 */
	async tryStep(): Promise<boolean> {
		this.routeCache.clear();
		if (this.mode === "starter") return this.starterStep();
		const loc = this.account.location;
		if (loc?.system_id && !this.memory.system(loc.system_id))
			await chartCurrentSystem(this.account, this.memory);

		if (!(await this.dockHere())) {
			log.warn("no known station to dock at; waiting");
			await sleep(config.idleWaitMs, this.signal);
			return true;
		}
		await this.service();
		await recordMarketPrices(this.account, this.memory).catch(() => {});
		await this.sellSpare(await this.missions());

		let missions = await this.missions();
		if (await this.turnIn(missions.active)) missions = await this.missions();
		if (await this.dropSeized(missions.active))
			missions = await this.missions();
		if (await this.fillSlots(missions)) missions = await this.missions();
		if (await this.vet(missions.active)) missions = await this.missions();
		if (this.smuggler) await this.repayFixer();
		// Goods for deliveries (also ones held over from an earlier run), then
		// hand in whatever those goods completed.
		await this.stockUp(missions.active);
		await this.marketPractice(missions.active);
		missions = await this.missions();
		if (await this.turnIn(missions.active)) missions = await this.missions();

		const dest = await this.nextDestination(missions.active);
		if (dest) {
			log.info(
				`heading to ${dest.baseId ? (this.stationOfBase(dest.baseId)?.name ?? dest.baseId) : dest.systemId} (${missions.active.length}/${missions.max_missions} missions)`,
			);
			await this.goTo(dest);
			return true;
		}
		if (missions.active.length) {
			// Unfinished objectives with nowhere known to go: try handing the
			// mission in here, and drop it only if the server refuses. Missions
			// it keeps (mining, market practice, courier runs) don't hold it
			// here: it goes on to look for more work below.
			let handled = false;
			for (const m of missions.active) {
				if (m.objectives?.every((o) => o.completed)) continue;
				// Mining contracts from bootstrapping finish when it mines again.
				if (isMining(m.type)) continue;
				// Market practice from bootstrapping is done at any market.
				if (this.isMarketJob(m)) continue;
				// Abandoning a courier run with its cargo aboard makes the
				// cargo fixer debt: keep it until it can be delivered.
				if (this.couriers.has(m.mission_id) || /smuggl/i.test(m.type)) {
					log.info(`keeping "${m.title}": no route to its destination yet`);
					continue;
				}
				handled = true;
				if (await this.turnIn([{ ...m, percent_complete: 100 }])) continue;
				log.info(`abandoning "${m.title}": no reachable objective`);
				this.skip.add(m.template_id ?? m.mission_id);
				await this.s.abandon_mission({ id: m.mission_id }).catch(() => {});
			}
			if (handled) return true;
		}

		// Nothing to do here: look at another board, else wait for this one.
		// After a full tour of empty boards, new ground comes first: chart the
		// nearest unknown system (range widened by roamJumps) for new boards.
		const dry = this.dryBoards >= config.dryTourBoards;
		const unknown = dry ? await this.unchartedSystem() : undefined;
		if (unknown) {
			log.info(`nothing doable here; exploring ${unknown} for more boards`);
			await this.goTo({ systemId: unknown });
			return true;
		}
		// Then other work between tours of the boards.
		if (
			dry &&
			Date.now() - this.lastFallback >= config.dryBoardRefreshMs &&
			this.takeFallback()
		)
			return true;
		const next = await this.staleBoard();
		if (next) {
			log.info(`nothing doable here; checking the board at ${next.name}`);
			await this.goTo({ systemId: next.systemId, baseId: next.baseId });
			return true;
		}
		// No other board known: chart the nearest policed system in range.
		const uncharted = dry ? undefined : await this.unchartedSystem();
		if (uncharted) {
			log.info(`nothing doable here; exploring ${uncharted} for more boards`);
			await this.goTo({ systemId: uncharted });
			return true;
		}
		this.reach.idle();
		if (this.takeFallback()) return true;
		log.info("no doable missions in range; waiting");
		await sleep(config.idleWaitMs, this.signal);
		return true;
	}

	/** Turn to fallback work, if there is any. */
	private takeFallback(): boolean {
		if (!this.fallback?.()) return false;
		this.lastFallback = Date.now();
		return true;
	}

	/** Nearest uncharted, policed system within range of home. */
	private async unchartedSystem(): Promise<string | undefined> {
		// Breadth-first over charted connections from home.
		const dist = new Map([[this.home, 0]]);
		const queue = [this.home];
		const found: string[] = [];
		while (queue.length) {
			const id = queue.shift() as string;
			const d = dist.get(id) as number;
			const sys = this.memory.system(id);
			if (!sys) {
				found.push(id);
				continue;
			}
			if (d >= this.range) continue;
			for (const next of sys.connections) {
				if (dist.has(next)) continue;
				dist.set(next, d + 1);
				queue.push(next);
			}
		}
		for (const id of found) {
			if (this.skip.has(`system:${id}`)) continue;
			if (await this.empireOf(id)) return id;
			this.skip.add(`system:${id}`);
		}
		return undefined;
	}
}
