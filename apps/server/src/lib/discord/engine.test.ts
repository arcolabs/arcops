import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { encryptSlot } from '@/lib/crypto';
import type { DiscordDbHandle } from './ingest';

mock.module('@/db/client', () => ({ db: {} }));
const { ingestDiscordEvent } = await import('./ingest');
const { flushDueDiscordBuffers } = await import('./flush');
const { deliverQueuedDiscordMessage, enforceDiscordAutoReplyCap } = await import('./delivery');

interface Store {
  sites: Array<Record<string, any>>;
  bots: Array<Record<string, any>>;
  seen: Array<{ botId: number; messageId: string; seenAt: Date }>;
  buffers: Array<Record<string, any>>;
  threads: Array<Record<string, any>>;
  messages: Array<Record<string, any>>;
  drafts: Array<Record<string, any>>;
  agentJobs: Array<Record<string, any>>;
  nextId: number;
}

const GUILD_ID = '200000000000000001';
const PUB_CH = '500000000000000001';
const GUARD_CH = '600000000000000001';
const TICKET_CAT = '300000000000000001';
const STAFF_ROLE = '700000000000000001';

function createStore(): Store {
  const now = new Date('2026-12-26T10:00:00.000Z');
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const enc = encryptSlot('DISCORD_TEST_TOKEN');
  return {
    nextId: 100,
    sites: [{ id: 1, orgId: 'org-1', domain: 'piapi.ai' }],
    bots: [
      {
        id: 20,
        orgId: 'org-1',
        siteId: 1,
        botUid: '100000000000000001',
        applicationId: '100000000000000001',
        botUsername: 'piapi_support',
        guildId: GUILD_ID,
        encryptedBotToken: enc.ciphertext,
        ciphertextKeyId: enc.ciphertextKeyId,
        ticketCategoryIdsJson: [TICKET_CAT],
        forumChannelIdsJson: ['400000000000000001'],
        publicChannelIdsJson: [PUB_CH],
        guardOnlyChannelIdsJson: [GUARD_CH],
        ticketPanelChannelId: '300000000000000099',
        staffRoleIdsJson: [STAFF_ROLE],
        trustedRoleIdsJson: ['700000000000000002'],
        adminDiscordUserIdsJson: ['800000000000000001'],
        forbiddenTermsJson: ['internal_codename'],
        autoThreadOnReply: true,
        debounceSecs: 30,
        maxHoldSecs: 90,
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

const dialect = new PgDialect();

function createDb(store: Store): DiscordDbHandle {
  const snakeToCamel = (s: string) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());

  function rowsFor(name: string): Array<Record<string, any>> {
    switch (name) {
      case 'sites':
        return store.sites;
      case 'discord_bots':
        return store.bots;
      case 'discord_messages_seen':
        return store.seen;
      case 'discord_inbound_buffers':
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

  function evalClause(row: Record<string, any>, clause: string, params: unknown[]): boolean {
    const clean = clause.trim();
    if (!clean) return true;
    // Handle channel_context_json->>'channel_id' = $n
    let m = clean.match(/channel_context_json"->>'([^']+)'\s*=\s*\$(\d+)$/i);
    if (m) {
      return row.channelContextJson?.[m[1]] === params[Number(m[2]) - 1];
    }
    if (clean.includes('COALESCE') && clean.includes("'is_thread'")) {
      return Boolean(row.channelContextJson?.is_thread) !== true;
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s+is\s+null$/i);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      return val === null || val === undefined;
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*=\s*\$(\d+)$/);
    if (m) return row[snakeToCamel(m[2])] === params[Number(m[3]) - 1];
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*<>\s*\$(\d+)$/);
    if (m) return row[snakeToCamel(m[2])] !== params[Number(m[3]) - 1];
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*>=\s*\$(\d+)$/);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      const tgt = params[Number(m[3]) - 1];
      return new Date(val).getTime() >= new Date(String(tgt)).getTime();
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*<=\s*\$(\d+)$/);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      const tgt = params[Number(m[3]) - 1];
      return new Date(val).getTime() <= new Date(String(tgt)).getTime();
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s+in\s*\(([^)]+)\)$/i);
    if (m) {
      const vals = [...m[3].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
      return vals.includes(row[snakeToCamel(m[2])]);
    }
    return true;
  }

  function evalSql(row: Record<string, any>, raw: string, params: unknown[]): boolean {
    const cur = stripOuterParens(raw);
    const orParts = splitTopLevel(cur, 'or');
    if (orParts.length > 1) return orParts.some((p) => evalSql(row, p, params));
    const andParts = splitTopLevel(cur, 'and');
    if (andParts.length > 1) return andParts.every((p) => evalSql(row, p, params));
    return evalClause(row, cur, params);
  }

  function matchesWhere(row: Record<string, any>, expr: any): boolean {
    if (!expr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(expr);
    return evalSql(row, rawSql, params);
  }

  const handle: any = {
    async transaction(fn: (tx: any) => Promise<any>) {
      return fn(handle);
    },
    async execute(sqlObj: any) {
      const { sql: rawSql, params } = dialect.sqlToQuery(sqlObj);
      const low = rawSql.toLowerCase();
      if (low.includes('pg_advisory_xact_lock')) return [];
      if (low.includes('from discord_inbound_buffers')) {
        const nowMs = new Date(String(params[0])).getTime();
        const limitNum = Number(params[2] ?? 25);
        return store.buffers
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
            guild_id: b.guildId,
            channel_id: b.channelId,
            parent_channel_id: b.parentChannelId,
            thread_id: b.threadId,
            conversation_key: b.conversationKey,
            visibility: b.visibility,
            discord_user_id: b.discordUserId,
            discord_username: b.discordUsername,
            channel_name: b.channelName,
            thread_title: b.threadTitle,
            reply_to_message_id: b.replyToMessageId,
            quoted_context_json: b.quotedContextJson,
            message_ids_json: b.messageIdsJson,
            combined_text: b.combinedText,
            attachments_json: b.attachmentsJson,
          }));
      }
      return [];
    },
    select(projection?: Record<string, any>) {
      let mainTable = '';
      let joined: string[] = [];
      let whereExpr: any = null;
      let limitCount = Infinity;
      let ordered = false;
      const chain: any = {
        from(t: Table) {
          mainTable = getTableName(t);
          return chain;
        },
        innerJoin(t: Table) {
          joined.push(getTableName(t));
          return chain;
        },
        where(e: any) {
          whereExpr = e;
          return chain;
        },
        orderBy() {
          ordered = true;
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
          if (mainTable === 'inbox_messages' && joined.includes('inbox_threads')) {
            const out = store.messages
              .map((m) => ({
                message: m,
                thread: store.threads.find((t) => t.id === m.threadId),
                site: store.sites.find((s) => s.id === m.siteId),
              }))
              .filter((r) => Boolean(r.thread))
              .filter((r) => {
                if (!whereExpr) return true;
                const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
                const idMatch = params.find((p) => typeof p === 'number');
                if (rawSql.includes('"inbox_messages"."id" =') && idMatch !== undefined) {
                  return r.message.id === idMatch;
                }
                const extMatch = params.find((p) => typeof p === 'string' && p.startsWith('dc:'));
                if (extMatch) return r.message.externalId === extMatch;
                return false;
              })
              .slice(0, limitCount)
              .map((r) => {
                if (projection?.message && projection?.thread) {
                  return {
                    message: r.message,
                    thread: r.thread,
                    domain: r.site?.domain ?? 'piapi.ai',
                  };
                }
                return { threadId: r.message.threadId, conversationKey: r.thread?.conversationKey };
              });
            return Promise.resolve(out).then(resolve);
          }
          let rows = rowsFor(mainTable).filter((r) => matchesWhere(r, whereExpr));
          if (ordered) {
            rows = [...rows].sort((a, b) => {
              const aMs = a.lastMessageAt instanceof Date ? a.lastMessageAt.getTime() : 0;
              const bMs = b.lastMessageAt instanceof Date ? b.lastMessageAt.getTime() : 0;
              return bMs !== aMs ? bMs - aMs : (b.id ?? 0) - (a.id ?? 0);
            });
          }
          return Promise.resolve(rows.slice(0, limitCount)).then(resolve);
        },
      };
      return chain;
    },
    insert(t: Table) {
      const name = getTableName(t);
      let vals: any = null;
      let conflict = false;
      const chain: any = {
        values(v: any) {
          vals = v;
          return chain;
        },
        onConflictDoNothing() {
          conflict = true;
          return chain;
        },
        returning() {
          return exec(true);
        },
        then(resolve: (res: any) => unknown) {
          return exec(false).then(resolve);
        },
      };
      function exec(wantRet: boolean) {
        if (name === 'discord_messages_seen') {
          if (
            conflict &&
            store.seen.some((s) => s.botId === vals.botId && s.messageId === vals.messageId)
          ) {
            return Promise.resolve([]);
          }
          store.seen.push(vals);
          return Promise.resolve(wantRet ? [vals] : undefined);
        }
        if (name === 'inbox_messages' && conflict && vals.externalId) {
          if (store.messages.some((m) => m.externalId === vals.externalId))
            return Promise.resolve([]);
        }
        const row = { id: ++store.nextId, ...vals };
        rowsFor(name).push(row);
        return Promise.resolve(wantRet ? [row] : undefined);
      }
      return chain;
    },
    update(t: Table) {
      const name = getTableName(t);
      let setVals: Record<string, any> = {};
      let whereExpr: any = null;
      const chain: any = {
        set(v: Record<string, any>) {
          setVals = v;
          return chain;
        },
        where(e: any) {
          whereExpr = e;
          return chain;
        },
        returning() {
          return exec(true);
        },
        then(resolve: (res: any) => unknown) {
          return exec(false).then(resolve);
        },
      };
      function exec(wantRet: boolean) {
        const updated: any[] = [];
        for (const r of rowsFor(name)) {
          if (matchesWhere(r, whereExpr)) {
            for (const [k, v] of Object.entries(setVals)) {
              if (v && typeof v === 'object' && 'queryChunks' in v) {
                const q = dialect.sqlToQuery(v as any);
                if (q.sql.toLowerCase().includes('greatest')) {
                  const cand = new Date(String(q.params[0]));
                  r[k] = cand.getTime() > new Date(r[k]).getTime() ? cand : r[k];
                }
              } else {
                r[k] = v;
              }
            }
            updated.push(r);
          }
        }
        return Promise.resolve(wantRet ? updated : undefined);
      }
      return chain;
    },
  };
  return handle as DiscordDbHandle;
}

