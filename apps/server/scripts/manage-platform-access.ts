// Explicit operator control for internal and design-partner paid-v1 access.
//
// Grants are tenant-fenced, time-bounded, auditable, and physically separate
// from Stripe Customers/Subscriptions. Inspect is read-only. Grant/revoke
// require an exact database fingerprint, Site domain, and --apply.

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import postgres from 'postgres';

type Action = 'inspect' | 'grant' | 'revoke';
type GrantKind = 'internal' | 'complimentary';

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
      site: { type: 'string' },
      'confirm-domain': { type: 'string' },
      'confirm-target': { type: 'string' },
      kind: { type: 'string' },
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
  console.error(JSON.stringify({ ok: false, error: 'platform_access_usage_invalid' }));
  process.exit(2);
}

const databaseUrl = process.env.PG_URL?.trim();
const action = ['inspect', 'grant', 'revoke'].includes(args.action ?? '')
  ? (args.action as Action)
  : null;
const siteId = Number(args.site);

if (!databaseUrl || !action || !Number.isInteger(siteId) || siteId <= 0) {
  console.error(
    JSON.stringify({
      ok: false,
      error: 'platform_access_usage_invalid',
      required: ['PG_URL', '--action inspect|grant|revoke', '--site <positive-integer>'],
    }),
  );
  process.exit(2);
}

