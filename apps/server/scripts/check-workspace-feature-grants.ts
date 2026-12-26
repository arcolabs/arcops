// Read-only expiry watchdog for workspace feature entitlements.
//
// The email-inbox employee is gated by workspace_feature_grants; an expired
// grant fails closed with 404 feature_not_available and no notification. The
// 2026-12-01 lapse left customer email unread for half a day before anyone
// noticed, so this check runs on a timer and alerts BEFORE the window closes.
//
// Usage:
//   PG_URL="$DATABASE_URL" bun scripts/check-workspace-feature-grants.ts
//   ... --warn-days 14 --notify
//
// Contract: read-only; never prints the database URL or webhook; exits non-zero
// only when the check itself cannot run.

import { parseArgs } from 'node:util';
import postgres from 'postgres';

const args = (() => {
  try {
    return parseArgs({
      options: {
        'warn-days': { type: 'string', default: '14' },
        notify: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    }).values;
  } catch {
    console.error(
      'usage: check-workspace-feature-grants.ts [--warn-days N] [--notify] [--dry-run] [--json]',
    );
    process.exit(2);
  }
})();

if (args.help) {
  console.log(
    [
      'usage: check-workspace-feature-grants.ts [--warn-days N] [--notify] [--dry-run] [--json]',
      '',
      'Read-only check of workspace_feature_grants.',
      '  lapsed   grant window ended and still open  -> feature is dark',
      '  expiring window ends within --warn-days     -> renew before it lapses',
      '',
      '--notify posts one Lark text alert when anything needs action.',
      'Requires PG_URL (or DATABASE_URL) and, with --notify,',
      'ARCOPS_OPS_LARK_WEBHOOK_URL.',
    ].join('\n'),
  );
  process.exit(0);
}

const databaseUrl = (process.env.PG_URL ?? process.env.DATABASE_URL ?? '').trim();
if (!databaseUrl) {
  console.error('check-workspace-feature-grants: PG_URL or DATABASE_URL is required');
  process.exit(2);
}

const warnDays = Number.parseInt(String(args['warn-days']), 10);
if (!Number.isFinite(warnDays) || warnDays < 0 || warnDays > 365) {
  console.error('check-workspace-feature-grants: --warn-days must be 0..365');
  process.exit(2);
}

const parsed = new URL(databaseUrl);
const target = [
  `${parsed.hostname}:${parsed.port || '5432'}`,
  parsed.pathname.replace(/^\//, ''),
  parsed.searchParams.get('schema') || 'public',
].join('/');

type GrantRow = {
  grant_uid: string;
  org_id: string;
  org_slug: string;
  org_name: string;
  feature_key: string;
  expires_at: Date;
};

const pg = postgres(databaseUrl, { max: 1, idle_timeout: 5, max_lifetime: 10, prepare: false });

try {
  const rows = await pg<GrantRow[]>`
    SELECT g.grant_uid,
           g.org_id,
           o.slug AS org_slug,
           o.name AS org_name,
           g.feature_key,
           g.expires_at
    FROM workspace_feature_grants g
    JOIN organization o ON o.id = g.org_id
    WHERE g.revoked_at IS NULL
    ORDER BY g.expires_at ASC
  `;

  const now = new Date();
  const warnCutoff = new Date(now.getTime() + warnDays * 24 * 60 * 60 * 1000);
  const lapsed: GrantRow[] = [];
  const expiring: GrantRow[] = [];
  for (const row of rows) {
    const expires = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
    if (expires <= now) lapsed.push(row);
    else if (expires <= warnCutoff) expiring.push(row);
  }

  const describe = (row: GrantRow): string => {
    const expires = (
      row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at)
    ).toISOString();
    return `${row.org_name} (${row.org_slug}) ${row.feature_key} expires ${expires}`;
  };

  const report = {
    ok: true,
    target,
    checked_at: now.toISOString(),
    warn_days: warnDays,
    active_grants: rows.length,
    lapsed: lapsed.map(describe),
    expiring: expiring.map(describe),
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (lapsed.length === 0 && expiring.length === 0) {
    console.log(`ok: ${rows.length} open grant(s); none expire within ${warnDays} days`);
  } else {
    for (const row of lapsed) console.error(`LAPSED (feature is dark): ${describe(row)}`);
    for (const row of expiring) console.error(`EXPIRING: ${describe(row)}`);
  }

  if (lapsed.length === 0 && expiring.length === 0) process.exit(0);

  const lines = [
    ...lapsed.map((row) => `[P1] LAPSED — inbox API is dark: ${describe(row)}`),
    ...expiring.map((row) => `[P2] grant expires within ${warnDays}d: ${describe(row)}`),
    'Renew with: bun apps/server/scripts/manage-workspace-features.ts --action inspect --workspace <org_id>',
  ];
  const text = `[arcops] workspace feature grant watchdog\n${lines.join('\n')}`;

  const webhook = (process.env.ARCOPS_OPS_LARK_WEBHOOK_URL ?? '').trim();
  if (!args.notify) {
    console.error(`notify skipped (pass --notify); payload:`);
    console.error(text);
  } else if (!webhook) {
    console.error('notify requested but ARCOPS_OPS_LARK_WEBHOOK_URL is not set');
  } else if (args['dry-run']) {
    console.log(`dry-run: would post to Lark:`);
    console.log(text);
  } else {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => null)) as { code?: number; msg?: string } | null;
    if (!res.ok || (body && typeof body.code === 'number' && body.code !== 0)) {
      console.error(`alert post failed: http_${res.status} lark_code_${body?.code ?? '-'}`);
      process.exitCode = 1;
    } else {
      console.log('alert posted');
    }
  }
} catch (error) {
  console.error(`check-workspace-feature-grants failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await pg.end({ timeout: 5 });
}
