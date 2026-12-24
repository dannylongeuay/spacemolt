import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { type Commands, MissionDesk } from "./desk.ts";
import { errMsg, log, logChanged } from "./log.ts";
import type { Memory, PoiInfo } from "./memory.ts";
import { chartCurrentSystem, dockAt, goToPoi, refuel } from "./nav.ts";
import type { Profile } from "./players.ts";
import type { Catalog } from "./trade.ts";

/**
 * One account and what every bot playing it shares: its profile, memory,
 * the catalog, its mission slots (`desk`) and the stop signal, plus the
 * small things every bot does with its ship.
 */
export class Pilot {
	/** Home system (from the profile, else where the ship started). */
	readonly home: string;
	/** The account's mission slots, shared by all its bots. */
	readonly desk: MissionDesk;

	constructor(
		readonly account: Account,
		readonly profile: Profile,
		readonly memory: Memory,
		readonly catalog: Catalog,
		readonly signal: AbortSignal,
	) {
		this.home = profile.homeSystem ?? account.location?.system_id ?? "unknown";
		this.desk = new MissionDesk(account, memory.world);
	}

	get s(): Commands {
		return this.account.commands.spacemolt;
	}

	get here(): string | undefined {
		return this.account.location?.system_id ?? undefined;
	}

	get dockedBase(): string | undefined {
		return this.account.location?.docked_at ?? undefined;
	}

	/** Units of an item in the hold. */
	inCargo(itemId: string): number {
		return (this.account.cargo ?? [])
			.filter((c) => c.item_id === itemId)
			.reduce((n, c) => n + c.quantity, 0);
	}

	freeCargo(): number {
		const s = this.account.ship;
		return s ? s.cargo_capacity - s.cargo_used : 0;
	}

	/** Cargo space one unit of an item takes (modules take several). */
	sizeOf(itemId: string): number {
		return this.catalog.item(itemId)?.size ?? 1;
	}

	/**
	 * Repair and refuel when below `repairBelow` / `refuelBelow`. Assumes
	 * docked; a refusal (e.g. can't afford it) is logged, not thrown.
	 */
	async repairAndRefuel(): Promise<void> {
		const ship = this.account.ship;
		if (ship && ship.hull < ship.max_hull * config.repairBelow) {
			const r = await this.s
				.repair({})
				.catch((err) => log.info(`repair: ${errMsg(err)}`));
			if (r) log.info(`repaired hull (${r.delta?.details?.cost ?? "?"}cr)`);
		}
		if (ship && ship.fuel < ship.max_fuel * config.refuelBelow)
			await this.refuelHere().catch((err) =>
				log.info(`refuel: ${errMsg(err)}`),
			);
	}

	/**
	 * Refuel here, unless fuel (tax included) is known to cost over
	 * `fuelPriceMargin` more here than at another station within reach:
	 * then only top up to `fuelReserve` of the tank (nothing if above it),
	 * and fill up where it is cheap. Stations never refuelled at are tried,
	 * so their price becomes known.
	 */
	async refuelHere(): Promise<void> {
		const ship = this.account.ship;
		const base = this.dockedBase;
		if (!ship || !base) return;
		const price = this.memory.fuelPrice(base);
		const cheaper = price === undefined ? undefined : this.cheapestFuel(base);
		if (
			price !== undefined &&
			cheaper &&
			price > cheaper.price * (1 + config.fuelPriceMargin)
		) {
			const reserve = Math.ceil(ship.max_fuel * config.fuelReserve);
			const where = `fuel costs ${price.toFixed(1)}cr/unit here vs ${cheaper.price.toFixed(1)}cr at ${cheaper.poi.name}`;
			if (ship.fuel >= reserve) {
				logChanged(
					"fuel",
					`${where}: not refuelling (${ship.fuel}/${ship.max_fuel})`,
				);
				return;
			}
			log.info(`${where}: topping up to ${reserve} only`);
			await refuel(this.account, this.memory, reserve - ship.fuel);
			return;
		}
		await refuel(this.account, this.memory);
	}

	/** The station within `maxJumps` (not `except`) with the cheapest known fuel. */
	private cheapestFuel(
		except: string,
	): { poi: PoiInfo; price: number } | undefined {
		const dist = this.memory.distances(
			this.here ?? this.home,
			this.profile.maxJumps,
		);
		let best: { poi: PoiInfo; price: number } | undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || poi.baseId === except) continue;
			if (!dist.has(poi.systemId) || !this.memory.canDock(poi.baseId)) continue;
			const price = this.memory.fuelPrice(poi.baseId);
			if (price !== undefined && (!best || price < best.price))
				best = { poi, price };
		}
		return best;
	}

	/**
	 * The station to dock at when nothing better is planned: in this system,
	 * else at home, else the nearest known one outside lawless space.
	 */
	nearestStation(): PoiInfo | undefined {
		const here = this.here;
		const local =
			(here && this.memory.stationsIn(here)[0]) ||
			this.memory.stationsIn(this.home)[0];
		if (local) return local;
		const dist = this.memory.distances(here ?? this.home);
		let best: { poi: PoiInfo; n: number } | undefined;
		for (const poi of this.memory.pois()) {
			if (!poi.baseId || !this.memory.canDock(poi.baseId)) continue;
			const n = dist.get(poi.systemId);
			if (n === undefined || (best && n >= best.n)) continue;
			const empire =
				this.memory.empire(poi.systemId) ??
				this.memory.system(poi.systemId)?.empire;
			if (empire === "") continue;
			best = { poi, n };
		}
		return best?.poi;
	}

	/** Dock at `nearestStation`. Returns false when no station is known. */
	async dockNearest(): Promise<boolean> {
		if (this.dockedBase) return true;
		const here = this.here;
		// Restarted mid-jump: the ship is nowhere yet. The player loop waits a
		// moment for this one, instead of a step finding no station near "".
		if (!here) throw new Error("no_current_system: ship not placed yet");
		if (!this.memory.system(here))
			await chartCurrentSystem(this.account, this.memory);
		const station = this.nearestStation();
		if (!station) return false;
		await goToPoi(this.account, this.memory, station.id);
		await dockAt(this.account, this.memory, station);
		return true;
	}
}
