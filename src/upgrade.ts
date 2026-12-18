import type { Account } from "@spacemolt/lib";
import { config, type UpgradeStep } from "./config.ts";
import { log } from "./log.ts";
import { lowestAsk } from "./trade.ts";

interface FittedModule {
	module_id: string;
	type_id: string;
	slot?: string;
}

const fitted = (account: Account): FittedModule[] =>
	(account.state.modules ?? []) as FittedModule[];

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

function applicable(
	account: Account,
	step: UpgradeStep,
	slotOf: (id: string) => string | undefined,
): boolean {
	const mods = fitted(account);
	if (mods.some((m) => m.type_id === step.install)) return false;
	if (step.replace) return mods.some((m) => m.type_id === step.replace);
	const slot = slotOf(step.install);
	return !!slot && freeSlots(account, slot) > 0;
}

/**
 * Apply the first affordable upgrade steps from the plan. Must be docked.
 * `keep` collects bought modules so the seller leaves them alone.
 */
export async function applyUpgrades(
	account: Account,
	slotOf: (id: string) => string | undefined,
	keep: Set<string>,
): Promise<void> {
	if (!account.location?.docked_at) return;
	// Refresh fitted modules; a repeat read in the same tick is refused, which is fine.
	await account.commands.spacemolt.get_ship({}).catch(() => {});

	for (const step of config.upgrades) {
		if (!applicable(account, step, slotOf)) continue;
		const price = await lowestAsk(account, step.install);
		const credits = account.credits ?? 0;
		if (price === undefined) continue; // not sold here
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
			log.error(`install ${step.install} failed:`, err);
			if (old)
				await account.commands.spacemolt
					.install_mod({ id: old.type_id })
					.catch(() => {});
			return;
		}
	}
}
