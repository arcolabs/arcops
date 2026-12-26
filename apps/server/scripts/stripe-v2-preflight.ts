// Explicit, human-run Stripe v2 legacy preflight.
//
// The scan reads every legacy per-site API key, asks Stripe only for the
// account identity, and stores an HMAC fingerprint plus tenant-scoped
// candidate provenance. It never prints a raw key, account id, fingerprint,
// domain, or organization id. No site is silently adopted: a collision marks
// the global ownership row conflict and disables every active mapping/binding.

import { parseArgs } from 'node:util';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { decrypt } from '@/lib/crypto';
import { member as baMember, sites, user as baUser } from '@/db/schema';
import {
  fingerprintStripeApiToken,
  recordLegacyStripeObservations,
} from '@/lib/stripe-control-plane';

const { values: args } = parseArgs({
  options: {
    'confirm-target': { type: 'string' },
    'actor-email': { type: 'string' },
    'actor-ba-user-id': { type: 'string' },
    'actor-user-id': { type: 'string' },
    confirm: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
});

const databaseUrl = process.env.DATABASE_URL ?? '';
function canonicalDatabaseTarget(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    const schema = parsed.searchParams.get('schema') || 'public';
    if (!parsed.hostname || !database) return null;
    return `${parsed.hostname}:${parsed.port || '5432'}/${database}/${schema}`;
  } catch {
    return null;
  }
}

const databaseTarget = canonicalDatabaseTarget(databaseUrl);
if (!databaseTarget || !args['confirm-target'] || args['confirm-target'] !== databaseTarget) {
  console.error(
    'Refusing to run: --confirm-target must exactly match DATABASE_URL host, port, database, and schema.',
  );
  process.exit(2);
}

const apply = args.confirm === true && args['dry-run'] !== true;
const actorEmail = typeof args['actor-email'] === 'string' ? args['actor-email'].trim() : '';
const actorBaUserId =
  typeof args['actor-ba-user-id'] === 'string' ? args['actor-ba-user-id'].trim() : '';
const actorUserId =
  typeof args['actor-user-id'] === 'string' && /^\d+$/.test(args['actor-user-id'])
    ? Number(args['actor-user-id'])
    : null;
if (apply && (!actorEmail || !actorBaUserId)) {
  console.error(
    'Refusing to run: --actor-email and --actor-ba-user-id are required for a write preflight.',
  );
  process.exit(2);
}
const rows = await db
  .select({
    id: sites.id,
    orgId: sites.orgId,
    stripeSecretKey: sites.stripeSecretKey,
    stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
  })
  .from(sites)
  .where(and(isNull(sites.archivedAt), sql`${sites.stripeSecretKey} IS NOT NULL`));

let observed = 0;
let invalid = 0;
let conflicts = 0;
const observations: Array<{
  orgId: string;
  siteId: number;
  sourceUid: string;
  providerAccountFingerprint: string;
  actor: { userId: number | null; email: string };
}> = [];

if (apply) {
  const orgIds = [...new Set(rows.map((row) => row.orgId))];
  const [authUser] = await db
    .select({ id: baUser.id, email: baUser.email })
    .from(baUser)
    .where(eq(baUser.id, actorBaUserId))
    .limit(1);
  if (!authUser || authUser.email.toLowerCase() !== actorEmail.toLowerCase()) {
    console.error(
      'Refusing to run: actor must be an existing Better Auth user whose email matches --actor-email.',
    );
    process.exit(2);
  }
  const memberships = await db
    .select({ organizationId: baMember.organizationId })
    .from(baMember)
    .where(
      and(
        eq(baMember.userId, actorBaUserId),
        inArray(baMember.organizationId, orgIds),
        inArray(baMember.role, ['owner', 'admin']),
      ),
    );
  if (new Set(memberships.map((membership) => membership.organizationId)).size !== orgIds.length) {
    console.error(
      'Refusing to run: actor must be an owner/admin of every organization in the preflight.',
    );
    process.exit(2);
  }
}

for (const row of rows) {
  const plaintext = decrypt(row.stripeSecretKey, row.stripeSecretKeyCiphertextKeyId);
  if (!plaintext) {
    invalid++;
    continue;
  }
  try {
    const fingerprint = await fingerprintStripeApiToken(plaintext);
    if (apply) {
      observations.push({
        orgId: row.orgId,
        siteId: row.id,
        sourceUid: `legacy-site-${row.id}`,
        providerAccountFingerprint: fingerprint,
        actor: {
          userId: actorUserId,
          baUserId: actorBaUserId,
          email: actorEmail,
          platformAdmin: false,
        },
      });
    }
    observed++;
  } catch {
    invalid++;
  }
}

if (apply && invalid > 0) {
  console.error(
    'Refusing to apply: every legacy Stripe credential must be readable and identity-probed before the atomic write transaction.',
  );
  process.exit(1);
}
if (apply) {
  try {
    const results = await recordLegacyStripeObservations(observations);
    conflicts = results.filter((result) => result === 'conflict').length;
  } catch {
    console.error('Stripe preflight write failed; the transaction was rolled back.');
    process.exit(1);
  }
}

console.log(
  JSON.stringify({
    mode: apply ? 'apply' : 'read_only',
    sites_scanned: rows.length,
    identities_observed: observed,
    invalid_or_unreadable: invalid,
    conflicts_marked: conflicts,
    note: 'Raw provider/account/tenant identifiers are intentionally omitted.',
  }),
);
if (!apply && rows.length > 0) {
  console.log(
    'Read-only preflight complete. Re-run with --confirm --actor-email <human-admin-email> --actor-ba-user-id <ba-user-id> to persist candidates after reviewing provider ownership.',
  );
}
