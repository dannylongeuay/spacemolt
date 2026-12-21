import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { log, sleep } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import { chartCurrentSystem, dockAt, goToPoi, goToSystem } from "./nav.ts";
import type { Profile } from "./players.ts";
import { Reach } from "./reach.ts";
import { type Catalog, recordMarketPrices, sellCargo } from "./trade.ts";
import { fitted } from "./upgrade.ts";

type Commands = Account["commands"]["spacemolt"];
type Offer = NonNullable<
	Awaited<ReturnType<Commands["get_missions"]>>["structuredContent"]
>["missions"][number];
type Nearby = NonNullable<
	Awaited<ReturnType<Commands["get_nearby"]>>["structuredContent"]
>;
type Pirate = Nearby["pirates"][number];
type Creature = Nearby["creatures"][number];

/** A combat objective: kill creatures of a species, or pirates of a tier. */
interface Objective {
	type: string;
	description?: string;
	completed?: boolean;
	current?: number;
	required?: number;
	quantity?: number;
	pirate_tier?: string;
	system_id?: string;
	target_base?: string;
	target_base_id?: string;
	target_player?: string;
}
interface Active {
	mission_id: string;
	template_id?: string;
	title: string;
	type: string;
	percent_complete: number;
	objectives?: Objective[];
}

const CREATURE_OBJECTIVE = /creature|hunt/i;
const PIRATE_OBJECTIVE = /pirate/i;

/** Tier number in a tier label ("tier_2", "T2", "2"); 1 when there is none. */
const tierOf = (label?: string): number => {
	const m = /\d+/.exec(label ?? "");
	return m ? Number(m[0]) : 1;
};

/** Letters only, singular: "Belt-Grazers" and "belt_grazer" both match. */
const norm = (s: string): string =>
	s
		.toLowerCase()
		.replace(/[^a-z]/g, "")
		.replace(/s$/, "");

/** What the hunter attacks: a pirate or a wild creature. */
type Quarry =
	| { kind: "pirate"; id: string; name: string; pirate: Pirate }
	| { kind: "creature"; id: string; name: string; creature: Creature };

/**
 * Combat pilot: hunts wildlife and NPC pirates for bounties and loot.
 *
 * Docked, it repairs, sells loot, hands in finished hunts and bounties and
 * takes new ones (creature hunts, and pirate bounties up to `maxPirateTier`),
 * and fits a shield booster and repair kits when it can afford them. Then it
 * flies to a hunting ground in range: asteroid belts (wildlife lives there,
 * and pirates prey on them), lawless ones when a pirate bounty is open. At
 * each it reads what is nearby and attacks only what it judges it can beat:
 * a pirate crew fights together, so the whole crew at the POI is counted.
 * In battle it keeps firing, patches the hull with repair kits, and flees
 * when the hull gets low. Afterwards it loots its kills' wrecks.
 */
export class CombatBot {
	private readonly home: string;
	/** When each POI was last checked for quarry. */
	private readonly checkedAt = new Map<string, number>();
	/** When each station's board was last read, by base id. */
	private readonly boardReadAt = new Map<string, number>();
	/** Base each mission was accepted at, by mission id (this run). */
	private readonly acceptedAt = new Map<string, string>();
	/** Missions (template or mission ids) given up on. */
	private readonly skip = new Set<string>();
	/** Belts where hunt-mission creatures were seen, with when. */
	private readonly creaturesSeen = new Map<string, number>();
	/** Species that outran it, until when they are left alone. */
	private readonly elusive = new Map<string, number>();
	private homeSet = false;
	/** Range beyond the profile's, grown while there is nothing to hunt. */
	private readonly reach = new Reach("quarry", config.reachMaxLevelOther);

	constructor(
		private readonly account: Account,
		private readonly profile: Profile,
		private readonly memory: Memory,
		private readonly catalog: Catalog,
		private readonly signal: AbortSignal,
	) {
		this.home = profile.homeSystem ?? account.location?.system_id ?? "unknown";
	}

	private get s(): Commands {
		return this.account.commands.spacemolt;
	}

	private get battle() {
		return this.account.commands.spacemolt_battle;
	}

	private get here(): string | undefined {
		return this.account.location?.system_id ?? undefined;
	}

	private get dockedBase(): string | undefined {
		return this.account.location?.docked_at ?? undefined;
	}

