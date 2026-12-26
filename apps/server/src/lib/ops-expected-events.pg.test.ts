// Arcops v2 expected events — real-Postgres acceptance for the read-only SQL
// queries and alerting path (ops-expected-events.ts).
//
// Skip-guarded like the other pg suites: without ARCOPS_TEST_PG_URL the whole
// describe skips. Run ALONE through the shared runner:
//
//   /home/kai/.cache/arcops-probes/run-pg.sh "$PWD" src/lib/ops-expected-events.pg.test.ts migrate

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

describePg('Arcops v2 expected events — real Postgres', () => {
  let sql: postgres.Sql;
  let ops: typeof import('@/lib/ops-expected-events');

  const ORG_OFFLINE = 'ops_v2_offline_org';
  const ORG_ONLINE = 'ops_v2_online_org';
  let siteOffline = 0;
  let siteOnline = 0;
  let siteArchived = 0;

  const originalFetch = globalThis.fetch;
  const fetchCalls: Array<{ url: string; body: string }> = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL = 'http://localhost:3000';
    process.env.BETTER_AUTH_SECRET = 'ops-expected-events-test-secret-01';
    process.env.INVITE_ADMIN_ORG_SLUG = 'arco-labs';
    delete process.env.INVITE_ONLY;
    process.env.CF_ACCESS_TEAM_DOMAIN = 'test-team.example.com';
    process.env.CF_ACCESS_AUD = 'test-aud';
    process.env.ARCOPS_OPS_LARK_WEBHOOK_URL =
      'https://open.feishu.cn/webhook/ops-expected-events-test';
    process.env.FEATURES_REQUIRE_GRANT = '1';
    delete process.env.ARCOPS_SELF_HOSTED;
    delete process.env.UNIFIED_INBOX_ENABLED;
    delete process.env.INBOX_EMPLOYEE_ENABLED;

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const f of files) {
      const text = readFileSync(path.join(dir, f), 'utf8');
      for (const stmt of text.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) await sql.unsafe(s);
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES
        (${ORG_OFFLINE}, 'Offline Org', 'offline-org', now()),
        (${ORG_ONLINE}, 'Online Org', 'online-org', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES ('ops-v2-owner', 'Ops V2 Owner', 'ops-v2-owner@example.test', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES
        ('ops-v2-m1', ${ORG_OFFLINE}, 'ops-v2-owner', 'owner', now()),
        ('ops-v2-m2', ${ORG_ONLINE}, 'ops-v2-owner', 'owner', now())
    `;

    const [sOff] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${ORG_OFFLINE}, 'offline-site.test', 'Offline Site')
      RETURNING id
    `;
    const [sOn] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${ORG_ONLINE}, 'online-site.test', 'Online Site')
      RETURNING id
    `;
    const [sArch] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name, archived_at)
      VALUES (${ORG_ONLINE}, 'archived-site.test', 'Archived Site', now())
      RETURNING id
    `;
    siteOffline = sOff.id;
    siteOnline = sOn.id;
    siteArchived = sArch.id;

    const now = Date.now();
    const isoOffset = (deltaMs: number) => new Date(now + deltaMs).toISOString();

    // Parent inbox threads & messages for agent_jobs and inbox_outbound_deliveries.
    const [thOff] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, last_message_at, status)
      VALUES (${siteOffline}, 'Offline thread', ${isoOffset(-HOUR_MS)}::timestamptz, 'open')
      RETURNING id
    `;
    const [thOn] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, last_message_at, status)
      VALUES (${siteOnline}, 'Online thread', ${isoOffset(-HOUR_MS)}::timestamptz, 'open')
      RETURNING id
    `;
    const [thArch] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, last_message_at, status)
      VALUES (${siteArchived}, 'Archived thread', ${isoOffset(-HOUR_MS)}::timestamptz, 'open')
      RETURNING id
    `;

    const [msgFailed] = await sql<{ id: number }[]>`
      INSERT INTO inbox_messages (thread_id, site_id, external_id, direction, received_at)
      VALUES (${thOn.id}, ${siteOnline}, 'ext_msg_failed', 'outbound', ${isoOffset(-HOUR_MS)}::timestamptz)
      RETURNING id
    `;
    const [msgSendingStuck] = await sql<{ id: number }[]>`
      INSERT INTO inbox_messages (thread_id, site_id, external_id, direction, received_at)
      VALUES (${thOn.id}, ${siteOnline}, 'ext_msg_sending', 'outbound', ${isoOffset(-HOUR_MS)}::timestamptz)
      RETURNING id
    `;
    const [msgSentOk] = await sql<{ id: number }[]>`
      INSERT INTO inbox_messages (thread_id, site_id, external_id, direction, received_at)
      VALUES (${thOn.id}, ${siteOnline}, 'ext_msg_sent', 'outbound', ${isoOffset(-10 * MINUTE_MS)}::timestamptz)
      RETURNING id
    `;
    const [msgArchFailed] = await sql<{ id: number }[]>`
      INSERT INTO inbox_messages (thread_id, site_id, external_id, direction, received_at)
      VALUES (${thArch.id}, ${siteArchived}, 'ext_msg_arch_failed', 'outbound', ${isoOffset(-HOUR_MS)}::timestamptz)
      RETURNING id
    `;

    // 1. Runtimes: ORG_OFFLINE stale > 10m; ORG_ONLINE healthy (1m ago).
    await sql`
      INSERT INTO agent_runtimes (org_id, runtime_uid, machine_name, last_heartbeat_at, status)
      VALUES
        (${ORG_OFFLINE}, 'rt_offline', 'mac-offline', ${isoOffset(-15 * MINUTE_MS)}::timestamptz, 'online'),
        (${ORG_ONLINE}, 'rt_online', 'mac-online', ${isoOffset(-1 * MINUTE_MS)}::timestamptz, 'online')
    `;

    // 2. Agent jobs:
    //    - queued on siteOffline (20m old) -> covered by agent_runtime_offline (skipped by agent_job_stuck)
    //    - queued on siteOnline (25m old) -> fires agent_job_stuck
    //    - queued on siteArchived (30m old) -> ignored because site is archived
    await sql`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, thread_id, status, created_at, updated_at)
      VALUES
        ('job_off_q', ${ORG_OFFLINE}, ${siteOffline}, 'draft_reply', ${thOff.id}, 'queued', ${isoOffset(-20 * MINUTE_MS)}::timestamptz, ${isoOffset(-20 * MINUTE_MS)}::timestamptz),
        ('job_on_q_stuck', ${ORG_ONLINE}, ${siteOnline}, 'draft_reply', ${thOn.id}, 'queued', ${isoOffset(-25 * MINUTE_MS)}::timestamptz, ${isoOffset(-25 * MINUTE_MS)}::timestamptz),
        ('job_arch_q', ${ORG_ONLINE}, ${siteArchived}, 'draft_reply', ${thArch.id}, 'queued', ${isoOffset(-30 * MINUTE_MS)}::timestamptz, ${isoOffset(-30 * MINUTE_MS)}::timestamptz)
    `;

    // 3. Telegram bots:
    //    - siteOnline active bot with polling error -> fires telegram_bot_error
    //    - siteOffline paused clean bot -> ignored
    //    - siteArchived error bot -> ignored because site is archived
    await sql`
      INSERT INTO telegram_bots (org_id, site_id, bot_uid, bot_username, encrypted_bot_token, webhook_secret, ingest_mode, status, last_error)
      VALUES
        (${ORG_ONLINE}, ${siteOnline}, '1001', 'online_support_bot', 'enc_1', 'sec_1', 'polling', 'active', '409 Conflict: terminated by other getUpdates request'),
        (${ORG_OFFLINE}, ${siteOffline}, '1002', 'paused_bot', 'enc_2', 'sec_2', 'polling', 'paused', NULL),
        (${ORG_ONLINE}, ${siteArchived}, '1003', 'archived_err_bot', 'enc_3', 'sec_3', 'webhook', 'error', 'webhook 500')
    `;

    // 4. Inbox outbound deliveries (respecting check constraints):
    //    - failed 1h ago on siteOnline
    //    - sending lease expired 8m ago on siteOnline
    //    - sent cleanly on siteOnline (ignored)
    //    - failed 1h ago on siteArchived (ignored)
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider, provider_binding_key,
        status, attempt_count, available_at, accepted_by_email, accepted_at, lease_token, lease_expires_at,
        sent_at, failed_at, last_error_code
      )
      VALUES
        ('dl_on_failed', ${ORG_ONLINE}, ${siteOnline}, ${thOn.id}, ${msgFailed.id}, 'resend', 'resend:conn_1',
         'failed', 5, ${isoOffset(-HOUR_MS)}::timestamptz, 'ops-v2-owner@example.test', ${isoOffset(-HOUR_MS)}::timestamptz, NULL, NULL,
         NULL, ${isoOffset(-45 * MINUTE_MS)}::timestamptz, 'resend_5xx'),
        ('dl_on_sending_stuck', ${ORG_ONLINE}, ${siteOnline}, ${thOn.id}, ${msgSendingStuck.id}, 'telegram', 'tgbot:1:1001',
         'sending', 1, ${isoOffset(-20 * MINUTE_MS)}::timestamptz, 'ops-v2-owner@example.test', ${isoOffset(-20 * MINUTE_MS)}::timestamptz, 'lease_tok_1', ${isoOffset(-8 * MINUTE_MS)}::timestamptz,
         NULL, NULL, NULL),
        ('dl_on_sent', ${ORG_ONLINE}, ${siteOnline}, ${thOn.id}, ${msgSentOk.id}, 'resend', 'resend:conn_1',
         'sent', 1, ${isoOffset(-10 * MINUTE_MS)}::timestamptz, 'ops-v2-owner@example.test', ${isoOffset(-10 * MINUTE_MS)}::timestamptz, NULL, NULL,
         ${isoOffset(-9 * MINUTE_MS)}::timestamptz, NULL, NULL),
        ('dl_arch_failed', ${ORG_ONLINE}, ${siteArchived}, ${thArch.id}, ${msgArchFailed.id}, 'resend', 'resend:conn_1',
         'failed', 5, ${isoOffset(-HOUR_MS)}::timestamptz, 'ops-v2-owner@example.test', ${isoOffset(-HOUR_MS)}::timestamptz, NULL, NULL,
         NULL, ${isoOffset(-30 * MINUTE_MS)}::timestamptz, 'resend_5xx')
    `;

    // 5. Workspace feature grants:
    //    - ORG_OFFLINE expiring in 5 days -> P1 feature_grant_expiring
    //    - ORG_ONLINE expiring in 60 days -> ignored
    await sql`
      INSERT INTO workspace_feature_grants (grant_uid, org_id, feature_key, reason, starts_at, expires_at, created_by)
      VALUES
        ('grant_off_expiring', ${ORG_OFFLINE}, 'unified_inbox', 'Ops test expiring', ${isoOffset(-10 * DAY_MS)}::timestamptz, ${isoOffset(5 * DAY_MS)}::timestamptz, 'ops-test'),
        ('grant_on_safe', ${ORG_ONLINE}, 'unified_inbox', 'Ops test healthy', ${isoOffset(-10 * DAY_MS)}::timestamptz, ${isoOffset(60 * DAY_MS)}::timestamptz, 'ops-test')
    `;

    globalThis.fetch = (async (url: any, init: any) => {
      fetchCalls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;

    ops = await import('@/lib/ops-expected-events');
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    delete process.env.ARCOPS_OPS_LARK_WEBHOOK_URL;
    delete process.env.FEATURES_REQUIRE_GRANT;
    if (sql) await sql.end();
  });

  test('runExpectedEventChecks alerts all 5 v2 silence failures without false positives on healthy or archived rows', async () => {
    const result = await ops.runExpectedEventChecks(new Date());
    expect(result).toEqual({ checked: 5, alerted: 5 });

    const texts = fetchCalls.map((c) => JSON.parse(c.body).content.text as string);
    expect(texts).toHaveLength(5);

    expect(
      texts.some((t) => t.startsWith('[Arcops ops] agent_runtime_offline site=- offline-org:')),
    ).toBe(true);
    expect(
      texts.some((t) => t.startsWith(`[Arcops ops] agent_job_stuck site=${siteOnline} `)),
    ).toBe(true);
    // siteOffline queued job is suppressed by agent_runtime_offline on ORG_OFFLINE.
    expect(
      texts.some((t) => t.startsWith(`[Arcops ops] agent_job_stuck site=${siteOffline} `)),
    ).toBe(false);
    expect(
      texts.some((t) => t.startsWith(`[Arcops ops] telegram_bot_error site=${siteOnline} `)),
    ).toBe(true);
    expect(
      texts.some((t) => t.startsWith(`[Arcops ops] inbox_delivery_failed site=${siteOnline} `)),
    ).toBe(true);
    expect(
      texts.some((t) => t.startsWith('[Arcops ops] feature_grant_expiring site=- offline-org:')),
    ).toBe(true);
    // Archived site must never appear in any alert.
    expect(
      texts.some((t) => t.includes(`site=${siteArchived}`) || t.includes('archived-site')),
    ).toBe(false);
  });

  test('a second pass within 6 h is completely deduped via ops_alert_deliveries', async () => {
    const before = fetchCalls.length;
    const result = await ops.runExpectedEventChecks(new Date());
    expect(result).toEqual({ checked: 5, alerted: 5 });
    expect(fetchCalls.length).toBe(before);
  });

  test('secret hygiene: the webhook URL never appears in alert payloads', async () => {
    for (const call of fetchCalls) {
      expect(call.body).not.toContain('webhook/ops-expected-events-test');
    }
  });
});
