/** One deposit at a mining POI, as last observed. */
export interface Deposit {
	item_id: string;
	richness?: number;
	/** -1 = unlimited. */
	remaining?: number;
}

export interface PoiInfo {
	id: string;
	systemId: string;
	type: string;
	name: string;
	baseId?: string;
	deposits?: Deposit[];
	/** Epoch ms when deposits were last observed. */
	seenAt?: number;
	/**
	 * Units mined here per resource, with older runs decayed: the ore mix the
	 * bot actually gets at this belt (with whatever filters it had fitted).
	 */
	yields?: Record<string, number>;
}

export interface SystemInfo {
	id: string;
	empire?: string;
	connections: string[];
	pois: string[];
	chartedAt: number;
}

interface MemoryData {
	systems: Record<string, SystemInfo>;
	pois: Record<string, PoiInfo>;
	/** Last seen reference (ask) price per item, used to value ore. */
	prices: Record<string, { price: number; at: number }>;
	/** Owning empire per system, from the galaxy map ("" = unclaimed). */
	empires?: Record<string, string>;
}

/**
 * In-process knowledge base. Nothing is written to disk: after a restart the
 * bot re-learns belts, stations and prices as it goes.
 */
export class Memory {
	private readonly data: MemoryData = { systems: {}, pois: {}, prices: {} };

	system(id: string): SystemInfo | undefined {
		return this.data.systems[id];
	}

	poi(id: string): PoiInfo | undefined {
		return this.data.pois[id];
	}

	pois(): PoiInfo[] {
		return Object.values(this.data.pois);
	}

	recordSystem(
		sys: SystemInfo,
		pois: Omit<PoiInfo, "deposits" | "seenAt">[],
	): void {
		this.data.systems[sys.id] = sys;
		for (const p of pois)
			this.data.pois[p.id] = { ...this.data.pois[p.id], ...p };
	}

	recordDeposits(poiId: string, deposits: Deposit[]): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		poi.deposits = deposits.map((d) => ({
			item_id: d.item_id,
			richness: d.richness,
			remaining: d.remaining,
		}));
		poi.seenAt = Date.now();
	}

	/** Add a mining run's output to the POI's ore mix, halving older runs. */
	recordYield(poiId: string, mined: Record<string, number>): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		const mix: Record<string, number> = {};
		for (const [id, n] of Object.entries(poi.yields ?? {})) mix[id] = n / 2;
		for (const [id, n] of Object.entries(mined)) mix[id] = (mix[id] ?? 0) + n;
		poi.yields = mix;
	}

	/** Mark a POI as currently not worth mining (depleted / too sparse). */
	markExhausted(poiId: string): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		poi.deposits = (poi.deposits ?? []).map((d) => ({ ...d, remaining: 0 }));
		poi.seenAt = Date.now();
	}

	recordEmpire(systemId: string, empire: string): void {
		this.data.empires ??= {};
		this.data.empires[systemId] = empire;
	}

	empire(systemId: string): string | undefined {
		return this.data.empires?.[systemId];
	}

	recordPrice(itemId: string, price: number): void {
		if (price > 0) this.data.prices[itemId] = { price, at: Date.now() };
	}

	price(itemId: string): number | undefined {
		return this.data.prices[itemId]?.price;
	}

	/** Stations in a system (POIs with a base). */
	stationsIn(systemId: string): PoiInfo[] {
		return this.pois().filter((p) => p.systemId === systemId && p.baseId);
	}
}
