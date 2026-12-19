import type { Account } from "@spacemolt/lib";
import { config, type UpgradeStep } from "./config.ts";
import { log } from "./log.ts";
import type { PoiInfo } from "./memory.ts";
import { lowestAsk } from "./trade.ts";

interface FittedModule {
	module_id: string;
	type_id: string;
	slot?: string;
}

/** A station elsewhere that sells the next upgrade. */
export interface Shop {
	poi: PoiInfo;
	itemId: string;
	price: number;
}

const fitted = (account: Account): FittedModule[] =>
	(account.state.modules ?? []) as FittedModule[];

/** Steps whose install failed this session: never bought again. */
const failed = new Set<string>();

/** Log a message only the first time it is seen, so skips don't spam every dock. */
const logged = new Set<string>();
function logOnce(msg: string): void {
	if (logged.has(msg)) return;
	logged.add(msg);
	log.info(msg);
}

function freeSlots(account: Account, slot: string): number {
	const ship = account.ship;
	const total =
		slot === "utility"
			? ship?.utility_slots
			: slot === "weapon"
				? ship?.weapon_slots
				: ship?.defense_slots;
	return (total ?? 0) - fitted(account).filter((m) => m.slot === slot).length;
}

/** Why a step can't be applied now, or undefined if it can. */
function blocker(
	account: Account,
	step: UpgradeStep,
	slotOf: (id: string) => string | undefined,
): string | undefined {
	const mods = fitted(account);
	if (mods.some((m) => m.type_id === step.install)) return "already fitted";
	if (failed.has(step.install)) return "install failed earlier";
	if (step.replace)
		return mods.some((m) => m.type_id === step.replace)
			? undefined
			: `${step.replace} not fitted`;
	const slot = slotOf(step.install);
	if (!slot) return "unknown slot";
	return freeSlots(account, slot) > 0 ? undefined : `no free ${slot} slot`;
}

/** Cheapest listing of an item at the given stations (by remote market view). */
async function findShop(
	account: Account,
	itemId: string,
	stations: PoiInfo[],
): Promise<Shop | undefined> {
	let best: Shop | undefined;
	for (const poi of stations) {
		if (!poi.baseId) continue;
		const price = await lowestAsk(account, itemId, poi.baseId).catch(
			() => undefined,
		);
		if (price !== undefined && (!best || price < best.price))
			best = { poi, itemId, price };
	}
	return best;
}

/**
 * Apply the upgrade plan at the docked station, in order. Must be docked.
 * `keep` collects bought modules so the seller leaves them alone.
 *
 * When the next upgrade is not sold here, the `stations` (other charted
 * stations in range) are searched; if one sells it and it is affordable, that
 * station is returned so the caller can go there and dock.
 */
export async function applyUpgrades(
	account: Account,
	slotOf: (id: string) => string | undefined,
	keep: Set<string>,
	stations: PoiInfo[],
): Promise<Shop | undefined> {
	const here = account.location?.docked_at;
	if (!here) return;
	// Refresh fitted modules; a repeat read in the same tick is refused, which is fine.
	await account.commands.spacemolt.get_ship({}).catch(() => {});

	for (const step of config.upgrades) {
		const why = blocker(account, step, slotOf);
		if (why) {
			if (why !== "already fitted")
				logOnce(`upgrade ${step.install} skipped: ${why}`);
			continue;
		}
		const credits = account.credits ?? 0;
		const price = await lowestAsk(account, step.install);

		if (price === undefined) {
			const shop = await findShop(
				account,
				step.install,
				stations.filter((s) => s.baseId !== here),
			);
			if (!shop) {
				logOnce(
					`upgrade ${step.install} skipped: not sold at any known station in range`,
				);
				continue;
			}
			if (credits - shop.price < config.creditReserve) {
				log.info(
					`next upgrade: ${step.install} for ${shop.price}cr at ${shop.poi.name} (have ${credits}cr, reserve ${config.creditReserve}cr)`,
				);
				return;
			}
			log.info(
				`upgrade ${step.install} sold at ${shop.poi.name} for ${shop.price}cr; going there`,
			);
			return shop;
		}

		if (credits - price < config.creditReserve) {
			log.info(
				`next upgrade: ${step.install} for ${price}cr (have ${credits}cr, reserve ${config.creditReserve}cr)`,
			);
			return; // keep the plan's priority order: save up for this one
		}

		log.info(`buying ${step.install} for ${price}cr`);
		keep.add(step.install);
		await account.commands.spacemolt.buy({ id: step.install, quantity: 1 });

		const old = step.replace
			? fitted(account).find((m) => m.type_id === step.replace)
			: undefined;
		if (old)
			await account.commands.spacemolt.uninstall_mod({ id: old.module_id });
		try {
			await account.commands.spacemolt.install_mod({ id: step.install });
			keep.delete(step.install);
			log.info(
				`installed ${step.install}${old ? ` (replaced ${step.replace}, will sell it)` : ""}`,
			);
		} catch (err) {
			// Don't buy it again every dock; the module stays in cargo (kept).
			failed.add(step.install);
			log.error(
				`install ${step.install} failed:`,
				err instanceof Error ? err.message : err,
			);
			if (old)
				await account.commands.spacemolt
					.install_mod({ id: old.type_id })
					.catch(() => {});
			return;
		}
	}
}
