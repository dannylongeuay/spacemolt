import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import {
	type Active,
	type Fixer,
	freeSlots,
	isMining,
	type MissionDesk,
	type Missions,
	type Offer,
	skipKey,
	Tally,
} from "./desk.ts";
import { Shipyard } from "./hull.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import {
	addLinks,
	chartCurrentSystem,
	dockAt,
	fuelAfter,
	goToPoi,
	goToSystem,
	type Links,
	PoiGoneError,
	systemEmpire,
	UnreachableError,
} from "./nav.ts";
import { ShipOrders } from "./orders.ts";
import { MissionHulls, Outfitter } from "./outfit.ts";
import type { Pilot } from "./pilot.ts";
import { bootstrapGoal, capitals, type Profile } from "./players.ts";
import { Reach } from "./reach.ts";
import { idle } from "./stats.ts";
import {
	type Catalog,
	recordMarketPrices,
	sellCargo,
	tidyOrders,
} from "./trade.ts";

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

/** Why a mission is passed on that the tank doesn't last for. */
const NO_FUEL = "out of fuel range";

/** Where an objective sends the ship. */
interface Destination {
	systemId?: string;
	baseId?: string;
}

/** The next stop, and the mission it is for. */
interface Pick {
	dest: Destination;
	mission: Active;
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
 * `smugglerOpenSlots` mission slots free for smuggling jobs. Players whose
 * profile says `smuggles` take them by the same rules, but only with no other
 * mission to run or take.
 */
export class MissionBot {
	private readonly account: Account;
	private readonly profile: Profile;
	private readonly memory: Memory;
	private readonly catalog: Catalog;
	private readonly desk: MissionDesk;
	private readonly signal: AbortSignal;
	private readonly home: string;
	/** When each station's board was last read, by base id. */
	private readonly boardReadAt = new Map<string, number>();
	/** Missions (template or mission ids) given up on: never re-accepted. */
	private readonly skip = new Set<string>();
	/** Jumps to systems from the current one by `find_route`, cleared every step. */
	private readonly routeCache = new Map<string, number | null>();
	/** Jumps over charted connections from `localFrom`, cleared every step. */
	private local = new Map<string, number>();
	private localFrom?: string;
	/** Starter mode: visit jobs still have somewhere to go. */
	private starterPending = true;
	/** Takes smuggling jobs first (role "smuggler"). */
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
	/**
	 * Deliveries whose goods wait in storage at their target station, by
	 * "mission:objective index" (see `stage`).
	 */
	private readonly staged = new Set<string>();
	/**
	 * Trips per "mission>stop" since the mission last got further (see
	 * `pickDestination`).
	 */
	private readonly trips = new Map<string, { progress: number; n: number }>();
	/**
	 * Missions going nowhere that can't be abandoned (courier runs), by the
	 * progress they were left at: not flown for until that changes.
	 */
	private readonly parked = new Map<string, number>();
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
	readonly reach: Reach;
	/** Cargo and speed modules. */
	private readonly outfitter: Outfitter;
	/** What it looks for in a hull. */
	private readonly hulls: MissionHulls;
	/** Parts for a hull on order. */
	private readonly orders: ShipOrders;
	/** Hull commissions and swaps. */
	private readonly shipyard: Shipyard;
	/** When it last looked for upgrades at each station, by base id. */
	private readonly refitAt = new Map<string, number>();
	/** Where a finished hull waits, too far to fetch at once. */
	private hullAt?: PoiInfo;
	private shipyardTripAt = 0;
	/** When it last set out for a board beyond its range (see `boardTrip`). */
	private boardTripAt = 0;
	/** The board it set out for on such a trip, and trips that found nothing. */
	private boardTripTo?: string;
	/** Connections off the chart, from routes the server gave. */
	private readonly links: Links = new Map();
	private readonly wastedTrips = new Map<string, number>();
	/** Fuel a jump burns, as the server last said, and in which hull. */
	private jumpFuel?: { ship?: string; perJump?: number; at: number };
	/** Boards flown to on a dry tour since it last rested, and until when it rests. */
	private toured = 0;
	private restUntil?: number;
	/** How long the last rest was to be, and credits when it began. */
	private lastRest?: { ms: number; credits: number };
	/** Taking no smuggling or courier jobs: a shipyard trip is due (since `holdSince`). */
	private holdCargoJobs = false;
	private holdSince?: number;
	/** Jumps from here it works within (its range, widened by reach). */
	get workRange(): number {
		return this.range;
	}
	/**
	 * Other work for when there are no missions to run (index.ts: mining).
	 * Returns whether it took it up; with `tradeOnly`, only a trade run.
	 */
	fallback?: (tradeOnly?: boolean) => Promise<boolean>;
	/** Whether to take new missions (off while a miner winds them down). */
	takeJobs: () => boolean = () => true;
	/** Least a trip to a board beyond its range should earn. */
	tripMinProfit = config.boardTripMinProfit;
	/** Least pay it ever takes, however far its reach (see `minPay`). */
	leastPay = 1;
	/** Rests in a row without earnings double, up to this (see `rest`). */
	maxRestMs: number = config.restMs;
	/** Flying for a mission, as of the last step. */
	flying = false;
	/** When it last turned to fallback work. */
	private lastFallback = 0;

