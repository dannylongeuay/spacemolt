import type { Account } from "@spacemolt/lib";
import { config } from "./config.ts";
import { filterKey, type Memory, type PoiInfo } from "./memory.ts";
import type { Perf } from "./perf.ts";
import type { Catalog } from "./trade.ts";

/** What a ship fit means for earnings. */
export interface Fit {
	cargo: number;
	power: number;
	/** Resources the fitted extraction filters reject. */
	filters: Set<string>;
}

/** Fixed time per trip for undocking, docking and selling. */
const DOCK_SECS = 120;
/** Time per jump between systems (seen in the logs: ~70 s). */
const JUMP_SECS = 70;

/** Resources an extraction filter module rejects ("filter_iron_ore" -> iron_ore). */
export function filteredBy(special: unknown): string[] {
	return String(special ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.startsWith("filter_"))
		.map((s) => s.slice("filter_".length));
}

/**
 * Credits per hour at a belt: units per hour (measured mining speed, the
 * belt's round trip to a station) times the value of a unit there (the ore
 * mix the bot gets, priced at the latest market asks, minus filtered ores).
 */
export class Economy {
	constructor(
		private readonly memory: Memory,
		private readonly catalog: Catalog,
		private readonly perf: Perf,
		/** Belts in range worth considering. */
		private readonly belts: () => PoiInfo[],
		/** Jumps from a belt's system to where the bot sells. */
		private readonly hopsToSell: (poi: PoiInfo) => number,
		/** Extra credits per unit on top of the market (open mining contracts). */
		private readonly bonus: (itemId: string) => number = () => 0,
		/**
		 * Best bid for an item at stations where the bot sells: 0 when markets
		 * there were read lately and none bids for it, undefined when none were
		 * read (see `price`). Omit to value at the last price seen.
		 */
		private readonly bestBid?: (itemId: string) => number | undefined,
		/** Share of its last price that ore nobody bids for is worth (see `price`). */
		private readonly unbidShare: () => number = () => config.unbidValueShare,
		/**
		 * What a load mined at a belt would fetch at the best station to sell
		 * it, going by what the bids there take; undefined to value ore by the
		 * unit (see `price`), which assumes bids without end.
		 */
		private readonly loadValue?: (
			load: Map<string, number>,
			poi: PoiInfo,
		) => number | undefined,
	) {}

	/**
	 * Credits per unit: the best bid where the bot sells, when it knows of
	 * one; else the last price seen (or catalog value), cut to
	 * `unbidValueShare` when markets in range were read and none bids for
	 * it, so ore nobody buys doesn't look worth mining.
	 */
	price(itemId: string): number {
		const bid = this.bestBid?.(itemId);
		if (bid) return bid;
		const last =
			this.memory.price(itemId) ?? this.catalog.item(itemId)?.base_value ?? 1;
		return bid === 0 ? last * this.unbidShare() : last;
	}

	/** The current ship's fit. */
	fitOf(account: Account, power: number): Fit {
		const filters = new Set<string>();
		for (const m of (account.state.modules ?? []) as { type_id: string }[])
			for (const r of filteredBy(
				(this.catalog.item(m.type_id) as { special?: unknown } | undefined)
					?.special,
			))
				filters.add(r);
		return { cargo: account.ship?.cargo_capacity ?? 0, power, filters };
	}

	/**
	 * Expected credits per unit mined at a belt with these filters. Uses the
	 * ore mix actually mined there when known, else the deposits seen (weighted
	 * by richness). Depleted deposits and filtered ores are left out; 0 when
	 * nothing is left. With `contracts`, ore open contracts still need is
	 * worth their reward per unit on top (for choosing where to mine, not for
	 * judging upgrades: a contract pays once).
	 */
	valuePerUnit(
		poi: PoiInfo,
		filters: Set<string>,
		contracts = false,
		cargo = 0,
	): number {
		const left = new Set(
			(poi.deposits ?? [])
				.filter((d) => d.remaining === -1 || (d.remaining ?? 0) > 0)
				.map((d) => d.item_id),
		);
		const mix = this.mixFor(poi, filters);
		const weights: [string, number][] = mix
			? Object.entries(mix)
			: (poi.deposits ?? []).map((d) => [d.item_id, d.richness ?? 50]);
		const ores = weights.filter(
			([id, w]) =>
				w > 0 && !filters.has(id) && !(poi.deposits && !left.has(id)),
		);
		const units = ores.reduce((n, [, w]) => n + w, 0);
		if (units <= 0) return 0;
		const load =
			cargo > 0
				? this.loadValue?.(
						new Map(ores.map(([id, w]) => [id, (cargo * w) / units])),
						poi,
					)
				: undefined;
		let value = 0;
		for (const [id, w] of ores)
			value +=
				w *
				((load === undefined ? this.price(id) : 0) +
					(contracts ? this.bonus(id) : 0));
		return value / units + (load ?? 0) / Math.max(cargo, 1);
	}

	/**
	 * The learned ore mix to use for these filters: the one mined with exactly
	 * these filters, else the unfiltered one, else the largest. (Filtered ores
	 * are dropped by the caller; the rest keep their proportions.)
	 */
	private mixFor(
		poi: PoiInfo,
		filters: Set<string>,
	): Record<string, number> | undefined {
		const mixes = poi.yields;
		if (!mixes) return undefined;
		const total = (m: Record<string, number>) =>
			Object.values(m).reduce((a, b) => a + b, 0);
		return (
			mixes[filterKey(filters)] ??
			mixes[""] ??
			Object.values(mixes).sort((a, b) => total(b) - total(a))[0]
		);
	}

	overheadSecs(poi: PoiInfo): number {
		return DOCK_SECS + 2 * JUMP_SECS * this.hopsToSell(poi);
	}

	/** Credits per hour mining this belt with this fit. */
	rate(fit: Fit, poi: PoiInfo, contracts = false): number {
		const vpu = this.valuePerUnit(poi, fit.filters, contracts, fit.cargo);
		if (vpu <= 0) return 0;
		return (
			this.perf.unitsPerHour(fit.cargo, fit.power, this.overheadSecs(poi)) * vpu
		);
	}

	/**
	 * The best belt in range for this fit, and its credits per hour; with
	 * `contracts`, counting open mining contracts.
	 */
	best(fit: Fit, contracts = false): { poi?: PoiInfo; cph: number } {
		let best: { poi?: PoiInfo; cph: number } = { cph: 0 };
		for (const poi of this.belts()) {
			const cph = this.rate(fit, poi, contracts);
			if (cph > best.cph) best = { poi, cph };
		}
		return best;
	}
}
