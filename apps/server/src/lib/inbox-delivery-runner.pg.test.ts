import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { encrypt } from '@/lib/crypto';
import { legacyCloudflareEmailBinding } from '@/lib/integrations/email/cloudflare';
import { EmailSendError } from '@/lib/integrations/types';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

function errorChainMessage(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join('\ncaused by: ');
}

describePg('durable inbox delivery — real Postgres invariants', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let sendReply: typeof import('@/lib/inbox').sendReply;
  let sendNewMessage: typeof import('@/lib/inbox').sendNewMessage;
  let recoverExpiredLeases: typeof import('@/lib/inbox-delivery-runner').recoverExpiredLeases;
  let expireQueuedAmbiguousResend: typeof import('@/lib/inbox-delivery-runner').expireQueuedAmbiguousResend;
  let claimDue: typeof import('@/lib/inbox-delivery-runner').claimDue;
  let markProviderAttemptStarted: typeof import('@/lib/inbox-delivery-runner').markProviderAttemptStarted;
  let finalizeDeliveryFailure: typeof import('@/lib/inbox-delivery-runner').finalizeDeliveryFailure;
  let finalizeSent: typeof import('@/lib/inbox-delivery-runner').finalizeSent;
  let runPendingInboxDeliveries: typeof import('@/lib/inbox-delivery-runner').runPendingInboxDeliveries;
  let saveEmailChannelDraft: typeof import('@/lib/email-integrations/channels').saveEmailChannelDraft;
  let disableEmailChannel: typeof import('@/lib/email-integrations/channels').disableEmailChannel;
  let disconnectEmailConnection: typeof import('@/lib/email-integrations/connections').disconnectEmailConnection;
  const ORG = 'org-delivery-pg';
  const OTHER_ORG = 'org-delivery-other';
  const LEGACY_ACCOUNT = 'ci-account';
  const LEGACY_TOKEN = 'ci-token';
  let siteId: number;
  let threadId: number;
  let draftId: number;
  let legacyBindingKey: string;

  async function ensureV2BindingFixture() {
    const [connection] = await sql`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        scopes_json, authorization_version, status, created_by_user_id
      ) VALUES (
        'epc_binding_pg', ${ORG}, 'cloudflare_email', 'api_token',
        'opaque-test-ciphertext', '[]'::jsonb, 1, 'active', NULL
      )
      ON CONFLICT (connection_uid) DO UPDATE SET
        org_id = excluded.org_id,
        provider = excluded.provider,
        encrypted_credentials = excluded.encrypted_credentials,
        authorization_version = excluded.authorization_version,
        status = excluded.status,
        updated_at = now()
      RETURNING id
    `;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, status
      ) VALUES (
        'esc_binding_pg', ${ORG}, ${siteId}, 'send', ${connection.id},
        'support@delivery-pg.dev', 'delivery-pg.dev', 'active'
      )
      ON CONFLICT (site_id, direction) DO UPDATE SET
        channel_uid = excluded.channel_uid,
        connection_id = excluded.connection_id,
        address = excluded.address,
        domain = excluded.domain,
        status = excluded.status,
        updated_at = now()
    `;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    process.env.INBOX_ASYNC_DELIVERY_ENABLED = '1';
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '0';
    legacyBindingKey = legacyCloudflareEmailBinding({
      accountId: LEGACY_ACCOUNT,
      token: LEGACY_TOKEN,
    });
    sql = postgres(PG_URL!, { max: 2 });

    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');

    await sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        (${ORG}, 'Delivery Org', 'delivery-org', now()),
        (${OTHER_ORG}, 'Other Org', 'delivery-other', now())
    `;
    const [user] = await sql`
      INSERT INTO users (email, name) VALUES ('delivery-pg@test.dev', 'Delivery PG')
      RETURNING id
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('delivery-pg.dev', 'Delivery PG', ${ORG}, ${user.id})
      RETURNING id
    `;
    siteId = site.id;
    const encryptedLegacyToken = encrypt(LEGACY_TOKEN);
    if (!encryptedLegacyToken) throw new Error('test encryption failed');
    await sql`
      UPDATE sites
      SET cf_email_account_id = ${LEGACY_ACCOUNT},
          cf_email_token_encrypted = ${encryptedLegacyToken}
      WHERE id = ${siteId} AND org_id = ${ORG}
    `;
    const [thread] = await sql`
      INSERT INTO inbox_threads (
        site_id, subject, participant_emails_json, status, last_message_at, unread_for_ops
      ) VALUES (
        ${siteId}, 'Atomic draft', '["customer@test.dev","support@delivery-pg.dev"]'::jsonb,
        'open', now(), true
      ) RETURNING id
    `;
    threadId = thread.id;
    await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, external_id, direction, from_email, to_emails_json,
        cc_emails_json, subject, body_text, received_at
      ) VALUES (
        ${threadId}, ${siteId}, '<inbound-delivery-pg@test.dev>', 'inbound',
        'customer@test.dev', '["support@delivery-pg.dev"]'::jsonb, '[]'::jsonb,
        'Atomic draft', 'hello', now()
      )
    `;
    const [draft] = await sql`
      INSERT INTO inbox_drafts (site_id, thread_id, author_user_id, body_text)
      VALUES (${siteId}, ${threadId}, ${user.id}, 'durable reply')
      RETURNING id
    `;
    draftId = draft.id;

    const inbox = await import('@/lib/inbox');
    const runner = await import('@/lib/inbox-delivery-runner');
    const { db } = await import('@/db/client');
    appClient = (db as any).$client;
    sendReply = inbox.sendReply;
    sendNewMessage = inbox.sendNewMessage;
    recoverExpiredLeases = runner.recoverExpiredLeases;
    expireQueuedAmbiguousResend = runner.expireQueuedAmbiguousResend;
    claimDue = runner.claimDue;
    markProviderAttemptStarted = runner.markProviderAttemptStarted;
    finalizeDeliveryFailure = runner.finalizeDeliveryFailure;
    finalizeSent = runner.finalizeSent;
    runPendingInboxDeliveries = runner.runPendingInboxDeliveries;
    const channels = await import('@/lib/email-integrations/channels');
    saveEmailChannelDraft = channels.saveEmailChannelDraft;
    disableEmailChannel = channels.disableEmailChannel;
    disconnectEmailConnection = (await import('@/lib/email-integrations/connections'))
      .disconnectEmailConnection;
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('legacy sends do not borrow an unowned global Cloudflare credential', async () => {
    const [site] = await sql`
      SELECT cf_email_account_id, cf_email_token_encrypted
      FROM sites
      WHERE id = ${siteId} AND org_id = ${ORG}
    `;
    await sql`
      UPDATE sites
      SET cf_email_account_id = NULL, cf_email_token_encrypted = NULL
      WHERE id = ${siteId} AND org_id = ${ORG}
    `;
    const previousAccount = process.env.CF_EMAIL_ACCOUNT_ID;
    const previousToken = process.env.CF_EMAIL_API_TOKEN;
    process.env.CF_EMAIL_ACCOUNT_ID = 'unowned-global-account';
    process.env.CF_EMAIL_API_TOKEN = 'unowned-global-token';
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '0';
    try {
      await expect(
        sendReply(siteId, threadId, {
          body: 'must not use a global credential',
          operatorEmail: 'delivery-pg@test.dev',
        }),
      ).rejects.toThrow('cf_email_creds_not_configured');
    } finally {
      await sql`
        UPDATE sites
        SET cf_email_account_id = ${site.cf_email_account_id},
            cf_email_token_encrypted = ${site.cf_email_token_encrypted}
        WHERE id = ${siteId} AND org_id = ${ORG}
      `;
      if (previousAccount === undefined) delete process.env.CF_EMAIL_ACCOUNT_ID;
      else process.env.CF_EMAIL_ACCOUNT_ID = previousAccount;
      if (previousToken === undefined) delete process.env.CF_EMAIL_API_TOKEN;
      else process.env.CF_EMAIL_API_TOKEN = previousToken;
    }
  }, 20_000);

  test('an active send channel on a non-active connection fails loudly, never as unconfigured', async () => {
    await ensureV2BindingFixture();
    await sql`
      UPDATE email_provider_connections
      SET status = 'reconnect_required'
      WHERE connection_uid = 'epc_binding_pg' AND org_id = ${ORG}
    `;
    const [site] = await sql`
      SELECT cf_email_account_id, cf_email_token_encrypted
      FROM sites
      WHERE id = ${siteId} AND org_id = ${ORG}
    `;
    await sql`
      UPDATE sites
      SET cf_email_account_id = NULL, cf_email_token_encrypted = NULL
      WHERE id = ${siteId} AND org_id = ${ORG}
    `;
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
    try {
      await expect(
        sendReply(siteId, threadId, {
          body: 'must surface the dead connection, not a bogus not-configured',
          operatorEmail: 'delivery-pg@test.dev',
        }),
      ).rejects.toThrow('email_provider_reconnect_required');
    } finally {
      await sql`
        UPDATE email_provider_connections
        SET status = 'active'
        WHERE connection_uid = 'epc_binding_pg' AND org_id = ${ORG}
      `;
      await sql`
        UPDATE sites
        SET cf_email_account_id = ${site.cf_email_account_id},
            cf_email_token_encrypted = ${site.cf_email_token_encrypted}
        WHERE id = ${siteId} AND org_id = ${ORG}
      `;
      process.env.EMAIL_INTEGRATION_V2_ENABLED = '0';
    }
  }, 20_000);

  test('draft claim rolls back with failed acceptance, then commits atomically and replays by request record', async () => {
    const [inbound] = await sql`
      SELECT id FROM inbox_messages
      WHERE thread_id = ${threadId} AND direction = 'inbound'
      LIMIT 1
    `;
    let inboundRejected = false;
    try {
      await sql`
        INSERT INTO inbox_outbound_deliveries (
          delivery_uid, org_id, site_id, thread_id, message_id, provider,
          provider_binding_key, status, accepted_by_email
        ) VALUES (
          'idl_invalid_inbound', ${ORG}, ${siteId}, ${threadId}, ${inbound.id},
          'resend', 'compatibility:invalid-parent-fixture', 'queued', 'delivery-pg@test.dev'
        )
      `;
    } catch (err) {
      inboundRejected = true;
      expect((err as Error).message).toContain(
        'invalid inbox outbound delivery parent/tenant tuple',
      );
    }
    expect(inboundRejected).toBe(true);

    let rejected: unknown;
    try {
      await sendReply(siteId, threadId, {
        body: 'durable reply',
        operatorEmail: 'delivery-pg@test.dev',
        deliveryOrgId: OTHER_ORG,
        deliveryRequestRecordId: 7001,
        claimDraftId: draftId,
      });
    } catch (error) {
      rejected = error;
    }
    expect(errorChainMessage(rejected)).toContain(
      'invalid inbox outbound delivery parent/tenant tuple',
    );

    const [rolledBackDraft] = await sql`SELECT sent_at FROM inbox_drafts WHERE id = ${draftId}`;
    const [rolledBackCounts] = await sql`
      SELECT
        count(*) FILTER (WHERE direction = 'outbound')::int AS messages,
        (SELECT count(*)::int FROM inbox_outbound_deliveries WHERE site_id = ${siteId}) AS deliveries
      FROM inbox_messages WHERE thread_id = ${threadId}
    `;
    expect(rolledBackDraft.sent_at).toBeNull();
    expect(rolledBackCounts.messages).toBe(0);
    expect(rolledBackCounts.deliveries).toBe(0);

    const accepted = await sendReply(siteId, threadId, {
      body: 'durable reply',
      operatorEmail: 'delivery-pg@test.dev',
      deliveryOrgId: ORG,
      deliveryRequestRecordId: 7001,
      claimDraftId: draftId,
    });
    const replay = await sendReply(siteId, threadId, {
      body: 'durable reply',
      operatorEmail: 'delivery-pg@test.dev',
      deliveryOrgId: ORG,
      deliveryRequestRecordId: 7001,
      claimDraftId: draftId,
    });
    expect(replay).toEqual(accepted);

    process.env.INBOX_ASYNC_DELIVERY_ENABLED = '0';
    const rollbackReplay = await sendReply(siteId, threadId, {
      body: 'durable reply',
      operatorEmail: 'delivery-pg@test.dev',
      deliveryRequestRecordId: 7001,
    });
    expect(rollbackReplay).toEqual(accepted);
    process.env.INBOX_ASYNC_DELIVERY_ENABLED = '1';

    const [committed] = await sql`
      SELECT
        (SELECT sent_at IS NOT NULL FROM inbox_drafts WHERE id = ${draftId}) AS draft_claimed,
        count(*) FILTER (WHERE m.direction = 'outbound')::int AS messages,
        (SELECT count(*)::int FROM inbox_outbound_deliveries d WHERE d.site_id = ${siteId}) AS deliveries
      FROM inbox_messages m WHERE m.thread_id = ${threadId}
    `;
    expect(committed.draft_claimed).toBe(true);
    expect(committed.messages).toBe(1);
    expect(committed.deliveries).toBe(1);
  }, 20_000);

  test('lease recovery distinguishes pre-provider work and expires old ambiguous Resend retries', async () => {
    const makeMessage = async (subject: string) => {
      const [message] = await sql`
        INSERT INTO inbox_messages (
          thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
          subject, body_text, received_at, sent_by_email
        ) VALUES (
          ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
          '["customer@test.dev"]'::jsonb, '[]'::jsonb, ${subject}, 'body', now(),
          'delivery-pg@test.dev'
        ) RETURNING id
      `;
      return message.id as number;
    };

    const preflightMessage = await makeMessage('preflight');
    const cloudflareMessage = await makeMessage('cloudflare ambiguous');
    const resendMessage = await makeMessage('resend old ambiguous');
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider, status,
        provider_binding_key,
        attempt_count, lease_token, lease_expires_at, started_at, last_error_code,
        accepted_by_email, accepted_at
      ) VALUES
        ('idl_preflight_expired', ${ORG}, ${siteId}, ${threadId}, ${preflightMessage},
         'cloudflare_email', 'sending', ${legacyBindingKey}, 1, 'lease-preflight', now() - interval '1 minute',
         NULL, NULL, 'delivery-pg@test.dev', now()),
        ('idl_cf_expired', ${ORG}, ${siteId}, ${threadId}, ${cloudflareMessage},
         'cloudflare_email', 'sending', ${legacyBindingKey}, 1, 'lease-cf', now() - interval '1 minute',
         now() - interval '2 minutes', NULL, 'delivery-pg@test.dev', now()),
        ('idl_resend_old', ${ORG}, ${siteId}, ${threadId}, ${resendMessage},
         'resend', 'queued', 'compatibility:resend-fixture', 1, NULL, NULL, NULL, 'ambiguous:resend_transport_error',
         'delivery-pg@test.dev', now() - interval '24 hours')
    `;

    expect(await recoverExpiredLeases()).toBe(1);
    expect(await expireQueuedAmbiguousResend()).toBe(1);
    const rows = await sql`
      SELECT delivery_uid, status, last_error_code
      FROM inbox_outbound_deliveries
      WHERE delivery_uid IN ('idl_preflight_expired', 'idl_cf_expired', 'idl_resend_old')
      ORDER BY delivery_uid
    `;
    expect(Object.fromEntries(rows.map((row) => [row.delivery_uid, row.status]))).toEqual({
      idl_cf_expired: 'unknown',
      idl_preflight_expired: 'queued',
      idl_resend_old: 'unknown',
    });
  }, 20_000);

  test('claim is exclusive and stale leases cannot cross provider or finalize boundaries', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'claim boundary', 'body', now(),
        'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider, status,
        provider_binding_key, available_at, accepted_by_email
      ) VALUES (
        'idl_claim_boundary', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'queued', ${legacyBindingKey},
        now() - interval '1 minute', 'delivery-pg@test.dev'
      )
    `;

    const concurrentClaims = await Promise.all([claimDue(1), claimDue(1)]);
    const claimed = concurrentClaims
      .flat()
      .filter((row) => row.delivery_uid === 'idl_claim_boundary');
    expect(claimed).toHaveLength(1);
    const firstLease = claimed[0]!;
    const [beforeProvider] = await sql`
      SELECT status, started_at FROM inbox_outbound_deliveries
      WHERE delivery_uid = 'idl_claim_boundary'
    `;
    expect(beforeProvider.status).toBe('sending');
    expect(beforeProvider.started_at).toBeNull();

    await sql`
      UPDATE inbox_outbound_deliveries
      SET lease_expires_at = now() - interval '1 minute'
      WHERE delivery_uid = 'idl_claim_boundary'
    `;
    expect(await recoverExpiredLeases()).toBe(0);
    expect(await finalizeSent(firstLease, 'stale-before-provider')).toBe(false);

    const [secondLease] = await claimDue(1);
    expect(secondLease?.delivery_uid).toBe('idl_claim_boundary');
    expect(secondLease?.lease_token).not.toBe(firstLease.lease_token);
    expect(await markProviderAttemptStarted(secondLease!)).toBe('started');
    await sql`
      UPDATE inbox_outbound_deliveries
      SET lease_expires_at = now() - interval '1 minute'
      WHERE delivery_uid = 'idl_claim_boundary'
    `;
    expect(await recoverExpiredLeases()).toBe(1);
    expect(await finalizeSent(secondLease!, 'stale-after-provider')).toBe(false);

    const [terminal] = await sql`
      SELECT status, provider_message_id, started_at
      FROM inbox_outbound_deliveries
      WHERE delivery_uid = 'idl_claim_boundary'
    `;
    expect(terminal.status).toBe('unknown');
    expect(terminal.provider_message_id).toBeNull();
    expect(terminal.started_at).not.toBeNull();
  }, 20_000);

  test('accepted Cloudflare recipient outcomes are finalized as sent', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'message-id-only provider result',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider, status,
        provider_binding_key, available_at, accepted_by_email
      ) VALUES (
        'idl_cf_provider_evidence', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'queued', ${legacyBindingKey},
        now() - interval '1 minute', 'delivery-pg@test.dev'
      )
    `;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            message_id: 'cf_msg_provider_evidence',
            delivered: [],
            permanent_bounces: [],
            queued: ['customer@test.dev'],
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    try {
      const firstRun = await runPendingInboxDeliveries(1);
      expect(firstRun.claimed).toBe(1);
      expect(firstRun.sent).toBe(1);

      const [terminal] = await sql`
        SELECT status, attempt_count, provider_message_id, provider_event_json, last_error_code
        FROM inbox_outbound_deliveries
        WHERE delivery_uid = 'idl_cf_provider_evidence'
      `;
      expect(terminal).toEqual({
        status: 'sent',
        attempt_count: 1,
        provider_message_id: 'cf_msg_provider_evidence',
        provider_event_json: {
          source: 'send_response',
          recipient_summary: {
            expected: 1,
            delivered: 0,
            queued: 1,
            permanentBounces: 0,
          },
        },
        last_error_code: null,
      });

      const secondRun = await runPendingInboxDeliveries(1);
      expect(secondRun.claimed).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 20_000);

  test('a queued v2 delivery waits for its exact active binding and never falls through', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'binding boundary',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    const [connection] = await sql`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        scopes_json, authorization_version, status, created_by_user_id
      ) VALUES (
        'epc_binding_pg', ${ORG}, 'cloudflare_email', 'api_token',
        'opaque-test-ciphertext', '[]'::jsonb, 1, 'active', NULL
      )
      ON CONFLICT (connection_uid) DO UPDATE SET
        org_id = excluded.org_id,
        provider = excluded.provider,
        encrypted_credentials = excluded.encrypted_credentials,
        authorization_version = excluded.authorization_version,
        status = excluded.status,
        updated_at = now()
      RETURNING id
    `;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, status
      ) VALUES (
        'esc_binding_pg', ${ORG}, ${siteId}, 'send', ${connection.id},
        'support@delivery-pg.dev', 'delivery-pg.dev', 'draft'
      )
      ON CONFLICT (site_id, direction) DO UPDATE SET
        connection_id = excluded.connection_id,
        address = excluded.address,
        domain = excluded.domain,
        status = excluded.status,
        updated_at = now()
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, available_at, accepted_by_email
      ) VALUES (
        'idl_v2_binding_boundary', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'v2:epc_binding_pg:1:esc_binding_pg:1', 'queued', now() - interval '1 minute',
        'delivery-pg@test.dev'
      )
    `;

    const originalFetch = globalThis.fetch;
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
    globalThis.fetch = (async () => {
      throw new Error('provider IO must not start after a binding mismatch');
    }) as unknown as typeof fetch;
    try {
      const run = await runPendingInboxDeliveries(1);
      expect(run.claimed).toBe(0);
      const [terminal] = await sql`
        SELECT status, last_error_code, started_at
        FROM inbox_outbound_deliveries
        WHERE delivery_uid = 'idl_v2_binding_boundary'
      `;
      expect(terminal).toEqual({
        status: 'queued',
        last_error_code: null,
        started_at: null,
      });
    } finally {
      globalThis.fetch = originalFetch;
      process.env.EMAIL_INTEGRATION_V2_ENABLED = '0';
    }
  }, 20_000);

  test('a queued v2 delivery fails when its accepted channel generation is retired', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    await sql`
      UPDATE email_site_channels
      SET binding_version = 2, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'retired channel',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`UPDATE inbox_threads SET status = 'waiting' WHERE id = ${threadId}`;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, available_at, accepted_by_email
      ) VALUES (
        'idl_v2_retired_channel', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'v2:epc_binding_pg:1:esc_binding_pg:1', 'queued',
        now() - interval '1 minute', 'delivery-pg@test.dev'
      )
    `;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('provider IO must not start for a retired channel');
    }) as unknown as typeof fetch;
    try {
      const run = await runPendingInboxDeliveries(1);
      expect(run.claimed).toBe(0);
      expect(run.failed).toBe(1);
      const [terminal] = await sql`
        SELECT status, last_error_code, started_at
        FROM inbox_outbound_deliveries
        WHERE delivery_uid = 'idl_v2_retired_channel'
      `;
      expect(terminal).toEqual({
        status: 'failed',
        last_error_code: 'provider_binding_retired',
        started_at: null,
      });
      const [thread] = await sql`SELECT status FROM inbox_threads WHERE id = ${threadId}`;
      expect(thread.status).toBe('open');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 20_000);

  test('a queued v2 delivery fails when its exact channel is explicitly disabled', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    await sql`
      UPDATE email_provider_connections
      SET authorization_version = 1, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    await sql`
      UPDATE email_site_channels
      SET binding_version = 2, status = 'disabled', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'disabled channel',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`UPDATE inbox_threads SET status = 'waiting' WHERE id = ${threadId}`;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, available_at, accepted_by_email
      ) VALUES (
        'idl_v2_disabled_channel', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'v2:epc_binding_pg:1:esc_binding_pg:2', 'queued',
        now() - interval '1 minute', 'delivery-pg@test.dev'
      )
    `;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('provider IO must not start for a disabled channel');
    }) as unknown as typeof fetch;
    try {
      const run = await runPendingInboxDeliveries(1);
      expect(run.claimed).toBe(0);
      expect(run.failed).toBe(1);
      const [terminal] = await sql`
        SELECT status, last_error_code, started_at
        FROM inbox_outbound_deliveries
        WHERE delivery_uid = 'idl_v2_disabled_channel'
      `;
      expect(terminal).toEqual({
        status: 'failed',
        last_error_code: 'provider_binding_retired',
        started_at: null,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 20_000);

  test('a queued v2 delivery fails when its accepted authorization generation is retired', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    await sql`
      UPDATE email_provider_connections
      SET authorization_version = 2, updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'retired authorization',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`
      UPDATE inbox_threads SET status = 'waiting' WHERE id = ${threadId}
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, available_at, accepted_by_email
      ) VALUES (
        'idl_v2_retired_generation', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'v2:epc_binding_pg:1:esc_binding_pg:2', 'queued', now() - interval '1 minute',
        'delivery-pg@test.dev'
      )
    `;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('provider IO must not start for a retired authorization');
    }) as unknown as typeof fetch;
    try {
      const run = await runPendingInboxDeliveries(1);
      expect(run.claimed).toBe(0);
      expect(run.failed).toBe(1);
      const [terminal] = await sql`
        SELECT status, last_error_code, started_at
        FROM inbox_outbound_deliveries
        WHERE delivery_uid = 'idl_v2_retired_generation'
      `;
      expect(terminal).toEqual({
        status: 'failed',
        last_error_code: 'provider_binding_retired',
        started_at: null,
      });
      const [thread] = await sql`SELECT status FROM inbox_threads WHERE id = ${threadId}`;
      expect(thread.status).toBe('open');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 20_000);

  test('a temporary channel pause after claim preserves the delivery and attempt budget', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    await sql`
      UPDATE email_provider_connections
      SET authorization_version = 1, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    await sql`
      UPDATE email_site_channels
      SET binding_version = 3, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'pause after claim',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, available_at, accepted_by_email
      ) VALUES (
        'idl_v2_paused_after_claim', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'v2:epc_binding_pg:1:esc_binding_pg:3', 'queued',
        now() - interval '1 minute', 'delivery-pg@test.dev'
      )
    `;

    process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
    const [claimed] = await claimDue(1);
    expect(claimed?.delivery_uid).toBe('idl_v2_paused_after_claim');
    await sql`
      UPDATE email_site_channels
      SET status = 'pending_provider', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;
    expect(await markProviderAttemptStarted(claimed!)).toBe('binding_paused');
    expect(
      await finalizeDeliveryFailure(
        claimed!,
        new EmailSendError(
          'cloudflare_email',
          'provider_binding_paused',
          'temporarily paused',
          'not_accepted',
          true,
        ),
      ),
    ).toBe('queued');

    const [paused] = await sql`
      SELECT status, attempt_count, started_at, last_error_code,
             available_at > now() AS delayed
      FROM inbox_outbound_deliveries
      WHERE delivery_uid = 'idl_v2_paused_after_claim'
    `;
    expect(paused).toEqual({
      status: 'queued',
      attempt_count: 0,
      started_at: null,
      last_error_code: 'provider_binding_paused',
      delayed: true,
    });
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '0';
  }, 20_000);

  test('a provider send fence blocks channel disable and provider disconnect', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status <> 'sent'
    `;
    await sql`
      UPDATE email_provider_connections
      SET authorization_version = 1, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    await sql`
      UPDATE email_site_channels
      SET binding_version = 3, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at, sent_by_email
      ) VALUES (
        ${threadId}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["customer@test.dev"]'::jsonb, '[]'::jsonb, 'send fence',
        'body', now(), 'delivery-pg@test.dev'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, available_at, accepted_by_email
      ) VALUES (
        'idl_v2_send_fence', ${ORG}, ${siteId}, ${threadId}, ${message.id},
        'cloudflare_email', 'v2:epc_binding_pg:1:esc_binding_pg:3', 'queued',
        now() - interval '1 minute', 'delivery-pg@test.dev'
      )
    `;

    process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
    const [claimed] = await claimDue(1);
    expect(claimed?.delivery_uid).toBe('idl_v2_send_fence');
    expect(await markProviderAttemptStarted(claimed!)).toBe('started');
    await expect(disableEmailChannel(ORG, siteId, 'send')).rejects.toMatchObject({
      code: 'email_delivery_in_progress',
      httpStatus: 409,
    });
    await expect(
      disconnectEmailConnection(ORG, 'epc_binding_pg', 'test@example.com'),
    ).rejects.toMatchObject({
      code: 'email_delivery_in_progress',
      httpStatus: 409,
    });
    const [state] = await sql`
      SELECT
        (SELECT status FROM email_provider_connections WHERE connection_uid = 'epc_binding_pg') AS connection_status,
        (SELECT status FROM email_site_channels WHERE channel_uid = 'esc_binding_pg') AS channel_status,
        (SELECT started_at IS NOT NULL FROM inbox_outbound_deliveries WHERE delivery_uid = 'idl_v2_send_fence') AS started
    `;
    expect(state).toEqual({
      connection_status: 'active',
      channel_status: 'active',
      started: true,
    });
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = now(), lease_token = NULL, lease_expires_at = NULL
      WHERE delivery_uid = 'idl_v2_send_fence'
    `;
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '0';
  }, 20_000);

  test('a stale disconnect cannot revoke a replacement authorization generation', async () => {
    await ensureV2BindingFixture();
    const { encryptEmailCredentials } = await import('@/lib/email-integrations/credentials');
    const oldCredentials = encryptEmailCredentials({
      accessToken: 'old-access-token',
      refreshToken: 'old-refresh-token',
      tokenType: 'Bearer',
      scope: ['email-routing-rule.write'],
    });
    const replacementCredentials = encryptEmailCredentials({
      accessToken: 'replacement-access-token',
      refreshToken: 'replacement-refresh-token',
      tokenType: 'Bearer',
      scope: ['email-routing-rule.write'],
    });
    await sql`
      UPDATE email_provider_connections
      SET status = 'active', auth_mode = 'oauth',
          encrypted_credentials = ${oldCredentials},
          credential_version = 10, authorization_version = 10,
          updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;

    const originalFetch = globalThis.fetch;
    const originalOauthEnv = {
      id: process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID,
      secret: process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET,
      scopes: process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES,
    };
    process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID = 'ci-client';
    process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET = 'ci-secret';
    process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES = 'email-routing-rule.write';
    let revokeCalls = 0;
    globalThis.fetch = (async () => {
      revokeCalls += 1;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      let pendingDisconnect!: ReturnType<typeof disconnectEmailConnection>;
      await sql.begin(async (tx) => {
        const [lockedConnection] = await tx`
          SELECT id FROM email_provider_connections
          WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
        `;
        const mutationLockKey = `email-connection-mutation:${ORG}:${lockedConnection.id}`;
        await tx`
          SELECT pg_advisory_xact_lock(hashtext(${mutationLockKey}))
        `;
        pendingDisconnect = disconnectEmailConnection(ORG, 'epc_binding_pg', 'test@example.com');
        let waiting = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const [locks] = await sql`
            SELECT count(*)::int AS count
            FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
          `;
          if (locks.count > 0) {
            waiting = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(waiting).toBe(true);
        await tx`
          UPDATE email_provider_connections
          SET encrypted_credentials = ${replacementCredentials},
              credential_version = 11, authorization_version = 11,
              status = 'active', updated_at = now()
          WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
        `;
      });

      await expect(pendingDisconnect).rejects.toMatchObject({
        code: 'connection_disconnect_superseded',
        httpStatus: 409,
      });
      expect(revokeCalls).toBe(0);
      const [state] = await sql`
        SELECT
          (SELECT status FROM email_provider_connections WHERE connection_uid = 'epc_binding_pg') AS connection_status,
          (SELECT credential_version FROM email_provider_connections WHERE connection_uid = 'epc_binding_pg') AS credential_version,
          (SELECT status FROM email_site_channels WHERE channel_uid = 'esc_binding_pg') AS channel_status
      `;
      expect(state).toEqual({
        connection_status: 'active',
        credential_version: 11,
        channel_status: 'active',
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalOauthEnv.id == null) delete process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID;
      else process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID = originalOauthEnv.id;
      if (originalOauthEnv.secret == null) delete process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET;
      else process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET = originalOauthEnv.secret;
      if (originalOauthEnv.scopes == null) delete process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES;
      else process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES = originalOauthEnv.scopes;
    }
  }, 20_000);

  test('a concurrent draft save cannot resurrect channels after disconnect', async () => {
    await ensureV2BindingFixture();
    const { encryptEmailCredentials } = await import('@/lib/email-integrations/credentials');
    const encryptedCredentials = encryptEmailCredentials({
      accessToken: 'test-cloudflare-token',
      tokenType: 'Bearer',
      scope: ['email-sending.write'],
      accountId: 'ci-account',
    });
    await sql`
      UPDATE email_provider_connections
      SET status = 'active', encrypted_credentials = ${encryptedCredentials},
          auth_mode = 'api_token',
          external_account_json = ${sql.json({
            label: 'CI account',
            accounts: [{ id: 'ci-account', name: 'CI account' }],
          })},
          updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND channel_uid = 'esc_binding_pg'
    `;

    const [saved, disconnected] = await Promise.allSettled([
      saveEmailChannelDraft({
        orgId: ORG,
        siteId,
        direction: 'send',
        auditActor: { userId: null, email: 'ci@delivery-pg.dev' },
        value: {
          connection_uid: 'epc_binding_pg',
          address: 'support@delivery-pg.dev',
          account_id: 'ci-account',
          zone_id: 'ci-zone',
        },
      }),
      disconnectEmailConnection(ORG, 'epc_binding_pg', 'test@example.com'),
    ]);
    expect(disconnected.status).toBe('fulfilled');
    if (saved.status === 'rejected') {
      expect(saved.reason).toMatchObject({ code: 'connection_not_active', httpStatus: 409 });
    }
    const [state] = await sql`
      SELECT
        (SELECT status FROM email_provider_connections WHERE connection_uid = 'epc_binding_pg') AS connection_status,
        (SELECT count(*)::int FROM email_site_channels
          WHERE org_id = ${ORG} AND connection_id = (
            SELECT id FROM email_provider_connections WHERE connection_uid = 'epc_binding_pg'
          ) AND status <> 'disabled') AS live_channels
    `;
    expect(state).toEqual({ connection_status: 'disconnected', live_channels: 0 });

    await sql`
      UPDATE email_provider_connections
      SET status = 'active', encrypted_credentials = ${encryptedCredentials},
          disconnected_at = NULL, updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
  }, 20_000);

  test('sendNewMessage enforces DB daily cap with no hourly cap, excludes replies, and caps recipients', async () => {
    const encryptedLegacyToken = encrypt(LEGACY_TOKEN);
    if (!encryptedLegacyToken) throw new Error('test encryption failed');
    const [capSite] = await sql`
      INSERT INTO sites (domain, name, org_id, cf_email_account_id, cf_email_token_encrypted)
      VALUES ('daily-cap-pg.dev', 'Daily Cap PG', ${ORG}, ${LEGACY_ACCOUNT}, ${encryptedLegacyToken})
      RETURNING id
    `;
    const capSiteId = capSite.id as number;
    const prevLimit = process.env.INBOX_NEW_THREAD_DAILY_LIMIT;
    const prevPacing = process.env.INBOX_NEW_THREAD_PACING_SEC;
    process.env.INBOX_NEW_THREAD_DAILY_LIMIT = '12';
    process.env.INBOX_NEW_THREAD_PACING_SEC = '20';
    try {
      // Recipient cap: 11 recipients rejected without writing any DB rows.
      await expect(
        sendNewMessage(capSiteId, {
          to: Array.from({ length: 6 }, (_, i) => `to${i}@example.com`),
          cc: Array.from({ length: 5 }, (_, i) => `cc${i}@example.com`),
          subject: 'Too many',
          body: 'Should fail recipient cap',
          operatorEmail: 'ci@delivery-pg.dev',
          deliveryOrgId: ORG,
        }),
      ).rejects.toThrow('too_many_recipients');
      const [afterTooMany] = await sql`
        SELECT count(*)::int AS n FROM inbox_threads WHERE site_id = ${capSiteId}
      `;
      expect(afterTooMany.n).toBe(0);

      // Exceed old 10/hour limit cleanly: all 12 new threads succeed.
      let firstThreadId = 0;
      for (let i = 0; i < 12; i++) {
        const res = await sendNewMessage(capSiteId, {
          to: [`lead${i}@example.com`],
          subject: `Outreach ${i}`,
          body: `Hello lead ${i}`,
          operatorEmail: 'ci@delivery-pg.dev',
          deliveryOrgId: ORG,
        });
        if (i === 0) firstThreadId = res.threadId;
      }

      // Outbound reply on an existing thread must NOT consume the new-thread daily cap.
      await sql`
        INSERT INTO inbox_messages (
          thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
          subject, body_text, received_at
        ) VALUES (
          ${firstThreadId}, ${capSiteId}, 'outbound', 'support@daily-cap-pg.dev',
          '["lead0@example.com"]'::jsonb, '[]'::jsonb, 'Re: Outreach 0', 'follow-up', now()
        )
      `;

      // 13th new thread hits the 24h DB cap with HTTP 429 rate_limit_exceeded.
      let rejected: unknown = null;
      try {
        await sendNewMessage(capSiteId, {
          to: ['lead12@example.com'],
          subject: 'Outreach 12',
          body: 'Over cap',
          operatorEmail: 'ci@delivery-pg.dev',
          deliveryOrgId: ORG,
        });
      } catch (err) {
        rejected = err;
      }
      expect(rejected).toMatchObject({
        code: 'rate_limit_exceeded',
        httpStatus: 429,
        detail: { limit: 12, window_hours: 24, sent_last_24h: 12 },
      });
    } finally {
      if (prevLimit === undefined) delete process.env.INBOX_NEW_THREAD_DAILY_LIMIT;
      else process.env.INBOX_NEW_THREAD_DAILY_LIMIT = prevLimit;
      if (prevPacing === undefined) delete process.env.INBOX_NEW_THREAD_PACING_SEC;
      else process.env.INBOX_NEW_THREAD_PACING_SEC = prevPacing;
      await sql`
        UPDATE inbox_outbound_deliveries
        SET status = 'sent', sent_at = coalesce(sent_at, now()),
            lease_token = NULL, lease_expires_at = NULL
        WHERE site_id = ${capSiteId} AND status IN ('queued', 'sending')
      `;
    }
  }, 20_000);

  test('sendNewMessage enforces daily cap atomically under concurrency, staggers available_at by 20s, and avoids false SLO breach', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status IN ('queued', 'sending')
    `;
    const encryptedLegacyToken = encrypt(LEGACY_TOKEN);
    if (!encryptedLegacyToken) throw new Error('test encryption failed');
    const [paceSite] = await sql`
      INSERT INTO sites (domain, name, org_id, cf_email_account_id, cf_email_token_encrypted)
      VALUES ('pacing-pg.dev', 'Pacing PG', ${ORG}, ${LEGACY_ACCOUNT}, ${encryptedLegacyToken})
      RETURNING id
    `;
    const paceSiteId = paceSite.id as number;
    const prevLimit = process.env.INBOX_NEW_THREAD_DAILY_LIMIT;
    const prevPacing = process.env.INBOX_NEW_THREAD_PACING_SEC;
    process.env.INBOX_NEW_THREAD_DAILY_LIMIT = '3';
    process.env.INBOX_NEW_THREAD_PACING_SEC = '20';
    try {
      const outcomes = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          sendNewMessage(paceSiteId, {
            to: [`race${i}@example.com`],
            subject: `Race ${i}`,
            body: `Concurrent ${i}`,
            operatorEmail: 'ci@delivery-pg.dev',
            deliveryOrgId: ORG,
          }),
        ),
      );
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(3);
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect(r.reason).toMatchObject({ code: 'rate_limit_exceeded', httpStatus: 429 });
      }

      const rows = await sql`
        SELECT available_at
        FROM inbox_outbound_deliveries
        WHERE site_id = ${paceSiteId}
        ORDER BY available_at ASC
      `;
      expect(rows).toHaveLength(3);
      const t0 = new Date(rows[0].available_at as Date).getTime();
      const t1 = new Date(rows[1].available_at as Date).getTime();
      const t2 = new Date(rows[2].available_at as Date).getTime();
      expect(t1 - t0).toBeGreaterThanOrEqual(20_000);
      expect(t2 - t1).toBeGreaterThanOrEqual(20_000);

      // Push the first row into the future too so all queued rows are intentionally paced.
      await sql`
        UPDATE inbox_outbound_deliveries
        SET available_at = available_at + interval '60 seconds'
        WHERE site_id = ${paceSiteId}
      `;
      const runResult = await runPendingInboxDeliveries(5);
      expect(runResult.claimed).toBe(0);
      expect(runResult.queuedBacklog).toBeGreaterThanOrEqual(3);
      expect(runResult.oldestQueuedAgeSeconds).toBeNull();
    } finally {
      if (prevLimit === undefined) delete process.env.INBOX_NEW_THREAD_DAILY_LIMIT;
      else process.env.INBOX_NEW_THREAD_DAILY_LIMIT = prevLimit;
      if (prevPacing === undefined) delete process.env.INBOX_NEW_THREAD_PACING_SEC;
      else process.env.INBOX_NEW_THREAD_PACING_SEC = prevPacing;
      await sql`
        UPDATE inbox_outbound_deliveries
        SET status = 'sent', sent_at = coalesce(sent_at, now()),
            lease_token = NULL, lease_expires_at = NULL
        WHERE site_id = ${paceSiteId} AND status IN ('queued', 'sending')
      `;
    }
  }, 20_000);

  test('claimDue still claims an unattempted Resend delivery whose accepted_at is older than 23 hours', async () => {
    const [thread] = await sql`
      INSERT INTO inbox_threads (
        site_id, subject, participant_emails_json, status, last_message_at, unread_for_ops
      ) VALUES (
        ${siteId}, 'Delayed resend', '["delayed@example.com","support@delivery-pg.dev"]'::jsonb,
        'waiting', now() - interval '24 hours', false
      ) RETURNING id
    `;
    const [message] = await sql`
      INSERT INTO inbox_messages (
        thread_id, site_id, direction, from_email, to_emails_json, cc_emails_json,
        subject, body_text, received_at
      ) VALUES (
        ${thread.id}, ${siteId}, 'outbound', 'support@delivery-pg.dev',
        '["delayed@example.com"]'::jsonb, '[]'::jsonb,
        'Delayed resend', 'paced past 23h', now() - interval '24 hours'
      ) RETURNING id
    `;
    const [delivery] = await sql`
      INSERT INTO inbox_outbound_deliveries (
        delivery_uid, org_id, site_id, thread_id, message_id, provider,
        provider_binding_key, status, attempt_count, last_error_code,
        accepted_by_email, accepted_at, available_at
      ) VALUES (
        'idl_delayed_resend_null_code', ${ORG}, ${siteId}, ${thread.id}, ${message.id}, 'resend',
        ${legacyBindingKey}, 'queued', 0, NULL,
        'ci@delivery-pg.dev', now() - interval '24 hours', now() - interval '1 second'
      ) RETURNING id
    `;
    try {
      const claimed = await claimDue(5);
      expect(claimed.map((r) => r.id)).toContain(delivery.id as number);
    } finally {
      await sql`
        UPDATE inbox_outbound_deliveries
        SET status = 'sent', sent_at = coalesce(sent_at, now()),
            lease_token = NULL, lease_expires_at = NULL
        WHERE id = ${delivery.id}
      `;
    }
  }, 20_000);

  test('an inbound route snapshot cannot write after channel retirement and a cross-org site move', async () => {
    await sql`
      UPDATE inbox_outbound_deliveries
      SET status = 'sent', sent_at = coalesce(sent_at, now()),
          lease_token = NULL, lease_expires_at = NULL
      WHERE status IN ('queued', 'sending')
    `;
    await sql`
      UPDATE email_provider_connections
      SET authorization_version = 1, status = 'active', updated_at = now()
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    await sql`
      UPDATE email_site_channels
      SET status = 'disabled', updated_at = now()
      WHERE org_id = ${ORG} AND site_id = ${siteId}
    `;
    const [connection] = await sql`
      SELECT id, connection_uid, authorization_version
      FROM email_provider_connections
      WHERE org_id = ${ORG} AND connection_uid = 'epc_binding_pg'
    `;
    const [channel] = await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, binding_version, status
      ) VALUES (
        'esc_inbound_fence_pg', ${ORG}, ${siteId}, 'receive', ${connection.id},
        'support@delivery-pg.dev', 'delivery-pg.dev', 1, 'active'
      )
      RETURNING id, channel_uid, site_id, address, binding_version
    `;
    const route = {
      siteId: channel.site_id as number,
      expectedAddress: channel.address as string,
      orgId: ORG,
      connectionId: connection.id as number,
      connectionUid: connection.connection_uid as string,
      authorizationVersion: connection.authorization_version as number,
      channelId: channel.id as number,
      channelUid: channel.channel_uid as string,
      bindingVersion: channel.binding_version as number,
      addressUid: 'ear_inbound_fence_pg',
    };

    await disableEmailChannel(ORG, siteId, 'receive');
    const { TenantDB } = await import('@/lib/db/tenant');
    await TenantDB.forOrg(ORG).moveSiteToOrg(siteId, OTHER_ORG);
    const { handleInboundWebhook } = await import('@/lib/inbox');
    const result = await handleInboundWebhook(
      {
        messageId: '<old-org-after-move@test.dev>',
        envelopeTo: 'support@delivery-pg.dev',
        from: { email: 'customer@test.dev', name: 'Customer' },
        to: ['support@delivery-pg.dev'],
        cc: [],
        subject: 'Must not cross tenant boundary',
        text: 'old provider request',
        html: null,
        attachments: [],
        receivedAt: new Date().toISOString(),
      },
      route,
    );
    expect(result).toEqual({ skipped: true, reason: 'inbound_channel_retired' });

    const [state] = await sql`
      SELECT
        (SELECT org_id FROM sites WHERE id = ${siteId}) AS site_org,
        (SELECT count(*)::int FROM inbox_messages WHERE external_id = '<old-org-after-move@test.dev>') AS leaked_messages
    `;
    expect(state).toEqual({ site_org: OTHER_ORG, leaked_messages: 0 });
  }, 20_000);
});