	constructor(
		private readonly pilot: Pilot,
		private readonly mode: MissionMode = pilot.profile.role === "smuggler" ||
		pilot.profile.role === "explorer"
			? pilot.profile.role
			: "missions",
	) {
		this.reach = new Reach(
			"doable missions",
			config.reachMaxLevel,
			pilot.memory.kept(`reach.${mode}`),
		);
		this.account = pilot.account;
		this.profile = pilot.profile;
		this.memory = pilot.memory;
		this.catalog = pilot.catalog;
		this.desk = pilot.desk;
		this.signal = pilot.signal;
		this.home = pilot.home;
		this.smuggler = mode === "smuggler";
		this.outfitter = new Outfitter(
			this.account,
			this.catalog,
			() => this.moduleShops(),
			() =>
				(this.account.credits ?? 0) >=
				config.shedLasersAt *
					(bootstrapGoal(this.profile) || config.bootstrapCredits),
			this.profile.role === "miner",
		);
		this.hulls = new MissionHulls(
			this.account,
			this.catalog,
			this.profile.empire,
			() => {
				const credits = this.account.credits ?? 0;
				return Math.min(
					credits - this.upgradeReserve,
					credits * config.missionHullShare,
				);
			},
			this.profile.role === "miner",
		);
		this.orders = new ShipOrders(this.account, this.catalog, this.memory, {
			budget: () => (this.account.credits ?? 0) - this.upgradeReserve,
			shops: () => this.moduleShops(),
		});
		this.shipyard = new Shipyard(
			this.account,
			this.catalog,
			this.memory,
			this.hulls,
			this.orders,
		);
		this.hulls.avoid = (id) => this.orders.avoid(id);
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

	/** A hunter's own bounty or hunt, held while it runs other missions. */
	private isHunt(m: { type: string }): boolean {
		return (
			this.profile.role === "hunter" &&
			/combat|bounty|hunt|pirate|kill/i.test(m.type)
		);
	}

	private isSmuggling(m: { type: string }): boolean {
		return /smuggl/i.test(m.type);
	}

	/** Takes smuggling jobs, first or when it has nothing else to do. */
	private get takesSmuggling(): boolean {
		return (
			this.smuggler || (!!this.profile.smuggles && this.mode !== "starter")
		);
	}

	/** The skill level a kind of job was refused for, while the pilot lacks it. */
	private skillGate(offer: Offer): string | undefined {
		const gate = this.skillGates.get(this.kindOf(offer));
		return gate && (this.skills.get(gate.skill) ?? 0) < gate.level
			? `needs ${gate.skill} ${gate.level}`
			: undefined;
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

	private contrabandValue(goods: Record<string, number>): number {
		let value = 0;
		for (const [id, n] of Object.entries(goods))
			if (this.isContraband(id))
				value += n * (this.catalog.item(id)?.base_value ?? 0);
		return value;
	}

	/** What customs would fine for contraband aboard plus `extra` units. */
	private customsFine(extra: Record<string, number> = {}): number {
		let value = this.contrabandValue(extra);
		for (const c of this.account.cargo ?? [])
			value += this.contrabandValue({ [c.item_id]: c.quantity });
		return value * config.customsFineMultiplier;
	}

	/** Goods a job has it carry: provided, or sourced for the order. */
	private cargoFor(offer: Offer): Record<string, number> {
		const goods: Record<string, number> = { ...offer.provided_items };
		if (!offer.provided_items)
			for (const o of offer.objectives ?? [])
				if (o.item_id)
					goods[o.item_id] = (goods[o.item_id] ?? 0) + (o.quantity ?? 0);
		return goods;
	}

	/**
	 * What customs cost a smuggling job on average (see `customsRisk`): the
	 * fine, and the goods, which are owed to the fixer or were paid for.
	 */
	private likelyLoss(offer: Offer): number {
		const goods = this.cargoFor(offer);
		const value = Math.max(
			offer.cargo_liability ?? 0,
			this.contrabandValue(goods),
		);
		const risks = Object.keys(goods).flatMap(
			(id) => config.customsRisk[id] ?? [],
		);
		const risk = risks.length ? Math.max(...risks) : config.customsRisk.default;
		return value * (config.customsFineMultiplier + 1) * risk;
	}

	private get here(): string | undefined {
		return this.pilot.here;
	}

	private get dockedBase(): string | undefined {
		return this.pilot.dockedBase;
	}

	/** Goods aboard not already promised to an accepted mission. */
	private spareInCargo(itemId: string): number {
		return Math.max(
			0,
			this.pilot.inCargo(itemId) - (this.reserved.get(itemId) ?? 0),
		);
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
			this.pendingCargo += (qty - aboard) * this.pilot.sizeOf(item);
		}
	}

	/**
	 * Systems this far from here are in range: the profile's range, widened
	 * as its reach grows while it finds nothing to do.
	 */
	private get range(): number {
		const jumps = this.profile.missionJumps ?? this.profile.maxJumps;
		return jumps + this.reach.jumps + this.wealthJumps;
	}

	/**
	 * Extra jumps a wealthy player ranges (fuel is no object): see
	 * `wealthRange`. Not while bootstrapping.
	 */
	private get wealthJumps(): number {
		if (this.mode === "starter") return 0;
		const credits = this.account.credits ?? 0;
		for (const [above, jumps] of config.wealthRange)
			if (credits >= above) return jumps;
		return 0;
	}

	/** Least pay worth taking: halved at reach 1, anything from reach 2. */
	private get minPay(): number {
		const level = this.mode === "starter" ? 0 : this.reach.level;
		const pay =
			level >= 2
				? 1
				: level >= 1
					? Math.round(config.missionMinCredits / 2)
					: config.missionMinCredits;
		return Math.max(pay, this.leastPay);
	}

	private stationName(baseId: string): string {
		return this.memory.stationOfBase(baseId)?.name ?? baseId;
	}

	/** Jumps from here to a system (charted connections, else find_route). */
	private async jumps(systemId: string): Promise<number | null> {
		const here = this.here;
		if (!here || here === systemId) return 0;
		// The charted map answers almost every query without a server call.
		if (this.localFrom !== here) {
			this.localFrom = here;
			this.local = this.memory.distances(here);
		}
		const known = this.local.get(systemId);
		if (known !== undefined) return known;
		const key = `${here}>${systemId}`;
		if (this.routeCache.has(key)) return this.routeCache.get(key) ?? null;
		let n: number | null = null;
		try {
			const plan = (await this.pilot.s.find_route({ id: systemId }))
				.structuredContent;
			if (plan?.found) addLinks(this.links, plan.route);
			if (plan?.found)
				n = plan.route.filter((h) => h.system_id !== here).length;
		} catch {
			n = null;
		}
		this.routeCache.set(key, n);
		return n;
	}

	/** Fuel a jump burns in this hull (undefined if the server won't say). */
	private async fuelPerJump(): Promise<number | undefined> {
		const ship = this.account.ship?.class_id;
		const last = this.jumpFuel;
		if (last && last.ship === ship && Date.now() - last.at < config.jumpFuelMs)
			return last.perJump;
		const here = this.here;
		const next = here && this.memory.system(here)?.connections[0];
		if (!next) return undefined;
		const plan = (
			await this.pilot.s.find_route({ id: next }).catch(() => undefined)
		)?.structuredContent;
		const perJump = plan?.fuel_per_jump || undefined;
		this.jumpFuel = { ship, perJump, at: Date.now() };
		return perJump;
	}

	/**
	 * Can the ship fly to these systems on its tank, refuelling on the way?
	 * In the order given if `inOrder`, else the nearest first, as
	 * `nextDestination` does. When the fuel a jump takes isn't known, yes.
	 */
	private canFly(
		stops: string[],
		{ inOrder = false, from = this.here, full = false } = {},
	): boolean {
		const perJump = this.jumpFuel?.perJump;
		const max = this.account.ship?.max_fuel;
		if (!perJump || !max || !from) return true;
		let at = from;
		let fuel = full ? max : (this.account.ship?.fuel ?? max);
		const left = [...stops];
		while (left.length) {
			const dist = this.memory.distances(at);
			const away = (id: string) => dist.get(id) ?? Number.POSITIVE_INFINITY;
			if (!inOrder) left.sort((a, b) => away(a) - away(b));
			const next = left.shift() as string;
			const rest = fuelAfter(
				this.memory,
				at,
				next,
				{ fuel, max, perJump },
				this.links,
			);
			if (rest === undefined) return false;
			fuel = rest;
			at = next;
		}
		return true;
	}

	/** Owning empire of a system ("" = unclaimed, lawless). */
	private empireOf(systemId: string): Promise<string> {
		return systemEmpire(this.account, this.memory, systemId);
	}

	private destOf(o: {
		system_id?: string;
		target_base?: string;
		target_base_id?: string;
	}): Destination {
		const baseId = o.target_base_id ?? o.target_base;
		const systemId =
			o.system_id ??
			(baseId ? this.memory.stationOfBase(baseId)?.systemId : undefined);
		return { systemId, baseId };
	}

	/**
	 * Why an offer is no job for this player whatever its goods and distance,
	 * undefined if those decide, or null to take it as it is.
	 */
	private kindReason(offer: Offer): string | null | undefined {
		if (this.skip.has(skipKey(offer))) return "given up before";
		const gate = this.skillGate(offer);
		if (gate) return gate;
		// A smuggler takes smuggling jobs by its own rules, and other jobs (its
		// fallback work) by the mission runner's.
		const smuggling = this.takesSmuggling && this.isSmuggling(offer);
		if (this.mode === "starter") {
			if (!this.isStarterJob(offer)) return "not a starter job";
			if (offer.required_modules?.length)
				return `needs ${offer.required_modules.join(", ")}`;
			if (offer.rewards.credits < this.minPay)
				return `pays ${offer.rewards.credits}cr`;
			// Market practice needs no destination: it is done at any market.
			if (this.isMarketJob(offer)) return null;
		} else if (
			this.mode === "explorer" &&
			!smuggling &&
			// From reach 1 an explorer takes ordinary deliveries and visits too.
			(this.reach.level < 1 ||
				this.isMarketJob(offer) ||
				/explor/i.test(offer.type))
		) {
			if (this.isMarketJob(offer))
				return offer.rewards.credits < this.minPay
					? `pays ${offer.rewards.credits}cr`
					: null;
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
		if (
			smuggling &&
			offer.rewards.credits - this.likelyLoss(offer) < config.missionMinCredits
		)
			return "pays too little for the customs risk";
		const objectives = offer.objectives ?? [];
		if (!objectives.length) return "no objectives";
		for (const o of objectives) {
			if (o.target_player) return "targets a player";
			if (!smuggling && UNSUPPORTED.test(o.type)) return `objective ${o.type}`;
			// Goods are delivered to a station; anything else needs a system.
			const dest = this.destOf(o);
			if (o.item_id && !dest.baseId)
				return `objective ${o.type} has no target station`;
			if (!dest.systemId) return `objective ${o.type} has no destination`;
		}
		return undefined;
	}

	/**
	 * Could an offer on another station's board, as some player read it, be a
	 * job for this one, and what would its goods cost and weigh? Rough, from
	 * what is known without going there; when in doubt it could, with `sure`
	 * false. Undefined if not.
	 */
	private estimate(
		offer: Offer,
		at: PoiInfo,
	): { cost: number; units: number; sure: boolean } | undefined {
		const why = this.kindReason(offer);
		if (why !== undefined)
			return why === null ? { cost: 0, units: 0, sure: false } : undefined;
		let sure = true;
		const dist = this.memory.distances(at.systemId);
		let farthest = 0;
		// Provided goods take cargo space too.
		let units = Object.entries(offer.provided_items ?? {}).reduce(
			(n, [item, q]) => n + q * this.pilot.sizeOf(item),
			0,
		);
		let cost = this.memory.world.charge(offer.template_id);
		let detour = 0;
		const stops: string[] = [];
		const pickups: string[] = [];
		for (const o of offer.objectives ?? []) {
			const { systemId } = this.destOf(o);
			if (!systemId) return undefined;
			// No charted route: only the server knows.
			const jumps = dist.get(systemId);
			if (jumps === undefined) sure = false;
			else if (jumps > this.range) return undefined;
			else farthest = Math.max(farthest, jumps);
			stops.push(systemId);
			if (this.reach.level < 3 && this.memory.empire(systemId) === "")
				return undefined;
			if (!o.item_id || offer.provided_items) continue;
			const n = (o.quantity ?? 0) - this.pilot.inCargo(o.item_id);
			if (n <= 0) continue;
			units += n * this.pilot.sizeOf(o.item_id);
			const market =
				at.baseId && this.memory.market(at.baseId, config.sourceMarketMaxAgeMs);
			if (!market) {
				sure = false;
				continue;
			}
			const here = market.get(o.item_id);
			const src = this.sourceFor(o.item_id, n, at.baseId, at.systemId);
			const enough = !!here?.ask && here.askQty >= n;
			const ask = (enough ? here.ask : src?.ask) ?? here?.ask;
			if (!ask) return undefined;
			// Too few for sale at that price: the rest costs more.
			if (!enough && !src) sure = false;
			cost += ask * n;
			if (!enough && src) {
				detour = Math.max(detour, src.n);
				pickups.push(src.poi.systemId);
			}
		}
		// As the board there will judge it (see `rejectReason`).
		if (
			offer.expires_in_ticks > 0 &&
			offer.expires_in_ticks < (farthest + detour) * config.missionTicksPerJump
		)
			return undefined;
		const flight = { from: at.systemId, full: true };
		if (
			!this.canFly(pickups, flight) ||
			!this.canFly(stops, {
				...flight,
				from: pickups.at(-1) ?? at.systemId,
				inOrder: !!offer.sequential_objectives,
			})
		)
			return undefined;
		return cost + detour * config.tradeJumpCost < offer.rewards.credits &&
			units <= (this.account.ship?.cargo_capacity ?? 0)
			? { cost, units, sure }
			: undefined;
	}

	/**
	 * What the jobs it could take from a board should earn after goods: the
	 * best ones that fit its free slots, hold and credits together. Counts
	 * only jobs whose cost is known.
	 */
	private boardWorth(offers: Offer[], at: PoiInfo, slots: number): number {
		let credits = (this.account.credits ?? 0) - config.creditReserve;
		let room = this.pilot.freeCargo();
		let worth = 0;
		const jobs = offers
			.flatMap((o) => {
				const e = this.estimate(o, at);
				const loss = this.isSmuggling(o) ? this.likelyLoss(o) : 0;
				return e?.sure
					? [{ ...e, profit: o.rewards.credits - e.cost - loss }]
					: [];
			})
			.sort((a, b) => b.profit - a.profit);
		for (const j of jobs) {
			if (slots <= 0) break;
			if (j.cost > credits || j.units > room) continue;
			slots--;
			credits -= j.cost;
			room -= j.units;
			worth += j.profit;
		}
		return worth;
	}

	/**
	 * With nothing to do in range: fly to a board farther off that another
	 * player found good jobs on lately, and work from there. While resting,
	 * boards in range count too. Returns whether it set out.
	 */
	private async boardTrip(
		missions: Missions,
		resting = false,
	): Promise<boolean> {
		const now = Date.now();
		const rested = now - this.boardTripAt >= config.boardTripMs;
		if (!rested && !resting) return false;
		// Lent or contraband goods aboard: those jobs come first.
		if (
			missions.active.some(
				(m) => this.isSmuggling(m) || this.couriers.has(m.mission_id),
			)
		)
			return false;
		const world = this.memory.world;
		let best: { poi: PoiInfo; n: number; net: number } | undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || poi.baseId === this.dockedBase) continue;
			if (!this.memory.canDock(poi.baseId)) continue;
			const seen = world.board(poi.baseId, config.sharedBoardMs);
			if (!seen || seen.at <= (this.boardReadAt.get(poi.baseId) ?? 0)) continue;
			if (world.boardClaimed(poi.baseId, this.player)) continue;
			if (
				now - (this.wastedTrips.get(poi.baseId) ?? 0) <
				config.boardTripRetryMs
			)
				continue;
			const n = await this.jumps(poi.systemId);
			if (n === null || n > config.boardTripJumps) continue;
			if (!this.canFly([poi.systemId])) continue;
			// Boards in range are `staleBoard`'s, unless it is resting.
			const near = n <= this.range;
			if (near ? !resting : !rested) continue;
			if (!(await this.empireOf(poi.systemId))) continue;
			const net =
				this.boardWorth(seen.offers, poi, freeSlots(missions)) -
				n * config.tradeJumpCost;
			if (net < (near ? config.restMinProfit : this.tripMinProfit)) continue;
			if (!best || net / (1 + n) > best.net / (1 + best.n))
				best = { poi, n, net };
		}
		if (!best) return false;
		const { poi, n, net } = best;
		if (n > this.range) this.boardTripAt = now;
		if (poi.baseId) world.claimBoard(poi.baseId, this.player, n);
		this.boardTripTo = poi.baseId;
		log.info(
			`nothing doable here; going to the board at ${poi.name}, ${n} jumps away (jobs there worth ~${Math.round(net)}cr)`,
		);
		await this.goToBoard(poi);
		return true;
	}

