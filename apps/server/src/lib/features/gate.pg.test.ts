import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

// The grant resolver reaches Postgres through tenant.ts, whose raw client is
// built from process.env at module load. We therefore set the env and import
// the gate lazily inside beforeAll, after DATABASE_URL is pinned.
describePg('workspace feature gate — real Postgres entitlement resolution', () => {
  let sql: postgres.Sql;
  let featureEnabledForOrg: typeof import('@/lib/features/gate').featureEnabledForOrg;
  const ORG = 'org-feature-pg';
  const GRANTED_ORG = 'org-feature-granted';

  async function grant(
    orgId: string,
    opts: {
      startsAt: Date;
      expiresAt: Date;
      revoke?: boolean;
    },
  ) {
    await sql`
      INSERT INTO workspace_feature_grants (
        grant_uid, org_id, feature_key, reason, starts_at, expires_at, created_by
      ) VALUES (
        ${`wfg_${orgId}`}, ${orgId}, 'inbox_employee', 'rollout test',
        ${opts.startsAt}, ${opts.expiresAt}, 'test-actor'
      )
    `;
    if (opts.revoke) {
      // Mirrors the operator flow (manage-workspace-features revoke): the
      // row is inserted active, then revoked with actor + reason.
      await sql`
        UPDATE workspace_feature_grants
        SET revoked_at = now(), revoked_by = 'test-actor',
            revoke_reason = 'rollout test revoke', updated_at = now()
        WHERE grant_uid = ${`wfg_${orgId}`}
      `;
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    // Production semantics: the dev bypass is inert. Individual tests verify both
    // default cloud-open mode and grant-enforced mode (FEATURES_REQUIRE_GRANT=1).
    process.env.NODE_ENV = 'production';
    delete process.env.FEATURES_DEV_BYPASS;
    delete process.env.FEATURES_REQUIRE_GRANT;
    delete process.env.UNIFIED_INBOX_ENABLED;
    delete process.env.INBOX_EMPLOYEE_ENABLED;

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
    await sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        (${ORG}, 'No Grant', 'no-grant', now()),
        (${GRANTED_ORG}, 'Granted', 'granted', now())
    `;
    // Platform invariant (verify:account-deletion-expand): every workspace
    // has an owner member. Shared CI databases outlive this suite, so the
    // fixture must satisfy it even though the resolver never reads members.
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES ('feat-gate-owner', 'Gate Owner', 'feat-gate-owner@test.dev', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        ('feat-gate-owner-1', ${ORG}, 'feat-gate-owner', 'owner', now()),
        ('feat-gate-owner-2', ${GRANTED_ORG}, 'feat-gate-owner', 'owner', now())
    `;

    ({ featureEnabledForOrg } = await import('@/lib/features/gate'));
  }, 60_000);

  afterEach(() => {
    delete process.env.ARCOPS_SELF_HOSTED;
    delete process.env.FEATURES_REQUIRE_GRANT;
    delete process.env.UNIFIED_INBOX_ENABLED;
    delete process.env.INBOX_EMPLOYEE_ENABLED;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  test('cloud production default opens unified_inbox without a grant row (valid org only)', async () => {
    expect(await featureEnabledForOrg('unified_inbox', ORG)).toBe(true);
    expect(await featureEnabledForOrg('inbox_employee', ORG)).toBe(true);
    expect(await featureEnabledForOrg('unified_inbox', null)).toBe(false);
    expect(await featureEnabledForOrg('unified_inbox', undefined)).toBe(false);

    process.env.UNIFIED_INBOX_ENABLED = '0';
    expect(await featureEnabledForOrg('unified_inbox', ORG)).toBe(false);
    expect(await featureEnabledForOrg('inbox_employee', ORG)).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1: no grant row => feature off', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    expect(await featureEnabledForOrg('inbox_employee', ORG)).toBe(false);
    expect(await featureEnabledForOrg('unified_inbox', ORG)).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1: missing org => feature off (fail closed)', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    expect(await featureEnabledForOrg('inbox_employee', null)).toBe(false);
    expect(await featureEnabledForOrg('inbox_employee', undefined)).toBe(false);
    expect(await featureEnabledForOrg('unified_inbox', null)).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1: active legacy inbox_employee grant => both on', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    await grant(GRANTED_ORG, {
      startsAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    expect(await featureEnabledForOrg('inbox_employee', GRANTED_ORG)).toBe(true);
    expect(await featureEnabledForOrg('unified_inbox', GRANTED_ORG)).toBe(true);
  });

  test('ARCOPS_SELF_HOSTED=1 in production enables unified_inbox without a grant row even with FEATURES_REQUIRE_GRANT=1', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    process.env.ARCOPS_SELF_HOSTED = '1';
    try {
      expect(await featureEnabledForOrg('unified_inbox', ORG)).toBe(true);
      expect(await featureEnabledForOrg('inbox_employee', ORG)).toBe(true);
    } finally {
      delete process.env.ARCOPS_SELF_HOSTED;
    }
    expect(await featureEnabledForOrg('unified_inbox', ORG)).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1: expired grant => feature off', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    await sql`DELETE FROM workspace_feature_grants WHERE org_id = ${GRANTED_ORG}`;
    await grant(GRANTED_ORG, {
      startsAt: new Date(Date.now() - 2 * 60_000),
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect(await featureEnabledForOrg('inbox_employee', GRANTED_ORG)).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1: future-dated grant => feature off until starts_at', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    await sql`DELETE FROM workspace_feature_grants WHERE org_id = ${GRANTED_ORG}`;
    await grant(GRANTED_ORG, {
      startsAt: new Date(Date.now() + 60_000),
      expiresAt: new Date(Date.now() + 2 * 60_000),
    });
    expect(await featureEnabledForOrg('inbox_employee', GRANTED_ORG)).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1: revoked grant => feature off', async () => {
    process.env.FEATURES_REQUIRE_GRANT = '1';
    await sql`DELETE FROM workspace_feature_grants WHERE org_id = ${GRANTED_ORG}`;
    await grant(GRANTED_ORG, {
      startsAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 60 * 60_000),
      revoke: true,
    });
    expect(await featureEnabledForOrg('inbox_employee', GRANTED_ORG)).toBe(false);
  });
});
