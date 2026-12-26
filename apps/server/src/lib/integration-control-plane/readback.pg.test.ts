// Integration Control Plane workspace readback - real Postgres acceptance tests.
//
// Pins the Stripe workspace `sync_freshness` axis against
// `sites.stripe_last_reconciled_at`: a recently reconciled, V2-enabled Stripe
// integration must report `sync_freshness: pass` (not `missing -> fail`). The
// stripeSiteBindings workspace projection joins `sites` to read the reconcile
// timestamp; without that join the axis is structurally `missing`.
//
// Run alone with:
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/integration-control-plane/readback.pg.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('integration control plane readback - stripe workspace sync_freshness', () => {
  let sql: postgres.Sql;
  let readback: typeof import('@/lib/integration-control-plane/readback');

  const ORG = 'icp-readback-org';
  const USER_ID = 'icp-readback-user';
  const USER_EMAIL = 'icp-readback@test.dev';
  const SITE = 9701;
  const FINGERPRINT = 'a'.repeat(64);
  const CONNECTION_UID = 'icp-readback-stripe-connection';
  const BINDING_UID = 'icp-readback-stripe-binding';

  async function applyMigrations() {
    const dir = path.join(import.meta.dir, '../../db/migrations');
    for (const file of readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
  }

  async function seed() {
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG}, 'ICP Readback', 'icp-readback', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${USER_ID}, 'ICP Readback', ${USER_EMAIL}, true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('icp-readback-member', ${ORG}, ${USER_ID}, 'owner', now())
    `;
    await sql`
      INSERT INTO sites (id, org_id, domain, name)
      VALUES (${SITE}, ${ORG}, 'icp-readback.test', 'ICP Readback')
    `;
    const [ownership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${FINGERPRINT}, 'claimed', 1, 1)
      RETURNING id
    `;
    await sql`
      INSERT INTO stripe_account_claim_generations
        (ownership_id, claim_version, org_id, active_site_id, status)
      VALUES (${ownership.id}, 1, ${ORG}, ${SITE}, 'active')
    `;
    const [connection] = await sql<{ id: number }[]>`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
      VALUES (${CONNECTION_UID}, ${ORG}, 'api_token', 'ciphertext', ${FINGERPRINT}, 'active', ${USER_ID})
      RETURNING id
    `;
    await sql`
      INSERT INTO stripe_site_bindings
        (binding_uid, org_id, site_id, connection_id, ownership_id, claim_version, encrypted_webhook_secret, status, created_by_user_id)
      VALUES (${BINDING_UID}, ${ORG}, ${SITE}, ${connection.id}, ${ownership.id}, 1, 'webhook-ciphertext', 'active', ${USER_ID})
    `;
    await sql`
      INSERT INTO stripe_account_mappings
        (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
      VALUES (${ORG}, ${SITE}, ${ownership.id}, 1, 'managed', ${CONNECTION_UID}, 'active')
    `;
    return { connectionId: connection.id };
  }

  let savedStripeV2: string | undefined;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY = 'b'.repeat(64);
    process.env.PROVIDER_FINGERPRINT_KEY = 'a'.repeat(64);
    savedStripeV2 = process.env.STRIPE_INTEGRATION_V2_ENABLED;
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '1';
    sql = postgres(PG_URL!, { max: 8, prepare: false });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await applyMigrations();
    await seed();
    readback = await import('@/lib/integration-control-plane/readback');
  }, 30_000);

  afterAll(async () => {
    if (savedStripeV2 === undefined) delete process.env.STRIPE_INTEGRATION_V2_ENABLED;
    else process.env.STRIPE_INTEGRATION_V2_ENABLED = savedStripeV2;
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  async function doctor() {
    return readback.doctorIntegrationReadback({ orgId: ORG, provider: 'stripe' });
  }

  test('recently reconciled Stripe integration reports sync_freshness pass', async () => {
    await sql`
      UPDATE sites SET stripe_last_reconciled_at = now() WHERE id = ${SITE}
    `;
    const result = await doctor();
    expect(result.aggregate).toBe('ready');
    const sync = result.checks.find((check) => check.code === 'sync_freshness');
    expect(sync).toBeDefined();
    expect(sync!.status).toBe('pass');
    expect(sync!.observed).toMatchObject({
      statuses: ['fresh'],
    });
  });

  test('never reconciled Stripe integration reports sync_freshness missing -> fail', async () => {
    await sql`
      UPDATE sites SET stripe_last_reconciled_at = NULL WHERE id = ${SITE}
    `;
    const result = await doctor();
    // aggregateFor ignores 'missing' sync (only 'stale' escalates), so a
    // healthy active grant/route stays 'ready' here. This is the genuine
    // "never reconciled" state, not the pre-fix always-missing projection.
    expect(result.aggregate).toBe('ready');
    const sync = result.checks.find((check) => check.code === 'sync_freshness');
    expect(sync).toBeDefined();
    expect(sync!.status).toBe('fail');
    expect(sync!.remediation.action).toBe('retry_readback');
    expect(sync!.observed).toMatchObject({
      statuses: ['missing'],
    });
  });

  test('overdue reconcile reports sync_freshness stale -> warn and escalates aggregate', async () => {
    await sql`
      UPDATE sites
      SET stripe_last_reconciled_at = now() - interval '30 days'
      WHERE id = ${SITE}
    `;
    const result = await doctor();
    expect(result.aggregate).toBe('needs_attention');
    const sync = result.checks.find((check) => check.code === 'sync_freshness');
    expect(sync).toBeDefined();
    expect(sync!.status).toBe('warn');
    expect(sync!.observed).toMatchObject({
      statuses: ['stale'],
    });
  });

  test('an active email send channel on a reconnect_required grant reports attention, not unconfigured', async () => {
    // A dedicated site without the Stripe fixture: siteItems runs every
    // provider doctor, and the seeded fake Stripe ciphertext would fail
    // decrypt before the email route is ever evaluated.
    const EMAIL_SITE = 9702;
    await sql`
      INSERT INTO sites (id, org_id, domain, name)
      VALUES (${EMAIL_SITE}, ${ORG}, 'icp-readback-email.test', 'ICP Readback Email')
    `;
    const [connection] = await sql<{ id: number }[]>`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        scopes_json, authorization_version, status, last_health_status, last_health_error,
        created_by_user_id
      ) VALUES (
        'icp-readback-email-connection', ${ORG}, 'cloudflare_email', 'api_token',
        'opaque-test-ciphertext', '[]'::jsonb, 1, 'reconnect_required',
        'fail', 'oauth_reauthorization_required', ${USER_ID}
      )
      RETURNING id
    `;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, status
      ) VALUES (
        'icp-readback-email-channel', ${ORG}, ${EMAIL_SITE}, 'send', ${connection.id},
        'support@icp-readback-email.test', 'icp-readback-email.test', 'active'
      )
    `;
    const savedV2 = process.env.EMAIL_INTEGRATION_V2_ENABLED;
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
    try {
      const result = await readback.listIntegrationReadback({ orgId: ORG, siteId: EMAIL_SITE });
      const send = result.items.find(
        (item) => item.provider === 'email' && item.capability === 'email_send',
      );
      expect(send).toBeDefined();
      expect(send!.grant_status).toBe('reconnect_required');
      expect(send!.binding_status).toBe('error');
      expect(send!.effective_route).toMatchObject({ source: 'managed', status: 'attention' });
      expect(send!.health.status).toBe('fail');
    } finally {
      if (savedV2 === undefined) delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
      else process.env.EMAIL_INTEGRATION_V2_ENABLED = savedV2;
      await sql`DELETE FROM email_site_channels WHERE org_id = ${ORG}`;
      await sql`DELETE FROM email_provider_connections WHERE org_id = ${ORG}`;
      await sql`DELETE FROM sites WHERE id = ${EMAIL_SITE} AND org_id = ${ORG}`;
    }
  });
});
