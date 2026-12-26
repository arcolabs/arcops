// Explicit operator control for workspace feature entitlements
// (workspace_feature_grants). The email-inbox employee rollout is the first
// consumer; every future workspace-gated feature reuses the same surface.
//
// Grants are tenant-fenced, time-bounded, auditable, and physically separate
// from both billing truth (platform_product_access_grants) and the global
// kill-switch env (src/lib/features/contracts.ts). Inspect is read-only.
// Grant/revoke require an exact database fingerprint, the workspace slug, and
// --apply. This mirrors scripts/manage-platform-access.ts deliberately.

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import postgres from 'postgres';

type Action = 'inspect' | 'grant' | 'revoke';

const FEATURE_KEYS = ['inbox_employee'] as const;
type FeatureKey = (typeof FEATURE_KEYS)[number];

class OperatorError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'OperatorError';
  }
}

let args: ReturnType<typeof parseArgs>['values'];
try {
  ({ values: args } = parseArgs({
    options: {
      action: { type: 'string' },
      workspace: { type: 'string' },
      'confirm-slug': { type: 'string' },
      'confirm-target': { type: 'string' },
      feature: { type: 'string' },
      reason: { type: 'string' },
      actor: { type: 'string' },
      'starts-at': { type: 'string' },
      'expires-at': { type: 'string' },
      grant: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
    strict: true,
  }));
} catch {
  console.error(JSON.stringify({ ok: false, error: 'workspace_feature_usage_invalid' }));
  process.exit(2);
}

const databaseUrl = process.env.PG_URL?.trim();
const action = ['inspect', 'grant', 'revoke'].includes(args.action ?? '')
  ? (args.action as Action)
  : null;
const orgId = args.workspace?.trim() ?? '';
const feature = FEATURE_KEYS.includes(args.feature as FeatureKey)
  ? (args.feature as FeatureKey)
  : null;
const confirmedSlug = args['confirm-slug']?.trim().toLowerCase() ?? '';
const confirmedTarget = args['confirm-target']?.trim() ?? '';
const actor = args.actor?.trim() ?? '';
const reason = args.reason?.trim() ?? '';
const grantUid = args.grant?.trim() ?? '';

if (!databaseUrl || !action || !orgId) {
  console.error(
    JSON.stringify({
      ok: false,
      error: 'workspace_feature_usage_invalid',
      required: ['PG_URL', '--action inspect|grant|revoke', '--workspace <organization.id>'],
      note: 'feature is also required for grant/revoke',
    }),
  );
  process.exit(2);
}

let parsedUrl: URL;
try {
  parsedUrl = new URL(databaseUrl);
} catch {
  console.error(JSON.stringify({ ok: false, error: 'workspace_feature_database_url_invalid' }));
  process.exit(2);
}
const fingerprint = [
  `${parsedUrl.hostname}:${parsedUrl.port || '5432'}`,
  parsedUrl.pathname.replace(/^\//, ''),
  parsedUrl.searchParams.get('schema') || 'public',
].join('/');

function exactIso(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value ? null : parsed;
}

function assertMutationConfirmation(): void {
  if (!args.apply) throw new OperatorError('workspace_feature_apply_required');
  if (confirmedTarget !== fingerprint) throw new OperatorError('workspace_feature_target_mismatch');
  if (!confirmedSlug) throw new OperatorError('workspace_feature_slug_confirmation_required');
  if (!feature) throw new OperatorError('workspace_feature_key_invalid');
  if (actor.length < 1 || actor.length > 200)
    throw new OperatorError('workspace_feature_actor_invalid');
  if (reason.length < 1 || reason.length > 500)
    throw new OperatorError('workspace_feature_reason_invalid');
}

const pg = postgres(databaseUrl, { max: 1, idle_timeout: 5, max_lifetime: 10, prepare: false });

try {
  if (action === 'inspect') {
    const report = await pg.begin('read only', async (sql) => {
      const [org] = await sql<{ id: string; slug: string; name: string }[]>`
        SELECT id, slug, name FROM organization WHERE id = ${orgId} LIMIT 1
      `;
      if (!org) throw new OperatorError('workspace_feature_workspace_not_found');
      const inspectedAt = new Date();
      const rows = await sql<
        {
          feature_key: string;
          grant_uid: string;
          starts_at: Date;
          expires_at: Date;
          revoked_at: Date | null;
        }[]
      >`
        SELECT feature_key, grant_uid, starts_at, expires_at, revoked_at
        FROM workspace_feature_grants
        WHERE org_id = ${orgId} AND revoked_at IS NULL
        ORDER BY feature_key
      `;
      return {
        ok: true,
        action,
        target: fingerprint,
        workspace: { id: org.id, slug: org.slug, name: org.name },
        open_grants: rows.map((grant) => ({
          feature: grant.feature_key,
          uid: grant.grant_uid,
          starts_at: grant.starts_at.toISOString(),
          expires_at: grant.expires_at.toISOString(),
          active: grant.starts_at <= inspectedAt && grant.expires_at > inspectedAt,
        })),
      };
    });
    console.log(JSON.stringify(report, null, 2));
  } else if (action === 'grant') {
    assertMutationConfirmation();
    const startsAt = exactIso(args['starts-at']);
    const expiresAt = exactIso(args['expires-at']);
    if (!startsAt || !expiresAt || expiresAt <= startsAt) {
      throw new OperatorError('workspace_feature_grant_period_invalid');
    }
    if (expiresAt <= new Date()) throw new OperatorError('workspace_feature_grant_already_expired');
    const durationMs = expiresAt.getTime() - startsAt.getTime();
    if (durationMs > 366 * 24 * 60 * 60 * 1_000) {
      throw new OperatorError('workspace_feature_grant_period_too_long');
    }
    const uid = `wfg_${randomUUID()}`;
    const report = await pg.begin(async (sql) => {
      const [org] = await sql<{ id: string; slug: string; name: string }[]>`
        SELECT id, slug, name FROM organization WHERE id = ${orgId} FOR UPDATE
      `;
      if (!org) throw new OperatorError('workspace_feature_workspace_not_found');
      if (org.slug.toLowerCase() !== confirmedSlug) {
        throw new OperatorError('workspace_feature_slug_mismatch');
      }
      const [existing] = await sql<{ grant_uid: string }[]>`
        SELECT grant_uid FROM workspace_feature_grants
        WHERE org_id = ${orgId} AND feature_key = ${feature} AND revoked_at IS NULL
        LIMIT 1 FOR UPDATE
      `;
      if (existing) throw new OperatorError('workspace_feature_open_grant_exists');
      await sql`
        INSERT INTO workspace_feature_grants (
          grant_uid, org_id, feature_key, reason, starts_at, expires_at, created_by
        ) VALUES (
          ${uid}, ${orgId}, ${feature}, ${reason},
          ${startsAt}, ${expiresAt}, ${actor}
        )
      `;
      return {
        ok: true,
        action,
        target: fingerprint,
        workspace: { id: org.id, slug: org.slug, name: org.name },
        grant: {
          uid,
          feature,
          starts_at: startsAt.toISOString(),
          expires_at: expiresAt.toISOString(),
        },
      };
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    assertMutationConfirmation();
    if (!/^wfg_[0-9a-f-]{36}$/.test(grantUid)) {
      throw new OperatorError('workspace_feature_grant_uid_invalid');
    }
    const report = await pg.begin(async (sql) => {
      const [org] = await sql<{ id: string; slug: string }[]>`
        SELECT id, slug FROM organization WHERE id = ${orgId} LIMIT 1
      `;
      if (!org) throw new OperatorError('workspace_feature_workspace_not_found');
      if (org.slug.toLowerCase() !== confirmedSlug) {
        throw new OperatorError('workspace_feature_slug_mismatch');
      }
      const rows = await sql<{ grant_uid: string; feature_key: string; revoked_at: Date }[]>`
        UPDATE workspace_feature_grants
        SET revoked_at = now(), revoked_by = ${actor}, revoke_reason = ${reason},
            updated_at = now()
        WHERE grant_uid = ${grantUid} AND org_id = ${orgId} AND revoked_at IS NULL
        RETURNING grant_uid, feature_key, revoked_at
      `;
      if (rows.length !== 1) throw new OperatorError('workspace_feature_open_grant_not_found');
      return {
        ok: true,
        action,
        target: fingerprint,
        workspace: { id: org.id, slug: org.slug },
        grant: {
          uid: rows[0]!.grant_uid,
          feature: rows[0]!.feature_key,
          revoked_at: rows[0]!.revoked_at.toISOString(),
        },
      };
    });
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      error: error instanceof OperatorError ? error.code : 'workspace_feature_operation_failed',
      target: fingerprint,
    }),
  );
  process.exitCode = 1;
} finally {
  await pg.end({ timeout: 5 });
}
