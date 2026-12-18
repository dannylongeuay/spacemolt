import { SpacemoltClient } from '@spacemolt/lib';

const clerkApiKey = process.env.SPACEMOLT_CLERK_API_KEY;
if (!clerkApiKey) {
  console.error('Set SPACEMOLT_CLERK_API_KEY (e.g. in .env, loaded by direnv).');
  process.exit(1);
}

const client = new SpacemoltClient({ clerkApiKey });
const [account] = await client.connectOwned();

if (!account) {
  console.error('No game accounts are owned by this Clerk API key.');
  process.exit(1);
}

console.log('credits:', account.credits);
console.log('system:', account.location?.system_id);

account.on('chat_message', (m) => console.log(`[${m.channel}] ${m.sender}: ${m.content}`));
