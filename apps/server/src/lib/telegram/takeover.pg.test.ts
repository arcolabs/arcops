import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

    test('phase 1: unique index covers waiting, is_topic_message gates topicId, 4h reopen works, greetings drop cleanly, and unreplied takeover checks uniqueness', async () => {
      const chatId = -1008800099;
      const now = new Date('2026-12-09T12:00:00.000Z');

      // Verify migrated index covers ('open', 'waiting', 'snoozed') without mutating shared DB globally.
      const [idxRow] = await sql`
        SELECT indexdef FROM pg_indexes WHERE indexname = 'inbox_threads_tg_active_user_uq'
      `;
      expect(idxRow?.indexdef).toContain("'waiting'");

      // Exercise actual migration 0127 SQL against pre-existing waiting + open duplicates
      // inside a rolled-back transaction so shared DB state and indexes stay untouched.
      const migration0127 = readFileSync(
        join(import.meta.dir, '../../db/migrations/0127_tg_ticketing_reopen_and_index.sql'),
        'utf8',
      );
      const statements = migration0127
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean);
      class ExpectedRollback extends Error {}
      let rolledBack = false;
      try {
        await sql.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '5s'`;
          await tx`SET LOCAL statement_timeout = '10s'`;
          await tx`DROP INDEX IF EXISTS "inbox_threads_tg_active_user_uq"`;
          const [olderWaiting] = await tx`
            INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, last_message_at, unread_for_ops, snoozed_until)
            VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70099, 'waiting', ${new Date(now.getTime() - 60_000).toISOString()}::timestamptz, true, ${now.toISOString()}::timestamptz)
            RETURNING id
          `;
          const [newerOpen] = await tx`
            INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, last_message_at, unread_for_ops)
            VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70099, 'open', ${now.toISOString()}::timestamptz, true)
            RETURNING id
          `;
          for (const stmt of statements) {
            await tx.unsafe(stmt);
          }
          const [olderAfter] =
            await tx`SELECT status, snoozed_until FROM inbox_threads WHERE id = ${olderWaiting!.id}`;
          const [newerAfter] =
            await tx`SELECT status FROM inbox_threads WHERE id = ${newerOpen!.id}`;
          expect(olderAfter?.status).toBe('closed');
          expect(olderAfter?.snoozed_until).toBeNull();
          expect(newerAfter?.status).toBe('open');
          throw new ExpectedRollback('rollback migration 0127 fixture');
        });
      } catch (err) {
        if (err instanceof ExpectedRollback) rolledBack = true;
        else throw err;
      }
      expect(rolledBack).toBe(true);

      // 1. Unique index rejects duplicate waiting + open row for same user/chat/topic
      await sql`
        INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, last_message_at, unread_for_ops)
        VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70001, 'waiting', ${now.toISOString()}::timestamptz, true)
      `;
      let dupFailed = false;
      try {
        await sql`
          INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, last_message_at, unread_for_ops)
          VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70001, 'open', ${now.toISOString()}::timestamptz, true)
        `;
      } catch (err: any) {
        dupFailed = err?.code === '23505' || err?.cause?.code === '23505';
      }
      expect(dupFailed).toBe(true);

      // Allow test chatId before ingesting non-topic and reopen updates
      await sql`
        UPDATE telegram_bots SET allowed_chat_ids_json = ${JSON.stringify([groupChatId, chatId])}::jsonb
        WHERE id = ${botId}
      `;

      // 2. Non-forum reply with message_thread_id (without is_topic_message) keeps topicId=null
      await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 2001,
            message: {
              message_id: 301,
              message_thread_id: 299,
              chat: { id: chatId, type: 'supergroup', title: 'Support Group' },
              from: { id: 70002, is_bot: false, username: 'nontopic_user' },
              text: 'Need help with billing',
            },
          },
        ],
        { db: pgDb as any, now },
      );
      const [bufNonTopic] = await sql`
        SELECT topic_id FROM telegram_inbound_buffers WHERE bot_id = ${botId} AND tg_user_id = 70002
      `;
      expect(bufNonTopic?.topic_id).toBeNull();

      // 3. 4h reopen grace window: reopens 2h-old closed non-spam thread, skips 5h-old & spam
      const [closedRecent] = await sql`
        INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, last_message_at, unread_for_ops)
        VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70003, 'closed', ${new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString()}::timestamptz, false)
        RETURNING id
      `;
      const [closedOld] = await sql`
        INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, last_message_at, unread_for_ops)
        VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70004, 'closed', ${new Date(now.getTime() - 5 * 60 * 60 * 1000).toISOString()}::timestamptz, false)
        RETURNING id
      `;
      const [closedSpam] = await sql`
        INSERT INTO inbox_threads (site_id, channel, visibility, tg_bot_id, tg_chat_id, tg_topic_id, tg_user_id, status, classification, last_message_at, unread_for_ops)
        VALUES (${siteId}, 'telegram', 'public_group', ${botId}, ${chatId}, NULL, 70005, 'closed', 'spam', ${new Date(now.getTime() - 1 * 60 * 60 * 1000).toISOString()}::timestamptz, false)
        RETURNING id
      `;
      await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 2002,
            message: {
              message_id: 302,
              chat: { id: chatId, type: 'supergroup' },
              from: { id: 70003, is_bot: false, username: 'reopen_user' },
              text: 'Follow up question within 4h',
            },
          },
          {
            update_id: 2003,
            message: {
              message_id: 303,
              chat: { id: chatId, type: 'supergroup' },
              from: { id: 70004, is_bot: false, username: 'old_user' },
              text: 'New issue after 5h',
            },
          },
          {
            update_id: 2004,
            message: {
              message_id: 304,
              chat: { id: chatId, type: 'supergroup' },
              from: { id: 70005, is_bot: false, username: 'spam_user' },
              text: 'Fresh legit question',
            },
          },
          {
            update_id: 2005,
            message: {
              message_id: 305,
              chat: { id: chatId, type: 'supergroup' },
              from: { id: 70006, is_bot: false, username: 'greeter' },
              text: 'hi 👋',
            },
          },
        ],
        { db: pgDb as any, now },
      );

      // Flush substantive buffers at now + 70s (greeter still held until +180s)
      await flushDueTelegramBuffers({
        db: pgDb as any,
        now: new Date(now.getTime() + 70_000),
        emitSideEffects: false,
      });
      const [recentAfter] =
        await sql`SELECT status, unread_for_ops FROM inbox_threads WHERE id = ${closedRecent!.id}`;
      expect(recentAfter?.status).toBe('open');
      expect(recentAfter?.unread_for_ops).toBe(true);

      const [oldAfter] = await sql`SELECT status FROM inbox_threads WHERE id = ${closedOld!.id}`;
      expect(oldAfter?.status).toBe('closed');
      const [spamAfter] = await sql`SELECT status FROM inbox_threads WHERE id = ${closedSpam!.id}`;
      expect(spamAfter?.status).toBe('closed');

      // 4. Flush greeting-only buffer at now + 185s -> state='done', flushed_thread_id=null, no thread created
      await flushDueTelegramBuffers({
        db: pgDb as any,
        now: new Date(now.getTime() + 185_000),
        emitSideEffects: false,
      });
      const [greetBuf] = await sql`
        SELECT state, flushed_thread_id FROM telegram_inbound_buffers WHERE bot_id = ${botId} AND tg_user_id = 70006
      `;
      expect(greetBuf?.state).toBe('done');
      expect(greetBuf?.flushed_thread_id).toBeNull();
      const greetThreads = await sql`
        SELECT id FROM inbox_threads WHERE site_id = ${siteId} AND tg_user_id = 70006
      `;
      expect(greetThreads).toHaveLength(0);

      // 5. Unreplied admin_takeover in ambiguous chat (multiple active threads in last 5m) does NOT hijack any thread
      const tAdmin = new Date(now.getTime() + 75_000);
      const recentActive = await sql`
        SELECT id FROM inbox_threads
        WHERE site_id = ${siteId}
          AND tg_chat_id = ${chatId}
          AND status IN ('open', 'waiting', 'snoozed')
          AND last_message_at >= ${new Date(tAdmin.getTime() - 5 * 60 * 1000).toISOString()}::timestamptz
          AND last_message_at <= ${new Date(tAdmin.getTime() + 999).toISOString()}::timestamptz
      `;
      expect(recentActive.length).toBeGreaterThanOrEqual(2);
      await ingestTelegramUpdates(
        botId,
        [
          {
            update_id: 2006,
            message: {
              message_id: 306,
              chat: { id: chatId, type: 'supergroup' },
              from: { id: adminUserId, is_bot: false, username: 'kai_admin' },
              date: Math.floor(tAdmin.getTime() / 1000),
              text: 'Unreplied ambiguous admin note',
            },
          },
        ],
        { db: pgDb as any, now: tAdmin },
      );
      const hijacked = await sql`
        SELECT id FROM inbox_threads WHERE site_id = ${siteId} AND tg_chat_id = ${chatId} AND human_takeover_until IS NOT NULL
      `;
      expect(hijacked).toHaveLength(0);
    });
  },
);
