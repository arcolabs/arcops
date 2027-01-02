import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { encryptSlot } from '@/lib/crypto';
import type { DiscordDbHandle } from './ingest';
import type { DiscordInteraction } from './client';

mock.module('@/db/client', () => ({ db: {} }));

const {
  archiveDiscordTicketThread,
  buildTicketOpenModalPayload,
  buildTicketPanelPayload,
  buildTicketSummaryPayload,
  DISCORD_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
  DISCORD_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
  DISCORD_CALLBACK_MODAL,
  DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
  DISCORD_INTERACTION_TYPE_MODAL_SUBMIT,
  DISCORD_MESSAGE_FLAG_EPHEMERAL,
  extractTicketModalValues,
  formatTicketThreadName,
  handleDiscordInteraction,
  parseCloseTicketCustomId,
  publishTicketPanel,
  TICKET_CLOSE_CUSTOM_ID,
  TICKET_MODAL_SUBMIT_CUSTOM_ID,
  TICKET_PANEL_OPEN_CUSTOM_ID,
} = await import('./tickets');
const { createDiscordBotTicketPanelHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/ticket-panel');
const { createPrivateThread, archiveAndLockThread } = await import('./client');

const GUILD_ID = '200000000000000001';
const PANEL_CH_ID = '300000000000000099';
const THREAD_ID = '900000000000000123';
const OPENER_ID = '500000000000000111';
const OTHER_USER_ID = '500000000000000222';
const STAFF_USER_ID = '800000000000000001';
const STAFF_ROLE_ID = '700000000000000001';
const APP_ID = '100000000000000001';

interface TicketStore {
  bots: Array<Record<string, any>>;
  threads: Array<Record<string, any>>;
  messages: Array<Record<string, any>>;
  drafts: Array<Record<string, any>>;
  agentJobs: Array<Record<string, any>>;
  nextId: number;
}

function createStore(botOverrides: Record<string, any> = {}): TicketStore {
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const enc = encryptSlot('DISCORD_TEST_TOKEN');
  const now = new Date('2026-12-28T09:00:00.000Z');
  return {
    nextId: 10,
    bots: [
      {
        id: 20,
        orgId: 'org-1',
        siteId: 1,
        botUid: APP_ID,
        applicationId: APP_ID,
        botUsername: 'arcops_bot',
        guildId: GUILD_ID,
        encryptedBotToken: enc.ciphertext,
        ciphertextKeyId: enc.ciphertextKeyId,
        ticketCategoryIdsJson: ['300000000000000001'],
        forumChannelIdsJson: [],
        publicChannelIdsJson: [],
        guardOnlyChannelIdsJson: [],
        ticketPanelChannelId: PANEL_CH_ID,
        staffRoleIdsJson: [STAFF_ROLE_ID],
        trustedRoleIdsJson: [],
        adminDiscordUserIdsJson: [STAFF_USER_ID],
        forbiddenTermsJson: [],
        autoThreadOnReply: true,
        debounceSecs: 30,
        maxHoldSecs: 90,
        status: 'active',
        lastError: null,
        createdAt: now,
        updatedAt: now,
        ...botOverrides,
      },
    ],
    threads: [],
    messages: [],
    drafts: [],
    agentJobs: [],
  };
}

const dialect = new PgDialect();

function createFakeDb(store: TicketStore): DiscordDbHandle {
  const snakeToCamel = (s: string) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());

  function rowsFor(name: string): Array<Record<string, any>> {
    switch (name) {
      case 'discord_bots':
        return store.bots;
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

  function evalCond(row: Record<string, any>, raw: string, params: unknown[]): boolean {
    let s = raw.trim();
    while (s.startsWith('(') && s.endsWith(')')) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < s.length - 1; i++) {
        if (s[i] === '(') depth++;
        else if (s[i] === ')') depth--;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      s = s.slice(1, -1).trim();
    }

    const andParts = splitTopLevel(s, 'and');
    if (andParts.length > 1) return andParts.every((p) => evalCond(row, p, params));

    const orParts = splitTopLevel(s, 'or');
    if (orParts.length > 1) return orParts.some((p) => evalCond(row, p, params));

    let m = s.match(/^"[^"]+"\."([^"]+)"\s*=\s*\$(\d+)$/);
    if (m) return row[snakeToCamel(m[1]!)] === params[Number(m[2]) - 1];

    m = s.match(/^"[^"]+"\."([^"]+)"\s+in\s*\(([^)]+)\)$/i);
    if (m) {
      const col = snakeToCamel(m[1]!);
      const idxs = [...m[2]!.matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
      return idxs.includes(row[col]);
    }

    m = s.match(/^"[^"]+"\."([^"]+)"\s+is\s+null$/i);
    if (m) return row[snakeToCamel(m[1]!)] == null;

    m = s.match(/^"[^"]+"\."([^"]+)"\s+is\s+not\s+null$/i);
    if (m) return row[snakeToCamel(m[1]!)] != null;

    return true;
  }

  function matches(row: Record<string, any>, expr: any): boolean {
    if (!expr) return true;
    const { sql, params } = dialect.sqlToQuery(expr);
    return evalCond(row, sql, params);
  }

  function makeExecutor(): any {
    const exec: any = {
      async transaction(fn: (tx: any) => Promise<any>) {
        return fn(exec);
      },
      async execute(q: any) {
        const { sql } = dialect.sqlToQuery(q);
        if (/count\(\*\)/i.test(sql)) {
          const unread = store.threads.filter(
            (t) => t.unreadForOps && t.status !== 'closed',
          ).length;
          return [{ unread }];
        }
        return [];
      },
      select() {
        let tbl = '';
        let whereExpr: any = null;
        let maxRows: number | null = null;
        const ch: any = {
          from(t: Table) {
            tbl = getTableName(t);
            return ch;
          },
          where(e: any) {
            whereExpr = e;
            return ch;
          },
          orderBy() {
            return ch;
          },
          limit(n: number) {
            maxRows = n;
            return ch;
          },
          then(resolve: any, reject: any) {
            let rows = rowsFor(tbl).filter((r) => matches(r, whereExpr));
            if (maxRows !== null) rows = rows.slice(0, maxRows);
            return Promise.resolve(rows).then(resolve, reject);
          },
        };
        return ch;
      },
      insert(t: Table) {
        const tbl = getTableName(t);
        let vals: any = null;
        let ignoreDup = false;
        const ch: any = {
          values(v: any) {
            vals = v;
            return ch;
          },
          onConflictDoNothing() {
            ignoreDup = true;
            return ch;
          },
          returning() {
            const target = rowsFor(tbl);
            if (
              ignoreDup &&
              tbl === 'inbox_messages' &&
              target.some((r) => r.externalId === vals.externalId)
            ) {
              return Promise.resolve([]);
            }
            const row = { id: store.nextId++, ...vals };
            target.push(row);
            return Promise.resolve([row]);
          },
          then(resolve: any, reject: any) {
            return ch.returning().then(resolve, reject);
          },
        };
        return ch;
      },
      update(t: Table) {
        const tbl = getTableName(t);
        let setVals: Record<string, any> = {};
        let whereExpr: any = null;
        const ch: any = {
          set(v: Record<string, any>) {
            setVals = v;
            return ch;
          },
          where(e: any) {
            whereExpr = e;
            return ch;
          },
          returning() {
            const updated = rowsFor(tbl)
              .filter((r) => matches(r, whereExpr))
              .map((r) => {
                Object.assign(r, setVals);
                return r;
              });
            return Promise.resolve(updated);
          },
          then(resolve: any, reject: any) {
            return ch.returning().then(resolve, reject);
          },
        };
        return ch;
      },
    };
    return exec;
  }

  return makeExecutor() as DiscordDbHandle;
}

interface RecordedCall {
  method: string;
  url: string;
  body: any;
  auth: string | null;
}

function makeMockFetch(handlers?: (req: RecordedCall) => Response | null): {
  fetchFn: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchFn: typeof fetch = (async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    const rec: RecordedCall = {
      method,
      url,
      body,
      auth: headers.get('authorization'),
    };
    calls.push(rec);
    const custom = handlers?.(rec);
    if (custom) return custom;
    if (method === 'POST' && url.endsWith('/threads')) {
      return new Response(
        JSON.stringify({
          id: THREAD_ID,
          type: 12,
          parent_id: PANEL_CH_ID,
          name: body?.name ?? 'ticket-billing',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'PUT' && url.includes('/thread-members/')) {
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url.endsWith('/messages')) {
      return new Response(JSON.stringify({ id: '777000000000000001' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'PATCH' && url.endsWith(`/channels/${THREAD_ID}`)) {
      return new Response(
        JSON.stringify({
          id: THREAD_ID,
          type: 12,
          thread_metadata: { archived: true, locked: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/interactions/') && url.endsWith('/callback')) {
      return new Response(null, { status: 204 });
    }
    if (url.includes('/webhooks/') && url.endsWith('/messages/@original')) {
      return new Response(JSON.stringify({ id: '888000000000000001' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

function mockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 200,
    body: null,
    headers: {},
  };
  return {
    out,
    res: {
      setHeader(k: string, v: string) {
        out.headers[k] = v;
      },
      status(code: number) {
        out.statusCode = code;
        return this;
      },
      json(body: any) {
        out.body = body;
        return this;
      },
    } as any,
  };
}

describe('Discord private ticket helpers', () => {
  test('builds panel, modal, and summary payloads with exact custom IDs', () => {
    const panel = buildTicketPanelPayload();
    expect(panel.embeds[0]?.title).toBe('Support Tickets');
    expect(panel.components[0]?.components[0]).toMatchObject({
      type: 2,
      custom_id: TICKET_PANEL_OPEN_CUSTOM_ID,
      label: 'Create Ticket',
    });

    const modal = buildTicketOpenModalPayload();
    expect(modal.type).toBe(DISCORD_CALLBACK_MODAL);
    expect(modal.data.custom_id).toBe(TICKET_MODAL_SUBMIT_CUSTOM_ID);

    const summary = buildTicketSummaryPayload({
      userId: OPENER_ID,
      issueType: 'Billing',
      description: 'Charged twice on invoice #42',
      taskId: 'task_abc123',
      threadId: THREAD_ID,
    });
    expect(summary.content).toContain(`<@${OPENER_ID}>`);
    expect(summary.embeds[0]?.fields).toEqual([
      { name: 'Issue Type', value: 'Billing', inline: true },
      { name: 'Task ID', value: 'task_abc123', inline: true },
      { name: 'Description', value: 'Charged twice on invoice #42', inline: false },
    ]);
    expect(summary.components[0]?.components[0]).toMatchObject({
      type: 2,
      style: 4,
      label: 'Close Ticket',
      custom_id: TICKET_CLOSE_CUSTOM_ID,
    });
  });

  test('extracts modal field values, parses close custom IDs, and formats thread names', () => {
    const interaction: DiscordInteraction = {
      id: 'i1',
      application_id: APP_ID,
      type: DISCORD_INTERACTION_TYPE_MODAL_SUBMIT,
      token: 'tok',
      data: {
        custom_id: TICKET_MODAL_SUBMIT_CUSTOM_ID,
        components: [
          {
            type: 1,
            components: [{ custom_id: 'issue_type', value: '  API Error  ' }],
          } as any,
          {
            type: 18,
            component: { custom_id: 'description', value: '  500 on /v1/jobs  ' },
          } as any,
          {
            type: 1,
            components: [{ custom_id: 'task_id', value: '   ' }],
          } as any,
        ],
      },
    };
    expect(extractTicketModalValues(interaction)).toEqual({
      issueType: 'API Error',
      description: '500 on /v1/jobs',
      taskId: null,
    });

    expect(parseCloseTicketCustomId('arcops:ticket:close')).toEqual({
      matched: true,
      threadId: null,
    });
    expect(parseCloseTicketCustomId(`arcops:ticket:close:${THREAD_ID}`)).toEqual({
      matched: true,
      threadId: THREAD_ID,
    });
    expect(parseCloseTicketCustomId('other:button')).toEqual({
      matched: false,
      threadId: null,
    });
    expect(formatTicketThreadName('Billing Issue!', 'Alice_Dev', OPENER_ID)).toBe(
      'ticket-billing-issue-alice-dev',
    );
  });

  test('createPrivateThread enforces GUILD_PRIVATE_THREAD (type 12) and invitable: false', async () => {
    const { fetchFn, calls } = makeMockFetch();
    await createPrivateThread('BOT_TOK', PANEL_CH_ID, { name: 'ticket-test' }, { fetchFn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toEndWith(`/channels/${PANEL_CH_ID}/threads`);
    expect(calls[0]?.body).toMatchObject({
      name: 'ticket-test',
      type: 12,
      invitable: false,
      auto_archive_duration: 1440,
    });
  });

  test('archiveAndLockThread patches archived=true and locked=true', async () => {
    const { fetchFn, calls } = makeMockFetch();
    await archiveAndLockThread('BOT_TOK', THREAD_ID, { fetchFn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toEndWith(`/channels/${THREAD_ID}`);
    expect(calls[0]?.body).toEqual({ archived: true, locked: true });
  });

  test('publishTicketPanel posts embed and Create Ticket button', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const res = await publishTicketPanel({
      token: 'BOT_TOK',
      channelId: PANEL_CH_ID,
      title: 'Need Help?',
      buttonLabel: 'Open Ticket',
      clientOpts: { fetchFn },
    });
    expect(res).toEqual({ channelId: PANEL_CH_ID, messageId: '777000000000000001' });
    expect(calls[0]?.body.embeds[0].title).toBe('Need Help?');
    expect(calls[0]?.body.components[0].components[0]).toMatchObject({
      label: 'Open Ticket',
      custom_id: TICKET_PANEL_OPEN_CUSTOM_ID,
    });
  });
});

describe('Discord INTERACTION_CREATE ticket lifecycle', () => {
  test('ignores wrong-guild and paused-bot interactions', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const { fetchFn, calls } = makeMockFetch();

    const wrongGuild = await handleDiscordInteraction(
      20,
      {
        id: 'i-wrong',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: '999999999999999999',
        data: { custom_id: TICKET_PANEL_OPEN_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(wrongGuild).toMatchObject({ handled: false, reason: 'wrong_guild' });

    store.bots[0]!.status = 'paused';
    const paused = await handleDiscordInteraction(
      20,
      {
        id: 'i-paused',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: GUILD_ID,
        data: { custom_id: TICKET_PANEL_OPEN_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(paused).toMatchObject({ handled: false, reason: 'bot_paused' });
    expect(calls).toHaveLength(0);
  });

  test('open button click returns modal (type 9) and errors ephemerally when panel channel unset', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const { fetchFn, calls } = makeMockFetch();

    const res = await handleDiscordInteraction(
      20,
      {
        id: 'i-open',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok-open',
        guild_id: GUILD_ID,
        member: { user: { id: OPENER_ID, username: 'alice' }, roles: [] },
        data: { custom_id: TICKET_PANEL_OPEN_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(res).toEqual({ handled: true, action: 'open_modal' });
    expect(calls[0]?.url).toEndWith('/interactions/i-open/tok-open/callback');
    expect(calls[0]?.auth).toBeNull();
    expect(calls[0]?.body.type).toBe(DISCORD_CALLBACK_MODAL);
    expect(calls[0]?.body.data.custom_id).toBe(TICKET_MODAL_SUBMIT_CUSTOM_ID);

    store.bots[0]!.ticketPanelChannelId = null;
    const missingPanel = await handleDiscordInteraction(
      20,
      {
        id: 'i-open-2',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok-open-2',
        guild_id: GUILD_ID,
        data: { custom_id: TICKET_PANEL_OPEN_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(missingPanel).toMatchObject({
      handled: true,
      action: 'error_responded',
      reason: 'panel_channel_missing',
    });
    expect(calls[1]?.body).toMatchObject({
      type: DISCORD_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
    });
  });

  test('modal submit creates private thread (invitable: false), adds user, posts summary, and ingests Inbox ticket', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const { fetchFn, calls } = makeMockFetch();
    const emitted: Array<{ evt: string; payload: any }> = [];
    const published: Array<any> = [];
    let autoDraftCount = 0;

    const res = await handleDiscordInteraction(
      20,
      {
        id: 'i-modal',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MODAL_SUBMIT,
        token: 'tok-modal',
        guild_id: GUILD_ID,
        member: { user: { id: OPENER_ID, username: 'alice' }, roles: [] },
        data: {
          custom_id: TICKET_MODAL_SUBMIT_CUSTOM_ID,
          components: [
            { type: 1, components: [{ custom_id: 'issue_type', value: 'Billing' }] },
            {
              type: 1,
              components: [{ custom_id: 'description', value: 'Duplicate invoice charge' }],
            },
            { type: 1, components: [{ custom_id: 'task_id', value: 'inv_99' }] },
          ],
        },
      },
      {
        db,
        clientOpts: { fetchFn },
        ticketHooks: {
          publishFn: (_siteId, evt) => {
            published.push(evt);
          },
          emitEventFn: (async (_siteId, evt, payload) => {
            emitted.push({ evt, payload });
            return null;
          }) as any,
          autoDraftFn: (async () => {
            autoDraftCount += 1;
            return null;
          }) as any,
        },
      },
    );

    expect(res).toMatchObject({
      handled: true,
      action: 'ticket_created',
      discordThreadId: THREAD_ID,
    });

    // Verify call order: defer -> create private thread -> add member -> post summary -> edit @original
    expect(
      calls.map((c) => `${c.method} ${c.url.replace('https://discord.com/api/v10', '')}`),
    ).toEqual([
      'POST /interactions/i-modal/tok-modal/callback',
      `POST /channels/${PANEL_CH_ID}/threads`,
      `PUT /channels/${THREAD_ID}/thread-members/${OPENER_ID}`,
      `POST /channels/${THREAD_ID}/messages`,
      `PATCH /webhooks/${APP_ID}/tok-modal/messages/@original`,
    ]);

    expect(calls[0]?.body).toEqual({
      type: DISCORD_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
    });
    expect(calls[1]?.body).toMatchObject({
      type: 12,
      invitable: false,
      name: 'ticket-billing-alice',
    });
    expect(calls[3]?.body.components[0].components[0]).toMatchObject({
      label: 'Close Ticket',
      custom_id: TICKET_CLOSE_CUSTOM_ID,
    });
    expect(calls[4]?.body.content).toContain(`<#${THREAD_ID}>`);

    // Verify Inbox thread & message ingestion
    expect(store.threads).toHaveLength(1);
    expect(store.threads[0]).toMatchObject({
      siteId: 1,
      channel: 'discord',
      visibility: 'private',
      conversationKey: `dc:ticket:${THREAD_ID}`,
      externalSenderId: OPENER_ID,
      externalSenderHandle: '@alice',
      status: 'open',
      unreadForOps: true,
      channelContextJson: {
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        parent_channel_id: PANEL_CH_ID,
        thread_id: THREAD_ID,
        is_thread: true,
        bot_id: 20,
        last_inbound_message_id: '777000000000000001',
      },
    });
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]?.bodyText).toContain('Issue Type: Billing');
    expect(store.messages[0]?.bodyText).toContain('Task ID: inv_99');
    expect(store.messages[0]?.bodyText).toContain('Duplicate invoice charge');
    expect(published).toHaveLength(1);
    expect(emitted).toHaveLength(1);
    expect(autoDraftCount).toBe(1);
  });

  test('modal submit handles REST failure cleanly with ephemeral edit', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const { fetchFn, calls } = makeMockFetch((req) => {
      if (req.url.endsWith('/threads')) {
        return new Response(JSON.stringify({ message: 'Missing Permissions', code: 50013 }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return null;
    });

    const res = await handleDiscordInteraction(
      20,
      {
        id: 'i-fail',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MODAL_SUBMIT,
        token: 'tok-fail',
        guild_id: GUILD_ID,
        member: { user: { id: OPENER_ID, username: 'alice' }, roles: [] },
        data: {
          custom_id: TICKET_MODAL_SUBMIT_CUSTOM_ID,
          components: [
            { type: 1, components: [{ custom_id: 'issue_type', value: 'Bug' }] },
            { type: 1, components: [{ custom_id: 'description', value: 'Broken export' }] },
          ],
        },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(res).toMatchObject({
      handled: true,
      action: 'error_responded',
      reason: 'ticket_create_failed',
    });
    expect(store.threads).toHaveLength(0);
    expect(calls[calls.length - 1]?.body.content).toContain('Failed to create your private ticket');
  });

  test('Close Ticket button authorizes opener or staff, denies strangers, and closes + locks thread', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    store.threads.push({
      id: 42,
      siteId: 1,
      channel: 'discord',
      visibility: 'private',
      conversationKey: `dc:ticket:${THREAD_ID}`,
      externalSenderId: OPENER_ID,
      status: 'open',
      unreadForOps: true,
      snoozedUntil: null,
      lastMessageAt: new Date('2026-12-28T09:05:00.000Z'),
    });
    store.drafts.push({ id: 1, siteId: 1, threadId: 42, sentAt: null, approvalStatus: 'draft' });

    const { fetchFn, calls } = makeMockFetch();

    // Unrelated non-staff user is denied
    const denied = await handleDiscordInteraction(
      20,
      {
        id: 'i-close-deny',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok-deny',
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        member: { user: { id: OTHER_USER_ID, username: 'stranger' }, roles: [] },
        data: { custom_id: TICKET_CLOSE_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(denied).toMatchObject({ handled: true, action: 'error_responded', reason: 'forbidden' });
    expect(store.threads[0]?.status).toBe('open');
    expect(calls.some((c) => c.method === 'PATCH' && c.url.includes('/channels/'))).toBe(false);

    // Mismatched thread ID suffix is denied
    const mismatch = await handleDiscordInteraction(
      20,
      {
        id: 'i-close-mismatch',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok-mismatch',
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        member: { user: { id: STAFF_USER_ID, username: 'admin' }, roles: [] },
        data: { custom_id: `${TICKET_CLOSE_CUSTOM_ID}:999999999999999999` },
      },
      { db, clientOpts: { fetchFn } },
    );
    expect(mismatch).toMatchObject({
      handled: true,
      action: 'error_responded',
      reason: 'thread_id_mismatch',
    });

    // Opener closes ticket -> Inbox thread closed, draft retired, Discord thread archived & locked
    const closed = await handleDiscordInteraction(
      20,
      {
        id: 'i-close-ok',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok-ok',
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        member: { user: { id: OPENER_ID, username: 'alice' }, roles: [] },
        data: { custom_id: TICKET_CLOSE_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn }, emitSideEffects: false },
    );
    expect(closed).toEqual({
      handled: true,
      action: 'ticket_closed',
      discordThreadId: THREAD_ID,
      inboxThreadId: 42,
    });
    expect(store.threads[0]?.status).toBe('closed');
    expect(store.threads[0]?.unreadForOps).toBe(false);
    expect(store.drafts[0]?.approvalStatus).toBe('sent');
    const patchCall = calls.find(
      (c) => c.method === 'PATCH' && c.url.endsWith(`/channels/${THREAD_ID}`),
    );
    expect(patchCall?.body).toEqual({ archived: true, locked: true });
  });

  test('Close Ticket button allows staff to close another user ticket', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    store.threads.push({
      id: 43,
      siteId: 1,
      channel: 'discord',
      visibility: 'private',
      conversationKey: `dc:ticket:${THREAD_ID}`,
      externalSenderId: OPENER_ID,
      status: 'open',
      unreadForOps: true,
      lastMessageAt: new Date('2026-12-28T09:05:00.000Z'),
    });
    const { fetchFn, calls } = makeMockFetch();
    const res = await handleDiscordInteraction(
      20,
      {
        id: 'i-close-staff',
        application_id: APP_ID,
        type: DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT,
        token: 'tok-staff',
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        member: { user: { id: '600000000000000999', username: 'helper' }, roles: [STAFF_ROLE_ID] },
        data: { custom_id: TICKET_CLOSE_CUSTOM_ID },
      },
      { db, clientOpts: { fetchFn }, emitSideEffects: false },
    );
    expect(res).toMatchObject({ handled: true, action: 'ticket_closed', inboxThreadId: 43 });
    expect(store.threads[0]?.status).toBe('closed');
    expect(
      calls.some((c) => c.method === 'PATCH' && c.url.endsWith(`/channels/${THREAD_ID}`)),
    ).toBe(true);
  });
});

describe('Bidirectional close sync (archiveDiscordTicketThread)', () => {
  test('archives and locks private Discord ticket threads and skips public/non-ticket threads', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    store.threads.push(
      {
        id: 100,
        siteId: 1,
        channel: 'discord',
        visibility: 'private',
        conversationKey: `dc:ticket:${THREAD_ID}`,
        channelContextJson: {
          guild_id: GUILD_ID,
          channel_id: THREAD_ID,
          parent_channel_id: PANEL_CH_ID,
          thread_id: THREAD_ID,
          is_thread: true,
          bot_id: 20,
        },
      },
      {
        id: 101,
        siteId: 1,
        channel: 'discord',
        visibility: 'public_group',
        conversationKey: 'dc:thread:410',
        channelContextJson: {
          guild_id: GUILD_ID,
          channel_id: '410',
          thread_id: '410',
          is_thread: true,
          bot_id: 20,
        },
      },
      {
        id: 102,
        siteId: 1,
        channel: 'email',
        visibility: 'private',
        conversationKey: null,
        channelContextJson: null,
      },
    );

    const { fetchFn, calls } = makeMockFetch();
    const ok = await archiveDiscordTicketThread({
      siteId: 1,
      threadId: 100,
      db,
      clientOpts: { fetchFn },
    });
    expect(ok).toEqual({ archived: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ archived: true, locked: true });

    const pub = await archiveDiscordTicketThread({
      siteId: 1,
      threadId: 101,
      db,
      clientOpts: { fetchFn },
    });
    expect(pub).toEqual({ archived: false, reason: 'not_discord_private_ticket_thread' });

    const email = await archiveDiscordTicketThread({
      siteId: 1,
      threadId: 102,
      db,
      clientOpts: { fetchFn },
    });
    expect(email).toEqual({ archived: false, reason: 'not_discord_channel' });
    expect(calls).toHaveLength(1);
  });

  test('never throws when Discord API fails during best-effort archive', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    store.threads.push({
      id: 200,
      siteId: 1,
      channel: 'discord',
      visibility: 'private',
      conversationKey: `dc:ticket:${THREAD_ID}`,
      channelContextJson: {
        guild_id: GUILD_ID,
        channel_id: THREAD_ID,
        thread_id: THREAD_ID,
        is_thread: true,
        bot_id: 20,
      },
    });
    const { fetchFn } = makeMockFetch(() => new Response('forbidden', { status: 403 }));
    const res = await archiveDiscordTicketThread({
      siteId: 1,
      threadId: 200,
      db,
      clientOpts: { fetchFn },
    });
    expect(res.archived).toBe(false);
    expect(res.reason).toContain('403');
  });
});

describe('POST /api/sites/:id/discord/bots/:botId/ticket-panel', () => {
  test('returns 422 when ticket_panel_channel_id is missing and 200 when published', async () => {
    const store = createStore({ ticketPanelChannelId: null });
    const db = createFakeDb(store);
    const { fetchFn, calls } = makeMockFetch();
    const auditLogs: Array<any> = [];

    const mockAdmin = async () => ({
      baUserId: 'ba-admin-1',
      actor: 'browser:ba-user:ba-admin-1',
      source: 'browser' as const,
      orgId: 'org-1',
      role: 'owner' as const,
    });
    const handler = createDiscordBotTicketPanelHandler({
      db,
      clientOpts: { fetchFn },
      verifySiteAccess: async () => 'org-1',
      requireAdmin: mockAdmin,
      logAuditFn: async (entry) => {
        auditLogs.push(entry);
      },
    });

    const missing = mockRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1', botId: '20' },
        body: {},
        user: { email: 'ops@arcops.cc' },
      },
      missing.res,
    );
    expect(missing.out.statusCode).toBe(422);
    expect(missing.out.body.error.code).toBe('ticket_panel_channel_not_configured');
    expect(calls).toHaveLength(0);

    store.bots[0]!.ticketPanelChannelId = PANEL_CH_ID;
    const ok = mockRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1', botId: '20' },
        body: { title: 'Private Help', button_label: 'Start Ticket' },
        user: { email: 'ops@arcops.cc' },
      },
      ok.res,
    );
    expect(ok.out.statusCode).toBe(200);
    expect(ok.out.body).toEqual({
      ok: true,
      channel_id: PANEL_CH_ID,
      message_id: '777000000000000001',
    });
    expect(calls[0]?.body.embeds[0].title).toBe('Private Help');
    expect(calls[0]?.body.components[0].components[0].custom_id).toBe(TICKET_PANEL_OPEN_CUSTOM_ID);
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]?.action).toBe('discord.bot.publish_ticket_panel');
  });

  test('returns 404 for wrong tenant/missing bot', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const handler = createDiscordBotTicketPanelHandler({
      db,
      verifySiteAccess: async () => 'org-other',
      requireAdmin: async () => ({
        baUserId: 'ba-admin-1',
        actor: 'browser:ba-user:ba-admin-1',
        source: 'browser' as const,
        orgId: 'org-other',
        role: 'owner' as const,
      }),
    });
    const out = mockRes();
    await handler({ method: 'POST', query: { id: '1', botId: '20' }, body: {} }, out.res);
    expect(out.out.statusCode).toBe(404);
    expect(out.out.body.error.code).toBe('discord_bot_not_found');
  });
});
