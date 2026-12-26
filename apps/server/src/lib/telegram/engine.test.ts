import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  inboxMessages,
  inboxThreads,
  sites,
  telegramBots,
  telegramInboundBuffers,
  telegramUpdatesSeen,
} from '@/db/schema';
import { encryptSlot } from '@/lib/crypto';
import { decideInboxDeliveryFailure } from '@/lib/inbox-delivery-policy';
import type { SystemDbHandle } from '@/lib/telegram/ingest';
import type { TgUpdate } from '@/lib/telegram/ingest-rules';

mock.module('@/db/client', () => ({ db: {} }));
const { deliverQueuedTelegramMessage, enforceTelegramAutoReplyCap } =
  await import('@/lib/telegram/delivery');
const { flushDueTelegramBuffers } = await import('@/lib/telegram/flush');
const { ingestTelegramUpdates, pollActiveTelegramBots } = await import('@/lib/telegram/ingest');

interface Store {
  sites: Array<Record<string, any>>;
  bots: Array<Record<string, any>>;
  seen: Array<{ botId: number; updateId: number; seenAt: Date }>;
  buffers: Array<Record<string, any>>;
  threads: Array<Record<string, any>>;
  messages: Array<Record<string, any>>;
  drafts: Array<Record<string, any>>;
  agentJobs: Array<Record<string, any>>;
  nextId: number;
}