describe('Discord ingest, flush & Option B auto-thread delivery', () => {
  test('guard_only fires hooks without creating buffers/threads, and piiHook redacts public_flat text', async () => {
    const store = createStore();
    const db = createDb(store);
    const now = new Date('2026-12-26T10:00:00.000Z');
    let modCalled = 0;

    const guardRes = await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000001',
        channel_id: GUARD_CH,
        guild_id: GUILD_ID,
        author: { id: '5001', username: 'spammer' },
        content: 'free money',
      },
      { id: GUARD_CH, type: 0, guild_id: GUILD_ID, name: 'please_read' },
      {
        db,
        now,
        hooks: {
          moderationHook: async () => {
            modCalled += 1;
            return { handled: true };
          },
        },
      },
    );
    expect(guardRes.kind).toBe('guard_only');
    expect(modCalled).toBe(1);
    expect(store.buffers).toHaveLength(0);

    // Duplicate replay is skipped cleanly
    const dup = await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000001',
        channel_id: GUARD_CH,
        guild_id: GUILD_ID,
        author: { id: '5001', username: 'spammer' },
        content: 'free money',
      },
      { id: GUARD_CH, type: 0, guild_id: GUILD_ID, name: 'please_read' },
      { db, now },
    );
    expect(dup.kind).toBe('deduped');

    // Public flat with PII redaction stores redacted text only
    const pubRes = await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000002',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '5002', username: 'alice' },
        content: 'My key is sk-secret12345678',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      {
        db,
        now,
        hooks: {
          piiHook: async () => ({ redactedText: 'My key is [REDACTED]', deleted: true }),
        },
      },
    );
    expect(pubRes.kind).toBe('buffered');
    expect(store.buffers[0]!.combinedText).toBe('My key is [REDACTED]');
  });

  test('low-signal greetings hold 180s and drop cleanly, while 4h reopen window reopens non-spam closed thread', async () => {
    const store = createStore();
    const db = createDb(store);
    const t0 = new Date('2026-12-26T11:00:00.000Z');

    // Standalone greeting in public_flat holds for 180s
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000010',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '6001', username: 'greeter' },
        content: 'hi 👋',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      { db, now: t0 },
    );
    expect(store.buffers[0]!.debounceUntil.toISOString()).toBe('2026-12-26T11:03:00.000Z');
    await flushDueDiscordBuffers({
      db,
      now: new Date(t0.getTime() + 185_000),
      emitSideEffects: false,
    });
    expect(store.buffers[0]!.state).toBe('done');
    expect(store.buffers[0]!.flushedThreadId).toBeNull();
    expect(store.threads).toHaveLength(0);

    // Recent closed non-spam thread reopens cleanly
    store.threads.push({
      id: 301,
      siteId: 1,
      channel: 'discord',
      visibility: 'public_group',
      conversationKey: `dc:ch:${PUB_CH}:6002`,
      externalSenderId: '6002',
      externalSenderHandle: '@alice',
      channelContextJson: { guild_id: GUILD_ID, channel_id: PUB_CH, is_thread: false, bot_id: 20 },
      status: 'closed',
      classification: null,
      snoozedUntil: null,
      unreadForOps: false,
      lastMessageAt: new Date(t0.getTime() - 2 * 60 * 60 * 1000),
      createdAt: new Date(t0.getTime() - 4 * 60 * 60 * 1000),
    });
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000011',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '6002', username: 'alice' },
        content: 'Still getting 401 on retry',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      { db, now: t0 },
    );
    const flushed = await flushDueDiscordBuffers({
      db,
      now: new Date(t0.getTime() + 60_000),
      emitSideEffects: false,
    });
    expect(flushed.threadsReused).toBe(1);
    expect(store.threads[0]!.status).toBe('open');
    expect(store.threads[0]!.unreadForOps).toBe(true);
  });

  test('staff_takeover cancels jobs/drafts and preserves newer buffers on delayed delivery', async () => {
    const store = createStore();
    const db = createDb(store);
    const adminTime = new Date('2026-12-26T12:00:00.000Z');
    const deliveredAt = new Date('2026-12-26T12:01:00.000Z');

    store.threads.push({
      id: 401,
      siteId: 1,
      channel: 'discord',
      visibility: 'public_group',
      conversationKey: `dc:ch:${PUB_CH}:7001`,
      channelContextJson: { guild_id: GUILD_ID, channel_id: PUB_CH, is_thread: false, bot_id: 20 },
      status: 'open',
      humanTakeoverUntil: null,
      unreadForOps: true,
      lastMessageAt: new Date(adminTime.getTime() - 60_000),
      createdAt: new Date(adminTime.getTime() - 120_000),
    });
    store.drafts.push({ id: 1, threadId: 401, approvalStatus: 'pending_approval' });
    store.agentJobs.push({ id: 2, threadId: 401, status: 'running', leaseToken: 'tok' });
    store.buffers.push({
      id: 3,
      botId: 20,
      siteId: 1,
      channelId: PUB_CH,
      conversationKey: `dc:ch:${PUB_CH}:7001`,
      messageIdsJson: ['1320000000000000501'],
      combinedText: 'Follow up after admin spoke',
      state: 'buffering',
      debounceUntil: deliveredAt,
      maxHoldUntil: deliveredAt,
    });

    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000500',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '999', username: 'staff_sam' },
        member: { roles: [STAFF_ROLE] },
        timestamp: adminTime.toISOString(),
        content: 'We checked your workspace',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      { db, now: deliveredAt },
    );

    expect(store.threads[0]!.humanTakeoverUntil).not.toBeNull();
    expect(store.drafts[0]!.approvalStatus).toBe('rejected');
    expect(store.agentJobs[0]!.status).toBe('canceled');
    // Newer buffer 501 > admin 500 must stay buffering!
    expect(store.buffers[0]!.state).toBe('buffering');
  });

  test('Option B delivery creates thread on public_flat reply and falls back cleanly on 160004/50013', async () => {
    const store = createStore();
    const db = createDb(store);
    const now = new Date('2026-12-26T13:00:00.000Z');

    store.threads.push({
      id: 501,
      siteId: 1,
      channel: 'discord',
      visibility: 'public_group',
      conversationKey: `dc:ch:${PUB_CH}:8001`,
      channelContextJson: {
        guild_id: GUILD_ID,
        channel_id: PUB_CH,
        is_thread: false,
        bot_id: 20,
        last_inbound_message_id: '1320000000000000800',
      },
      subject: 'API billing help',
      status: 'waiting',
      humanTakeoverUntil: null,
      lastMessageAt: now,
    });
    store.messages.push({
      id: 601,
      threadId: 501,
      siteId: 1,
      direction: 'inbound',
      bodyText: 'Question',
    });
    store.messages.push({
      id: 602,
      threadId: 501,
      siteId: 1,
      direction: 'outbound',
      bodyText: 'Please check your dashboard.',
      channelMetaJson: {},
    });

    const urls: string[] = [];
    const okRes = await deliverQueuedDiscordMessage({
      db,
      siteId: 1,
      messageId: 602,
      providerBindingKey: 'dcbot:20:100000000000000001',
      deliveryUid: 'dl_dc_1',
      headers: {},
      now,
      clientOpts: {
        fetchFn: async (url) => {
          urls.push(String(url));
          if (String(url).endsWith('/threads')) {
            return new Response(JSON.stringify({ id: '990001', type: 11, parent_id: PUB_CH }), {
              status: 201,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: '990002', channel_id: '990001' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });
    expect(okRes.providerMessageId).toBe('dc:100000000000000001:990001:990002');
    expect(store.threads[0]!.conversationKey).toBe('dc:thread:990001');
    expect(store.threads[0]!.channelContextJson.is_thread).toBe(true);
    expect(urls[0]).toContain('/messages/1320000000000000800/threads');
    expect(urls[1]).toContain('/channels/990001/messages');

    // Reset to non-thread and simulate 160004 (already has thread) -> falls back to inline reply
    store.threads[0]!.conversationKey = `dc:ch:${PUB_CH}:8001`;
    store.threads[0]!.channelContextJson.is_thread = false;
    store.threads[0]!.channelContextJson.thread_id = null;

    let fallbackPayload: Record<string, unknown> = {};
    const fbRes = await deliverQueuedDiscordMessage({
      db,
      siteId: 1,
      messageId: 602,
      providerBindingKey: 'dcbot:20:100000000000000001',
      deliveryUid: 'dl_dc_2',
      headers: {},
      now,
      clientOpts: {
        fetchFn: async (url, init) => {
          if (String(url).endsWith('/threads')) {
            return new Response(
              JSON.stringify({ code: 160004, message: 'Thread already exists' }),
              {
                status: 400,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          fallbackPayload = JSON.parse(String(init?.body ?? '{}'));
          return new Response(JSON.stringify({ id: '990003', channel_id: PUB_CH }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });
    expect(fbRes.providerMessageId).toBe(`dc:100000000000000001:${PUB_CH}:990003`);
    expect(fallbackPayload.message_reference).toEqual({
      message_id: '1320000000000000800',
      fail_if_not_exists: false,
    });
  });

  test('B2: enforceDiscordAutoReplyCap aliases m.id <> in raw SQL instead of inbox_messages.id', async () => {
    let capturedSql = '';
    const fakeDb: any = {
      async execute(q: any) {
        capturedSql = dialect.sqlToQuery(q).sql;
        return [{ cnt: 0 }];
      },
    };
    await enforceDiscordAutoReplyCap({
      db: fakeDb,
      siteId: 1,
      channelId: PUB_CH,
      humanTakeoverUntil: null,
      excludeMessageId: 777,
    });
    expect(capturedSql).toContain('m.id <>');
    expect(capturedSql).not.toContain('"inbox_messages"."id"');
  });

  test('B4: explicit staff reply to msg 499 does not cancel mixed buffer [499, 501] when staff msg is 500', async () => {
    const store = createStore();
    const db = createDb(store);
    const now = new Date('2026-12-26T14:00:00.000Z');

    store.buffers.push({
      id: 801,
      botId: 20,
      siteId: 1,
      channelId: PUB_CH,
      conversationKey: `dc:ch:${PUB_CH}:9001`,
      messageIdsJson: ['1320000000000000499', '1320000000000000501'],
      combinedText: 'first\nsecond after staff spoke',
      state: 'buffering',
      debounceUntil: now,
      maxHoldUntil: now,
      flushedThreadId: null,
    });

    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000500',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '999', username: 'staff_sam' },
        member: { roles: [STAFF_ROLE] },
        message_reference: { message_id: '1320000000000000499' },
        content: 'Reply to first message only',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      { db, now },
    );

    expect(store.buffers[0]!.state).toBe('buffering');
  });

  test('B5: multi-user thread buffers keep distinct (discordUserId, discordUsername) rows', async () => {
    const store = createStore();
    const db = createDb(store);
    const now = new Date('2026-12-26T15:00:00.000Z');
    const threadCh = {
      id: '410000000000000001',
      type: 11,
      guild_id: GUILD_ID,
      parent_id: '400000000000000001',
      name: 'Bug report',
    };

    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000601',
        channel_id: threadCh.id,
        guild_id: GUILD_ID,
        author: { id: '8101', username: 'alice' },
        content: 'I see this error too',
      },
      threadCh,
      { db, now },
    );
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000602',
        channel_id: threadCh.id,
        guild_id: GUILD_ID,
        author: { id: '8102', username: 'bob' },
        content: 'Same problem on macOS',
      },
      threadCh,
      { db, now: new Date(now.getTime() + 5_000) },
    );

    expect(store.buffers).toHaveLength(2);
    expect(store.buffers.find((b) => b.discordUserId === '8101')?.discordUsername).toBe('alice');
    expect(store.buffers.find((b) => b.discordUserId === '8102')?.discordUsername).toBe('bob');

    // Flushing both buffers preserves the original opener's (externalSenderId, externalSenderHandle)
    // pair on the thread while each message records its own sender accurately.
    const flushed = await flushDueDiscordBuffers({
      db,
      now: new Date(now.getTime() + 60_000),
      emitSideEffects: false,
    });
    expect(flushed.threadsCreated).toBe(1);
    expect(flushed.threadsReused).toBe(1);
    expect(store.threads).toHaveLength(1);
    expect(store.threads[0]!.externalSenderId).toBe('8101');
    expect(store.threads[0]!.externalSenderHandle).toBe('@alice');
    expect(store.messages).toHaveLength(2);
    expect(
      store.messages.find((m) => m.senderHandle === '@alice')?.channelMetaJson.dc_user_id,
    ).toBe('8101');
    expect(store.messages.find((m) => m.senderHandle === '@bob')?.channelMetaJson.dc_user_id).toBe(
      '8102',
    );
  });

  test('D2: public_group scrubs PII in body and quoted excerpt while leaving $10/credits untouched and skipping private tickets', async () => {
    const store = createStore();
    const db = createDb(store);
    const now = new Date('2026-12-26T16:00:00.000Z');
    const policy = {
      mode: 'semi_auto' as const,
      piiAutoRedact: true,
      autoTimeoutThreshold: 0.95,
      flagReviewThreshold: 0.75,
    };

    const piiCalls: string[] = [];
    const modCalls: Array<{ routeMode: string; text: string }> = [];

    // Public message with secret + quoted email + $10 question
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000701',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '9101', username: 'alice' },
        content: 'My key sk-1234567890abcdef123456 and why is my $10 plan 100 credits?',
        message_reference: { message_id: '1320000000000000700' },
        referenced_message: {
          id: '1320000000000000700',
          channel_id: PUB_CH,
          author: { id: '9102', username: 'bob' },
          content: 'Email me at bob@gmail.com',
        },
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      {
        db,
        now,
        moderationPolicy: policy,
        piiRedactionFn: async (inp) => {
          piiCalls.push(inp.messageId);
          return {
            matched: true,
            flags: ['secret'],
            deleted: true,
            noticeSent: true,
            noticeChannelId: inp.channelId,
            noticeMessageId: 'n1',
            cooldownSkipped: false,
            actionId: 1,
            redactedText: inp.text,
          };
        },
        moderationFn: async (inp) => {
          modCalls.push({ routeMode: inp.routeMode, text: inp.currentText });
          return { outcome: 'skipped_unconfigured' };
        },
      },
    );

    expect(piiCalls).toEqual(['1320000000000000701']);
    expect(modCalls).toHaveLength(1);
    expect(store.buffers[0]!.combinedText).not.toContain('sk-1234567890abcdef123456');
    expect(store.buffers[0]!.combinedText).toContain('$10');
    expect(store.buffers[0]!.combinedText).toContain('100 credits');
    expect(store.buffers[0]!.quotedContextJson?.text).not.toContain('bob@gmail.com');

    // Private ticket channel is NEVER redacted or moderated
    const ticketCh = {
      id: '310000000000000001',
      type: 0,
      guild_id: GUILD_ID,
      parent_id: TICKET_CAT,
      name: 'ticket-001',
    };
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000702',
        channel_id: ticketCh.id,
        guild_id: GUILD_ID,
        author: { id: '9101', username: 'alice' },
        content: 'My email is alice@gmail.com and key sk-1234567890abcdef123456',
      },
      ticketCh,
      {
        db,
        now,
        moderationPolicy: policy,
        piiRedactionFn: async () => {
          throw new Error('must not run on private ticket');
        },
        moderationFn: async () => {
          throw new Error('must not run on private ticket');
        },
      },
    );
    expect(store.buffers[1]!.combinedText).toContain('alice@gmail.com');
    expect(store.buffers[1]!.combinedText).toContain('sk-1234567890abcdef123456');

    // guard_only rogue thread calls moderationFn without creating buffers
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000703',
        channel_id: '610000000000000001',
        guild_id: GUILD_ID,
        author: { id: '9199', username: 'spammer' },
        content: 'Free crypto here!',
      },
      {
        id: '610000000000000001',
        type: 11,
        guild_id: GUILD_ID,
        parent_id: GUARD_CH,
        name: 'Airdrop thread',
      },
      {
        db,
        now,
        moderationPolicy: policy,
        moderationFn: async (inp) => {
          modCalls.push({ routeMode: inp.routeMode, text: inp.currentText });
          return { outcome: 'skipped_unconfigured' };
        },
      },
    );
    expect(modCalls).toHaveLength(2);
    expect(modCalls[1]!.routeMode).toBe('guard_only');
    expect(store.buffers).toHaveLength(2);
  });

  test('D2: policy lookup DB error skips destructive Discord calls but still scrubs local PII; timed_out skips buffering', async () => {
    const store = createStore();
    const baseDb = createDb(store) as any;
    const failingDb: any = {
      ...baseDb,
      select(proj?: any) {
        const chain = baseDb.select(proj);
        const origFrom = chain.from.bind(chain);
        chain.from = (t: Table) => {
          if (getTableName(t) === 'site_agent_policies') {
            chain.then = (_res: any, rej: any) => rej(new Error('policy timeout'));
            return chain;
          }
          return origFrom(t);
        };
        return chain;
      },
    };
    const now = new Date('2026-12-26T17:00:00.000Z');
    await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000710',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '9201', username: 'carol' },
        content: 'Secret sk-abcdef1234567890abcdef',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      {
        db: failingDb,
        now,
        piiRedactionFn: async () => {
          throw new Error('must not call Discord API on policy load error');
        },
        moderationFn: async () => {
          throw new Error('must not call moderation on policy load error');
        },
      },
    );
    expect(store.buffers[0]!.combinedText).not.toContain('sk-abcdef1234567890abcdef');

    // timed_out returns moderated and skips buffering
    const modRes = await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000711',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '9202', username: 'spam' },
        content: 'DM me for cheap API',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      {
        db: baseDb,
        now,
        moderationPolicy: {
          mode: 'semi_auto',
          piiAutoRedact: true,
          autoTimeoutThreshold: 0.95,
          flagReviewThreshold: 0.75,
        },
        moderationFn: async () => ({
          outcome: 'timed_out',
          source: 'decision_model',
          action: 'delete_and_timeout_24h',
          status: 'applied',
          deletedMessageIds: ['1320000000000000711'],
          actionId: 99,
        }),
      },
    );
    expect(modRes.kind).toBe('moderated');
    expect(store.buffers).toHaveLength(1);
  });

  test('B5 & B10: paused bot ignored at ingest entry; guild mismatch rejected non-retryably on delivery', async () => {
    const store = createStore();
    store.bots[0]!.status = 'paused';
    const db = createDb(store);
    const now = new Date('2026-12-26T18:00:00.000Z');
    const pausedRes = await ingestDiscordEvent(
      20,
      {
        id: '1320000000000000799',
        channel_id: PUB_CH,
        guild_id: GUILD_ID,
        author: { id: '9202', username: 'spam' },
        content: 'test',
      },
      { id: PUB_CH, type: 0, guild_id: GUILD_ID, name: 'support' },
      { db, now },
    );
    expect(pausedRes).toEqual({ botId: 20, kind: 'ignored', reason: 'bot_paused' });

    // Re-activate bot bound to a NEW guild; delivery for old guild thread must fail non-retryably
    store.bots[0]!.status = 'active';
    store.bots[0]!.guildId = '999999999999999999';
    store.threads.push({
      id: 701,
      siteId: 1,
      channel: 'discord',
      visibility: 'public_group',
      conversationKey: `dc:ch:${PUB_CH}:9301`,
      channelContextJson: {
        guild_id: GUILD_ID,
        channel_id: PUB_CH,
        is_thread: false,
        bot_id: 20,
      },
      status: 'waiting',
      lastMessageAt: now,
    });
    store.messages.push({
      id: 801,
      threadId: 701,
      siteId: 1,
      direction: 'outbound',
      bodyText: 'Should not send to old guild',
      channelMetaJson: {},
    });
    await expect(
      deliverQueuedDiscordMessage({
        db,
        siteId: 1,
        messageId: 801,
        providerBindingKey: 'dcbot:20:100000000000000001',
        deliveryUid: 'dl_dc_mismatch',
        headers: {},
        now,
      }),
    ).rejects.toMatchObject({
      code: 'discord_guild_mismatch',
      retryable: false,
    });
  });
});