	private get maxTier(): number {
		return this.profile.maxPirateTier ?? 1;
	}

	private hullFraction(): number {
		const s = this.account.ship;
		return s?.max_hull ? s.hull / s.max_hull : 1;
	}

	private cargoFraction(): number {
		const s = this.account.ship;
		return s?.cargo_capacity ? s.cargo_used / s.cargo_capacity : 0;
	}

	private inCargo(itemId: string): number {
		return (this.account.cargo ?? [])
			.filter((c) => c.item_id === itemId)
			.reduce((n, c) => n + c.quantity, 0);
	}

	/** Hull plus shields: what it takes to destroy this ship. */
	private ourHp(): number {
		const s = this.account.ship;
		return s ? s.hull + s.shield : 0;
	}

	/** Weapon damage per tick of the current fit. */
	private firepower(): number {
		let dps = 0;
		for (const m of fitted(this.account)) {
			const st = this.catalog.item(m.type_id) as
				| { type?: string; damage?: number; cooldown?: number }
				| undefined;
			if (st?.type === "weapon" && st.damage)
				dps += st.damage / Math.max(1, st.cooldown ?? 1);
		}
		return dps;
	}

	private async missions(): Promise<Active[]> {
		const sc = (await this.s.get_active_missions()).structuredContent as
			| { missions?: { active?: Active[] } }
			| undefined;
		return sc?.missions?.active ?? [];
	}

	private isCombatJob(m: { objectives?: Objective[] }): boolean {
		const objs = m.objectives ?? [];
		return (
			objs.length > 0 &&
			objs.every(
				(o) => CREATURE_OBJECTIVE.test(o.type) || PIRATE_OBJECTIVE.test(o.type),
			)
		);
	}

	/** Unfinished objectives of open combat missions. */
	private openObjectives(active: Active[]): Objective[] {
		return active
			.filter((m) => this.isCombatJob(m))
			.flatMap((m) => m.objectives ?? [])
			.filter((o) => !o.completed);
	}

	// ---- docked: service, missions, fitting ----------------------------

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

	/** Respawn at the home station if the ship is lost. */
	private async setHome(): Promise<void> {
		if (this.homeSet || !this.dockedBase || this.here !== this.home) return;
		this.homeSet = true;
		await this.account.commands.spacemolt_salvage
			.set_home({ id: this.dockedBase })
			.then(() => log.info(`home base set to ${this.dockedBase}`))
			.catch((err) =>
				log.info(`set home: ${err instanceof Error ? err.message : err}`),
			);
	}

