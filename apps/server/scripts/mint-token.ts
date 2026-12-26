// scripts/mint-token.ts
//
// Usage:
//   bun --env-file=.env.local scripts/mint-token.ts \
//     --email me@example.com --name "kai-laptop" --scope read
//
// Bootstrap escape hatch: mint a token without going through CF Access
// (which the CLI obviously can't do). Only the dev with .env.local can run
// this. Token is printed ONCE — copy it now or run again.
//
// User must already exist in `users` table (created by first CF Access login).

import { parseArgs } from 'node:util';
import { db } from '@/lib/db';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { createToken, isScope } from '@/lib/api-tokens';

const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    scope: { type: 'string' },
  },
});

if (!values.email || !values.name || !values.scope) {
  console.error(
    'Usage: bun --env-file=.env.local scripts/mint-token.ts --email <e> --name <n> --scope read|write|send',
  );
  process.exit(2);
}
if (!isScope(values.scope)) {
  console.error(`Invalid scope: ${values.scope}. Must be one of: read, write, send`);
  process.exit(2);
}

const [user] = await db
  .select({ id: users.id })
  .from(users)
  .where(eq(users.email, values.email.toLowerCase()));
if (!user) {
  console.error(
    `No user with email ${values.email}. Log into the web app via CF Access first to provision a user row.`,
  );
  process.exit(1);
}

const token = await createToken(user.id, values.name, values.scope);
console.log(`\nToken minted (id=${token.id}, scope=${token.scope}):\n`);
console.log(`  ${token.plaintext}\n`);
console.log(`Save this — it will not be shown again.\n`);
console.log(`To use:`);
console.log(`  ts auth login --token ${token.plaintext}\n`);
process.exit(0);
