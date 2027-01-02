import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { encryptSlot } from '@/lib/crypto';

process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.ARCOPS_PUBLIC_URL = 'https://arcops.example.test';

mock.module('@/db/client', () => ({ db: {} }));

const { createTelegramWebhookHandler } =
  await import('@/routes/api/inbox/telegram/webhook/$botUid');
const { createTelegramBotsHandler } = await import('@/routes/api/sites/$id/telegram/bots/index');
const { createTelegramBotActivateHandler } =
  await import('@/routes/api/sites/$id/telegram/bots/$botId/activate');
const { createDraftApproveHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/approve');
const { createDraftRejectHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/reject');

const dialect = new PgDialect();

const store: {
  sites: Array<Record<string, any>>;
  bots: Array<Record<string, any>>;
  contextNodes: Array<Record<string, any>>;
  seen: Array<Record<string, any>>;
  buffers: Array<Record<string, any>>;
  threads: Array<Record<string, any>>;
  drafts: Array<Record<string, any>>;
  audits: Array<Record<string, any>>;
  nextId: number;
} = {
  nextId: 100,
  sites: [],
  bots: [],
  contextNodes: [],
  seen: [],
  buffers: [],
  threads: [],
  drafts: [],
  audits: [],
};

const telegramCalls: Array<{ method: string; token: string; body: any }> = [];
const sentReplies: Array<{ siteId: unknown; threadId: unknown; opts: any }> = [];

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function rowsForTable(name: string): Array<Record<string, any>> {
  switch (name) {
    case 'sites':
      return store.sites;
    case 'telegram_bots':
      return store.bots;
    case 'site_context_nodes':
      return store.contextNodes;
    case 'telegram_updates_seen':
      return store.seen;
    case 'telegram_inbound_buffers':
      return store.buffers;
    case 'inbox_threads':
      return store.threads;
    case 'inbox_drafts':
      return store.drafts;
    default:
      return [];
  }
}

function matchesWhere(row: Record<string, any>, whereExpr: any): boolean {
  if (!whereExpr) return true;
  const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
  for (const part of rawSql.split(/\s+and\s+/i)) {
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
      if (row[snakeToCamel(m[2])] !== target) return false;
      continue;
    }
  }
  return true;
}

const mockSystemDb: any = {
  async transaction(fn: (tx: any) => Promise<any>) {
    return fn(mockSystemDb);
  },
  async execute() {
    return [];
  },
  select() {
    let table = '';
    let whereExpr: any = null;
    let limitN = Infinity;
    const chain: any = {
      from(t: Table) {
        table = getTableName(t);
        return chain;
      },
      where(expr: any) {
        whereExpr = expr;
        return chain;
      },
      orderBy() {
        return chain;
      },
      limit(n: number) {
        limitN = n;
        return chain;
      },
      then(resolve: (rows: any[]) => unknown) {
        const rows = rowsForTable(table).filter((r) => matchesWhere(r, whereExpr));
        return Promise.resolve(rows.slice(0, limitN)).then(resolve);
      },
    };
    return chain;
  },
  insert(t: Table) {
    const table = getTableName(t);
    let vals: any = {};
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
      if (table === 'telegram_updates_seen' && conflictNothing) {
        const exists = store.seen.some(
          (s) => s.botId === vals.botId && s.updateId === vals.updateId,
        );
        if (exists) return Promise.resolve([]);
      }
      const row = { id: ++store.nextId, ...vals };
      rowsForTable(table).push(row);
      return Promise.resolve(wantReturning ? [row] : undefined);
    }
    return chain;
  },
  update(t: Table) {
    const table = getTableName(t);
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
        const updated: any[] = [];
        for (const r of rowsForTable(table)) {
          if (matchesWhere(r, whereExpr)) {
            Object.assign(r, setVals);
            updated.push(r);
          }
        }
        return Promise.resolve(updated);
      },
      then(resolve: (res: any) => unknown) {
        for (const r of rowsForTable(table)) {
          if (matchesWhere(r, whereExpr)) Object.assign(r, setVals);
        }
        return Promise.resolve(undefined).then(resolve);
      },
    };
    return chain;
  },
  delete(t: Table) {
    const table = getTableName(t);
    let whereExpr: any = null;
    const chain: any = {
      where(expr: any) {
        whereExpr = expr;
        return chain;
      },
      then(resolve: (res: any) => unknown) {
        const arr = rowsForTable(table);
        for (let i = arr.length - 1; i >= 0; i--) {
          if (matchesWhere(arr[i], whereExpr)) arr.splice(i, 1);
        }
        return Promise.resolve(undefined).then(resolve);
      },
    };
    return chain;
  },
};

