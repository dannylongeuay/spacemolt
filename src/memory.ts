import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";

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

/** Small persistent knowledge base: survives bot restarts. */
export class Memory {
	private data: MemoryData;

	constructor(private readonly file = config.memoryFile) {
		try {
			this.data = JSON.parse(readFileSync(file, "utf8")) as MemoryData;
		} catch {
			this.data = { systems: {}, pois: {}, prices: {} };
		}
	}

	save(): void {
		mkdirSync(dirname(this.file), { recursive: true });
		writeFileSync(this.file, JSON.stringify(this.data, null, 2));
	}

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
		this.save();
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
		this.save();
	}

	/** Mark a POI as currently not worth mining (depleted / too sparse). */
	markExhausted(poiId: string): void {
		const poi = this.data.pois[poiId];
		if (!poi) return;
		poi.deposits = (poi.deposits ?? []).map((d) => ({ ...d, remaining: 0 }));
		poi.seenAt = Date.now();
		this.save();
	}

	recordEmpire(systemId: string, empire: string): void {
		this.data.empires ??= {};
		this.data.empires[systemId] = empire;
		this.save();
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
