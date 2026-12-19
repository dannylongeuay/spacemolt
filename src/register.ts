/**
 * Register a new game account:
 *   bun run register <username> <empire> <registration_code>
 * The code (from https://spacemolt.com/dashboard) ties the account to your
 * Clerk user, so `bun start` finds it. Add a profile in src/players.ts first.
 */
import { SpacemoltClient } from "@spacemolt/lib";

const [username, empire, registration_code] = process.argv.slice(2);
if (!username || !empire || !registration_code) {
	console.error(
		"usage: bun run register <username> <empire> <registration_code>",
	);
	process.exit(1);
}

const client = new SpacemoltClient();
try {
	const { account, result } = await client.register({
		username,
		empire,
		registration_code,
	});
	const loc = account.location;
	console.log(
		`registered ${username} (${empire}), player id ${result.player_id}`,
	);
	console.log(
		`starting system: ${loc?.system_id ?? "?"} (${loc?.system_name ?? ""})`,
	);
	console.log(`docked at: ${loc?.docked_at ?? "-"}`);
	console.log(
		"password (shown once; the bot logs in with your Clerk key, keep this as a backup):",
	);
	console.log(result.password);
} finally {
	client.closeAll();
}
process.exit(0);