let mockGetMeResult = {
  id: 888001,
  is_bot: true,
  first_name: 'SupportBot',
  username: 'my_support_bot',
  can_read_all_group_messages: false,
};

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const urlStr = String(url);
  const method = urlStr.split('/').pop() ?? '';
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  telegramCalls.push({ method, token: urlStr, body });
  if (method === 'getMe') {
    return new Response(JSON.stringify({ ok: true, result: mockGetMeResult }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({ ok: true, result: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});

const verifySiteAccess = async (req: any) => req.org?.orgId ?? 'org-1';
const logAuditFn = async (entry: any) => {
  store.audits.push(entry);
};

const mockAdmin = async () => ({
  baUserId: 'ba-admin-1',
  actor: 'browser:ba-user:ba-admin-1',
  source: 'browser' as const,
  orgId: 'org-1',
  role: 'owner' as const,
});
const webhookHandler = createTelegramWebhookHandler({ db: mockSystemDb });
const botsCollectionHandler = createTelegramBotsHandler({
  db: mockSystemDb,
  logAuditFn: logAuditFn as any,
  verifySiteAccess,
  requireAdmin: mockAdmin,
});
const botActivateHandler = createTelegramBotActivateHandler({
  db: mockSystemDb,
  logAuditFn: logAuditFn as any,
  verifySiteAccess,
  requireAdmin: mockAdmin,
});
const draftApproveHandler = createDraftApproveHandler({
  db: mockSystemDb,
  logAuditFn: logAuditFn as any,
  verifySiteAccess,
  sendReplyFn: async (siteId, threadId, opts) => {
    sentReplies.push({ siteId, threadId, opts });
    return { messageId: 901 };
  },
  runIdempotentFn: async (_store, opts) => opts.run({ recordId: undefined }),
});
const draftRejectHandler = createDraftRejectHandler({
  db: mockSystemDb,
  logAuditFn: logAuditFn as any,
  verifySiteAccess,
});

function makeRes() {
  const out: { statusCode: number; headers: Record<string, string>; body: any } = {
    statusCode: 200,
    headers: {},
    body: null,
  };
  const res: any = {
    headersSent: false,
    setHeader(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      res.headersSent = true;
      return res;
    },
  };
  return { res, out };
}

describe('Telegram bot management, webhook & draft approval routes', () => {
  beforeEach(() => {
    store.sites = [{ id: 1, orgId: 'org-1', domain: 'example.com' }];
    store.bots = [];
    store.contextNodes = [];
    store.seen = [];
    store.buffers = [];
    store.threads = [];
    store.drafts = [];
    store.audits = [];
    telegramCalls.length = 0;
    sentReplies.length = 0;
    mockGetMeResult = {
      id: 888001,
      is_bot: true,
      first_name: 'SupportBot',
      username: 'my_support_bot',
      can_read_all_group_messages: false,
    };
  });

  test('webhook rejects wrong/missing secret header with 401 and accepts valid secret', async () => {
    const enc = encryptSlot('888001:TOKEN');
    store.bots.push({
      id: 20,
      orgId: 'org-1',
      siteId: 1,
      botUid: '888001',
      botUsername: 'my_support_bot',
      encryptedBotToken: enc.ciphertext,
      ciphertextKeyId: enc.ciphertextKeyId,
      webhookSecret: 'super-secret-token',
      ingestMode: 'webhook',
      allowedChatIdsJson: [],
      adminTgUserIdsJson: [],
      forbiddenTermsJson: [],
      debounceSecs: 45,
      maxHoldSecs: 120,
      canReadAllGroupMessages: true,
      lastUpdateId: 0,
      status: 'active',
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const bad = makeRes();
    await webhookHandler(
      {
        method: 'POST',
        query: { botUid: '888001' },
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        body: { update_id: 1 },
      } as any,
      bad.res,
    );
    expect(bad.out.statusCode).toBe(401);
    expect(store.buffers).toHaveLength(0);

    const good = makeRes();
    await webhookHandler(
      {
        method: 'POST',
        query: { botUid: '888001' },
        headers: { 'x-telegram-bot-api-secret-token': 'super-secret-token' },
        body: {
          update_id: 55,
          message: { message_id: 1, chat: { id: 10, type: 'private' }, text: 'hello support' },
        },
      } as any,
      good.res,
    );
    expect(good.out.statusCode).toBe(200);
    expect(good.out.body.result.buffered).toBe(1);
    expect(store.buffers).toHaveLength(1);
  });

  test('bot creation starts paused without leaking token, enforces unique bot_uid, and blocks group activation when privacy mode is enabled', async () => {
    const create1 = makeRes();
    await botsCollectionHandler(
      {
        method: 'POST',
        query: { id: '1' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        body: {
          bot_token: '888001:RAW_SECRET',
          allowed_chat_ids: [-100555],
          admin_tg_user_ids: [777],
        },
      },
      create1.res,
    );
    expect(create1.out.statusCode).toBe(201);
    expect(create1.out.body.bot.status).toBe('paused');
    expect(create1.out.body.bot.bot_uid).toBe('888001');
    expect(JSON.stringify(create1.out.body)).not.toContain('RAW_SECRET');
    expect(create1.out.body.bot.webhook_secret).toBeUndefined();

    const createDup = makeRes();
    await botsCollectionHandler(
      {
        method: 'POST',
        query: { id: '1' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        body: { bot_token: '888001:RAW_SECRET' },
      },
      createDup.res,
    );
    expect(createDup.out.statusCode).toBe(409);
    expect(createDup.out.body.error.code).toBe('telegram_bot_uid_already_registered');

    const botId = String(create1.out.body.bot.id);
    const actBlocked = makeRes();
    await botActivateHandler(
      {
        method: 'POST',
        query: { id: '1', botId },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      actBlocked.res,
    );
    expect(actBlocked.out.statusCode).toBe(422);
    expect(actBlocked.out.body.error.code).toBe('telegram_privacy_mode_enabled');

    mockGetMeResult.can_read_all_group_messages = true;
    const actOk = makeRes();
    await botActivateHandler(
      {
        method: 'POST',
        query: { id: '1', botId },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      actOk.res,
    );
    expect(actOk.out.statusCode).toBe(200);
    expect(actOk.out.body.bot.status).toBe('active');
    expect(telegramCalls.some((c) => c.method === 'setWebhook')).toBe(true);
  });

  test('draft approve blocks public_group PII with 422, approves safe text, and reject transitions status cleanly', async () => {
    store.threads.push({
      id: 300,
      siteId: 1,
      channel: 'telegram',
      visibility: 'public_group',
      tgBotId: null,
      tgUsername: 'alice',
    });
    store.drafts.push(
      {
        id: 401,
        siteId: 1,
        threadId: 300,
        bodyText: 'Contact private-user@gmail.com about your $45 balance!',
        bodyHtml: null,
        approvalStatus: 'pending_approval',
        source: 'agent_daemon',
        sentAt: null,
      },
      {
        id: 402,
        siteId: 1,
        threadId: 300,
        bodyText: 'Hi @alice, please verify your workspace via settings.',
        bodyHtml: null,
        approvalStatus: 'pending_approval',
        source: 'agent_daemon',
        sentAt: null,
      },
    );

    const piiBlocked = makeRes();
    await draftApproveHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '300', draftId: '401' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      piiBlocked.res,
    );
    expect(piiBlocked.out.statusCode).toBe(422);
    expect(piiBlocked.out.body.error.code).toBe('outbound_safety_blocked');
    expect(piiBlocked.out.body.error.detail.safety_flags).toContain(
      'email_address_in_public_group',
    );
    expect(piiBlocked.out.body.error.detail.safety_flags).toContain(
      'financial_amount_in_public_group',
    );
    expect(sentReplies).toHaveLength(0);

    const rejected = makeRes();
    await draftRejectHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '300', draftId: '401' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        body: { reason: 'contained PII' },
      },
      rejected.res,
    );
    expect(rejected.out.statusCode).toBe(200);
    expect(rejected.out.body.draft.approvalStatus).toBe('rejected');

    const approved = makeRes();
    await draftApproveHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '300', draftId: '402' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      approved.res,
    );
    expect(approved.out.statusCode).toBe(200);
    expect(approved.out.body.messageId).toBe(901);
    expect(sentReplies).toHaveLength(1);

    // Mentioning the site's own support bot (@exampleapp_ai_support_bot) and thread author (@alice)
    // in a public_group draft must approve cleanly without tripping third_party_handle_in_public_group.
    store.bots.push({
      id: 77,
      siteId: 1,
      botUid: '777001',
      botUsername: 'exampleapp_ai_support_bot',
      forbiddenTermsJson: [],
      status: 'active',
    });
    store.threads[0]!.tgBotId = 77;
    store.drafts.push({
      id: 403,
      siteId: 1,
      threadId: 300,
      bodyText: 'Hi @alice, please DM @exampleapp_ai_support_bot with your details.',
      bodyHtml: null,
      approvalStatus: 'pending_approval',
      source: 'agent_daemon',
      sentAt: null,
    });
    const botMentionApproved = makeRes();
    await draftApproveHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '300', draftId: '403' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      botMentionApproved.res,
    );
    expect(botMentionApproved.out.statusCode).toBe(200);
    expect(sentReplies).toHaveLength(2);

    // Email draft approval must also enforce siteContextNodes frontmatter.forbidden_terms
    // and catch HTML <hr><p>Notes: ...</p> blocks, then succeed once cleaned.
    store.contextNodes.push({
      id: 90,
      siteId: 1,
      factKind: 'auto_derived',
      status: 'active',
      frontmatter: { forbidden_terms: ['OxaPay'] },
    });
    store.threads.push({
      id: 301,
      siteId: 1,
      channel: 'email',
      visibility: 'private',
      status: 'open',
      tgBotId: null,
      tgUserId: null,
      tgUsername: null,
    });
    store.drafts.push(
      {
        id: 404,
        siteId: 1,
        threadId: 301,
        bodyText: 'Please retry via OxaPay.',
        bodyHtml: null,
        approvalStatus: 'pending_approval',
        source: 'agent_daemon',
        sentAt: null,
      },
      {
        id: 405,
        siteId: 1,
        threadId: 301,
        bodyText: 'Thanks for reaching out.',
        bodyHtml: '<p>Thanks for reaching out.</p><hr><p>Notes: Do not refund yet.</p>',
        approvalStatus: 'pending_approval',
        source: 'agent_daemon',
        sentAt: null,
      },
    );

    const emailForbiddenApprove = makeRes();
    await draftApproveHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '301', draftId: '404' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      emailForbiddenApprove.res,
    );
    expect(emailForbiddenApprove.out.statusCode).toBe(422);
    expect(emailForbiddenApprove.out.body.error.detail.safety_flags).toContain('forbidden_term');

    const cleanedEmailApprove = makeRes();
    await draftApproveHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '301', draftId: '404' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: { body_text: 'Please retry via Crypto checkout.' },
      },
      cleanedEmailApprove.res,
    );
    expect(cleanedEmailApprove.out.statusCode).toBe(200);

    const htmlHrNotesApprove = makeRes();
    await draftApproveHandler(
      {
        method: 'POST',
        query: { id: '1', threadId: '301', draftId: '405' },
        user: { email: 'kai@example.com' },
        org: { orgId: 'org-1' },
        headers: {},
        body: {},
      },
      htmlHrNotesApprove.res,
    );
    expect(htmlHrNotesApprove.out.statusCode).toBe(422);
    expect(htmlHrNotesApprove.out.body.error.detail.safety_flags).toContain(
      'internal_notes_in_body',
    );
  });
});
