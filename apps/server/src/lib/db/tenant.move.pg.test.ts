// src/lib/db/tenant.move.pg.test.ts
//
// KEH-161 gate 轮2 — REAL-Postgres integration test for POST /api/sites/:id/move.
//
// Why this file exists: the round-2 gate failure (`invalid input syntax for
// type json` out of countSiteConstrainedKeys) was invisible to the mocked
// unit suite in tenant.test.ts — the mock returns whatever rows the test
// scripts, so a SQL expression that real Postgres rejects still "passes".
// This suite runs the FULL stack against a real database: real migrations,
// real ts_ auth (api_tokens + legacy_token_org), real tenant resolution, the
// real route handler through the real shim, and asserts against real rows.
//
// It is skip-guarded: CI has no Postgres, so without ARCOPS_TEST_PG_URL the
// whole describe skips and CI behavior is unchanged. Locally:
//
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/db/tenant.move.pg.test.ts
//
// NO mock.module here — sibling test files mock @/db/client per-file, this
// one deliberately does not. App modules are dynamic-imported only AFTER
// process.env.DATABASE_URL is pointed at the scratch database (src/db/client.ts
// reads it at import time and throws when missing).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const PLAINTEXT_TOKEN = 'ts_move_integration_test_token';

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

describePg('POST /api/sites/:id/move — real Postgres integration (gate 轮2)', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let invoke: (siteId: number, body: unknown) => Promise<{ status: number; body: any }>;

  const SRC_ORG = 'org-src-1';
  const DST_ORG = 'org-dst-1';
  const BA_USER = 'ba-move-admin';
  const DST_OWNER = 'ba-move-dst-owner';
  let siteId: number;
  let emailConnectionId: number;
  let legacyUserId: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    sql = postgres(PG_URL!, { max: 2 });

    // Fresh schema, then the REAL migration chain — the same DDL prod runs.
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../../db/migrations');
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
    // scripts/m4-sites-org-id-not-null.sql (prod state; its DO-guard is a
    // no-op on an empty DB, so the bare ALTER carries the same effect).
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');

    // ── Seed: two orgs, one human admin of both, one ts_ token, one site ──
    await sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        (${SRC_ORG}, 'Source Org', 'src-org', now()),
        (${DST_ORG}, 'Dest Org', 'dst-org', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES
        (${BA_USER}, 'Move Admin', 'move-admin@test.dev', true, now(), now()),
        (${DST_OWNER}, 'Move Destination Owner', 'move-dst-owner@test.dev', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        ('mem-src-1', ${SRC_ORG}, ${BA_USER}, 'owner', now()),
        ('mem-dst-1', ${DST_ORG}, ${BA_USER}, 'admin', now()),
        ('mem-dst-owner-1', ${DST_ORG}, ${DST_OWNER}, 'owner', now())
    `;
    const [legacy] = await sql`
      INSERT INTO users (email, name) VALUES ('move-admin@test.dev', 'Move Admin')
      RETURNING id
    `;
    legacyUserId = legacy.id;
    await sql`
      INSERT INTO legacy_user_map (legacy_user_id, better_auth_user_id, migration_run)
      VALUES (${legacy.id}, ${BA_USER}, 'integration-test')
    `;
    await sql`
      INSERT INTO legacy_token_org (token_user_id, org_id, migration_run)
      VALUES (${legacy.id}, ${SRC_ORG}, 'integration-test')
    `;
    await sql`
      INSERT INTO api_tokens (user_id, name, token_hash, scope)
      VALUES (${legacy.id}, 'integration-test', ${sha256(PLAINTEXT_TOKEN)}, 'write')
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('move-it.dev', 'Move IT', ${SRC_ORG}, ${legacy.id})
      RETURNING id
    `;

    // History that is attributed to an ORG (rather than merely keyed by
    // site_id) must stay with the org that wrote it when the site moves.
    // `outbound_events` and the audit ledger already followed that rule,
    // but nothing pinned it for the two newer tables: `attention_records` and
    // `audit_events` appeared nowhere in this suite, so an edit to either read
    // filter could have broken the tenant boundary silently.
    await sql`
      INSERT INTO attention_records (
        record_uid, org_id, site_id, kind, subject_type, subject_id,
        occurrence_key, reason
      ) VALUES (
        'attn_move_before', ${SRC_ORG}, ${site.id}, 'work_card_blocked',
        'growth_work_card', 'gwc_move_before',
        'gwc_move_before:coding_sandbox_crashed', 'coding_sandbox_crashed'
      )
    `;
    await sql`
      INSERT INTO audit_events (
        event_uid, org_id, site_id, actor, action, subject_type, subject_id,
        payload_json, idempotency_key, occurred_at
      ) VALUES (
        'audit_move_before', ${SRC_ORG}, ${site.id}, 'server:employee-control',
        'work_card.blocked', 'growth_work_card', 'gwc_move_before',
        ${sql.json({ failureCode: 'coding_sandbox_crashed' })},
        ${sha256('move-it-before-org-attributed-history')}, now()
      )
    `;
    siteId = site.id;
    // Two SITE-level integrations (must follow the site) + one ORG-level
    // notification row (must stay with the source org).
    await sql`
      INSERT INTO site_integrations (org_id, site_id, provider_type, provider) VALUES
        (${SRC_ORG}, ${siteId}, 'payments', 'stripe'),
        (${SRC_ORG}, ${siteId}, 'search_console', 'google_gsc'),
        (${SRC_ORG}, NULL, 'notification', 'lark')
    `;
    const [emailConnection] = await sql`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        scopes_json, authorization_version, status
      ) VALUES (
        'epc_move_source', ${SRC_ORG}, 'cloudflare_email', 'api_token',
        'opaque-test-ciphertext', '[]'::jsonb, 1, 'active'
      )
      RETURNING id
    `;
    emailConnectionId = emailConnection.id;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, status
      ) VALUES (
        'esc_move_disabled', ${SRC_ORG}, ${siteId}, 'send',
        ${emailConnectionId}, 'support@move-it.dev', 'move-it.dev', 'disabled'
      )
    `;
    const [thread] = await sql`
      INSERT INTO inbox_threads (site_id, subject, participant_emails_json, status, last_message_at, unread_for_ops)
      VALUES (${siteId}, 'Queued before move', '[]'::jsonb, 'waiting', now(), false)
      RETURNING id
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, subject,
        received_at, sent_by_email, body_text
      ) VALUES (
        ${thread.id}, ${siteId}, 'outbound', 'support@move-it.dev',
        '["customer@test.dev"]'::jsonb, 'Queued before move', now(),
        'move-admin@test.dev', 'hello'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, accepted_by_email
      ) VALUES (
        'idl_move_queued', ${SRC_ORG}, ${siteId}, ${thread.id}, ${message.id},
        'resend', 'compatibility:move-fixture', 'queued', 'move-admin@test.dev'
      )
    `;
    // The key set of the source org — deliberately includes every metadata
    // shape the round-2 failure cared about:
    //   k1 siteId (number) -> match          k2 NULL          -> no
    //   k3 empty string    -> no             k4 NOT JSON      -> no (the 22P02 row)
    //   k5 other site      -> no             k6 disabled      -> no
    //   k7 siteId (string) -> match          k8 other org     -> not this org's key
    const keyRows = [
      { id: 'k1', ref: SRC_ORG, meta: JSON.stringify({ siteId }), enabled: true },
      { id: 'k2', ref: SRC_ORG, meta: null, enabled: true },
      { id: 'k3', ref: SRC_ORG, meta: '', enabled: true },
      { id: 'k4', ref: SRC_ORG, meta: 'not json', enabled: true },
      { id: 'k5', ref: SRC_ORG, meta: JSON.stringify({ siteId: 999999 }), enabled: true },
      { id: 'k6', ref: SRC_ORG, meta: JSON.stringify({ siteId }), enabled: false },
      { id: 'k7', ref: SRC_ORG, meta: JSON.stringify({ siteId: String(siteId) }), enabled: true },
      { id: 'k8', ref: DST_ORG, meta: JSON.stringify({ siteId }), enabled: true },
    ];
    for (const k of keyRows) {
      await sql`
        INSERT INTO apikey (id, reference_id, key, enabled, metadata, created_at, updated_at)
        VALUES (${k.id}, ${k.ref}, ${'hashed-' + k.id}, ${k.enabled}, ${k.meta}, now(), now())
      `;
    }

    // Real app graph, imported only now that DATABASE_URL points at scratch.
    const { moveSiteHandler } = await import('@/routes/api/sites/$id/move');
    const { withAuthOrToken } = await import('@/lib/withAuthOrToken');
    const { runNextHandler } = await import('@/server/next-shim');
    const { db } = await import('@/db/client');
    appClient = (db as any).$client;

    const wrapped = withAuthOrToken(moveSiteHandler, { requiredScope: { POST: 'write' } });
    invoke = async (id, body) => {
      const request = new Request(`http://localhost/api/sites/${id}/move`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${PLAINTEXT_TOKEN}`,
        },
        body: JSON.stringify(body),
      });
      const response = await runNextHandler(wrapped, request, { id: String(id) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('keys with AND without metadata: 200, site + site-level integrations move, audit row written', async () => {
    const { status, body } = await invoke(siteId, { target_org: 'dst-org' });

    // 200 despite the org holding keys with NULL / empty / NON-JSON metadata
    // (k2/k3/k4) — the round-2 failure threw 22P02 on exactly this set.
    expect(status).toBe(200);
    expect(body.site.org_id).toBe(DST_ORG);
    expect(body.move.from_org).toBe(SRC_ORG);
    expect(body.move.to_org).toBe(DST_ORG);
    expect(body.move.to_org_slug).toBe('dst-org');
    expect(body.move.site_integrations_moved).toBe(2);
    expect(body.move.email_channels_detached).toBe(1);
    // k1 (number siteId) + k7 (string siteId) only; disabled/other-site/
    // other-org/invalid rows must not count.
    expect(body.move.retired_site_keys).toBe(2);

    // Site row really re-homed.
    const [site] = await sql`SELECT org_id FROM sites WHERE id = ${siteId}`;
    expect(site.org_id).toBe(DST_ORG);

    // Site-level integrations moved WITH the site; the org-level notification
    // row stayed with the source org.
    const integrations = await sql`
      SELECT provider_type, org_id, site_id FROM site_integrations ORDER BY id
    `;
    const siteLevel = integrations.filter((r) => r.site_id === siteId);
    const orgLevel = integrations.filter((r) => r.site_id === null);
    expect(siteLevel).toHaveLength(2);
    for (const row of siteLevel) expect(row.org_id).toBe(DST_ORG);
    expect(orgLevel).toHaveLength(1);
    expect(orgLevel[0].org_id).toBe(SRC_ORG);

    const detachedChannels = await sql`
      SELECT id FROM email_site_channels WHERE site_id = ${siteId}
    `;
    expect(detachedChannels).toHaveLength(0);
    const [sourceConnection] = await sql`
      SELECT org_id, status FROM email_provider_connections
      WHERE id = ${emailConnectionId}
    `;
    expect(sourceConnection.org_id).toBe(SRC_ORG);
    expect(sourceConnection.status).toBe('active');

    const [delivery] = await sql`
      SELECT org_id, status FROM inbox_outbound_deliveries
      WHERE delivery_uid = 'idl_move_queued'
    `;
    expect(delivery.org_id).toBe(DST_ORG);
    expect(delivery.status).toBe('queued');

    // site.moved audit row REALLY written (logAudit is fire-and-forget — poll).
    let audit: any[] = [];
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      audit = await sql`
        SELECT action, subject_type, subject_id, actor, payload_json
        FROM audit_events WHERE action = 'site.moved' AND subject_id = ${String(siteId)}
      `;
      if (audit.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(audit).toHaveLength(1);
    expect(audit[0].subject_type).toBe('site');
    expect(audit[0].actor).toBe(`user:${legacyUserId}`);
    expect(audit[0].payload_json.from_org).toBe(SRC_ORG);
    expect(audit[0].payload_json.to_org).toBe(DST_ORG);
    expect(audit[0].payload_json.email_channels_detached).toBe(1);
    expect(audit[0].payload_json.retired_site_keys).toBe(2);

    // After the move the site is cross-org for this token: the source-side
    // read fails closed as 404 (existence not leaked) — this is also why a
    // 5xx-on-committed-move was so poisonous (retry looks like "never existed").
    const retry = await invoke(siteId, { target_org: 'dst-org' });
    expect(retry.status).toBe(404);

    // ── Org-attributed history stays with the source org ────────────────────
    // The site moved; rows the SOURCE org emitted did not. Both tables read
    // org-scoped (site is only an extra filter), so the destination workspace -
    // which now owns the site - must see zero of them for it.
    const [attention] = await sql`
      SELECT org_id FROM attention_records WHERE record_uid = 'attn_move_before'
    `;
    expect(attention.org_id).toBe(SRC_ORG);
    const [auditEvent] = await sql`
      SELECT org_id FROM audit_events WHERE event_uid = 'audit_move_before'
    `;
    expect(auditEvent.org_id).toBe(SRC_ORG);

    const { TenantDB } = await import('@/lib/db/tenant');
    const srcReads = TenantDB.forOrg(SRC_ORG);
    const dstReads = TenantDB.forOrg(DST_ORG);
    expect((await srcReads.listAttentionRecords({ siteId })).records).toHaveLength(1);
    // Two now: the fixture's own event, plus the move's (`site.moved`), because
    // the dual write puts the product's history in the ledger as well as the
    // archive. Name them rather than count them, so the assertion breaks if the
    // move stops being recorded instead of when a new event joins it.
    expect(
      (await srcReads.listAuditEvents({ siteId })).events.map((event) => event.action).sort(),
    ).toEqual(['site.moved', 'work_card.blocked']);
    expect((await dstReads.listAttentionRecords({ siteId })).records).toHaveLength(0);
    expect((await dstReads.listAuditEvents({ siteId })).events).toHaveLength(0);
  }, 20_000);

  test('an in-flight provider attempt blocks the site move atomically', async () => {
    const [legacy] = await sql`SELECT id FROM users WHERE email = 'move-admin@test.dev' LIMIT 1`;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('move-blocked.dev', 'Move Blocked', ${SRC_ORG}, ${legacy.id})
      RETURNING id
    `;
    const [thread] = await sql`
      INSERT INTO inbox_threads (site_id, subject, participant_emails_json, status, last_message_at, unread_for_ops)
      VALUES (${site.id}, 'Sending during move', '[]'::jsonb, 'waiting', now(), false)
      RETURNING id
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, subject,
        received_at, sent_by_email, body_text
      ) VALUES (
        ${thread.id}, ${site.id}, 'outbound', 'support@move-blocked.dev',
        '["customer@test.dev"]'::jsonb, 'Sending during move', now(),
        'move-admin@test.dev', 'hello'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider, status,
        provider_binding_key, attempt_count, lease_token, lease_expires_at,
        started_at, accepted_by_email
      ) VALUES (
        'idl_move_sending', ${SRC_ORG}, ${site.id}, ${thread.id}, ${message.id},
        'cloudflare_email', 'sending', 'compatibility:move-fixture', 1,
        'lease-test', now() + interval '10 minutes',
        now(), 'move-admin@test.dev'
      )
    `;

    const result = await invoke(site.id, { target_org: 'dst-org' });
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('inbox_delivery_in_progress');

    const [siteAfter] = await sql`SELECT org_id FROM sites WHERE id = ${site.id}`;
    const [deliveryAfter] = await sql`
      SELECT org_id, status FROM inbox_outbound_deliveries
      WHERE delivery_uid = 'idl_move_sending'
    `;
    expect(siteAfter.org_id).toBe(SRC_ORG);
    expect(deliveryAfter.org_id).toBe(SRC_ORG);
    expect(deliveryAfter.status).toBe('sending');
  }, 20_000);

  test('an active email channel blocks the site move atomically', async () => {
    const [legacy] = await sql`SELECT id FROM users WHERE email = 'move-admin@test.dev' LIMIT 1`;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('move-channel-active.dev', 'Move Channel Active', ${SRC_ORG}, ${legacy.id})
      RETURNING id
    `;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, status
      ) VALUES (
        'esc_move_active', ${SRC_ORG}, ${site.id}, 'send',
        ${emailConnectionId}, 'support@move-channel-active.dev',
        'move-channel-active.dev', 'active'
      )
    `;

    const result = await invoke(site.id, { target_org: 'dst-org' });
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('email_channels_active');

    const [siteAfter] = await sql`SELECT org_id FROM sites WHERE id = ${site.id}`;
    const [channelAfter] = await sql`
      SELECT org_id, status FROM email_site_channels WHERE channel_uid = 'esc_move_active'
    `;
    expect(siteAfter.org_id).toBe(SRC_ORG);
    expect(channelAfter.org_id).toBe(SRC_ORG);
    expect(channelAfter.status).toBe('active');
  }, 20_000);

  test('a queued v2 delivery blocks detachment and the site move atomically', async () => {
    const [legacy] = await sql`SELECT id FROM users WHERE email = 'move-admin@test.dev' LIMIT 1`;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('move-v2-queued.dev', 'Move V2 Queued', ${SRC_ORG}, ${legacy.id})
      RETURNING id
    `;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, status
      ) VALUES (
        'esc_move_v2_disabled', ${SRC_ORG}, ${site.id}, 'send',
        ${emailConnectionId}, 'support@move-v2-queued.dev',
        'move-v2-queued.dev', 'disabled'
      )
    `;
    const [thread] = await sql`
      INSERT INTO inbox_threads (
        site_id, subject, participant_emails_json, status, last_message_at, unread_for_ops
      ) VALUES (${site.id}, 'Queued v2 before move', '[]'::jsonb, 'waiting', now(), false)
      RETURNING id
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, subject,
        received_at, sent_by_email, body_text
      ) VALUES (
        ${thread.id}, ${site.id}, 'outbound', 'support@move-v2-queued.dev',
        '["customer@test.dev"]'::jsonb, 'Queued v2 before move', now(),
        'move-admin@test.dev', 'hello'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, accepted_by_email
      ) VALUES (
        'idl_move_v2_queued', ${SRC_ORG}, ${site.id}, ${thread.id}, ${message.id},
        'cloudflare_email', 'v2:epc_move_source:1:esc_move_v2_disabled:1', 'queued', 'move-admin@test.dev'
      )
    `;

    const result = await invoke(site.id, { target_org: 'dst-org' });
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('email_delivery_pending');

    const [siteAfter] = await sql`SELECT org_id FROM sites WHERE id = ${site.id}`;
    const [channelAfter] = await sql`
      SELECT org_id, status FROM email_site_channels
      WHERE channel_uid = 'esc_move_v2_disabled'
    `;
    const [deliveryAfter] = await sql`
      SELECT org_id, status FROM inbox_outbound_deliveries
      WHERE delivery_uid = 'idl_move_v2_queued'
    `;
    expect(siteAfter.org_id).toBe(SRC_ORG);
    expect(channelAfter.org_id).toBe(SRC_ORG);
    expect(channelAfter.status).toBe('disabled');
    expect(deliveryAfter.org_id).toBe(SRC_ORG);
    expect(deliveryAfter.status).toBe('queued');
  }, 20_000);

  test('non-Stripe platform_product_access_grants re-homes with the moved site', async () => {
    const [legacy] = await sql`SELECT id FROM users WHERE email = 'move-admin@test.dev' LIMIT 1`;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('move-grant.dev', 'Move Grant', ${SRC_ORG}, ${legacy.id})
      RETURNING id
    `;
    const startsAt = new Date('2026-10-01T00:00:00.000Z');
    const expiresAt = new Date('2027-10-01T00:00:00.000Z');
    await sql`
      INSERT INTO platform_product_access_grants (
        grant_uid, site_id, org_id, kind, reason, starts_at, expires_at, created_by
      ) VALUES (
        'ppag_move_test', ${site.id}, ${SRC_ORG}, 'complimentary',
        'Design partner grant', ${startsAt}, ${expiresAt}, ${BA_USER}
      )
    `;

    const result = await invoke(site.id, { target_org: 'dst-org' });
    expect(result.status).toBe(200);
    expect(result.body.site.org_id).toBe(DST_ORG);

    const oldOrgGrants = await sql`
      SELECT grant_uid FROM platform_product_access_grants
      WHERE org_id = ${SRC_ORG} AND site_id = ${site.id}
    `;
    expect(oldOrgGrants).toHaveLength(0);

    const [movedGrant] = await sql`
      SELECT grant_uid, site_id, org_id, kind, reason, starts_at, expires_at, revoked_at, created_by
      FROM platform_product_access_grants
      WHERE grant_uid = 'ppag_move_test'
    `;
    expect(movedGrant).toBeDefined();
    expect(movedGrant.site_id).toBe(site.id);
    expect(movedGrant.org_id).toBe(DST_ORG);
    expect(movedGrant.kind).toBe('complimentary');
    expect(movedGrant.reason).toBe('Design partner grant');
    expect(new Date(movedGrant.starts_at).toISOString()).toBe(startsAt.toISOString());
    expect(new Date(movedGrant.expires_at).toISOString()).toBe(expiresAt.toISOString());
    expect(movedGrant.revoked_at).toBeNull();
    expect(movedGrant.created_by).toBe(BA_USER);
  }, 20_000);
});
