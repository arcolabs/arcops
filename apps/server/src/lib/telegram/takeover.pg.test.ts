import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '@/db/schema';
import { encryptSlot } from '@/lib/crypto';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg(
  'Telegram admin takeover, outbound ledger & pending draft/job cancellation (PG17)',
  () => {
    const marker = randomUUID().replaceAll('-', '').slice(0, 12);
    const orgId = `tg_takeover_org_${marker}`;
    const groupChatId = -1008800001;
    const adminUserId = 7412889273;

    let sql: ReturnType<typeof postgres>;
    let pgDb: ReturnType<typeof drizzle<typeof schema>>;
    let siteId: number;
    let botId: number;
    let flushDueTelegramBuffers: typeof import('@/lib/telegram/flush').flushDueTelegramBuffers;
    let ingestTelegramUpdates: typeof import('@/lib/telegram/ingest').ingestTelegramUpdates;

    beforeAll(async () => {
      process.env.DATABASE_URL = PG_URL!;
      process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
      sql = postgres(PG_URL!, { max: 2, prepare: false });
      pgDb = drizzle(sql, { schema });

      ({ flushDueTelegramBuffers } = await import('@/lib/telegram/flush'));
      ({ ingestTelegramUpdates } = await import('@/lib/telegram/ingest'));

      await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'TG Takeover Org', ${orgId}, now())
    `;
      const baUserId = `tg_takeover_owner_${marker}`;
      await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${baUserId}, 'TG Owner', ${`tg-owner-${marker}@test.dev`}, true, now(), now())
    `;
      await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES (${`mem_${marker}`}, ${orgId}, ${baUserId}, 'owner', now())
    `;
      const [site] = await sql`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`tg-${marker}.example.com`}, 'TG Takeover Site')
      RETURNING id
    `;
      siteId = site!.id;

      const enc = encryptSlot('123456:PG_TEST_BOT_TOKEN');
      const [bot] = await sql`
      INSERT INTO telegram_bots (
        org_id, site_id, bot_uid, bot_username, encrypted_bot_token, ciphertext_key_id,
        webhook_secret, ingest_mode, allowed_chat_ids_json, admin_tg_user_ids_json,
        debounce_secs, max_hold_secs, can_read_all_group_messages, status
      )
      VALUES (
        ${orgId}, ${siteId}, ${`99${marker}`}, ${`bot_${marker}`}, ${enc.ciphertext}, ${enc.ciphertextKeyId},
        ${`sec-${marker}`}, 'webhook', ${JSON.stringify([groupChatId])}::jsonb, ${JSON.stringify([adminUserId])}::jsonb,
        15, 60, true, 'active'
      )
      RETURNING id
    `;
      botId = bot!.id;
    });

    afterAll(async () => {
      if (sql) {
        await sql.end({ timeout: 5 });
      }
    });

    test('anonymous admin and personal admin takeovers write outbound ledger, cancel drafts/jobs, and keep external channels inbound', async () => {
      const t0 = new Date('2026-12-08T15:00:00.000Z');
      const tFlush = new Date('2026-12-08T15:02:00.000Z');
      const tAdmin = new Date('2026-12-08T15:03:00.000Z');

      // 1. Customer Alice posts two messages (second becomes externalId, first stays in tg_message_ids)
      await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 1001,
            message: {
              message_id: 201,
              chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
              from: { id: 50001, is_bot: false, username: 'alice_cust' },
              text: 'First part of my issue',
            },
          },
          {
            update_id: 1002,
            message: {
              message_id: 202,
              chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
              from: { id: 50001, is_bot: false, username: 'alice_cust' },
              text: 'Second part of my issue',
            },
          },
        ],
        { db: pgDb as any, now: t0 },
      );

      const flushed = await flushDueTelegramBuffers({
        db: pgDb as any,
        now: tFlush,
        emitSideEffects: false,
      });
      expect(flushed.threadsCreated).toBe(1);

      const [aliceThread] = await sql`
      SELECT id, unread_for_ops FROM inbox_threads
      WHERE site_id = ${siteId} AND tg_user_id = 50001
    `;
      expect(aliceThread).toBeDefined();
      const aliceThreadId = aliceThread!.id;

      // Seed pending draft and active agent job
      const [pendingDraft] = await sql`
      INSERT INTO inbox_drafts (site_id, thread_id, body_text, approval_status, source)
      VALUES (${siteId}, ${aliceThreadId}, 'Auto draft', 'pending_approval', 'agent_daemon')
      RETURNING id
    `;
      const [activeJob] = await sql`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, thread_id, status, lease_token)
      VALUES (${`job-${marker}`}, ${orgId}, ${siteId}, 'draft_reply', ${aliceThreadId}, 'running', 'lease-1')
      RETURNING id
    `;

      // 2. Anonymous group admin replies to Alice's FIRST message id (201, via channel_meta_json.tg_message_ids)
      const anonRes = await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 1003,
            message: {
              message_id: 203,
              chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
              from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
              sender_chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
              date: Math.floor(tAdmin.getTime() / 1000),
              text: 'Fixed on our side, please retry',
              reply_to_message: {
                message_id: 201,
                chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
                from: { id: 50001, is_bot: false, username: 'alice_cust' },
                text: 'First part of my issue',
              },
            },
          },
        ],
        { db: pgDb as any, now: tAdmin, adminTakeoverMs: 30 * 60 * 1000 },
      );
      expect(anonRes.adminTakeovers).toBe(1);
      expect(anonRes.buffered).toBe(0);

      const [updatedThread] = await sql`
      SELECT unread_for_ops, human_takeover_until, last_message_at
      FROM inbox_threads WHERE id = ${aliceThreadId}
    `;
      expect(updatedThread?.unread_for_ops).toBe(false);
      expect(updatedThread?.human_takeover_until).not.toBeNull();
      expect(new Date(updatedThread!.last_message_at).getTime()).toBe(tAdmin.getTime());

      const outboundRows = await sql`
      SELECT direction, sent_by_email, from_name, body_text, channel_meta_json
      FROM inbox_messages WHERE thread_id = ${aliceThreadId} AND direction = 'outbound'
    `;
      expect(outboundRows).toHaveLength(1);
      expect(outboundRows[0]?.sent_by_email).toBe('tg_admin:group');
      expect(outboundRows[0]?.from_name).toBe('Support Group');
      expect(outboundRows[0]?.body_text).toBe('Fixed on our side, please retry');
      expect(outboundRows[0]?.channel_meta_json?.anonymous_admin).toBe(true);

      const [draftAfter] =
        await sql`SELECT approval_status FROM inbox_drafts WHERE id = ${pendingDraft!.id}`;
      expect(draftAfter?.approval_status).toBe('rejected');

      const [jobAfter] =
        await sql`SELECT status, lease_token FROM agent_jobs WHERE id = ${activeJob!.id}`;
      expect(jobAfter?.status).toBe('canceled');
      expect(jobAfter?.lease_token).toBeNull();

      // 3. Personal configured admin replies to Alice too
      const tPersonal = new Date('2026-12-08T15:04:00.000Z');
      await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 1004,
            message: {
              message_id: 204,
              chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
              from: { id: adminUserId, is_bot: false, username: 'kai_admin' },
              date: Math.floor(tPersonal.getTime() / 1000),
              text: 'Also refunded the extra charge',
              reply_to_message: {
                message_id: 202,
                chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
                from: { id: 50001, is_bot: false, username: 'alice_cust' },
                text: 'Second part of my issue',
              },
            },
          },
        ],
        { db: pgDb as any, now: tPersonal },
      );

      const outboundAfterPersonal = await sql`
      SELECT sent_by_email, body_text, channel_meta_json
      FROM inbox_messages WHERE thread_id = ${aliceThreadId} AND direction = 'outbound'
      ORDER BY id ASC
    `;
      expect(outboundAfterPersonal).toHaveLength(2);
      expect(outboundAfterPersonal[1]?.sent_by_email).toBe(`tg_admin:${adminUserId}`);
      expect(outboundAfterPersonal[1]?.channel_meta_json?.anonymous_admin).toBe(false);

      // 4. External channel sender_chat (different chat id) remains standalone customer thread
      const extRes = await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 1005,
            message: {
              message_id: 205,
              chat: { id: groupChatId, type: 'supergroup', title: 'Support Group' },
              from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
              sender_chat: { id: -1007778889, type: 'channel', title: 'Partner Channel' },
              text: 'External channel question',
            },
          },
        ],
        { db: pgDb as any, now: tPersonal },
      );
      expect(extRes.buffered).toBe(1);
      expect(extRes.adminTakeovers).toBe(0);

      await flushDueTelegramBuffers({
        db: pgDb as any,
        now: new Date('2026-12-08T15:06:00.000Z'),
        emitSideEffects: false,
      });
      const extThreads = await pgDb
        .select()
        .from(schema.inboxThreads)
        .where(eq(schema.inboxThreads.siteId, siteId));
      expect(extThreads.some((t) => t.tgUserId === null)).toBe(true);
    });
  },
);