	/**
	 * After a dry tour that went on for `dryTourBoards` more boards: stay put
	 * for `restMs`, where players found most jobs, rather than burn fuel on
	 * more. Jobs known elsewhere and trade runs are still taken, and any job
	 * ends it (see `noteBoard`). Rests that follow one another without
	 * earnings double up to `maxRestMs`. Returns whether it is resting.
	 */
	private async rest(missions: Missions): Promise<boolean> {
		const now = Date.now();
		if (this.restUntil === undefined) {
			if (this.toured < config.dryTourBoards) return false;
			const credits = this.account.credits ?? 0;
			const last = this.lastRest;
			const ms =
				last && credits - last.credits < config.restMinProfit
					? Math.min(last.ms * 2, this.maxRestMs)
					: config.restMs;
			this.lastRest = { ms, credits };
			this.restUntil = now + ms;
			const here = this.dockedBase;
			const world = this.memory.world;
			const dist = this.memory.distances(
				this.here ?? this.home,
				config.restTripJumps,
			);
			let best: PoiInfo | undefined;
			let jobs = here ? world.jobsAt(here) : 0;
			for (const poi of this.memory.pois()) {
				if (!poi.baseId || !dist.has(poi.systemId)) continue;
				if (!this.memory.canDock(poi.baseId)) continue;
				if (this.memory.empire(poi.systemId) === "") continue;
				if (world.jobsAt(poi.baseId) <= jobs) continue;
				if (!this.canFly([poi.systemId])) continue;
				best = poi;
				jobs = world.jobsAt(poi.baseId);
			}
			log.info(
				`${this.toured} more boards with nothing doable: resting up to ${ms / 60_000} min${best ? ` at ${best.name}` : " here"}`,
			);
			if (best) {
				await this.goToBoard(best);
				return true;
			}
		}
		if (now >= this.restUntil) {
			this.restUntil = undefined;
			this.toured = 0;
			return false;
		}
		if (await this.boardTrip(missions, true)) return true;
		this.reach.idle();
		if (await this.fallback?.(true)) return true;
		await idle(config.idleWaitMs, this.signal);
		return true;
	}

