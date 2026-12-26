import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

// End-to-end contract for scripts/manage-workspace-features.ts: the ONLY
// production enablement path for workspace feature grants. The script runs as
// a real subprocess (its arg parsing, fingerprint gate, and error codes are
// the operator surface); the resolver assertions then prove the DB rows it
// wrote actually flip src/lib/features/gate.ts. Same subprocess-per-action
// shape an operator gets from the runbook.

const SCRIPT = path.join(import.meta.dir, '../../../scripts/manage-workspace-features.ts');
const ORG = 'org-wf-smoke';
const SLUG = 'wf-smoke';

function fingerprintOf(url: string): string {
  const u = new URL(url);
  return [
    `${u.hostname}:${u.port || '5432'}`,
    u.pathname.replace(/^\//, ''),
    u.searchParams.get('schema') || 'public',
  ].join('/');
}

describePg('manage-workspace-features — operator script end to end', () => {
  let sql: postgres.Sql;
  let fingerprint: string;
  let featureEnabledForOrg: typeof import('@/lib/features/gate').featureEnabledForOrg;

  async function runScript(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn(['bun', SCRIPT, ...args], {
      env: { ...process.env, PG_URL: PG_URL! },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, out: out.trim(), err: err.trim() };
  }

  function grantArgs(extra: string[] = []): string[] {
    const starts = new Date(Date.now() - 60_000).toISOString();
    const expires = new Date(Date.now() + 3600_000).toISOString();
    return [
      '--action',
      'grant',
      '--workspace',
      ORG,
      '--feature',
      'inbox_employee',
      '--starts-at',
      starts,
      '--expires-at',
      expires,
      '--reason',
      'pg smoke',
      '--actor',
      'test-actor',
      '--confirm-slug',
      SLUG,
      '--confirm-target',
      fingerprint,
      ...extra,
    ];
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.NODE_ENV = 'production';
    delete process.env.FEATURES_DEV_BYPASS;
    process.env.FEATURES_REQUIRE_GRANT = '1';
    process.env.INBOX_EMPLOYEE_ENABLED = '1';
    fingerprint = fingerprintOf(PG_URL!);

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../../db/migrations');
    const files = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
    await sql`INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG}, 'WF Smoke', ${SLUG}, now())`;
    // Platform invariant (verify:account-deletion-expand): every workspace
    // has an owner member. Shared CI databases outlive this suite, so rows
    // left behind must look like real workspaces.
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES ('feat-wfg-owner', 'WF Grant Owner', 'feat-wfg-owner@test.dev', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('feat-wfg-owner-1', ${ORG}, 'feat-wfg-owner', 'owner', now())
    `;
    ({ featureEnabledForOrg } = await import('@/lib/features/gate'));
  }, 60_000);

  afterAll(async () => {
    delete process.env.FEATURES_REQUIRE_GRANT;
    await sql?.end({ timeout: 5 });
  });

  test('inspect on an empty workspace returns no grants', async () => {
    const r = await runScript(['--action', 'inspect', '--workspace', ORG]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('"open_grants": []');
  });

  test('mutation refuses without --apply', async () => {
    const r = await runScript(grantArgs());
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('workspace_feature_apply_required');
  });

  test('mutation refuses a mismatched database fingerprint', async () => {
    const r = await runScript(grantArgs(['--confirm-target', 'evil/evil/public', '--apply']));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('workspace_feature_target_mismatch');
  });

  test('mutation refuses a mismatched slug confirmation', async () => {
    const r = await runScript([
      ...grantArgs().slice(0, -2),
      '--confirm-slug',
      'wrong-slug',
      '--confirm-target',
      fingerprint,
      '--apply',
    ]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('workspace_feature_slug_mismatch');
  });

  test('grant writes an active row that flips the resolver', async () => {
    const r = await runScript(grantArgs(['--apply']));
    expect(r.code).toBe(0);
    expect(r.out).toContain('"feature": "inbox_employee"');
    expect(await featureEnabledForOrg('inbox_employee', ORG)).toBe(true);
  });

  test('a second open grant for the same feature is refused', async () => {
    const r = await runScript(grantArgs(['--apply']));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('workspace_feature_open_grant_exists');
  });

  test('ungranted workspaces stay off', async () => {
    const other = 'org-wf-ungranted';
    await sql`INSERT INTO organization (id, name, slug, created_at)
      VALUES (${other}, 'Ungranted', 'wf-ungranted', now())`;
    // Owner member keeps the platform invariant (see beforeAll); the test is
    // about the missing GRANT, and members do not affect the resolver.
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('feat-wfg-owner-2', ${other}, 'feat-wfg-owner', 'owner', now())`;
    expect(await featureEnabledForOrg('inbox_employee', other)).toBe(false);
  });

  test('revoke flips the resolver back off and frees the open slot', async () => {
    const [row] = await sql`
      SELECT grant_uid FROM workspace_feature_grants
      WHERE org_id = ${ORG} AND revoked_at IS NULL LIMIT 1
    `;
    expect(row).toBeDefined();
    const r = await runScript([
      '--action',
      'revoke',
      '--workspace',
      ORG,
      '--feature',
      'inbox_employee',
      '--grant',
      row.grant_uid,
      '--reason',
      'smoke done',
      '--actor',
      'test-actor',
      '--confirm-slug',
      SLUG,
      '--confirm-target',
      fingerprint,
      '--apply',
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('revoked_at');
    expect(await featureEnabledForOrg('inbox_employee', ORG)).toBe(false);

    // Revoked history stays for audit, and the partial-unique open index lets
    // a fresh grant through (the re-enable path a pilot restart needs).
    const regrant = await runScript(grantArgs(['--apply']));
    expect(regrant.code).toBe(0);
    const counts = await sql`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE revoked_at IS NULL)::int AS open
      FROM workspace_feature_grants WHERE org_id = ${ORG}
    `;
    expect(counts[0].total).toBe(2);
    expect(counts[0].open).toBe(1);
  });
});
