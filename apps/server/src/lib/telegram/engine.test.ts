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
const { ingestTelegramUpdates, pollActiveTelegramBots, START_GREETING_REPLY_TEXT } =
  await import('@/lib/telegram/ingest');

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

  function evalClause(row: Record<string, any>, clause: string, params: unknown[]): boolean {
    const clean = clause.trim();
    if (!clean) return true;
    let m = clean.match(/"([^"]+)"\."([^"]+)"\s+is\s+null$/i);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      return val === null || val === undefined;
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*=\s*\$(\d+)$/);
    if (m) {
      const target = params[Number(m[3]) - 1];
      const val = row[snakeToCamel(m[2])];
      return val === target;
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*<>\s*\$(\d+)$/);
    if (m) {
      const target = params[Number(m[3]) - 1];
      const val = row[snakeToCamel(m[2])];
      return val !== target;
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*>=\s*\$(\d+)$/);
    if (m) {
      const target = params[Number(m[3]) - 1];
      const val = row[snakeToCamel(m[2])];
      const valMs = val instanceof Date ? val.getTime() : new Date(String(val)).getTime();
      const tgtMs = target instanceof Date ? target.getTime() : new Date(String(target)).getTime();
      if (Number.isFinite(valMs) && Number.isFinite(tgtMs)) return valMs >= tgtMs;
      return Number(val) >= Number(target);
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*<=\s*\$(\d+)$/);
    if (m) {
      const target = params[Number(m[3]) - 1];
      const val = row[snakeToCamel(m[2])];
      const valMs = val instanceof Date ? val.getTime() : new Date(String(val)).getTime();
      const tgtMs = target instanceof Date ? target.getTime() : new Date(String(target)).getTime();
      if (Number.isFinite(valMs) && Number.isFinite(tgtMs)) return valMs <= tgtMs;
      return Number(val) <= Number(target);
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*<\s*\$(\d+)$/);
    if (m) {
      const target = params[Number(m[3]) - 1];
      const val = row[snakeToCamel(m[2])];
      return Number(val) < Number(target);
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s+in\s*\(([^)]+)\)$/i);
    if (m) {
      const idxMatches = [...m[3].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
      const val = row[snakeToCamel(m[2])];
      return idxMatches.includes(val);
    }
    return true;
  }

  function splitTopLevel(expr: string, keyword: 'and' | 'or'): string[] {
    const out: string[] = [];
    let depth = 0;
    let start = 0;
    const lower = expr.toLowerCase();
    const token = ` ${keyword} `;
    for (let i = 0; i < expr.length; i++) {
      if (expr[i] === '(') depth++;
      else if (expr[i] === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && lower.startsWith(token, i)) {
        out.push(expr.slice(start, i));
        i += token.length - 1;
        start = i + 1;
      }
    }
    out.push(expr.slice(start));
    return out;
  }

  function stripOuterParens(s: string): string {
    let cur = s.trim();
    while (cur.startsWith('(') && cur.endsWith(')')) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < cur.length; i++) {
        if (cur[i] === '(') depth++;
        else if (cur[i] === ')') depth--;
        if (depth === 0 && i < cur.length - 1) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      cur = cur.slice(1, -1).trim();
    }
    return cur;
  }

  function evalWhereSql(row: Record<string, any>, raw: string, params: unknown[]): boolean {
    const cur = stripOuterParens(raw);
    const orParts = splitTopLevel(cur, 'or');
    if (orParts.length > 1) {
      return orParts.some((p) => evalWhereSql(row, p, params));
    }
    const andParts = splitTopLevel(cur, 'and');
    if (andParts.length > 1) {
      return andParts.every((p) => evalWhereSql(row, p, params));
    }
    return evalClause(row, cur, params);
  }

  function matchesWhere(row: Record<string, any>, whereExpr: any): boolean {
    if (!whereExpr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
    return evalWhereSql(row, rawSql, params);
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
        for() {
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
            filtered = [...filtered].sort((a, b) => {
              const aMs = a.lastMessageAt instanceof Date ? a.lastMessageAt.getTime() : 0;
              const bMs = b.lastMessageAt instanceof Date ? b.lastMessageAt.getTime() : 0;
              if (bMs !== aMs) return bMs - aMs;
              return (b.id ?? 0) - (a.id ?? 0);
            });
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

  test('pure /start in private DM sends welcome reply without creating buffer or thread, and ignores /start in group', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T16:00:00.000Z');
    const sentPayloads: any[] = [];
    const mockFetch = (async (_url: any, init: any) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 900, date: 1733673600, chat: { id: 5001, type: 'private' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const dmRes = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 6001,
          message: {
            message_id: 1,
            chat: { id: 5001, type: 'private' },
            from: { id: 5001, username: 'alice' },
            text: '/start',
          },
        },
        {
          update_id: 6002,
          message: {
            message_id: 2,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5002, username: 'bob' },
            text: '/start',
          },
        },
      ],
      { db, now: t0, clientOpts: { fetchFn: mockFetch } },
    );

    expect(dmRes.buffered).toBe(0);
    expect(dmRes.ignored).toBe(2);
    expect(store.buffers).toHaveLength(0);
    expect(store.threads).toHaveLength(0);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toMatchObject({ chat_id: 5001, text: START_GREETING_REPLY_TEXT });

    // Duplicate update_id does not resend welcome reply
    const dupRes = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 6001,
          message: {
            message_id: 1,
            chat: { id: 5001, type: 'private' },
            from: { id: 5001, username: 'alice' },
            text: '/start',
          },
        },
      ],
      { db, now: t0, clientOpts: { fetchFn: mockFetch } },
    );
    expect(dupRes.deduped).toBe(1);
    expect(sentPayloads).toHaveLength(1);

    // Non-fatal sendMessage failure does not throw
    const failingFetch = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const failRes = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 6003,
          message: {
            message_id: 3,
            chat: { id: 5003, type: 'private' },
            from: { id: 5003, username: 'carol' },
            text: '/start',
          },
        },
      ],
      { db, now: t0, clientOpts: { fetchFn: failingFetch } },
    );
    expect(failRes.ignored).toBe(1);
  });

  test('low-signal greetings hold for 180s, drop at flush without thread, or reset debounce on substantive follow-up', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-08T17:00:00.000Z');

    // User 5001 sends standalone greeting "hi 👋", then "hello" at t0+30s -> stays at 180s and drops cleanly
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 7001,
          message: {
            message_id: 10,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5001, username: 'alice' },
            text: 'hi 👋',
          },
        },
      ],
      { db, now: t0 },
    );
    const aliceBuf = store.buffers.find((b) => b.tgUserId === 5001)!;
    expect(aliceBuf.debounceUntil.toISOString()).toBe('2026-12-08T17:03:00.000Z');
    expect(aliceBuf.maxHoldUntil.toISOString()).toBe('2026-12-08T17:03:00.000Z');

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 7002,
          message: {
            message_id: 11,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5001, username: 'alice' },
            text: 'hello',
          },
        },
      ],
      { db, now: new Date(t0.getTime() + 30_000) },
    );
    expect(aliceBuf.debounceUntil.toISOString()).toBe('2026-12-08T17:03:00.000Z');

    // User 5002 sends "你好" at t0, then substantive issue at t0+30s -> resets debounce to t0+75s
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 7003,
          message: {
            message_id: 20,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5002, username: 'bob' },
            text: '你好',
          },
        },
      ],
      { db, now: t0 },
    );
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 7004,
          message: {
            message_id: 21,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5002, username: 'bob' },
            text: '我的 API 返回 401 错误',
          },
        },
      ],
      { db, now: new Date(t0.getTime() + 30_000) },
    );
    const bobBuf = store.buffers.find((b) => b.tgUserId === 5002)!;
    expect(bobBuf.debounceUntil.toISOString()).toBe('2026-12-08T17:01:15.000Z');
    expect(bobBuf.maxHoldUntil.toISOString()).toBe('2026-12-08T17:03:00.000Z');

    // At t0+80s only Bob flushes into a thread; Alice is still observing
    const earlyFlush = await flushDueTelegramBuffers({
      db,
      now: new Date(t0.getTime() + 80_000),
      emitSideEffects: false,
    });
    expect(earlyFlush.threadsCreated).toBe(1);
    expect(store.threads.map((t) => t.tgUserId)).toEqual([5002]);
    expect(store.messages[0]?.bodyText).toBe('你好\n我的 API 返回 401 错误');

    // At t0+185s Alice's greeting-only buffer finishes with state='done', flushedThreadId=null, row kept
    const lateFlush = await flushDueTelegramBuffers({
      db,
      now: new Date(t0.getTime() + 185_000),
      emitSideEffects: false,
    });
    expect(lateFlush.threadsCreated).toBe(0);
    expect(aliceBuf.state).toBe('done');
    expect(aliceBuf.flushedThreadId).toBeNull();
    expect(store.threads).toHaveLength(1);
  });

  test('4-hour reopen grace window reopens recent non-spam closed thread only', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const now = new Date('2026-12-08T18:00:00.000Z');

    // 1. Non-spam closed 2h ago -> reopens
    store.threads.push({
      id: 301,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5001,
      tgUsername: 'alice',
      status: 'closed',
      classification: null,
      snoozedUntil: new Date(now.getTime() - 3 * 60 * 60 * 1000),
      unreadForOps: false,
      lastMessageAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
      createdAt: new Date(now.getTime() - 5 * 60 * 60 * 1000),
    });
    // 2. Non-spam closed 5h ago -> does NOT reopen
    store.threads.push({
      id: 302,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5002,
      tgUsername: 'bob',
      status: 'closed',
      classification: 'support',
      snoozedUntil: null,
      unreadForOps: false,
      lastMessageAt: new Date(now.getTime() - 5 * 60 * 60 * 1000),
      createdAt: new Date(now.getTime() - 8 * 60 * 60 * 1000),
    });
    // 3. Spam closed 1h ago -> does NOT reopen
    store.threads.push({
      id: 303,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5003,
      tgUsername: 'spammer',
      status: 'closed',
      classification: 'spam',
      snoozedUntil: null,
      unreadForOps: false,
      lastMessageAt: new Date(now.getTime() - 1 * 60 * 60 * 1000),
      createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
    });

    store.buffers.push(
      {
        id: 401,
        botId: 10,
        siteId: 1,
        chatId: -100123456,
        topicId: null,
        tgUserId: 5001,
        tgUsername: 'alice',
        visibility: 'public_group',
        individualSender: true,
        replyToMessageId: null,
        quotedContextJson: null,
        messageIdsJson: [101],
        combinedText: 'hi',
        attachmentsJson: [],
        state: 'buffering',
        firstSeenAt: now,
        debounceUntil: now,
        maxHoldUntil: now,
        flushedThreadId: null,
      },
      {
        id: 402,
        botId: 10,
        siteId: 1,
        chatId: -100123456,
        topicId: null,
        tgUserId: 5002,
        tgUsername: 'bob',
        visibility: 'public_group',
        individualSender: true,
        replyToMessageId: null,
        quotedContextJson: null,
        messageIdsJson: [102],
        combinedText: 'New issue after 5 hours',
        attachmentsJson: [],
        state: 'buffering',
        firstSeenAt: now,
        debounceUntil: now,
        maxHoldUntil: now,
        flushedThreadId: null,
      },
      {
        id: 403,
        botId: 10,
        siteId: 1,
        chatId: -100123456,
        topicId: null,
        tgUserId: 5003,
        tgUsername: 'spammer',
        visibility: 'public_group',
        individualSender: true,
        replyToMessageId: null,
        quotedContextJson: null,
        messageIdsJson: [103],
        combinedText: 'Legit new question',
        attachmentsJson: [],
        state: 'buffering',
        firstSeenAt: now,
        debounceUntil: now,
        maxHoldUntil: now,
        flushedThreadId: null,
      },
    );

    const flushed = await flushDueTelegramBuffers({ db, now, emitSideEffects: false });
    expect(flushed.flushed).toBe(3);
    expect(flushed.threadsReused).toBe(1);
    expect(flushed.threadsCreated).toBe(2);

    const alice = store.threads.find((t) => t.id === 301)!;
    expect(alice.status).toBe('open');
    expect(alice.unreadForOps).toBe(true);
    expect(alice.snoozedUntil).toBeNull();
    expect(alice.lastInboundTgMessageId).toBe(101);
    expect(alice.lastMessageAt.toISOString()).toBe(now.toISOString());

    expect(store.threads.find((t) => t.id === 302)?.status).toBe('closed');
    expect(store.threads.find((t) => t.id === 303)?.status).toBe('closed');
  });

  test('unreplied admin_takeover matches only when uniquely 1 active thread had activity in last 5m', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const now = new Date('2026-12-08T19:00:00.000Z');

    // Case 1: Only stale thread (10m ago) -> do NOT hijack
    store.threads.push({
      id: 501,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5001,
      status: 'open',
      humanTakeoverUntil: null,
      unreadForOps: true,
      lastMessageAt: new Date(now.getTime() - 10 * 60 * 1000),
      createdAt: new Date(now.getTime() - 20 * 60 * 1000),
    });

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 8001,
          message: {
            message_id: 801,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(now.getTime() / 1000),
            text: 'Unreplied admin message on stale chat',
          },
        },
      ],
      { db, now },
    );
    expect(store.threads[0]!.humanTakeoverUntil).toBeNull();
    expect(store.messages).toHaveLength(0);

    // Case 2: Uniquely 1 active thread within 5m -> attach takeover
    store.threads.push({
      id: 502,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5002,
      status: 'waiting',
      humanTakeoverUntil: null,
      unreadForOps: true,
      lastMessageAt: new Date(now.getTime() - 2 * 60 * 1000),
      createdAt: new Date(now.getTime() - 3 * 60 * 1000),
    });
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 8002,
          message: {
            message_id: 802,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(now.getTime() / 1000),
            text: 'Checking this right now',
          },
        },
      ],
      { db, now },
    );
    expect(store.threads.find((t) => t.id === 502)?.humanTakeoverUntil).not.toBeNull();
    expect(store.threads.find((t) => t.id === 501)?.humanTakeoverUntil).toBeNull();
    expect(store.messages).toHaveLength(1);

    // Case 3: 2 active threads within 5m -> ambiguous, do NOT hijack either
    store.threads.push({
      id: 503,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5003,
      status: 'open',
      humanTakeoverUntil: null,
      unreadForOps: true,
      lastMessageAt: new Date(now.getTime() - 60 * 1000),
      createdAt: new Date(now.getTime() - 2 * 60 * 1000),
    });
    const t2 = new Date(now.getTime() + 5_000);
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 8003,
          message: {
            message_id: 803,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(t2.getTime() / 1000),
            text: 'Ambiguous admin note',
          },
        },
      ],
      { db, now: t2 },
    );
    expect(store.threads.find((t) => t.id === 503)?.humanTakeoverUntil).toBeNull();
    expect(store.messages).toHaveLength(1);
  });

  test('B2: concurrent buffer completion during ingest inserts a fresh buffering row instead of dropping follow-up', async () => {
    const store = createInitialStore();
    const baseDb = createInMemorySystemDb(store) as any;
    const t0 = new Date('2026-12-08T20:00:00.000Z');
    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9001,
          message: {
            message_id: 901,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5001, username: 'alice' },
            text: 'hi',
          },
        },
      ],
      { db: baseDb, now: t0 },
    );
    expect(store.buffers).toHaveLength(1);

    // Simulate flush claiming/finishing the buffer right before ingest's guarded UPDATE runs.
    let flipped = false;
    const racingDb: SystemDbHandle = {
      ...baseDb,
      transaction: (fn: (tx: any) => Promise<any>) => fn(racingDb),
      update(t: Table) {
        if (!flipped && tableNameOf(t) === 'telegram_inbound_buffers') {
          flipped = true;
          store.buffers[0]!.state = 'done';
          store.buffers[0]!.flushedThreadId = null;
        }
        return baseDb.update(t);
      },
    } as SystemDbHandle;

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9002,
          message: {
            message_id: 902,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 5001, username: 'alice' },
            text: 'My production webhook returns 500',
          },
        },
      ],
      { db: racingDb, now: new Date(t0.getTime() + 10_000) },
    );

    expect(store.buffers).toHaveLength(2);
    expect(store.buffers[0]!.state).toBe('done');
    expect(store.buffers[0]!.combinedText).toBe('hi');
    expect(store.buffers[1]!.state).toBe('buffering');
    expect(store.buffers[1]!.combinedText).toBe('My production webhook returns 500');
  });

  test('B3: concurrent markThreadSpam during flush never overwrites spam thread back to open', async () => {
    const store = createInitialStore();
    const baseDb = createInMemorySystemDb(store) as any;
    const now = new Date('2026-12-08T21:00:00.000Z');

    store.threads.push({
      id: 601,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5001,
      tgUsername: 'alice',
      status: 'closed',
      classification: null,
      snoozedUntil: null,
      unreadForOps: false,
      lastMessageAt: new Date(now.getTime() - 60 * 60 * 1000),
      createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
    });
    store.buffers.push({
      id: 701,
      botId: 10,
      siteId: 1,
      chatId: -100123456,
      topicId: null,
      tgUserId: 5001,
      tgUsername: 'alice',
      visibility: 'public_group',
      individualSender: true,
      replyToMessageId: null,
      quotedContextJson: null,
      messageIdsJson: [950],
      combinedText: 'Can you check my account?',
      attachmentsJson: [],
      state: 'buffering',
      firstSeenAt: now,
      debounceUntil: now,
      maxHoldUntil: now,
      flushedThreadId: null,
    });

    // Simulate markThreadSpam flipping thread 601 to spam right before flush's guarded UPDATE runs.
    let flipped = false;
    const racingDb: SystemDbHandle = {
      ...baseDb,
      transaction: (fn: (tx: any) => Promise<any>) => fn(racingDb),
      update(t: Table) {
        if (!flipped && tableNameOf(t) === 'inbox_threads') {
          flipped = true;
          store.threads[0]!.status = 'spam';
          store.threads[0]!.classification = 'spam';
        }
        return baseDb.update(t);
      },
    } as SystemDbHandle;

    const res = await flushDueTelegramBuffers({ db: racingDb, now, emitSideEffects: false });
    expect(res.flushed).toBe(1);
    expect(res.threadsReused).toBe(0);
    expect(res.threadsCreated).toBe(1);
    expect(store.threads[0]!.status).toBe('spam');
    expect(store.threads[0]!.classification).toBe('spam');
    expect(store.threads).toHaveLength(2);
    expect(store.threads[1]!.status).toBe('open');
  });

  test('unreplied admin_takeover ignores threads with activity strictly after admin message eventDate', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const adminTime = new Date('2026-12-08T22:00:00.000Z');
    const deliveredAt = new Date('2026-12-08T22:02:00.000Z');

    store.threads.push({
      id: 801,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5001,
      status: 'open',
      humanTakeoverUntil: null,
      unreadForOps: true,
      lastMessageAt: new Date(adminTime.getTime() + 60_000),
      createdAt: new Date(adminTime.getTime() + 60_000),
    });

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9501,
          message: {
            message_id: 951,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(adminTime.getTime() / 1000),
            text: 'Delayed unreplied admin message',
          },
        },
      ],
      { db, now: deliveredAt },
    );
    expect(store.threads[0]!.humanTakeoverUntil).toBeNull();
    expect(store.messages).toHaveLength(0);
  });

  test('unreplied admin_takeover anchors 5m window to eventDate under delayed delivery so ambiguity is preserved', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const adminTime = new Date('2026-12-08T23:00:00.000Z');
    const deliveredAt = new Date('2026-12-08T23:02:00.000Z');

    // Both threads fall within [eventDate - 5m, eventDate] (11:56 and 11:59),
    // even though delivery is delayed until 23:02 (where now - 5m would drop 22:56).
    store.threads.push(
      {
        id: 901,
        siteId: 1,
        channel: 'telegram',
        visibility: 'public_group',
        tgBotId: 10,
        tgChatId: -100123456,
        tgTopicId: null,
        tgUserId: 5001,
        status: 'open',
        humanTakeoverUntil: null,
        unreadForOps: true,
        lastMessageAt: new Date(adminTime.getTime() - 4 * 60 * 1000),
        createdAt: new Date(adminTime.getTime() - 10 * 60 * 1000),
      },
      {
        id: 902,
        siteId: 1,
        channel: 'telegram',
        visibility: 'public_group',
        tgBotId: 10,
        tgChatId: -100123456,
        tgTopicId: null,
        tgUserId: 5002,
        status: 'open',
        humanTakeoverUntil: null,
        unreadForOps: true,
        lastMessageAt: new Date(adminTime.getTime() - 1 * 60 * 1000),
        createdAt: new Date(adminTime.getTime() - 5 * 60 * 1000),
      },
    );

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9601,
          message: {
            message_id: 961,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(adminTime.getTime() / 1000),
            text: 'Delayed ambiguous admin reply',
          },
        },
      ],
      { db, now: deliveredAt },
    );

    expect(store.threads[0]!.humanTakeoverUntil).toBeNull();
    expect(store.threads[1]!.humanTakeoverUntil).toBeNull();
    expect(store.messages).toHaveLength(0);
  });

  test('delayed unreplied admin_takeover does not cancel a newer customer buffer (messageId > admin.messageId)', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const adminTime = new Date('2026-12-08T23:30:00.000Z');
    const deliveredAt = new Date('2026-12-08T23:32:00.000Z');

    // Uniquely 1 active thread in [adminTime - 5m, adminTime]
    store.threads.push({
      id: 951,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: 10,
      tgChatId: -100123456,
      tgTopicId: null,
      tgUserId: 5001,
      status: 'open',
      humanTakeoverUntil: null,
      unreadForOps: true,
      lastMessageAt: new Date(adminTime.getTime() - 60_000),
      createdAt: new Date(adminTime.getTime() - 2 * 60 * 1000),
    });

    // Customer sent a newer follow-up (msg 501) before delayed admin msg 500 arrived
    store.buffers.push({
      id: 952,
      botId: 10,
      siteId: 1,
      chatId: -100123456,
      topicId: null,
      tgUserId: 5001,
      tgUsername: 'alice',
      visibility: 'public_group',
      individualSender: true,
      replyToMessageId: null,
      quotedContextJson: null,
      messageIdsJson: [501],
      combinedText: 'New issue after admin replied',
      attachmentsJson: [],
      state: 'buffering',
      firstSeenAt: deliveredAt,
      debounceUntil: new Date(deliveredAt.getTime() + 45_000),
      maxHoldUntil: new Date(deliveredAt.getTime() + 120_000),
      flushedThreadId: null,
    });

    await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9701,
          message: {
            message_id: 500,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 777000, username: 'kai_admin' },
            date: Math.floor(adminTime.getTime() / 1000),
            text: 'Earlier admin reply',
          },
        },
      ],
      { db, now: deliveredAt },
    );

    // Takeover still records on thread 951, while newer buffer 952 remains 'buffering'
    expect(store.threads[0]!.humanTakeoverUntil).not.toBeNull();
    expect(store.buffers[0]!.state).toBe('buffering');
  });

  test('Phase 2 PII fast-path redacts buffer text before commit and invokes moderation with sanitized text', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const piiCalls: Array<{ text: string; messageId: number; botUsername?: string | null }> = [];
    const modCalls: Array<{ currentText: string; tgUserId: number; currentMessageId: number }> = [];

    const res = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9801,
          message: {
            message_id: 601,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6001, username: 'alice' },
            date: Math.floor(Date.now() / 1000),
            text: 'My email is alice@gmail.com and my $10 credit pack failed',
          },
        },
        {
          update_id: 9802,
          message: {
            message_id: 602,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6002, username: 'bob' },
            date: Math.floor(Date.now() / 1000),
            text: 'How many images do I get for $10 or 100 credits?',
          },
        },
        {
          update_id: 9803,
          message: {
            message_id: 603,
            chat: { id: 6003, type: 'private' },
            from: { id: 6003, username: 'dm_user' },
            date: Math.floor(Date.now() / 1000),
            text: 'Private DM email is secret@gmail.com',
          },
        },
      ],
      {
        db,
        piiRedactionFn: async (input) => {
          piiCalls.push({
            text: input.text,
            messageId: input.messageId,
            botUsername: input.botUsername,
          });
          return {
            matched: true,
            flags: ['email_address_in_public_group'],
            redactedText: input.text.replace('alice@gmail.com', '[redacted-email]'),
            deleted: true,
            noticeSent: true,
            noticeMessageId: 999,
            cooldownSkipped: false,
            actionId: 1,
          };
        },
        moderationFn: async (input) => {
          modCalls.push({
            currentText: input.currentText,
            tgUserId: input.tgUserId,
            currentMessageId: input.currentMessageId,
          });
          return input.tgUserId === 6001
            ? {
                outcome: 'restricted',
                source: 'decision_model',
                status: 'applied',
                deletedMessageIds: [601],
                actionId: 2,
              }
            : { outcome: 'skipped_unconfigured' };
        },
      },
    );

    expect(res.buffered).toBe(3);
    expect(res.piiRedacted).toBe(1);
    expect(res.moderated).toBe(1);

    // Raw email was passed to piiRedactionFn (for delete/notice), NEVER stored in buffer or sent to moderation.
    expect(piiCalls).toEqual([
      {
        text: 'My email is alice@gmail.com and my $10 credit pack failed',
        messageId: 601,
        botUsername: 'example_support_bot',
      },
    ]);
    expect(store.buffers[0]!.combinedText).toBe(
      'My email is [redacted-email] and my $10 credit pack failed',
    );
    expect(store.buffers[0]!.combinedText).not.toContain('alice@gmail.com');

    // Ordinary "$10" / "100 credits" message was NOT redacted.
    expect(store.buffers[1]!.combinedText).toBe('How many images do I get for $10 or 100 credits?');

    // Private DM was NOT redacted or moderated.
    expect(store.buffers[2]!.combinedText).toBe('Private DM email is secret@gmail.com');
    expect(modCalls).toEqual([
      {
        currentText: 'My email is [redacted-email] and my $10 credit pack failed',
        tgUserId: 6001,
        currentMessageId: 601,
      },
      {
        currentText: 'How many images do I get for $10 or 100 credits?',
        tgUserId: 6002,
        currentMessageId: 602,
      },
    ]);
  });

  test('Phase 2 hooks fail open when piiRedactionFn or moderationFn throw', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);

    const res = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9810,
          message: {
            message_id: 610,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6010, username: 'alice' },
            date: Math.floor(Date.now() / 1000),
            text: 'Help with key sk_live_1234567890abcdef',
          },
        },
      ],
      {
        db,
        piiRedactionFn: async () => {
          throw new Error('telegram_api_down');
        },
        moderationFn: async () => {
          throw new Error('gemini_timeout');
        },
      },
    );

    expect(res.buffered).toBe(1);
    expect(store.buffers[0]!.combinedText).toBe('Help with key [redacted-secret]');
    expect(store.buffers[0]!.state).toBe('buffering');
  });

  test('Phase 2 redacts PII inside quoted parent excerpt without deleting a clean reply', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    let piiDeleteCalled = false;
    let seenQuotedExcerpt: string | null = null;

    const res = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9820,
          message: {
            message_id: 620,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6020, username: 'helper_user' },
            date: Math.floor(Date.now() / 1000),
            text: 'Same issue happening for me too',
            reply_to_message: {
              message_id: 619,
              chat: { id: -100123456, type: 'supergroup' },
              from: { id: 6019, username: 'victim' },
              text: 'Please check alice@gmail.com and key sk_live_1234567890abcdef',
            },
          },
        },
      ],
      {
        db,
        piiRedactionFn: async () => {
          piiDeleteCalled = true;
          return {
            matched: true,
            flags: [],
            redactedText: '',
            deleted: true,
            noticeSent: false,
            noticeMessageId: null,
            cooldownSkipped: false,
            actionId: 1,
          };
        },
        moderationFn: async (input) => {
          seenQuotedExcerpt = input.quotedExcerpt ?? null;
          return { outcome: 'skipped_unconfigured' };
        },
      },
    );

    expect(res.buffered).toBe(1);
    expect(piiDeleteCalled).toBe(false);
    const storedQuoted = store.buffers[0]!.quotedContextJson?.text ?? '';
    expect(storedQuoted).not.toContain('alice@gmail.com');
    expect(storedQuoted).not.toContain('sk_live_1234567890abcdef');
    expect(storedQuoted).toContain('[redacted-email]');
    expect(storedQuoted).toContain('[redacted-secret]');
    expect(seenQuotedExcerpt).not.toContain('alice@gmail.com');
    expect(seenQuotedExcerpt).not.toContain('sk_live_1234567890abcdef');
  });

  test('Phase 2 policy lookup DB error fails safe to off/piiAutoRedact=false', async () => {
    const store = createInitialStore();
    const baseDb = createInMemorySystemDb(store);
    const throwingDb: any = {
      ...baseDb,
      select: (...args: any[]) => {
        const chain: any = (baseDb as any).select(...args);
        const origFrom = chain.from.bind(chain);
        chain.from = (t: Table) => {
          if (getTableName(t) === 'site_agent_policies') {
            return {
              where: () => ({
                limit: () => Promise.reject(new Error('db_connection_reset')),
              }),
            };
          }
          return origFrom(t);
        };
        return chain;
      },
    };
    let piiCalled = false;
    let modCalled = false;

    const res = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9825,
          message: {
            message_id: 625,
            chat: { id: -100123456, type: 'supergroup' },
            from: { id: 6025, username: 'alice' },
            date: Math.floor(Date.now() / 1000),
            text: 'My email is alice@gmail.com',
          },
        },
      ],
      {
        db: throwingDb,
        piiRedactionFn: async () => {
          piiCalled = true;
          return {
            matched: true,
            flags: [],
            redactedText: '',
            deleted: true,
            noticeSent: false,
            noticeMessageId: null,
            cooldownSkipped: false,
            actionId: 1,
          };
        },
        moderationFn: async () => {
          modCalled = true;
          return { outcome: 'skipped_unconfigured' };
        },
      },
    );

    expect(res.buffered).toBe(1);
    expect(piiCalled).toBe(false);
    expect(modCalled).toBe(false);
    // Local PII scrubbing MUST still protect buffers on transient policy lookup failure.
    expect(store.buffers[0]!.combinedText).toBe('My email is [redacted-email]');
    expect(store.buffers[0]!.combinedText).not.toContain('alice@gmail.com');
  });

  test('Phase 2 scrubs PII in quoted parent excerpt for external sender_chat identities too', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    let piiDeleteCalled = false;

    const res = await ingestTelegramUpdates(
      10,
      [
        {
          update_id: 9830,
          message: {
            message_id: 630,
            chat: { id: -100123456, type: 'supergroup' },
            sender_chat: { id: -100777888, type: 'channel', title: 'External Channel' },
            date: Math.floor(Date.now() / 1000),
            text: 'External channel reply commenting on alice@gmail.com',
            reply_to_message: {
              message_id: 629,
              chat: { id: -100123456, type: 'supergroup' },
              from: { id: 6029, username: 'victim' },
              text: 'Original with victim@gmail.com and sk_live_1234567890abcdef',
            },
          },
        },
      ],
      {
        db,
        piiRedactionFn: async () => {
          piiDeleteCalled = true;
          return {
            matched: true,
            flags: [],
            redactedText: '',
            deleted: true,
            noticeSent: false,
            noticeMessageId: null,
            cooldownSkipped: false,
            actionId: 1,
          };
        },
      },
    );

    expect(res.buffered).toBe(1);
    expect(piiDeleteCalled).toBe(false);
    expect(store.buffers[0]!.combinedText).not.toContain('alice@gmail.com');
    const storedQuoted = store.buffers[0]!.quotedContextJson?.text ?? '';
    expect(storedQuoted).not.toContain('victim@gmail.com');
    expect(storedQuoted).not.toContain('sk_live_1234567890abcdef');
    expect(storedQuoted).toContain('[redacted-email]');
    expect(storedQuoted).toContain('[redacted-secret]');
  });

  test('flushDueTelegramBuffers hydrates inbound TG photos post-commit and degrades gracefully on error', async () => {
    const store = createInitialStore();
    const db = createInMemorySystemDb(store);
    const t0 = new Date('2026-12-29T10:00:00.000Z');
    const due = new Date('2026-12-29T10:01:00.000Z');
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    store.buffers.push({
      id: 901,
      botId: 10,
      siteId: 1,
      chatId: -100123456,
      topicId: null,
      tgUserId: 7001,
      tgUsername: 'photouser',
      visibility: 'public_group',
      individualSender: true,
      replyToMessageId: null,
      quotedContextJson: null,
      messageIdsJson: [801],
      combinedText: '[Photo/screenshot attached]',
      attachmentsJson: [{ kind: 'photo', fileId: 'tg_photo_ok', mimeType: 'image/jpeg' }],
      state: 'buffering',
      firstSeenAt: t0,
      debounceUntil: due,
      maxHoldUntil: due,
      flushedThreadId: null,
    });

    const flushedOk = await flushDueTelegramBuffers({
      db,
      now: due,
      emitSideEffects: true,
      downloadTelegramFileFn: async () => ({
        bytes: jpgBytes,
        filePath: 'photos/ok.jpg',
        fileSize: jpgBytes.length,
      }),
      putAttachmentFn: async (opts) => ({
        storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${opts.filename}`,
        sha256: 'sha_ok',
        size: opts.body.length,
      }),
    });

    expect(flushedOk.flushed).toBe(1);
    const okMsg = store.messages[0]!;
    expect(okMsg.attachmentsJson).toEqual([
      {
        filename: 'telegram-photo-1.jpg',
        content_type: 'image/jpeg',
        size: jpgBytes.length,
        storage_key: `inbox/1/${okMsg.id}/0-telegram-photo-1.jpg`,
        sha256: 'sha_ok',
        content_id: null,
        disposition: 'inline',
        attachment_error: null,
        tg_file_id: 'tg_photo_ok',
      },
    ]);

    store.buffers.push({
      id: 902,
      botId: 10,
      siteId: 1,
      chatId: -100123456,
      topicId: null,
      tgUserId: 7002,
      tgUsername: 'failuser',
      visibility: 'public_group',
      individualSender: true,
      replyToMessageId: null,
      quotedContextJson: null,
      messageIdsJson: [802],
      combinedText: '[Photo/screenshot attached]',
      attachmentsJson: [{ kind: 'photo', fileId: 'tg_photo_fail', mimeType: 'image/jpeg' }],
      state: 'buffering',
      firstSeenAt: t0,
      debounceUntil: due,
      maxHoldUntil: due,
      flushedThreadId: null,
    });

    const flushedFail = await flushDueTelegramBuffers({
      db,
      now: due,
      emitSideEffects: true,
      downloadTelegramFileFn: async () => {
        throw new Error('telegram_timeout');
      },
      putAttachmentFn: async () => {
        throw new Error('should not be called');
      },
    });

    expect(flushedFail.flushed).toBe(1);
    expect(store.messages).toHaveLength(2);
    expect(store.messages[1]!.attachmentsJson).toBeUndefined();
  });
});