	/** Fly to a station for its board; one out of the ship's reach counts as read. */
	private async goToBoard(poi: PoiInfo): Promise<void> {
		try {
			await this.goTo({ systemId: poi.systemId, baseId: poi.baseId });
		} catch (err) {
			if (!(err instanceof UnreachableError) || !poi.baseId) throw err;
			log.info(err.message);
			this.boardReadAt.set(poi.baseId, Date.now());
		}
	}

	/** Why an offer is not taken, or undefined to take it. */
	private async rejectReason(offer: Offer): Promise<string | undefined> {
		const why = this.kindReason(offer);
		if (why !== undefined) return why ?? undefined;
		const objectives = offer.objectives ?? [];
		let units = 0;
		let farthest = 0;
		for (const o of objectives) {
			const dest = this.destOf(o);
			// Goods already aboard (e.g. left from an earlier run) need no room.
			if (o.item_id)
				units +=
					Math.max(0, (o.quantity ?? 0) - this.spareInCargo(o.item_id)) *
					this.pilot.sizeOf(o.item_id);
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
			units += q * this.pilot.sizeOf(item);
		if (units > this.pilot.freeCargo() - this.pendingCargo)
			return `needs ${units} cargo space`;
		const goods = await this.goodsCost(offer);
		if (typeof goods === "string") return goods;
		// A pickup stop elsewhere first: allow for the detour.
		farthest += goods.detour;
		if (this.takesSmuggling) {
			const fine = this.customsFine(this.cargoFor(offer));
			if (fine > (this.account.credits ?? 0))
				return `customs fine ${fine}cr unaffordable`;
		}
		// Out by way of where its goods are sold, then to its stops.
		if (
			!this.canFly(goods.pickups) ||
			!this.canFly(
				objectives.flatMap((o) => this.destOf(o).systemId ?? []),
				{
					inOrder: !!offer.sequential_objectives,
					...(goods.pickups.length
						? { from: goods.pickups.at(-1), full: true }
						: {}),
				},
			)
		)
			return NO_FUEL;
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
		const pay = this.isSmuggling(offer)
			? offer.rewards.credits - this.likelyLoss(offer)
			: offer.rewards.credits;
		return (pay / (1 + jumps)) * (shared ? 1.5 : 1);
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

	/** Sell cargo no active mission needs (e.g. leftovers of dropped ones). */
	private async sellSpare(missions: Missions): Promise<void> {
		const keep = new Set<string>(this.orders.held());
		// A hunter's repair kits are for its fights.
		if (this.profile.role === "hunter") keep.add("repair_kit");
		for (const m of missions.active)
			for (const o of m.objectives ?? []) if (o.item_id) keep.add(o.item_id);
		const spare = (this.account.cargo ?? []).some(
			(c) => c.quantity > 0 && !keep.has(c.item_id),
		);
		if (!spare) return;
		await sellCargo(this.account, this.memory, this.catalog, keep).catch(
			(err) => log.info(`selling spare cargo: ${errMsg(err)}`),
		);
	}

	/** Turn in every mission that can be completed here. Returns how many. */
	private async turnIn(active: Active[]): Promise<number> {
		let done = 0;
		// Goods aboard count toward one mission only (see stockUp).
		const used = new Map<string, number>();
		for (const m of active) {
			// Goods already left in storage at their target count as delivered.
			const open = (m.objectives ?? []).filter(
				(o, i) => !o.completed && !this.staged.has(`${m.mission_id}:${i}`),
			);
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
			// Refused: not actually done yet (e.g. progress lags); try later.
			const r = await this.desk.complete(m);
			if (!r) continue;
			done++;
			this.couriers.delete(m.mission_id);
			if (r.chain_next && this.mode !== "starter")
				await this.accept(r.chain_next, "next in chain");
		}
		return done;
	}

	/**
	 * Deliveries to several stations: the server takes a mission only when
	 * all of it is there, but counts goods in storage at each target station.
	 * So leave this station's goods in its storage, and hand the mission in at
	 * the last stop. Smuggling jobs are left alone (lost cargo is debt).
	 *
	 * While docked at a delivery's station with its goods aboard, the server
	 * shows it as completed, and as open again once the ship leaves: so go by
	 * the goods, not by `completed`.
	 */
	private async stage(active: Active[]): Promise<void> {
		const here = this.dockedBase;
		if (!here) return;
		for (const m of active) {
			if (this.couriers.has(m.mission_id) || this.isSmuggling(m)) continue;
			const objs = m.objectives ?? [];
			const waiting = (i: number) =>
				!objs[i]?.completed && !this.staged.has(`${m.mission_id}:${i}`);
			const elsewhere = objs.some(
				(o, i) =>
					waiting(i) && o.item_id && o.target_base && o.target_base !== here,
			);
			if (!elsewhere) continue;
			for (const [i, o] of objs.entries()) {
				const key = `${m.mission_id}:${i}`;
				if (this.staged.has(key) || !o.item_id || o.target_base !== here)
					continue;
				const quantity = o.required - (o.in_storage ?? 0);
				if (quantity <= 0) {
					this.staged.add(key);
					continue;
				}
				if (this.pilot.inCargo(o.item_id) < quantity) continue;
				try {
					await this.account.commands.spacemolt_storage.deposit({
						item_id: o.item_id,
						quantity,
					});
					this.staged.add(key);
					log.info(
						`left ${quantity} ${o.item_id} in storage at ${this.stationName(here)} for "${m.title}"; other stops remain`,
					);
				} catch (err) {
					log.info(`storing ${o.item_id} for "${m.title}": ${errMsg(err)}`);
				}
			}
		}
	}

	/** Credits kept back from upgrades: working capital for deliveries. */
	private get upgradeReserve(): number {
		return Math.max(
			config.missionFloat,
			config.creditReserve +
				Math.ceil(bootstrapGoal(this.profile) * config.rebootstrapBelow),
		);
	}

	/** Charted stations close enough to fly to for a module, nearest first. */
	private moduleShops(): PoiInfo[] {
		const here = this.here;
		if (!here) return [];
		const dist = this.memory.distances(here, config.refitTripJumps);
		const n = (p: PoiInfo) => dist.get(p.systemId) ?? 0;
		return this.memory
			.pois()
			.filter(
				(p) =>
					p.baseId &&
					dist.has(p.systemId) &&
					this.memory.canDock(p.baseId) &&
					this.memory.empire(p.systemId) !== "",
			)
			.sort((a, b) => n(a) - n(b))
			.slice(0, config.armoryShops);
	}

	/**
	 * Reinvest: commission a better hull or switch to a finished one, then
	 * buy cargo and speed modules. Docked, at most every `refitEveryMs` per
	 * station. Not with smuggled goods aboard: a switch puts the cargo in
	 * storage for a moment. Returns whether it flew to another station.
	 */
	private async refit(active: Active[]): Promise<boolean> {
		const base = this.dockedBase;
		// A hunter outfits its ship for combat (see CombatBot), not for cargo.
		if (this.profile.role === "hunter") return false;
		if (!base || (this.account.credits ?? 0) <= this.upgradeReserve)
			return false;
		if (active.some((m) => this.isSmuggling(m))) return false;
		if (Date.now() - (this.refitAt.get(base) ?? 0) < config.refitEveryMs)
			return false;
		this.refitAt.set(base, Date.now());
		this.hullAt = await this.shipyard.service().catch((err) => {
			log.error("shipyard:", errMsg(err));
			return undefined;
		});
		let stop = this.hullAt;
		const n = stop ? await this.jumps(stop.systemId) : null;
		if (n === null || n > config.refitTripJumps) {
			// A new hull is coming: modules bought now might not fit it.
			if (stop || this.shipyard.building) return false;
			stop = await this.outfitter.upgrade(this.upgradeReserve).catch((err) => {
				log.error("outfitter:", errMsg(err));
				return undefined;
			});
		}
		if (!stop || this.signal.aborted) return false;
		// Look again on arrival, whenever it last did there.
		if (stop.baseId) this.refitAt.delete(stop.baseId);
		await this.goTo({ systemId: stop.systemId, baseId: stop.baseId });
		return true;
	}

	/**
	 * With no mission to fly for: go back to the yard that lacks parts for its
	 * hull and get them there (see `refit`), instead of touring boards ever
	 * farther away. Returns whether it flew there.
	 */
	private async helpOrder(active: Active[]): Promise<boolean> {
		if (!this.shipyard.ordered) return false;
		if ((this.account.credits ?? 0) <= this.upgradeReserve) return false;
		if (active.some((m) => this.isSmuggling(m))) return false;
		const yard = this.orders.worthReturning();
		if (!yard) return false;
		const n = await this.jumps(yard.systemId);
		if (n === null || n > config.shipyardTripJumps) return false;
		this.orders.returning();
		if (yard.baseId) this.refitAt.delete(yard.baseId);
		log.info(
			`no mission to fly for; helping the ship order at ${yard.name}, ${n} jump(s) away`,
		);
		await this.goTo({ systemId: yard.systemId, baseId: yard.baseId });
		return true;
	}

	/**
	 * Fetch a finished hull, or visit the empire's shipyard when it could
	 * afford a better one, even with missions under way: a bigger, faster ship
	 * pays for the detour. Not when one of them would expire meanwhile, and
	 * only once smuggling and courier jobs are done (see `refit`). Returns whether it
	 * flew there.
	 */
	private async shipyardTrip(active: Active[]): Promise<boolean> {
		this.holdCargoJobs = false;
		if (this.profile.role === "hunter") return false;
		if ((this.account.credits ?? 0) <= this.upgradeReserve) return false;
		if (!this.hullAt) {
			if (this.shipyard.ordered || !this.takeJobs()) return false;
			if (Date.now() - this.shipyardTripAt < config.shipyardTripMs)
				return false;
		}
		const capital = capitals[this.profile.empire];
		const stop = this.hullAt ?? (capital && this.memory.stationOfBase(capital));
		if (!stop) return false;
		if (stop.baseId === this.dockedBase) return false;
		if (!this.hullAt && !this.hulls.wanted()) return false;
		const n = await this.jumps(stop.systemId);
		if (n === null || n > config.shipyardTripJumps) {
			logChanged(
				"shipyard",
				`the shipyard at ${stop.name} is ${n ?? "an unknown number of"} jumps away: too far`,
			);
			return false;
		}
		// There and back.
		const ticks = 2 * n * config.missionTicksPerJump;
		const urgent = active.find(
			(m) =>
				!m.no_expiry &&
				(m.expires_in_ticks ?? 0) > 0 &&
				(m.expires_in_ticks ?? 0) < ticks,
		);
		if (urgent) {
			logChanged("shipyard", `"${urgent.title}" comes before the shipyard`);
			return false;
		}
		// Lent or contraband goods aboard: losing them is charged to the pilot.
		if (
			active.some((m) => this.isSmuggling(m) || this.couriers.has(m.mission_id))
		) {
			this.holdSince ??= Date.now();
			if (Date.now() - this.holdSince < config.shipyardHoldMs) {
				this.holdCargoJobs = true;
				logChanged(
					"shipyard",
					`finishing smuggling and courier jobs, then visiting the shipyard at ${stop.name}`,
				);
				return false;
			}
			log.info(
				"smuggling or courier jobs won't finish; putting the shipyard trip off",
			);
			this.holdSince = undefined;
			this.shipyardTripAt = Date.now();
			this.hullAt = undefined;
			return false;
		}
		this.holdSince = undefined;
		this.shipyardTripAt = Date.now();
		this.hullAt = undefined;
		if (stop.baseId) this.refitAt.delete(stop.baseId);
		log.info(`visiting the shipyard at ${stop.name}, ${n} jump(s) away`);
		await this.goTo({ systemId: stop.systemId, baseId: stop.baseId });
		return true;
	}

	/**
	 * Accept an offer, or a template id (`chain_next`). A refusal for a missing
	 * skill gates that kind of job (see `kindOf`) until the pilot has it.
	 * Returns the accepted mission's id, or undefined if it was refused.
	 */
	private async accept(
		offer: Offer | string,
		why: string,
	): Promise<string | undefined> {
		const before = this.account.credits ?? 0;
		const r = await this.desk.accept(offer, why);
		if ("missionId" in r) {
			// Some jobs cost credits to accept, which the board doesn't say.
			const template = typeof offer === "string" ? offer : offer.template_id;
			if (template) {
				await this.account.refresh().catch(() => {});
				const paid = before - (this.account.credits ?? before);
				if (paid > 0) {
					log.warn(`accepting "${template}" cost ${paid}cr`);
					this.memory.recordCharge(template, paid);
				}
			}
			return r.missionId;
		}
		const need = /require[sd]? (\w+) level (\d+)/i.exec(r.error);
		if (typeof offer !== "string" && need?.[1] && need[2]) {
			const kind = this.kindOf(offer);
			const gate = { skill: need[1].toLowerCase(), level: Number(need[2]) };
			this.skillGates.set(kind, gate);
			log.info(
				`skipping "${kind}" jobs until ${gate.skill} reaches level ${gate.level}`,
			);
			// The gate holds it back; once the pilot has the level, it is wanted.
			if ((this.skills.get(gate.skill) ?? 0) < gate.level) return undefined;
		}
		this.skip.add(typeof offer === "string" ? offer : skipKey(offer));
		return undefined;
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
					(i) =>
						i.buy_quantity >= sell && this.pilot.inCargo(i.item_id) >= sell,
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
				if (this.pilot.sizeOf(i.item_id) * n > this.pilot.freeCargo()) continue;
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
				await this.pilot.s.buy({ id: pick.id, quantity: n });
				log.info(`market practice: bought ${n} ${pick.id}`);
			}
			const sellId = held?.item_id ?? (sellHere ? pick?.id : undefined);
			if (sellId) {
				const r = await this.pilot.s.sell({ id: sellId, quantity: sell });
				log.info(
					`market practice: sold ${sell} ${sellId} (+${r.delta?.details?.total_earned ?? "?"}cr)`,
				);
			}
			return true;
		} catch (err) {
			log.info(`market practice: ${errMsg(err)}`);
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
		let missions = await this.desk.missions();
		if (this.dockedBase) {
			if (await this.turnIn(missions.active))
				missions = await this.desk.missions();
			if (await this.fillSlots(missions)) missions = await this.desk.missions();
			if (await this.marketPractice(missions.active)) {
				missions = await this.desk.missions();
				if (await this.turnIn(missions.active))
					missions = await this.desk.missions();
			}
		}
		const visits = missions.active.filter(
			(m) => this.isStarterJob(m) && !this.isMarketJob(m),
		);
		const pick = await this.pickDestination(visits);
		this.starterPending = !!pick;
		if (!pick) return false;
		log.info(`starter job: heading to ${this.describe(pick.dest)}`);
		await this.flyTo(pick);
		return true;
	}

	private describe(dest: Destination): string {
		return dest.baseId
			? this.stationName(dest.baseId)
			: (dest.systemId ?? "nowhere");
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
					o.current + this.pilot.inCargo(o.item_id) < o.required,
			);
			if (!lost) continue;
			this.couriers.delete(m.mission_id);
			this.skip.add(skipKey(m));
			await this.desk.abandon(
				m,
				`${lost.item_id} no longer aboard (seized?); the loss becomes fixer debt`,
			);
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
			log.info(`repaying fixer debt: ${errMsg(err)}`);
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
			for (const [i, o] of (m.objectives ?? []).entries()) {
				// Only deliveries (goods to a station) are bought for.
				if (o.completed || !o.item_id || !o.target_base) continue;
				if (this.staged.has(`${m.mission_id}:${i}`)) continue;
				const want = o.required - o.current;
				const aboard = Math.min(
					want,
					Math.max(
						0,
						this.pilot.inCargo(o.item_id) - (used.get(o.item_id) ?? 0),
					),
				);
				used.set(o.item_id, (used.get(o.item_id) ?? 0) + want);
				const need = want - aboard;
				if (need <= 0) continue;
				let ok = false;
				const size = this.pilot.sizeOf(o.item_id);
				if (need * size > this.pilot.freeCargo())
					log.info(
						`no room for ${need} ${o.item_id} (size ${size} each, ${this.pilot.freeCargo()} free)`,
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
							const before = this.pilot.inCargo(o.item_id);
							await this.pilot.s.buy({ id: o.item_id, quantity: need });
							const got = this.pilot.inCargo(o.item_id) - before;
							log.info(
								`bought ${got > 0 && got < need ? `${got} of ${need}` : need} ${o.item_id} for "${m.title}" (${est.total_cost}cr)`,
							);
							ok = true;
							// Others judge jobs by what is left here.
							await recordMarketPrices(this.account, this.memory).catch(
								() => {},
							);
						}
					} catch (err) {
						log.info(`buying ${o.item_id}: ${errMsg(err)}`);
					}
				if (ok) continue;
				const src = this.sourceFor(o.item_id, need, this.dockedBase);
				// Bought out from under it: what is left costs more than the job
				// pays, and flying between the stations won't change that. (The
				// board still offers it to whoever finds them cheaper.)
				if (
					src &&
					src.ask * need >= m.rewards.credits &&
					!this.couriers.has(m.mission_id) &&
					!this.isSmuggling(m)
				) {
					await this.desk.abandon(
						m,
						`${need} ${o.item_id} now cost ${src.ask * need}cr, more than it pays`,
					);
					break;
				}
				// Only give up where it was accepted: another station on the way
				// may simply not sell these goods.
				if (
					!src &&
					this.desk.acceptedAt.get(m.mission_id) === this.dockedBase
				) {
					this.skip.add(skipKey(m));
					await this.desk.abandon(m, `can't source ${need} ${o.item_id} here`);
					break;
				}
			}
		}
	}

	/** Read the board here and fill free slots with the best missions. */
	private async fillSlots(missions: Missions): Promise<number> {
		const baseId = this.dockedBase;
		if (!baseId || !this.takeJobs()) return 0;
		const free = freeSlots(missions);
		const last = this.boardReadAt.get(baseId) ?? 0;
		if (Date.now() - last < config.boardRefreshMs) return 0;
		this.boardReadAt.set(baseId, Date.now());
		// No free slot: the board needn't be read, but it still counts as
		// visited (else `staleBoard` sends it back here forever) and toward a
		// dry tour when nothing it holds is work.
		if (free <= 0) {
			this.noteBoard(0, missions.active);
			return 0;
		}

		const board = await this.desk.readBoard();
		if (!board) return 0;
		const { offers } = board;
		if (board.fixer) this.fixer = board.fixer;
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
		let doable: { offer: Offer; score: number }[] = [];
		const skipped = new Tally();
		for (const offer of offers) {
			const why =
				this.holdCargoJobs && (this.isSmuggling(offer) || offer.provided_items)
					? "shipyard trip first"
					: await this.rejectReason(offer);
			if (why) skipped.add(why);
			else doable.push({ offer, score: await this.score(offer, route) });
		}
		// To the others, smuggling is for when there is nothing else to do.
		if (!this.smuggler) {
			const other = doable.filter((d) => !this.isSmuggling(d.offer));
			if (
				other.length ||
				missions.active.some((m) => this.isWork(m) && !this.isSmuggling(m))
			) {
				for (let n = doable.length - other.length; n > 0; n--)
					skipped.add("smuggling, but has other work");
				doable = other;
			}
		}
		// A smuggler takes smuggling jobs first; other jobs are fallback work.
		doable.sort(
			(a, b) =>
				(this.smuggler
					? Number(this.isSmuggling(b.offer)) -
						Number(this.isSmuggling(a.offer))
					: 0) || b.score - a.score,
		);
		this.desk.logBoard("", offers.length, doable.length, free, skipped);
		let taken = 0;
		// Fallback work never fills the slots kept open for smuggling jobs
		// (until reach 2: then any job beats an empty slot).
		const kept = this.reach.level >= 2 ? 0 : config.smugglerOpenSlots;
		let fallbackRoom = Math.max(0, free - kept);
		for (const { offer } of doable) {
			if (taken >= free) break;
			// Another of its kind was just refused.
			if (this.skillGate(offer)) continue;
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
			const missionId = await this.accept(
				offer,
				`${offer.rewards.credits}cr, ${offer.type}${liability ? `, ${liability}cr liability` : ""}`,
			);
			if (!missionId) continue;
			this.vetted.add(missionId);
			taken++;
			this.reserve(this.goodsOf(offer.objectives ?? []));
			if (offer.provided_items)
				for (const [item, q] of Object.entries(offer.provided_items))
					this.pendingCargo += q * this.pilot.sizeOf(item);
			if (typeof cost !== "string") this.pendingCost += cost.cost;
			if (fallback) fallbackRoom--;
			if (offer.provided_items) {
				this.couriers.add(missionId);
				this.fixer.available -= liability;
			}
		}
		this.clearReservations();
		this.memory.world.releaseBoard(baseId, this.player);
		this.noteBoard(taken, missions.active);
		if (this.boardTripTo === baseId) {
			this.boardTripTo = undefined;
			if (!taken) this.wastedTrips.set(baseId, Date.now());
		}
		return taken;
	}

	/**
	 * A mission it flies for: not mining contracts, market practice left from
	 * bootstrapping or a hunter's hunts.
	 */
	private isWork(m: Active): boolean {
		return !isMining(m.type) && !this.isMarketJob(m) && !this.isHunt(m);
	}

	/**
	 * A board read (or passed with full slots): one with nothing for it while
	 * idle counts toward a dry tour. Mining contracts and market practice left
	 * from bootstrapping are not work it does: holding them still leaves it
	 * idle.
	 */
	private noteBoard(taken: number, active: Active[]): void {
		const working = active.filter((m) => this.isWork(m)).length;
		this.dryBoards = taken || working ? 0 : this.dryBoards + 1;
		if (taken || working) {
			this.toured = 0;
			this.restUntil = undefined;
		}
		if (taken || working) this.reach.busy();
		else this.reach.idle();
		if (this.dryBoards === config.dryTourBoards) {
			this.reach.atLeast(1);
			log.info(
				`${this.dryBoards} boards in a row with nothing doable; roaming up to ${this.range} jumps`,
			);
		}
	}

	/** Refresh skill levels (for skill-gated kinds of job). */
	private async readSkills(): Promise<void> {
		const sc = (await this.pilot.s.get_skills().catch(() => undefined))
			?.structuredContent as
			| { skills?: Record<string, { level?: number }> }
			| undefined;
		for (const [id, s] of Object.entries(sc?.skills ?? {}))
			this.skills.set(id, s.level ?? 0);
	}

	/**
	 * What a delivery's goods cost, or why it can't be stocked: goods it
	 * needs that it neither provides nor finds spare aboard must be for sale
	 * here, or at another station in range (`sourceFor`: a pickup stop on
	 * the way, `detour` jumps from here), for less than the reward, leaving
	 * the reserve after the goods of jobs already taken. (Unsourceable
	 * deliveries were otherwise accepted and dropped again at once.)
	 */
	private async goodsCost(
		offer: Offer,
	): Promise<{ cost: number; detour: number; pickups: string[] } | string> {
		const charge = this.memory.world.charge(offer.template_id);
		if (charge >= offer.rewards.credits)
			return "goods and charge cost more than it pays";
		if (offer.provided_items || !this.dockedBase)
			return { cost: charge, detour: 0, pickups: [] };
		const need = new Map<string, number>();
		for (const o of offer.objectives ?? []) {
			if (!o.item_id || !o.target_base_id) continue;
			need.set(o.item_id, (need.get(o.item_id) ?? 0) + (o.quantity ?? 0));
		}
		let cost = charge;
		let detour = 0;
		const pickups: string[] = [];
		for (const [item, qty] of need) {
			const n = qty - this.spareInCargo(item);
			if (n <= 0) continue;
			const est = (
				await this.account.commands.spacemolt_market
					.estimate_purchase({ item_id: item, quantity: n })
					.catch(() => undefined)
			)?.structuredContent;
			if (est && est.unfilled === 0) {
				cost += est.total_cost;
				continue;
			}
			const src = this.sourceFor(item, n, this.dockedBase);
			if (!src) return "goods not sold in range";
			cost += src.ask * n;
			detour = Math.max(detour, src.n);
			pickups.push(src.poi.systemId);
		}
		if (cost + detour * config.tradeJumpCost >= offer.rewards.credits)
			return "goods cost more than it pays";
		if (
			(this.account.credits ?? 0) - this.pendingCost - cost <
			config.creditReserve
		)
			return "can't afford its goods";
		return { cost, detour, pickups };
	}

	/**
	 * The cheapest known station in range (by ask plus `tradeJumpCost` per
	 * jump from here) selling `qty` of an item at its best ask, from markets
	 * read within `sourceMarketMaxAgeMs`; never `except` or lawless space.
	 */
	private sourceFor(
		itemId: string,
		qty: number,
		except?: string,
		from = this.here ?? this.home,
	): { poi: PoiInfo; ask: number; n: number } | undefined {
		const dist = this.memory.distances(from, this.range);
		let best:
			| { poi: PoiInfo; ask: number; n: number; score: number }
			| undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || poi.baseId === except) continue;
			if (!this.memory.canDock(poi.baseId)) continue;
			const n = dist.get(poi.systemId);
			if (n === undefined) continue;
			if (this.memory.empire(poi.systemId) === "") continue;
			const q = this.memory
				.market(poi.baseId, config.sourceMarketMaxAgeMs)
				?.get(itemId);
			if (!q || q.ask <= 0 || q.askQty < qty) continue;
			const score = q.ask * qty + n * config.tradeJumpCost;
			if (!best || score < best.score) best = { poi, ask: q.ask, n, score };
		}
		return best;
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
			if (this.isHunt(m)) continue;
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
			// Under way already: the flight itself tells.
			if (
				why === NO_FUEL &&
				(this.progressOf(m) > 0 ||
					open.some((o) => o.item_id && this.pilot.inCargo(o.item_id) > 0))
			)
				continue;
			this.skip.add(skipKey(m));
			await this.desk.abandon(m, why);
			dropped = true;
		}
		return dropped;
	}

	/** How far a mission has got: only ever grows while it advances. */
	private progressOf(m: Active): number {
		return (m.objectives ?? []).reduce(
			(n, o, i) =>
				n +
				o.current +
				(o.completed ? 1 : 0) +
				(this.staged.has(`${m.mission_id}:${i}`) ? 1 : 0),
			0,
		);
	}

	private tripKey(p: Pick): string {
		return `${p.mission.mission_id}>${p.dest.baseId ?? p.dest.systemId}`;
	}

	/**
	 * Where to fly next. A mission that would go to the same stop again after
	 * `maxFruitlessTrips` trips there without getting any further is dropped
	 * (a smuggling job is only left out, its cargo would become debt), so no
	 * misread objective keeps the ship flying in circles.
	 */
	private async pickDestination(active: Active[]): Promise<Pick | undefined> {
		let left = active;
		for (;;) {
			const pick = await this.nextDestination(left);
			if (!pick) return undefined;
			const m = pick.mission;
			const trips = this.trips.get(this.tripKey(pick));
			if (
				!trips ||
				trips.progress !== this.progressOf(m) ||
				trips.n < config.maxFruitlessTrips
			)
				return pick;
			const why = `no progress after ${trips.n} trips to ${this.describe(pick.dest)}`;
			// What the server still wants, to find out why it never counted.
			for (const o of m.objectives ?? [])
				if (!o.completed)
					log.info(
						`"${m.title}" still open: ${o.type} ${o.item_id ?? ""} ${o.current}/${o.required} (${o.item_id ? this.pilot.inCargo(o.item_id) : 0} aboard) at ${o.target_base ?? o.system_id ?? "?"}${m.sequential_objectives ? ", in order" : ""}`,
					);
			await this.giveUp(m, why);
			left = left.filter((x) => x !== m);
		}
	}

	/**
	 * Abandon a mission it can't finish, or, for a smuggling job (its cargo
	 * would become debt), only leave it out until it advances.
	 */
	private async giveUp(m: Active, why: string): Promise<void> {
		if (this.couriers.has(m.mission_id) || this.isSmuggling(m)) {
			log.warn(`leaving "${m.title}" for now: ${why}`);
			this.parked.set(m.mission_id, this.progressOf(m));
			return;
		}
		this.skip.add(skipKey(m));
		await this.desk.abandon(m, why);
	}

	/** Fly to a picked stop and count the trip (also if the stop has moved). */
	private async flyTo(pick: Pick): Promise<void> {
		const key = this.tripKey(pick);
		const progress = this.progressOf(pick.mission);
		const count = () => {
			const t = this.trips.get(key);
			this.trips.set(key, {
				progress,
				n: t?.progress === progress ? t.n + 1 : 1,
			});
		};
		try {
			await this.goTo(pick.dest);
		} catch (err) {
			// Other errors (a lost connection, say) aren't the mission's fault.
			if (err instanceof PoiGoneError) count();
			if (err instanceof UnreachableError) {
				await this.giveUp(pick.mission, err.message);
				return;
			}
			throw err;
		}
		count();
	}

	/** The nearest unfinished objective's destination. */
	private async nextDestination(active: Active[]): Promise<Pick | undefined> {
		let best: (Pick & { n: number }) | undefined;
		for (const m of active) {
			if (this.parked.get(m.mission_id) === this.progressOf(m)) continue;
			const objs = m.objectives ?? [];
			const done = objs.filter((o) => o.completed).length;
			for (const [i, o] of objs.entries()) {
				if (o.completed) continue;
				if (this.staged.has(`${m.mission_id}:${i}`)) continue;
				// In a sequential mission only the first open objective counts
				// (goods left in storage count as delivered).
				if (
					m.sequential_objectives &&
					objs.some(
						(p, j) =>
							j < i && !p.completed && !this.staged.has(`${m.mission_id}:${j}`),
					)
				)
					break;
				const dest = this.destOf(o);
				if (!dest.systemId) continue;
				const key = `${m.mission_id}:${i}`;
				// Docked at a stop (not a delivery) that still didn't count: the
				// server wants another stop first. Without this it would bounce
				// between the nearest such stops forever.
				if (!o.item_id && dest.baseId && dest.baseId === this.dockedBase) {
					if (this.stalled.get(key) !== done)
						log.info(
							`"${m.title}": docking at ${this.stationName(dest.baseId)} didn't count yet; trying its other stops first`,
						);
					this.stalled.set(key, done);
				}
				if (this.stalled.get(key) === done) continue;
				// A delivery whose goods aren't aboard: pick them up first.
				const short =
					o.item_id && o.target_base
						? o.required - o.current - this.pilot.inCargo(o.item_id)
						: 0;
				if (short > 0 && o.item_id) {
					const src = this.sourceFor(o.item_id, short, this.dockedBase);
					if (src) {
						const n = await this.jumps(src.poi.systemId);
						const pickup = {
							systemId: src.poi.systemId,
							baseId: src.poi.baseId,
						};
						if (n !== null && (!best || n < best.n))
							best = { dest: pickup, mission: m, n };
						continue;
					}
				}
				const n = (await this.jumps(dest.systemId)) ?? Number.POSITIVE_INFINITY;
				// Already docked at a delivery's station: nothing more to fly to.
				if (dest.baseId && dest.baseId === this.dockedBase) continue;
				if (!best || n < best.n) best = { dest, mission: m, n };
			}
		}
		return best;
	}

	/** Fly to a destination and dock at its station (or any station there). */
	private async goTo(dest: Destination): Promise<void> {
		if (!dest.systemId) return;
		if (this.here !== dest.systemId) {
			if (this.dockedBase) await this.pilot.s.undock();
			await goToSystem(this.account, this.memory, dest.systemId);
		}
		// Also re-chart when the station it came for isn't known to be here:
		// mobile stations move, and the chart may still show the old place.
		if (
			this.here &&
			(!this.memory.system(this.here) ||
				(dest.baseId &&
					this.memory.stationOfBase(dest.baseId)?.systemId !== this.here))
		)
			await chartCurrentSystem(this.account, this.memory);
		const station =
			(dest.baseId && this.memory.stationOfBase(dest.baseId)) ||
			this.memory.stationsIn(dest.systemId)[0];
		if (!station) {
			log.info(
				dest.baseId
					? `${this.stationName(dest.baseId)} isn't in ${dest.systemId}`
					: `no station in ${dest.systemId}; objective reached in space`,
			);
			return;
		}
		if (this.dockedBase === station.baseId) return;
		await goToPoi(this.account, this.memory, station.id);
		await dockAt(this.account, this.memory, station);
	}

	/**
	 * Nearest charted station in range whose board has not been read lately.
	 * After a dry tour, "lately" stretches to `dryBoardRefreshMs` so it stops
	 * circling the same empty boards. A board another player read lately is
	 * judged from here: with nothing for this one it counts as read, and one
	 * with a likely job comes first.
	 */
	private async staleBoard(active: Active[]): Promise<PoiInfo | undefined> {
		const now = Date.now();
		const refresh =
			this.dryBoards >= config.dryTourBoards
				? config.dryBoardRefreshMs
				: config.boardRefreshMs;
		const world = this.memory.world;
		let passed = 0;
		let best: { poi: PoiInfo; n: number; score: number } | undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || poi.baseId === this.dockedBase) continue;
			if (!this.memory.canDock(poi.baseId)) continue;
			if (now - (this.boardReadAt.get(poi.baseId) ?? 0) < refresh) continue;
			const n = await this.jumps(poi.systemId);
			if (n === null || n > this.range) continue;
			if (!(await this.empireOf(poi.systemId))) continue;
			if (!this.canFly([poi.systemId])) continue;
			let score = n;
			const seen = world.board(
				poi.baseId,
				Math.min(refresh, config.sharedBoardMs),
			);
			if (seen) {
				if (!seen.offers.some((o) => this.estimate(o, poi))) {
					this.boardReadAt.set(poi.baseId, seen.at);
					this.noteBoard(0, active);
					passed++;
					continue;
				}
				// Another player is on its way to take those jobs.
				if (world.boardClaimed(poi.baseId, this.player)) continue;
				score -= config.boardDetourJumps;
			} else if (world.boardClaimed(poi.baseId, this.player))
				score += config.boardDetourJumps;
			if (!best || score < best.score) best = { poi, n, score };
		}
		if (passed)
			log.info(
				`${passed} board(s) read by other players have nothing for it: not going there`,
			);
		if (best?.poi.baseId)
			world.claimBoard(best.poi.baseId, this.player, best.n);
		return best?.poi;
	}

	/** Who this is, among the players sharing the world. */
	private get player(): string {
		return this.account.player?.username ?? this.account.id ?? "";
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
		this.localFrom = undefined;
		if (this.mode === "starter") return this.starterStep();
		await this.fuelPerJump();
		const loc = this.account.location;
		if (loc?.system_id && !this.memory.system(loc.system_id))
			await chartCurrentSystem(this.account, this.memory);

		if (!(await this.pilot.dockNearest())) {
			log.warn("no known station to dock at; waiting");
			await idle(config.idleWaitMs, this.signal);
			return true;
		}
		await this.pilot.repairAndRefuel();
		await recordMarketPrices(this.account, this.memory).catch(() => {});
		await tidyOrders(this.account, this.memory, this.catalog);
		await this.sellSpare(await this.desk.missions());

		const desk = this.desk;
		let missions = await desk.missions();
		if (await this.turnIn(missions.active)) missions = await desk.missions();
		if (await this.dropSeized(missions.active))
			missions = await desk.missions();
		if (await desk.freeMiningSlots(missions, `${this.mode} jobs`))
			missions = await desk.missions();
		// Before taking jobs: a bigger hold takes more of them.
		if (await this.refit(missions.active)) return true;
		if (await this.shipyardTrip(missions.active)) return true;
		if (await this.fillSlots(missions)) missions = await desk.missions();
		if (await this.vet(missions.active)) missions = await desk.missions();
		if (this.takesSmuggling) await this.repayFixer();
		// Goods for deliveries (also ones held over from an earlier run), then
		// hand in whatever those goods completed.
		await this.stockUp(missions.active);
		await this.marketPractice(missions.active);
		await this.stage(missions.active);
		missions = await desk.missions();
		if (await this.turnIn(missions.active)) missions = await desk.missions();

		const pick = await this.pickDestination(missions.active);
		this.flying = !!pick;
		if (pick) {
			log.info(
				`heading to ${this.describe(pick.dest)} (${missions.active.length}/${missions.max_missions} missions)`,
			);
			await this.flyTo(pick);
			return true;
		}
		// pickDestination may have dropped some.
		missions = await desk.missions();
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
				// A hunter's bounty under way waits until it hunts again.
				if (this.isHunt(m)) continue;
				// Abandoning a courier run with its cargo aboard makes the
				// cargo fixer debt: keep it until it can be delivered.
				if (this.couriers.has(m.mission_id) || this.isSmuggling(m)) {
					log.info(`keeping "${m.title}": no route to its destination yet`);
					continue;
				}
				handled = true;
				if (await this.turnIn([{ ...m, percent_complete: 100 }])) continue;
				this.skip.add(skipKey(m));
				await desk.abandon(m, "no reachable objective");
			}
			if (handled) return true;
		}

		if (!this.takeJobs()) return true;
		if (await this.helpOrder(missions.active)) return true;

		// Nothing to do here: look at another board, else wait for this one.
		// After a full tour of empty boards, new ground comes first: chart the
		// nearest unknown system (range widened by roamJumps) for new boards.
		const dry = this.dryBoards >= config.dryTourBoards;
		if (dry && (await this.boardTrip(missions))) return true;
		if (dry && (await this.rest(missions))) return true;
		const unknown = dry ? await this.unchartedSystem() : undefined;
		if (unknown) {
			this.toured++;
			log.info(`nothing doable here; exploring ${unknown} for more boards`);
			await this.explore(unknown);
			return true;
		}
		// Then other work between tours of the boards.
		if (
			dry &&
			Date.now() - this.lastFallback >= config.dryBoardRefreshMs &&
			(await this.takeFallback())
		)
			return true;
		// A trade run in reach beats flying on to more boards.
		if (
			!dry &&
			this.dryBoards >= config.tradeDryBoards &&
			(await this.fallback?.(true))
		)
			return true;
		const next = await this.staleBoard(missions.active);
		if (next) {
			if (dry) this.toured++;
			log.info(`nothing doable here; checking the board at ${next.name}`);
			await this.goToBoard(next);
			return true;
		}
		// No other board known: chart the nearest policed system in range.
		const uncharted = dry ? undefined : await this.unchartedSystem();
		if (uncharted) {
			log.info(`nothing doable here; exploring ${uncharted} for more boards`);
			await this.explore(uncharted);
			return true;
		}
		this.reach.idle();
		if (!dry && (await this.boardTrip(missions))) return true;
		if (await this.takeFallback()) return true;
		log.info("no doable missions in range; waiting");
		await idle(config.idleWaitMs, this.signal);
		return true;
	}

	/** Chart a new system; one out of the ship's reach isn't tried again. */
	private async explore(systemId: string): Promise<void> {
		try {
			await this.goTo({ systemId });
		} catch (err) {
			if (!(err instanceof UnreachableError)) throw err;
			log.info(err.message);
			this.skip.add(`system:${systemId}`);
		}
	}

	/** Turn to fallback work, if there is any. */
	private async takeFallback(): Promise<boolean> {
		if (!(await this.fallback?.())) return false;
		this.lastFallback = Date.now();
		return true;
	}

	/** Nearest uncharted, policed system within range of home. */
	private async unchartedSystem(): Promise<string | undefined> {
		for (const id of this.memory.distances(this.home, this.range).keys()) {
			if (this.memory.system(id) || this.skip.has(`system:${id}`)) continue;
			if (await this.empireOf(id)) return id;
			this.skip.add(`system:${id}`);
		}
		return undefined;
	}
}