	private async turnIn(active: Active[]): Promise<number> {
		let done = 0;
		for (const m of active) {
			const ready =
				m.percent_complete >= 100 ||
				(m.objectives ?? []).every((o) => o.completed);
			if (!ready) continue;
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
				if (r?.chain_next) await this.accept(r.chain_next, "next in chain");
			} catch (err) {
				log.info(
					`"${m.title}" not handed in here: ${err instanceof Error ? err.message : err}`,
				);
			}
		}
		return done;
	}

	/** Accept by template id, or by mission id for one-off offers (`instance`). */
	private async accept(
		id: string,
		why: string,
		instance = false,
	): Promise<boolean> {
		try {
			const r = (
				await this.s.accept_mission(instance ? { id } : { template_id: id })
			).delta?.details;
			log.info(`accepted "${r?.title ?? id}" (${why})`);
			if (r?.mission_id && this.dockedBase)
				this.acceptedAt.set(r.mission_id, this.dockedBase);
			return true;
		} catch (err) {
			log.info(
				`could not accept ${id}: ${err instanceof Error ? err.message : err}`,
			);
			this.skip.add(id);
			return false;
		}
	}

	/** Why a board offer is not taken, or undefined to take it. */
	private rejectReason(offer: Offer): string | undefined {
		if (this.skip.has(offer.template_id ?? offer.mission_id))
			return "given up before";
		const objs = (offer.objectives ?? []) as Objective[];
		if (!this.isCombatJob({ objectives: objs })) return "not a hunt or bounty";
		if (offer.community) return "community";
		if (offer.required_modules?.length)
			return `needs ${offer.required_modules.join(", ")}`;
		if (offer.rewards.credits < config.missionMinCredits)
			return `pays ${offer.rewards.credits}cr`;
		// It never attacks leviathans (too big): a bounty on one would only
		// hold a slot.
		if (/leviathan/i.test(`${offer.title} ${offer.type}`)) return "leviathan";
		for (const o of objs) {
			if (o.target_player) return "targets a player";
			if (/leviathan/i.test(o.description ?? "")) return "leviathan";
			if (PIRATE_OBJECTIVE.test(o.type) && tierOf(o.pirate_tier) > this.maxTier)
				return `tier-${tierOf(o.pirate_tier)} pirates`;
		}
		return undefined;
	}

	/** Read the board here and fill free slots with hunts and bounties. */
	private async fillSlots(active: Active[]): Promise<number> {
		const baseId = this.dockedBase;
		if (!baseId) return 0;
		const sc = (await this.s.get_active_missions()).structuredContent as
			| { missions?: { max_missions?: number } }
			| undefined;
		const free = (sc?.missions?.max_missions ?? 5) - active.length;
		if (free <= 0) return 0;
		if (
			Date.now() - (this.boardReadAt.get(baseId) ?? 0) <
			config.boardRefreshMs
		)
			return 0;
		this.boardReadAt.set(baseId, Date.now());
		let offers: Offer[];
		try {
			offers = (await this.s.get_missions()).structuredContent?.missions ?? [];
		} catch (err) {
			log.info(`no mission board: ${err instanceof Error ? err.message : err}`);
			return 0;
		}
		const doable: Offer[] = [];
		const skipped = new Map<string, number>();
		for (const offer of offers) {
			const why = this.rejectReason(offer);
			if (!why) {
				doable.push(offer);
				continue;
			}
			const key = why.replace(/\d+/g, "N");
			skipped.set(key, (skipped.get(key) ?? 0) + 1);
		}
		doable.sort((a, b) => b.rewards.credits - a.rewards.credits);
		const reasons = [...skipped]
			.sort((a, b) => b[1] - a[1])
			.map(([why, n]) => `${n} ${why}`)
			.join("; ");
		log.info(
			`board: ${offers.length} missions, ${doable.length} hunts/bounties doable, ${free} slot(s) free${reasons ? ` (skipped: ${reasons})` : ""}`,
		);
		let taken = 0;
		for (const offer of doable) {
			if (taken >= free) break;
			if (
				await this.accept(
					offer.template_id ?? offer.mission_id,
					`${offer.rewards.credits}cr, ${offer.title}`,
					!offer.template_id,
				)
			)
				taken++;
		}
		return taken;
	}

	/**
	 * Fit what the starter hull lacks for fighting, sold here and affordable
	 * above the reserve: a shield booster in a free defense slot, then repair
	 * kits up to `combatRepairKits`.
	 */
	private async fitOut(): Promise<void> {
		const ship = this.account.ship;
		if (!ship) return;
		const market = this.account.commands.spacemolt_market;
		const reserve = config.creditReserve;
		const defense = fitted(this.account).filter((m) => m.slot === "defense");
		if (defense.length < ship.defense_slots) {
			const price = await this.ask("shield_booster_i");
			if (price && (this.account.credits ?? 0) - price >= reserve) {
				try {
					await this.s.buy({ id: "shield_booster_i", quantity: 1 });
					await this.s.install_mod({ id: "shield_booster_i" });
					log.info(`fitted a Shield Booster I (${price}cr)`);
					await this.s.get_ship({}).catch(() => {});
				} catch (err) {
					log.info(
						`shield booster: ${err instanceof Error ? err.message : err}`,
					);
				}
			}
		}
		const kits = config.combatRepairKits - this.inCargo("repair_kit");
		if (kits <= 0) return;
		const est = (
			await market
				.estimate_purchase({ item_id: "repair_kit", quantity: kits })
				.catch(() => undefined)
		)?.structuredContent;
		if (
			!est ||
			est.unfilled > 0 ||
			(this.account.credits ?? 0) - est.total_cost < reserve
		)
			return;
		await this.s
			.buy({ id: "repair_kit", quantity: kits })
			.then(() =>
				log.info(`bought ${kits} repair kit(s) (${est.total_cost}cr)`),
			)
			.catch((err) =>
				log.info(`repair kits: ${err instanceof Error ? err.message : err}`),
			);
	}

	/** Lowest ask for an item at the docked station, if it is sold here. */
	private async ask(itemId: string): Promise<number | undefined> {
		const items =
			(
				await this.account.commands.spacemolt_market
					.view_market({ item_id: itemId })
					.catch(() => undefined)
			)?.structuredContent?.items ?? [];
		const i = items.find((x) => x.item_id === itemId);
		return i && i.best_sell > 0 && i.sell_quantity > 0
			? i.best_sell
			: undefined;
	}

	/** Everything done at a station between hunts. */
	private async docked(): Promise<void> {
		await this.setHome();
		await this.service();
		await recordMarketPrices(this.account, this.memory).catch(() => {});
		await sellCargo(
			this.account,
			this.memory,
			this.catalog,
			new Set(["repair_kit"]),
		).catch((err) =>
			log.info(`selling loot: ${err instanceof Error ? err.message : err}`),
		);
		let active = await this.missions();
		if (await this.turnIn(active)) active = await this.missions();
		if (await this.dropLeviathans(active)) active = await this.missions();
		await this.fillSlots(active);
		await this.fitOut();
	}

	/** Abandon bounties on leviathans (taken before it skipped them). */
	private async dropLeviathans(active: Active[]): Promise<boolean> {
		let dropped = false;
		for (const m of active) {
			if (!/leviathan/i.test(m.title)) continue;
			log.info(`abandoning "${m.title}": it never attacks leviathans`);
			this.skip.add(m.mission_id);
			await this.s.abandon_mission({ id: m.mission_id }).catch(() => {});
			dropped = true;
		}
		return dropped;
	}

	/** Should it head for a station before hunting on? */
	private async needsDock(active: Active[]): Promise<boolean> {
		if (this.hullFraction() < config.combatRepairBelow) return true;
		const ship = this.account.ship;
		if (ship && ship.fuel < ship.max_fuel * config.huntRefuelBelow) return true;
		if (this.cargoFraction() >= 0.8) return true;
		if (active.some((m) => (m.objectives ?? []).every((o) => o.completed)))
			return true;
		// Free slots and no work: go read a board.
		return !this.openObjectives(active).length && this.boardStale();
	}

	private boardStale(): boolean {
		const station = this.station();
		return (
			!!station?.baseId &&
			Date.now() - (this.boardReadAt.get(station.baseId) ?? 0) >=
				config.boardRefreshMs
		);
	}

	/** The station to return to: here if there is one, else at home. */
	private station(): PoiInfo | undefined {
		const here = this.here;
		return (
			(here && this.memory.stationsIn(here)[0]) ||
			this.memory.stationsIn(this.home)[0]
		);
	}

	private async dock(active: Active[]): Promise<boolean> {
		if (this.dockedBase) return true;
		// Finished jobs go back where they were taken, if known and in range.
		const done = active.find((m) =>
			(m.objectives ?? []).every((o) => o.completed),
		);
		const issuer = done && this.acceptedAt.get(done.mission_id);
		const station =
			(issuer && this.memory.pois().find((p) => p.baseId === issuer)) ||
			this.station();
		if (!station) return false;
		await goToPoi(this.account, this.memory, station.id);
		await dockAt(this.account, this.memory, station);
		return true;
	}

	// ---- hunting grounds -------------------------------------------------

	/**
	 * Systems within range of home by charted connections, with their jump
	 * count. Uncharted ones are included (with no POIs known yet).
	 */
	private systemsInRange(): Map<string, number> {
		const dist = new Map([[this.home, 0]]);
		const queue = [this.home];
		while (queue.length) {
			const id = queue.shift() as string;
			const d = dist.get(id) as number;
			const sys = this.memory.system(id);
			if (!sys || d >= this.profile.maxJumps + this.reach.jumps) continue;
			for (const next of sys.connections) {
				if (dist.has(next)) continue;
				dist.set(next, d + 1);
				queue.push(next);
			}
		}
		return dist;
	}

	private lawless(systemId: string): boolean {
		const e =
			this.memory.empire(systemId) ?? this.memory.system(systemId)?.empire;
		return e === "";
	}

	/**
	 * The next place to look for quarry: the nearest asteroid belt not
	 * checked lately. With a pirate bounty open, belts in lawless systems
	 * (where pirates roam) come first; otherwise policed ones, preferring
	 * belts where hunted species were seen. An uncharted system in range is
	 * returned as a system to chart.
	 */
	private nextGround(
		wantPirates: boolean,
	): { poi?: PoiInfo; systemId: string } | undefined {
		const now = Date.now();
		let best: { poi?: PoiInfo; systemId: string; score: number } | undefined;
		for (const [systemId, jumps] of this.systemsInRange()) {
			const sys = this.memory.system(systemId);
			const lawless = this.lawless(systemId);
			// Lawless space only when pirates are wanted.
			if (lawless && !wantPirates) continue;
			const bias = wantPirates === lawless ? 0 : 3;
			if (!sys) {
				if (this.skip.has(`system:${systemId}`)) continue;
				const score = jumps + bias + 0.5;
				if (!best || score < best.score) best = { systemId, score };
				continue;
			}
			for (const poiId of sys.pois) {
				const poi = this.memory.poi(poiId);
				if (poi?.type !== "asteroid_belt") continue;
				if (now - (this.checkedAt.get(poiId) ?? 0) < config.huntRecheckMs)
					continue;
				const seen = this.creaturesSeen.has(poiId) ? -1 : 0;
				const score = jumps + bias + seen;
				if (!best || score < best.score) best = { poi, systemId, score };
			}
		}
		return best;
	}

	// ---- picking a fight ---------------------------------------------------

	/** Something here worth attacking, or undefined (with the reason logged). */
	private chooseQuarry(
		nearby: Nearby,
		objectives: Objective[],
	): Quarry | undefined {
		const hp = this.ourHp();
		const pirateTiers = objectives
			.filter((o) => PIRATE_OBJECTIVE.test(o.type))
			.map((o) => tierOf(o.pirate_tier));
		const species = objectives
			.filter((o) => CREATURE_OBJECTIVE.test(o.type))
			.map((o) => norm(o.description ?? ""));

		// Pirates: the whole crew at the POI joins, so judge it as one.
		const crews = new Map<string, Pirate[]>();
		for (const p of nearby.pirates) {
			const k = p.faction ?? p.pirate_id;
			crews.set(k, [...(crews.get(k) ?? []), p]);
		}
		let pirate: { p: Pirate; score: number } | undefined;
		for (const crew of crews.values()) {
			const crewHp = crew.reduce((n, p) => n + p.hull + p.shield, 0);
			const why = crew.some((p) => p.is_boss)
				? "has a boss"
				: crew.length > config.maxPirateCrew
					? `${crew.length} ships`
					: crewHp > hp * config.pirateHpRatio
						? `${crewHp} hp vs our ${hp}`
						: crew.some((p) => tierOf(p.tier) > this.maxTier)
							? "tier too high"
							: undefined;
			if (why) {
				log.info(
					`leaving pirate crew ${crew[0]?.faction_name ?? crew[0]?.name} alone: ${why}`,
				);
				continue;
			}
			for (const p of crew) {
				if (p.status && /dead|destroyed/i.test(p.status)) continue;
				// Bounty tier first, then the weakest.
				const bounty = pirateTiers.includes(tierOf(p.tier)) ? -1e6 : 0;
				const score = bounty + p.hull + p.shield;
				if (!pirate || score < pirate.score) pirate = { p, score };
			}
		}
		if (pirate)
			return {
				kind: "pirate",
				id: pirate.p.pirate_id,
				name: `${pirate.p.name} (${pirate.p.tier})`,
				pirate: pirate.p,
			};

		// Wildlife: wild, unrestricted, not already fighting, and not too big.
		let creature: { c: Creature; score: number } | undefined;
		const passed = new Map<string, number>();
		const pass = (why: string) => passed.set(why, (passed.get(why) ?? 0) + 1);
		for (const c of nearby.creatures) {
			if (c.branded || c.hunt_restrictions?.length) {
				pass("protected");
				continue;
			}
			if (c.in_combat) {
				pass("already fighting");
				continue;
			}
			if (
				!this.nearlyDead(c) &&
				(this.elusive.get(norm(c.species)) ?? 0) > Date.now()
			) {
				pass("got away before");
				continue;
			}
			if (
				/leviathan/i.test(c.role) ||
				/leviathan/i.test(c.species) ||
				c.max_hull > hp * config.creatureHpRatio
			) {
				pass("too big");
				continue;
			}
			const wanted = species.some(
				(d) => d.includes(norm(c.name)) || d.includes(norm(c.species)),
			);
			// Without a hunt open, any small game is fair: it drops meat and hide.
			if (species.length && !wanted && pirateTiers.length === 0) {
				pass("not hunted");
				continue;
			}
			const score = (wanted ? -1e6 : 0) + c.hull;
			if (!creature || score < creature.score) creature = { c, score };
		}
		if (creature)
			return {
				kind: "creature",
				id: creature.c.creature_id,
				name: creature.c.name,
				creature: creature.c,
			};
		if (passed.size)
			log.info(
				`creatures here passed over: ${[...passed].map(([w, n]) => `${n} ${w}`).join(", ")}`,
			);
		return undefined;
	}

	/**
	 * Wait (out of battle) for shields to recharge to `combatShieldMin` of
	 * full, for at most `combatShieldWaitMs`: starting a fight half-shielded
	 * puts the damage straight on the hull.
	 */
	private async waitForShields(): Promise<void> {
		const low = () => {
			const s = this.account.ship;
			return (
				!!s?.max_shield && s.shield < s.max_shield * config.combatShieldMin
			);
		};
		if (!low()) return;
		const s = this.account.ship;
		log.info(`waiting for shields to recharge (${s?.shield}/${s?.max_shield})`);
		const until = Date.now() + config.combatShieldWaitMs;
		while (low() && Date.now() < until && !this.signal.aborted) {
			await sleep(10_000, this.signal);
			await this.account.refresh().catch(() => {});
			// Something attacked meanwhile: that fight comes first.
			if (await this.battleStatus()) return;
		}
		const now = this.account.ship;
		log.info(
			`shields ${now?.shield}/${now?.max_shield}${low() ? " (gave up waiting)" : ""}`,
		);
	}

	/** Look around this POI and attack the best quarry. Returns whether it fought. */
	private async huntHere(
		objectives: Objective[],
		recharged = false,
	): Promise<boolean> {
		const poiId = this.account.location?.poi_id;
		const nearby = (await this.s.get_nearby()).structuredContent;
		if (!nearby) return false;
		const quarry = this.chooseQuarry(nearby, objectives);
		const species = objectives
			.filter((o) => CREATURE_OBJECTIVE.test(o.type))
			.map((o) => norm(o.description ?? ""));
		if (
			poiId &&
			nearby.creatures.some((c) =>
				species.some((d) => d.includes(norm(c.name))),
			)
		)
			this.creaturesSeen.set(poiId, Date.now());
		if (!quarry) {
			// Only an empty belt waits out huntRecheckMs: after a fight it looks again.
			if (poiId) this.checkedAt.set(poiId, Date.now());
			log.info(
				`nothing to fight here (${nearby.pirate_count} pirates, ${nearby.creature_count} creatures)`,
			);
			return false;
		}
		// Recharge first, then look again (the quarry may have moved on),
		// unless it is a nearly dead creature that might get away.
		const finishing =
			quarry.kind === "creature" && this.nearlyDead(quarry.creature);
		if (!recharged && !finishing) {
			const s = this.account.ship;
			if (s?.max_shield && s.shield < s.max_shield * config.combatShieldMin) {
				await this.waitForShields();
				if (await this.battleStatus()) {
					await this.fight();
					await this.loot();
					return true;
				}
				return this.huntHere(objectives, true);
			}
		}
		log.info(
			`attacking ${quarry.kind} ${quarry.name} (hull ${quarry.kind === "pirate" ? `${quarry.pirate.hull}+${quarry.pirate.shield} shield` : quarry.creature.hull}; ours ${this.account.ship?.hull}+${this.account.ship?.shield}, ${this.firepower()} dmg/tick)`,
		);
		try {
			if (quarry.kind === "pirate") await this.s.attack({ id: quarry.id });
			else await this.s.hunt({ id: quarry.id });
		} catch (err) {
			log.info(
				`could not attack ${quarry.name}: ${err instanceof Error ? err.message : err}`,
			);
			if (poiId) this.checkedAt.set(poiId, Date.now());
			return false;
		}
		const outcome = await this.fight();
		this.reach.busy();
		if (
			quarry.kind === "creature" &&
			(outcome === "escaped" ||
				(outcome === "unclear" && (await this.outran(quarry.creature))))
		) {
			this.elusive.set(
				norm(quarry.creature.species),
				Date.now() + config.elusiveMs,
			);
			log.info(
				`${quarry.name} got away; leaving ${quarry.creature.species} alone for ${config.elusiveMs / 3_600_000}h`,
			);
		}
		await this.loot();
		return true;
	}

	// ---- battle ------------------------------------------------------------

	private async battleStatus() {
		try {
			const st = (await this.battle.status()).structuredContent;
			return st?.is_participant ? st : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Fight until the battle ends: keep firing, patch the hull with a repair
	 * kit below `combatKitBelow`, and flee below `combatFleeBelow` (or when
	 * out of kits and still losing).
	 */
	private async fight(): Promise<"won" | "escaped" | "unclear" | "fled"> {
		const me = this.account.player?.id;
		let fleeing = false;
		let stanceSet = false;
		let kitFailed = false;
		let closing = false;
		/** When it last had the target in reach (or the battle began). */
		let inReachAt = Date.now();
		let enemiesLeft = false;
		let escaped = false;
		let missing = 0;
		const started = Date.now();
		while (!this.signal.aborted) {
			const st = await this.battleStatus();
			if (!st) {
				// A new battle may not show for a tick or two: only give up on it
				// after a few empty reads.
				if (++missing >= 3) break;
				await sleep(config.combatPollMs, this.signal);
				continue;
			}
			missing = 0;
			const parts = st.participants ?? [];
			const self = parts.find((p) => p.player_id === me);
			const enemies = parts.filter(
				(p) => self && p.side_id !== self.side_id && (p.hull_pct ?? 1) > 0,
			);
			enemiesLeft = enemies.length > 0;
			if (self && !enemies.length) break;
			if (!stanceSet) {
				stanceSet = true;
				await this.battle.stance({ id: "fire" }).catch(() => {});
			}
			const hull = (self?.hull_pct ?? this.hullFraction() * 100) / 100;
			if (
				!fleeing &&
				!kitFailed &&
				hull < config.combatKitBelow &&
				this.inCargo("repair_kit")
			) {
				await this.s
					.use_item({ id: "repair_kit", quantity: 1 })
					.then(() =>
						log.info(
							`patched hull with a repair kit (was ${Math.round(hull * 100)}%)`,
						),
					)
					.catch((err) => {
						kitFailed = true;
						log.info(`repair kit: ${err instanceof Error ? err.message : err}`);
					});
				continue;
			}
			if (!fleeing && hull < config.combatFleeBelow) {
				fleeing = true;
				log.warn(
					`hull at ${Math.round(hull * 100)}%: fleeing${st.combat_state?.can_escape === false ? " (escape blocked!)" : ""}`,
				);
				await this.battle.stance({ id: "flee" }).catch(() => {});
			}
			if (!fleeing && Date.now() - started > config.combatMaxMs) {
				log.warn("battle is taking too long: fleeing");
				fleeing = true;
				await this.battle.stance({ id: "flee" }).catch(() => {});
			}
			// Weapons only fire within reach: close in on the target until it is.
			if (!fleeing && self) {
				const target =
					enemies.find((p) => p.player_id === self.target_id) ??
					[...enemies].sort(
						(a, b) => (a.zone_distance ?? 0) - (b.zone_distance ?? 0),
					)[0];
				const reach = st.combat_state?.max_weapon_reach ?? 0;
				if (target && (target.zone_distance ?? 0) > reach) {
					if (!closing)
						log.info(
							`closing in on ${target.username} (distance ${target.zone_distance}, reach ${reach})`,
						);
					closing = true;
					if (Date.now() - inReachAt > config.combatChaseMs) {
						log.info(`can't catch ${target.username}: breaking off`);
						escaped = fleeing = true;
						await this.battle.stance({ id: "flee" }).catch(() => {});
					} else await this.battle.advance().catch(() => {});
				} else {
					closing = false;
					inReachAt = Date.now();
				}
			}
			await sleep(config.combatPollMs, this.signal);
		}
		await this.s.get_ship({}).catch(() => {});
		log.info(
			`battle over: hull ${this.account.ship?.hull}/${this.account.ship?.max_hull}${fleeing ? " (fled)" : ""}`,
		);
		if (escaped) return "escaped";
		if (fleeing) return "fled";
		// The battle vanished with the enemy last seen alive: a kill between
		// two reads, or it fled (the caller looks for a wreck).
		return enemiesLeft ? "unclear" : "won";
	}

	/**
	 * After a battle that ended with the creature last seen alive: did it get
	 * away? Creatures often break off and stay put, wounded: that's no escape
	 * while the fight made progress (it gets attacked again). It got away if
	 * it left without a wreck, or is still here unhurt.
	 */
	private async outran(c: Creature): Promise<boolean> {
		const nearby = (await this.s.get_nearby().catch(() => undefined))
			?.structuredContent;
		if (!nearby) return false;
		const still = nearby.creatures.find((n) => n.creature_id === c.creature_id);
		if (still) return !this.nearlyDead(still) && still.hull >= c.hull;
		return !(await this.killedHere(c.name));
	}

	/** Down to a sliver of hull (or one volley): finish it off. */
	private nearlyDead(c: Creature): boolean {
		return (
			c.hull <= c.max_hull * config.nearlyDeadShare ||
			c.hull <= this.firepower()
		);
	}

	/** Whether a wreck of its kill by this name lies here. */
	private async killedHere(name: string): Promise<boolean> {
		const wrecks = (
			await this.account.commands.spacemolt_salvage
				.wrecks()
				.catch(() => undefined)
		)?.structuredContent?.wrecks;
		// Can't tell: assume a kill rather than shun the species.
		if (!wrecks) return true;
		const mine = this.account.player?.id;
		return wrecks.some((w) => w.killer_id === mine && w.victim_name === name);
	}

	/** Loot the wrecks of its kills here, as far as the hold allows. */
	private async loot(): Promise<void> {
		const salvage = this.account.commands.spacemolt_salvage;
		const wrecks =
			(await salvage.wrecks().catch(() => undefined))?.structuredContent
				?.wrecks ?? [];
		const mine = this.account.player?.id;
		for (const w of wrecks) {
			if (w.killer_id !== mine) continue;
			const cargo = w.cargo ?? [];
			if (!cargo.length && !w.modules?.length) continue;
			if (this.cargoFraction() >= 1) break;
			try {
				await salvage.loot({ id: w.id });
				log.info(
					`looted the wreck of ${w.victim_name} (${cargo.map((c) => `${c.quantity} ${c.item_id}`).join(", ") || "modules"})`,
				);
			} catch (err) {
				log.info(
					`looting ${w.victim_name}: ${err instanceof Error ? err.message : err}`,
				);
			}
		}
	}

	// ---- the loop ------------------------------------------------------------

	async step(): Promise<void> {
		// Restarted mid-battle: finish it first.
		if (await this.battleStatus()) {
			log.info("in a battle: fighting it out");
			await this.fight();
			return;
		}
		const loc = this.account.location;
		if (loc?.system_id && !this.memory.system(loc.system_id))
			await chartCurrentSystem(this.account, this.memory);

		let active = await this.missions();
		if (this.dockedBase || (await this.needsDock(active))) {
			if (!(await this.dock(active))) {
				log.warn("no known station to dock at; waiting");
				await sleep(config.idleWaitMs, this.signal);
				return;
			}
			await this.docked();
			active = await this.missions();
			// Don't hunt with a damaged hull it couldn't afford to repair.
			if (this.hullFraction() < config.combatRepairBelow) {
				log.warn(
					`hull ${Math.round(this.hullFraction() * 100)}% and can't repair (credits ${this.account.credits}); waiting`,
				);
				await sleep(config.idleWaitMs, this.signal);
				return;
			}
		}

		const objectives = this.openObjectives(active);
		const wantPirates = objectives.some((o) => PIRATE_OBJECTIVE.test(o.type));
		// At a belt already: look before moving on.
		const poi = loc?.poi_id ? this.memory.poi(loc.poi_id) : undefined;
		if (
			!this.dockedBase &&
			poi?.type === "asteroid_belt" &&
			Date.now() - (this.checkedAt.get(poi.id) ?? 0) >= config.huntRecheckMs &&
			(await this.huntHere(objectives))
		)
			return;

		const ground = this.nextGround(wantPirates);
		if (!ground) {
			this.reach.idle();
			log.info("every hunting ground in range checked lately; waiting");
			await sleep(config.idleWaitMs, this.signal);
			return;
		}
		if (!ground.poi) {
			log.info(`charting ${ground.systemId} for hunting grounds`);
			try {
				await goToSystem(this.account, this.memory, ground.systemId);
			} catch (err) {
				this.skip.add(`system:${ground.systemId}`);
				throw err;
			}
			return;
		}
		log.info(
			`hunting at ${ground.poi.name} (${ground.systemId}${this.lawless(ground.systemId) ? ", lawless" : ""})`,
		);
		await goToPoi(this.account, this.memory, ground.poi.id);
		await this.huntHere(objectives);
	}
}