function createInitialStore(): Store {
  const now = new Date('2026-12-08T10:00:00.000Z');
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const enc = encryptSlot('123456:TEST_BOT_TOKEN');
  return {
    nextId: 100,
    sites: [{ id: 1, orgId: 'org-1', domain: 'example.com' }],
    bots: [
      {
        id: 10,
        orgId: 'org-1',
        siteId: 1,
        botUid: '999001',
        botUsername: 'example_support_bot',
        encryptedBotToken: enc.ciphertext,
        ciphertextKeyId: enc.ciphertextKeyId,
        webhookSecret: 'sec-1',
        ingestMode: 'webhook',
        allowedChatIdsJson: [-100123456],
        adminTgUserIdsJson: [777000],
        forbiddenTermsJson: ['internal_codename'],
        debounceSecs: 45,
        maxHoldSecs: 120,
        canReadAllGroupMessages: true,
        lastUpdateId: 0,
        status: 'active',
        lastError: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    seen: [],
    buffers: [],
    threads: [],
    messages: [],
    drafts: [],
    agentJobs: [],
  };
}

function tableNameOf(table: unknown): string {
  return getTableName(table as Table);
}

/**
 * Minimal in-memory Postgres-compatible Drizzle shim for Telegram ingest/flush/delivery tests.
 * Evaluates specific queries issued by ingest.ts, flush.ts, and delivery.ts cleanly without
 * polluting global module mocks.
 */
const dialect = new PgDialect();

function createInMemorySystemDb(store: Store): SystemDbHandle {
  function snakeToCamel(s: string): string {
    return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
  }

  function matchesWhere(row: Record<string, any>, whereExpr: any): boolean {
    if (!whereExpr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
    // Split top-level AND clauses
    const parts = rawSql.split(/\s+and\s+/i);
    for (const part of parts) {
      const clean = part.replace(/^\(+|\)+$/g, '').trim();
      let m = clean.match(/"([^"]+)"\."([^"]+)"\s+is\s+null$/i);
      if (m) {
        const val = row[snakeToCamel(m[2])];
        if (val !== null && val !== undefined) return false;
        continue;
      }
      m = clean.match(/"([^"]+)"\."([^"]+)"\s*=\s*\$(\d+)$/);
      if (m) {
        const target = params[Number(m[3]) - 1];
        const val = row[snakeToCamel(m[2])];
        if (val !== target) return false;
        continue;
      }
      m = clean.match(/"([^"]+)"\."([^"]+)"\s*<\s*\$(\d+)$/);
      if (m) {
        const target = params[Number(m[3]) - 1];
        const val = row[snakeToCamel(m[2])];
        if (!(Number(val) < Number(target))) return false;
        continue;
      }
      m = clean.match(/"([^"]+)"\."([^"]+)"\s+in\s*\(([^)]+)\)$/i);
      if (m) {
        const idxMatches = [...m[3].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
        const val = row[snakeToCamel(m[2])];
        if (!idxMatches.includes(val)) return false;
        continue;
      }
    }
    return true;
  }

  function rowsForTable(name: string): Array<Record<string, any>> {
    switch (name) {
      case 'sites':
        return store.sites;
      case 'telegram_bots':
        return store.bots;
      case 'telegram_updates_seen':
        return store.seen;
      case 'telegram_inbound_buffers':
        return store.buffers;
      case 'inbox_threads':
        return store.threads;
      case 'inbox_messages':
        return store.messages;
      case 'inbox_drafts':
        return store.drafts;
      case 'agent_jobs':
        return store.agentJobs;
      default:
        return [];
    }
  }

  const handle: any = {
    async transaction(fn: (tx: any) => Promise<any>) {
      return fn(handle);
    },
    async execute(sqlObj: any) {
      const { sql: rawSql, params } = dialect.sqlToQuery(sqlObj);
      const text = rawSql.toLowerCase();
      if (text.includes('pg_advisory_xact_lock')) {
        return [];
      }
      if (text.includes('from telegram_inbound_buffers')) {
        const nowStr = String(params[0]);
        const limitNum = Number(params[2] ?? 25);
        const nowMs = new Date(nowStr).getTime();
        const due = store.buffers
          .filter(
            (b) =>
              b.state === 'buffering' &&
              (b.debounceUntil.getTime() <= nowMs || b.maxHoldUntil.getTime() <= nowMs),
          )
          .slice(0, limitNum)
          .map((b) => ({
            id: b.id,
            bot_id: b.botId,
            site_id: b.siteId,
            chat_id: b.chatId,
            topic_id: b.topicId,
            tg_user_id: b.tgUserId,
            tg_username: b.tgUsername,
            visibility: b.visibility,
            individual_sender: b.individualSender,
            reply_to_message_id: b.replyToMessageId,
            quoted_context_json: b.quotedContextJson,
            message_ids_json: b.messageIdsJson,
            combined_text: b.combinedText,
            attachments_json: b.attachmentsJson,
          }));
        return due;
      }
      if (text.includes('unread_for_ops = true')) {
        const siteId = Number(params[0]);
        return [
          {
            unread: store.threads.filter(
              (t) => t.siteId === siteId && t.unreadForOps && t.status !== 'closed',
            ).length,
          },
        ];
      }
      if (text.includes("channel_meta_json->>'auto_reply'")) {
        const siteId = Number(params[0]);
        const chatId = Number(params[1]);
        const topicOrZero = Number(params[2]);
        const windowStart = new Date(String(params[3])).getTime();
        const count = store.messages.filter((m) => {
          if (m.siteId !== siteId || m.direction !== 'outbound') return false;
          if (m.receivedAt.getTime() < windowStart) return false;
          if (m.channelMetaJson?.auto_reply !== true) return false;
          const th = store.threads.find((t) => t.id === m.threadId);
          return th && th.tgChatId === chatId && (th.tgTopicId ?? 0) === topicOrZero;
        }).length;
        return [{ cnt: count }];
      }
      return [];
    },
    select(projection?: Record<string, any>) {
      let mainTable = '';
      let joinedTables: string[] = [];
      let whereExpr: any = null;
      let limitCount = Infinity;
      let orderedDesc = false;

      const chain: any = {
        from(t: Table) {
          mainTable = tableNameOf(t);
          return chain;
        },
        innerJoin(t: Table) {
          joinedTables.push(tableNameOf(t));
          return chain;
        },
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        orderBy() {
          orderedDesc = true;
          return chain;
        },
        limit(n: number) {
          limitCount = n;
          return chain;
        },
        then(resolve: (rows: any[]) => unknown) {
          if (mainTable === 'inbox_messages' && joinedTables.includes('inbox_threads')) {
            const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
            const joined = store.messages
              .map((m) => ({
                message: m,
                thread: store.threads.find((t) => t.id === m.threadId),
                site: store.sites.find((s) => s.id === m.siteId),
              }))
              .filter((r) => Boolean(r.thread))
              .filter((r) => {
                // Support both applyAdminTakeover join and deliverQueuedTelegramMessage join
                const clauses = rawSql.split(/\s+and\s+/i);
                for (const c of clauses) {
                  if (c.includes('channel_meta_json')) {
                    const msgIdMatch = params.find((p) => typeof p === 'string' && /^\d+$/.test(p));
                    const targetId = msgIdMatch ? Number(msgIdMatch) : null;
                    if (targetId !== null) {
                      const meta = r.message.channelMetaJson ?? {};
                      const ids = Array.isArray(meta.tg_message_ids) ? meta.tg_message_ids : [];
                      if (meta.tg_message_id !== targetId && !ids.includes(targetId)) {
                        return false;
                      }
                    }
                    continue;
                  }
                  const m = c.trim().match(/"([^"]+)"\."([^"]+)"\s*=\s*\$(\d+)$/);
                  if (!m) continue;
                  const target = params[Number(m[3]) - 1];
                  const tbl = m[1];
                  const prop = snakeToCamel(m[2]);
                  if (tbl === 'inbox_messages' && r.message[prop] !== target) return false;
                  if (tbl === 'inbox_threads' && r.thread?.[prop] !== target) return false;
                }
                return true;
              });
            const projected = joined.slice(0, limitCount).map((r) => {
              if (!projection) return r.message;
              if (projection.message && projection.thread) {
                return {
                  message: r.message,
                  thread: r.thread,
                  domain: r.site?.domain ?? 'example.com',
                };
              }
              const out: Record<string, any> = {};
              for (const k of Object.keys(projection)) {
                out[k] = k === 'tgUserId' ? (r.thread?.tgUserId ?? null) : r.message[k];
              }
              return out;
            });
            return Promise.resolve(projected).then(resolve);
          }
          let filtered = rowsForTable(mainTable).filter((r) => matchesWhere(r, whereExpr));
          if (orderedDesc) {
            filtered = [...filtered].sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
          }
          const limited = filtered.slice(0, limitCount);
          const projected = projection
            ? limited.map((r) => {
                const out: Record<string, any> = {};
                for (const k of Object.keys(projection)) {
                  out[k] = r[k];
                }
                return out;
              })
            : limited;
          return Promise.resolve(projected).then(resolve);
        },
      };
      return chain;
    },
    insert(t: Table) {
      const name = tableNameOf(t);
      let vals: any = null;
      let conflictNothing = false;
      const chain: any = {
        values(v: any) {
          vals = v;
          return chain;
        },
        onConflictDoNothing() {
          conflictNothing = true;
          return chain;
        },
        returning() {
          return execInsert(true);
        },
        then(resolve: (res: any) => unknown) {
          return execInsert(false).then(resolve);
        },
      };

      function execInsert(wantReturning: boolean) {
        if (name === 'telegram_updates_seen') {
          const exists = store.seen.some(
            (s) => s.botId === vals.botId && s.updateId === vals.updateId,
          );
          if (exists && conflictNothing) {
            return Promise.resolve([]);
          }
          store.seen.push({ botId: vals.botId, updateId: vals.updateId, seenAt: vals.seenAt });
          return Promise.resolve(wantReturning ? [vals] : undefined);
        }
        if (name === 'inbox_messages' && conflictNothing && vals.externalId) {
          const exists = store.messages.some(
            (m) => m.siteId === vals.siteId && m.externalId === vals.externalId,
          );
          if (exists) return Promise.resolve([]);
        }
        const row = { id: ++store.nextId, ...vals };
        rowsForTable(name).push(row);
        return Promise.resolve(wantReturning ? [row] : undefined);
      }

      return chain;
    },
    update(t: Table) {
      const name = tableNameOf(t);
      let setVals: Record<string, any> = {};
      let whereExpr: any = null;
      const chain: any = {
        set(v: Record<string, any>) {
          setVals = v;
          return chain;
        },
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        returning() {
          return execUpdate(true);
        },
        then(resolve: (res: any) => unknown) {
          return execUpdate(false).then(resolve);
        },
      };

      function execUpdate(wantReturning: boolean) {
        const updated: any[] = [];
        for (const r of rowsForTable(name)) {
          if (matchesWhere(r, whereExpr)) {
            for (const [k, v] of Object.entries(setVals)) {
              if (v && typeof v === 'object' && 'queryChunks' in v) {
                const q = dialect.sqlToQuery(v as any);
                if (q.sql.toLowerCase().includes('greatest') && q.params.length > 0) {
                  const candidate = new Date(String(q.params[0]));
                  const existingMs = r[k] instanceof Date ? r[k].getTime() : 0;
                  r[k] = candidate.getTime() > existingMs ? candidate : r[k];
                }
              } else {
                r[k] = v;
              }
            }
            updated.push(r);
          }
        }
        return Promise.resolve(wantReturning ? updated : undefined);
      }

      return chain;
    },
  };

  void sites;
  void telegramBots;
  void telegramUpdatesSeen;
  void telegramInboundBuffers;
  void inboxThreads;
  void inboxMessages;
  return handle as SystemDbHandle;
}

describe('Telegram ingest, debounce flush & delivery engine', () => {
  test('two users in same public group produce two threads while rapid messages from one user merge cleanly', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    const t1 = new Date('2026-12-08T10:00:15.000Z');
    const t2 = new Date('2026-12-08T10:00:25.000Z');

    const aliceUpdate1: TgUpdate = {
      update_id: 1001,
      message: {
        message_id: 11,
        chat: { id: -100123456, type: 'supergroup', title: 'Support' },
        from: { id: 5001, username: 'alice' },
        text: 'Hi, my export fails on step 2',
      },
    };
    const aliceUpdate2: TgUpdate = {
      update_id: 1002,
      message: {
        message_id: 12,
        chat: { id: -100123456, type: 'supergroup', title: 'Support' },
        from: { id: 5001, username: 'alice' },
        text: 'It shows error 504 after 10 seconds',
      },
    };
    const bobUpdate: TgUpdate = {
      update_id: 1003,
      message: {
        message_id: 13,
        chat: { id: -100123456, type: 'supergroup', title: 'Support' },
        from: { id: 5002, username: 'bob' },
        text: 'Different user asking how to upgrade plan',
      },
    };

    const r1 = await ingestTelegramUpdates(10, [aliceUpdate1], { db, now: t0 });
    const r2 = await ingestTelegramUpdates(10, [aliceUpdate2, bobUpdate], { db, now: t1 });
    // Duplicate update_id is deduplicated cleanly
    const rDup = await ingestTelegramUpdates(10, [aliceUpdate1], { db, now: t2 });

    expect(r1.buffered).toBe(1);
    expect(r2.buffered).toBe(2);
    expect(rDup.deduped).toBe(1);
    expect(store.buffers).toHaveLength(2);

    const aliceBuf = store.buffers.find((b) => b.tgUserId === 5001)!;
    expect(aliceBuf.combinedText).toBe(
      'Hi, my export fails on step 2\nIt shows error 504 after 10 seconds',
    );
    expect(aliceBuf.messageIdsJson).toEqual([11, 12]);
    // Debounce was pushed to t1 + 45s (still within maxHold t0 + 120s)
    expect(aliceBuf.debounceUntil.toISOString()).toBe('2026-12-08T10:01:00.000Z');
    expect(aliceBuf.maxHoldUntil.toISOString()).toBe('2026-12-08T10:02:00.000Z');

    // Too early -> nothing flushes
    const tooEarly = await flushDueTelegramBuffers({
      db,
      now: new Date('2026-12-08T10:00:50.000Z'),
      emitSideEffects: false,
    });
    expect(tooEarly.flushed).toBe(0);

    // After t2 + debounce -> both Alice and Bob flush into 2 separate threads
    const flushed = await flushDueTelegramBuffers({
      db,
      now: new Date('2026-12-08T10:01:05.000Z'),
      emitSideEffects: false,
    });
    expect(flushed.flushed).toBe(2);
    expect(flushed.threadsCreated).toBe(2);
    expect(store.threads).toHaveLength(2);
    expect(store.threads.map((t) => t.tgUserId).sort()).toEqual([5001, 5002]);
    expect(store.messages).toHaveLength(2);
  });

  test('User B replying to User A attaches quoted_context without stealing User A thread', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T11:00:00.000Z');

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 2001,
          message: {
            message_id: 21,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6001, username: 'user_a' },
            text: 'My webhook keeps timing out',
          },
        },
        {
          update_id: 2002,
          message: {
            message_id: 22,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6002, username: 'user_b' },
            text: 'Same issue here on v2!',
            reply_to_message: {
              message_id: 21,
              chat: { id: -100123456, type: 'supergroup' },
              from: { id: 6001, username: 'user_a' },
              text: 'My webhook keeps timing out',
            },
          },
        },
      ],
      { db, now: t0 },
    );

    const flushed = await flushDueTelegramBuffers({
      db,
      now: new Date('2026-12-08T11:02:00.000Z'),
      emitSideEffects: false,
    });
    expect(flushed.threadsCreated).toBe(2);
    const userBThread = store.threads.find((t) => t.tgUserId === 6002)!;
    const userBMsg = store.messages.find((m) => m.threadId === userBThread.id)!;
    expect(userBMsg.channelMetaJson.quoted_context).toEqual({
      messageId: 21,
      senderId: 6001,
      senderUsername: 'user_a',
      text: 'My webhook keeps timing out',
    });
  });

  test('external sender_chat creates standalone threads with tgUserId=null per message', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T12:00:00.000Z');

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 3001,
          message: {
            message_id: 31,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
            sender_chat: { id: -100999888, type: 'channel', title: 'External Channel' },
            text: 'First external channel post',
          },
        },
        {
          update_id: 3002,
          message: {
            message_id: 32,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
            sender_chat: { id: -100999888, type: 'channel', title: 'External Channel' },
            text: 'Second external channel post',
          },
        },
      ],
      { db, now: t0 },
    );

    const flushed = await flushDueTelegramBuffers({
      db,
      now: new Date('2026-12-08T12:03:00.000Z'),
      emitSideEffects: false,
    });
    expect(flushed.flushed).toBe(2);
    expect(flushed.threadsCreated).toBe(2);
    expect(store.threads.every((t) => t.tgUserId === null)).toBe(true);
  });

  test('anonymous and personal admin takeover record outbound ledger, cancel drafts/jobs/buffers, and set humanTakeoverUntil', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T13:00:00.000Z');

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 4001,
          message: {
            message_id: 41,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5001, username: 'alice' },
            text: 'Help needed please',
          },
        },
      ],
      { db, now: t0 },
    );
    await flushDueTelegramBuffers({
      db,
      now: new Date('2026-12-08T13:01:00.000Z'),
      emitSideEffects: false,
    });
    expect(store.threads).toHaveLength(1);
    const threadId = store.threads[0]!.id;
    store.drafts.push({
      id: 901,
      siteId: 1,
      threadId,
      approvalStatus: 'pending_approval',
      bodyText: 'Draft answer',
    });
    store.agentJobs.push({
      id: 902,
      jobUid: 'job-902',
      orgId: 'org-1',
      siteId: 1,
      threadId,
      status: 'running',
      leaseToken: 'lease-secret',
      leaseExpiresAt: new Date('2026-12-08T13:10:00.000Z'),
    });

    const tAdmin = new Date('2026-12-08T13:02:00.000Z');
    const adminRes = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 4002,
          message: {
            message_id: 42,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
            sender_chat: { id: -100123456, type: 'supergroup', title: 'ExampleCo Support' },
            date: Math.floor(tAdmin.getTime() / 1000),
            text: 'We credited your workspace now',
            reply_to_message: {
              message_id: 41,
              chat: { id: -100123456, type: 'supergroup' },
              from: { id: 5001, username: 'alice' },
              text: 'Help needed please',
            },
          },
        },
      ],
      { db, now: tAdmin, adminTakeoverMs: 30 * 60 * 1000 },
    );

    expect(adminRes.adminTakeovers).toBe(1);
    expect(adminRes.buffered).toBe(0);
    expect(store.threads).toHaveLength(1);
    expect(store.threads[0].humanTakeoverUntil.toISOString()).toBe('2026-12-08T13:32:00.000Z');
    expect(store.threads[0].unreadForOps).toBe(false);
    expect(store.threads[0].lastMessageAt.toISOString()).toBe('2026-12-08T13:02:00.000Z');

    const outboundMsg = store.messages.find((m) => m.direction === 'outbound');
    expect(outboundMsg).toBeDefined();
    expect(outboundMsg?.sentByEmail).toBe('tg_admin:group');
    expect(outboundMsg?.fromName).toBe('ExampleCo Support');
    expect(outboundMsg?.bodyText).toBe('We credited your workspace now');
    expect(outboundMsg?.channelMetaJson).toMatchObject({
      admin_takeover: true,
      anonymous_admin: true,
      tg_message_id: 42,
      reply_to_message_id: 41,
    });

    expect(store.drafts[0]?.approvalStatus).toBe('rejected');
    expect(store.agentJobs[0]?.status).toBe('canceled');
    expect(store.agentJobs[0]?.leaseToken).toBeNull();

    // Personal admin reply to Bob's buffered message 50 must ONLY cancel Bob's buffer
    // without touching Alice's existing thread, messages, drafts, or jobs.
    store.drafts.push({
      id: 903,
      siteId: 1,
      threadId,
      approvalStatus: 'pending_approval',
      bodyText: 'Alice second draft',
    });
    store.agentJobs.push({
      id: 904,
      jobUid: 'job-904',
      orgId: 'org-1',
      siteId: 1,
      threadId,
      status: 'queued',
      leaseToken: null,
      leaseExpiresAt: null,
    });
    const aliceMsgCountBefore = store.messages.filter((m) => m.threadId === threadId).length;
    const aliceTakeoverBefore = store.threads[0].humanTakeoverUntil.toISOString();

    const tBob = new Date('2026-12-08T13:05:00.000Z');
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 4003,
          message: {
            message_id: 50,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5002, username: 'bob' },
            text: 'Any update on batch job?',
          },
        },
        {
          update_id: 4004,
          message: {
            message_id: 51,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(tBob.getTime() / 1000),
            text: 'Checking logs for you Bob',
            reply_to_message: {
              message_id: 50,
              chat: { id: -100123456, type: 'supergroup' },
              from: { id: 5002, username: 'bob' },
              text: 'Any update on batch job?',
            },
          },
        },
      ],
      { db, now: tBob, adminTakeoverMs: 30 * 60 * 1000 },
    );
    const bobBuffer = store.buffers.find((b) => b.tgUserId === 5002);
    expect(bobBuffer?.state).toBe('done');
    expect(store.threads[0].humanTakeoverUntil.toISOString()).toBe(aliceTakeoverBefore);
    expect(store.messages.filter((m) => m.threadId === threadId)).toHaveLength(aliceMsgCountBefore);
    expect(store.drafts.find((d) => d.id === 903)?.approvalStatus).toBe('pending_approval');
    expect(store.agentJobs.find((j) => j.id === 904)?.status).toBe('queued');

    // Second admin reply to Bob's already-canceled buffered message 50 must STILL
    // never fall back onto Alice's thread, buffer, draft, or agent job.
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 4005,
          message: {
            message_id: 52,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(tBob.getTime() / 1000) + 15,
            text: 'Follow up for Bob',
            reply_to_message: {
              message_id: 50,
              chat: { id: -100123456, type: 'supergroup' },
              from: { id: 5002, username: 'bob' },
              text: 'Any update on batch job?',
            },
          },
        },
      ],
      { db, now: new Date(tBob.getTime() + 15_000), adminTakeoverMs: 30 * 60 * 1000 },
    );
    expect(store.threads[0].humanTakeoverUntil.toISOString()).toBe(aliceTakeoverBefore);
    expect(store.messages.filter((m) => m.threadId === threadId)).toHaveLength(aliceMsgCountBefore);
    expect(store.drafts.find((d) => d.id === 903)?.approvalStatus).toBe('pending_approval');
    expect(store.agentJobs.find((j) => j.id === 904)?.status).toBe('queued');

    const flushedAfter = await flushDueTelegramBuffers({
      db,
      now: new Date('2026-12-08T13:08:00.000Z'),
      emitSideEffects: false,
    });
    expect(flushedAfter.flushed).toBe(0);
  });

  test('chat migration updates allowedChatIdsJson and active thread tgChatId', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T14:00:00.000Z');

    store.threads.push({
      id: 77,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5001,
      status: 'open',
      unreadForOps: true,
      lastMessageAt: t0,
      createdAt: t0,
    });

    const res = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 5001,
          message: {
            message_id: 51,
            chat: { id: -100123456, type: 'group' },
            migrate_to_chat_id: -100999888,
          },
        },
      ],
      { db, now: t0 },
    );
    expect(res.chatMigrations).toBe(1);
    expect(store.bots[0].allowedChatIdsJson).toEqual([-100999888]);
    expect(store.threads[0].tgChatId).toBe(-100999888);
  });

  test('delivery enforces 24h auto-reply cap and reschedules 429 retry_after cleanly', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const now = new Date('2026-12-08T15:00:00.000Z');

    store.threads.push({
      id: 88,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: 7,
      tgUserId: 5001,
      tgUsername: 'alice',
      lastInboundTgMessageId: 91,
      humanTakeoverUntil: null,
      status: 'waiting',
      unreadForOps: false,
      lastMessageAt: now,
      createdAt: now,
    });

    // Two existing auto replies within 24h -> 3rd should trip cap
    store.messages.push(
      {
        id: 201,
        threadId: 88,
        siteId: 1,
        direction: 'outbound',
        channelMetaJson: { auto_reply: true },
        receivedAt: new Date(now.getTime() - 60_000),
      },
      {
        id: 202,
        threadId: 88,
        siteId: 1,
        direction: 'outbound',
        channelMetaJson: { auto_reply: true },
        receivedAt: new Date(now.getTime() - 30_000),
      },
    );

    await expect(
      enforceTelegramAutoReplyCap({
        db,
        siteId: 1,
        tgChatId: -100123456,
        tgTopicId: 7,
        humanTakeoverUntil: null,
        now,
      }),
    ).rejects.toThrow(/auto-reply cap reached/);

    // Human reply (non-auto) triggers Telegram sendMessage with reply_to_message_id & message_thread_id,
    // and 429 retry_after=19 produces retryable EmailSendError rescheduled 19s out.
    store.messages.push({
      id: 203,
      threadId: 88,
      siteId: 1,
      direction: 'outbound',
      bodyText: 'Hi @alice, please try refreshing your API token.',
      channelMetaJson: { auto_reply: false },
      receivedAt: now,
    });

    const payloads: any[] = [];
    const mockFetch: typeof fetch = (async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 19',
          parameters: { retry_after: 19 },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    let caughtErr: any = null;
    try {
      await deliverQueuedTelegramMessage({
        db,
        siteId: 1,
        messageId: 203,
        providerBindingKey: 'tgbot:10:999001',
        deliveryUid: 'dl_test_429',
        headers: {},
        now,
        clientOpts: { fetchFn: mockFetch },
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(payloads[0]).toMatchObject({
      chat_id: -100123456,
      message_thread_id: 7,
      reply_to_message_id: 91,
      allow_sending_without_reply: true,
    });
    expect(caughtErr?.code).toBe('telegram_rate_limited');

    // Public-group delivery mentioning both thread author (@alice) and site support bot (@example_support_bot) succeeds.
    store.messages.push({
      id: 204,
      threadId: 88,
      siteId: 1,
      direction: 'outbound',
      bodyText: 'Hi @alice, please DM @example_support_bot with your workspace details.',
      channelMetaJson: { auto_reply: false },
      receivedAt: now,
    });
    const okFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            message_id: 777,
            date: 1733670000,
            chat: { id: -100123456, type: 'supergroup' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const delivered = await deliverQueuedTelegramMessage({
      db,
      siteId: 1,
      messageId: 204,
      providerBindingKey: 'tgbot:10:999001',
      deliveryUid: 'dl_test_bot_mention_ok',
      headers: {},
      now,
      clientOpts: { fetchFn: okFetch },
    });
    expect(delivered.providerMessageId).toBe('tg:999001:-100123456:777');
    expect(caughtErr?.retryable).toBe(true);
    expect(caughtErr?.evidence?.retryAfterMs).toBe(19_000);

    const decision = decideInboxDeliveryFailure({
      provider: 'telegram',
      acceptedAt: now,
      attemptCount: 1,
      error: caughtErr,
      now,
    });
    expect(decision.status).toBe('queued');
    expect(decision.availableAt.toISOString()).toBe('2026-12-08T15:00:19.000Z');
  });

  test('pollActiveTelegramBots clears stale lastError after a clean empty poll', async () => {
    const store = createInitialStore();
    store.bots[0]!.ingestMode = 'polling';
    store.bots[0]!.status = 'active';
    store.bots[0]!.lastError = '409 Conflict: terminated by other getUpdates request';
    const db = createInMemorySystemDb(store);

    const mockFetch = async () =>
      new Response(JSON.stringify({ ok: true, result: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const summary = await pollActiveTelegramBots({ db, clientOpts: { fetchFn: mockFetch } });
    expect(summary).toEqual({
      botsPolled: 1,
      updatesProcessed: 0,
      buffered: 0,
      errors: 0,
    });
    expect(store.bots[0]!.lastError).toBeNull();
  });
});