let parsedUrl: URL;
try {
  parsedUrl = new URL(databaseUrl);
} catch {
  console.error(JSON.stringify({ ok: false, error: 'platform_access_database_url_invalid' }));
  process.exit(2);
}
const fingerprint = [
  `${parsedUrl.hostname}:${parsedUrl.port || '5432'}`,
  parsedUrl.pathname.replace(/^\//, ''),
  parsedUrl.searchParams.get('schema') || 'public',
].join('/');
const confirmedDomain = args['confirm-domain']?.trim().toLowerCase() ?? '';
const confirmedTarget = args['confirm-target']?.trim() ?? '';
const actor = args.actor?.trim() ?? '';
const reason = args.reason?.trim() ?? '';
const grantKind =
  args.kind === 'internal' || args.kind === 'complimentary' ? (args.kind as GrantKind) : null;
const grantUid = args.grant?.trim() ?? '';

function exactIso(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value ? null : parsed;
}

function assertMutationConfirmation(): void {
  if (!args.apply) throw new OperatorError('platform_access_apply_required');
  if (confirmedTarget !== fingerprint) throw new OperatorError('platform_access_target_mismatch');
  if (!confirmedDomain) throw new OperatorError('platform_access_domain_confirmation_required');
  if (actor.length < 1 || actor.length > 200)
    throw new OperatorError('platform_access_actor_invalid');
  if (reason.length < 1 || reason.length > 500)
    throw new OperatorError('platform_access_reason_invalid');
}

const pg = postgres(databaseUrl, { max: 1, idle_timeout: 5, max_lifetime: 10, prepare: false });

try {
  if (action === 'inspect') {
    const report = await pg.begin('read only', async (sql) => {
      const [site] = await sql<{ id: number; domain: string }[]>`
        SELECT id, domain FROM sites WHERE id = ${siteId} LIMIT 1
      `;
      if (!site) throw new OperatorError('platform_access_site_not_found');
      const inspectedAt = new Date();
      const [grant] = await sql<
        {
          grant_uid: string;
          kind: GrantKind;
          starts_at: Date;
          expires_at: Date;
          revoked_at: Date | null;
        }[]
      >`
        SELECT grant_uid, kind, starts_at, expires_at, revoked_at
        FROM platform_product_access_grants
        WHERE site_id = ${siteId} AND revoked_at IS NULL
        LIMIT 1
      `;
      return {
        ok: true,
        action,
        target: fingerprint,
        site: { id: site.id, domain: site.domain },
        open_grant: grant
          ? {
              uid: grant.grant_uid,
              kind: grant.kind,
              starts_at: grant.starts_at.toISOString(),
              expires_at: grant.expires_at.toISOString(),
              active: grant.starts_at <= inspectedAt && grant.expires_at > inspectedAt,
            }
          : null,
      };
    });
    console.log(JSON.stringify(report, null, 2));
  } else if (action === 'grant') {
    assertMutationConfirmation();
    const startsAt = exactIso(args['starts-at']);
    const expiresAt = exactIso(args['expires-at']);
    if (!grantKind || !startsAt || !expiresAt || expiresAt <= startsAt) {
      throw new OperatorError('platform_access_grant_period_invalid');
    }
    if (expiresAt <= new Date()) throw new OperatorError('platform_access_grant_already_expired');
    const durationMs = expiresAt.getTime() - startsAt.getTime();
    if (durationMs > 366 * 24 * 60 * 60 * 1_000) {
      throw new OperatorError('platform_access_grant_period_too_long');
    }
    const uid = `pag_${randomUUID()}`;
    const report = await pg.begin(async (sql) => {
      const [site] = await sql<{ id: number; domain: string; org_id: string }[]>`
        SELECT id, domain, org_id FROM sites WHERE id = ${siteId} FOR UPDATE
      `;
      if (!site) throw new OperatorError('platform_access_site_not_found');
      if (site.domain.toLowerCase() !== confirmedDomain) {
        throw new OperatorError('platform_access_domain_mismatch');
      }
      const [existing] = await sql<{ grant_uid: string }[]>`
        SELECT grant_uid FROM platform_product_access_grants
        WHERE site_id = ${siteId} AND revoked_at IS NULL
        LIMIT 1 FOR UPDATE
      `;
      if (existing) throw new OperatorError('platform_access_open_grant_exists');
      await sql`
        INSERT INTO platform_product_access_grants (
          grant_uid, site_id, org_id, kind, reason, starts_at, expires_at, created_by
        ) VALUES (
          ${uid}, ${siteId}, ${site.org_id}, ${grantKind}, ${reason},
          ${startsAt}, ${expiresAt}, ${actor}
        )
      `;
      return {
        ok: true,
        action,
        target: fingerprint,
        site: { id: site.id, domain: site.domain },
        grant: {
          uid,
          kind: grantKind,
          starts_at: startsAt.toISOString(),
          expires_at: expiresAt.toISOString(),
        },
      };
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    assertMutationConfirmation();
    if (!/^pag_[0-9a-f-]{36}$/.test(grantUid)) {
      throw new OperatorError('platform_access_grant_uid_invalid');
    }
    const report = await pg.begin(async (sql) => {
      const [site] = await sql<{ id: number; domain: string }[]>`
        SELECT id, domain FROM sites WHERE id = ${siteId} FOR UPDATE
      `;
      if (!site) throw new OperatorError('platform_access_site_not_found');
      if (site.domain.toLowerCase() !== confirmedDomain) {
        throw new OperatorError('platform_access_domain_mismatch');
      }
      const rows = await sql<{ grant_uid: string; kind: GrantKind; revoked_at: Date }[]>`
        UPDATE platform_product_access_grants
        SET revoked_at = now(), revoked_by = ${actor}, revoke_reason = ${reason},
            updated_at = now()
        WHERE grant_uid = ${grantUid} AND site_id = ${siteId} AND revoked_at IS NULL
        RETURNING grant_uid, kind, revoked_at
      `;
      if (rows.length !== 1) throw new OperatorError('platform_access_open_grant_not_found');
      return {
        ok: true,
        action,
        target: fingerprint,
        site: { id: site.id, domain: site.domain },
        grant: {
          uid: rows[0]!.grant_uid,
          kind: rows[0]!.kind,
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
      error: error instanceof OperatorError ? error.code : 'platform_access_operation_failed',
      target: fingerprint,
    }),
  );
  process.exitCode = 1;
} finally {
  await pg.end({ timeout: 5 });
}
