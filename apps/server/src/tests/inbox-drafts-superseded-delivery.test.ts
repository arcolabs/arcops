import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';

import {
  inboxDrafts,
  inboxMessages,
  inboxOutboundDeliveries,
  inboxThreads,
  sites,
} from '@/db/schema';
import { runNextHandler } from '@/server/next-shim';

const USER = { userId: 1, email: 'kai@arco.test' };
const pgDialect = new PgDialect();

function compilePg(
  expr: unknown,
  tableAlias?: string,
  paramOffset = 0,
): { sql: string; params: unknown[] } {
  const { sql: pgSql, params } = pgDialect.sqlToQuery(expr as SQL);
  let sqliteSql = pgSql.replace(/\$(\d+)/g, (_, n) => `?${Number(n) + paramOffset}`);
  if (tableAlias) {
    sqliteSql = sqliteSql.replace(new RegExp(`"${tableAlias}"\\.`, 'g'), '');
  }
  const normalizedParams = params.map((p) => (p instanceof Date ? p.getTime() : p));
  return { sql: sqliteSql, params: normalizedParams };
}

function mapDraftRow(row: Record<string, any> | undefined) {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    siteId: Number(row.site_id),
    threadId: Number(row.thread_id),
    authorUserId: row.author_user_id === null ? null : Number(row.author_user_id),
    bodyText: String(row.body_text),
    bodyHtml: row.body_html === null ? null : String(row.body_html),
    approvalStatus: String(row.approval_status ?? 'draft'),
    createdAt: new Date(Number(row.created_at)),
    sentAt: row.sent_at === null ? null : new Date(Number(row.sent_at)),
  };
}

function mapDeliveryRow(row: Record<string, any> | undefined) {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    deliveryUid: String(row.delivery_uid),
    orgId: String(row.org_id),
    siteId: Number(row.site_id),
    threadId: Number(row.thread_id),
    messageId: Number(row.message_id),
    provider: String(row.provider),
    providerBindingKey: row.provider_binding_key === null ? null : String(row.provider_binding_key),
    status: String(row.status),
    acceptedAt: new Date(Number(row.accepted_at)),
  };
}

function projectRow(
  row: Record<string, unknown>,
  cols?: Record<string, unknown>,
): Record<string, unknown> {
  if (!cols) return row;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(cols)) {
    out[key] = row[key];
  }
  return out;
}

const sqlite = new Database(':memory:');
sqlite.exec(`
  CREATE TABLE inbox_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id INTEGER NOT NULL,
    thread_id INTEGER NOT NULL,
    author_user_id INTEGER,
    body_text TEXT NOT NULL,
    body_html TEXT,
    approval_status TEXT NOT NULL DEFAULT 'draft',
    created_at REAL NOT NULL,
    sent_at INTEGER
  );
  CREATE TABLE inbox_outbound_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_uid TEXT NOT NULL,
    org_id TEXT NOT NULL,
    site_id INTEGER NOT NULL,
    thread_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    provider_binding_key TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    accepted_at INTEGER NOT NULL,
    available_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

const state = {
  site: {
    id: 7,
    orgId: 'org-test',
    name: 'examplestudio',
    domain: 'studio.example.com',
    cfEmailAccountId: null as string | null,
    cfEmailTokenEncrypted: null as string | null,
    cfEmailTokenCiphertextKeyId: null as string | null,
  },
  thread: {
    id: 479,
    siteId: 7,
    subject: 'Need help',
    participantEmailsJson: ['customer@example.com'],
    status: 'open',
    lastMessageAt: new Date(),
    unreadForOps: true,
    snoozedUntil: null as Date | null,
  },
  messages: [] as Array<Record<string, unknown>>,
  nextMessageId: 100,
};

function thenable<T>(run: () => T) {
  return {
    then(resolve?: (v: T) => unknown, reject?: (err: unknown) => unknown) {
      try {
        return Promise.resolve(run()).then(resolve, reject);
      } catch (err) {
        return Promise.reject(err).then(resolve, reject);
      }
    },
  };
}

function makeQueryDb(): any {
  const handle: any = {
    execute: async () => [
      { id: state.thread.id, status: state.thread.status, org_id: state.site.orgId },
    ],
    select: (cols?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        let whereExpr: unknown = undefined;
        let orderExprs: unknown[] = [];
        let limitNum: number | undefined = undefined;
        const exec = () => {
          if (table === sites) {
            return [projectRow(state.site, cols)];
          }
          if (table === inboxThreads) {
            if (cols && 'n' in cols) return [{ n: 0 }];
            return [projectRow(state.thread, cols)];
          }
          if (table === inboxMessages) {
            return state.messages.map((m) => projectRow(m, cols));
          }
          if (table === inboxDrafts) {
            const parts: string[] = ['SELECT * FROM inbox_drafts'];
            const params: unknown[] = [];
            if (whereExpr) {
              const compiled = compilePg(whereExpr, 'inbox_drafts');
              parts.push(`WHERE ${compiled.sql}`);
              params.push(...compiled.params);
            }
            if (orderExprs.length > 0) {
              const compiledOrder = compilePg(
                sql.join(orderExprs as SQL[], sql`, `),
                'inbox_drafts',
              );
              parts.push(`ORDER BY ${compiledOrder.sql}`);
              params.push(...compiledOrder.params);
            }
            if (limitNum !== undefined) {
              parts.push(`LIMIT ${limitNum}`);
            }
            const rows = sqlite.query(parts.join(' ')).all(...(params as any[])) as Record<
              string,
              any
            >[];
            return rows.map((r) => projectRow(mapDraftRow(r)!, cols));
          }
          if (table === inboxOutboundDeliveries) {
            const parts: string[] = ['SELECT * FROM inbox_outbound_deliveries'];
            const params: unknown[] = [];
            if (whereExpr) {
              const compiled = compilePg(whereExpr, 'inbox_outbound_deliveries');
              parts.push(`WHERE ${compiled.sql}`);
              params.push(...compiled.params);
            }
            if (limitNum !== undefined) {
              parts.push(`LIMIT ${limitNum}`);
            }
            const rows = sqlite.query(parts.join(' ')).all(...(params as any[])) as Record<
              string,
              any
            >[];
            return rows.map((r) => projectRow(mapDeliveryRow(r)!, cols));
          }
          return [];
        };
        const chain: any = {
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: (expr: unknown) => {
            whereExpr = expr;
            return chain;
          },
          orderBy: (...exprs: unknown[]) => {
            orderExprs = exprs;
            return chain;
          },
          limit: (n: number) => {
            limitNum = n;
            return chain;
          },
          then: (resolve: (v: unknown) => unknown, reject?: (err: unknown) => unknown) =>
            thenable(exec).then(resolve, reject),
        };
        return chain;
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        let whereExpr: unknown = undefined;
        let returningCols: Record<string, unknown> | undefined = undefined;
        const exec = () => {
          if (table === inboxDrafts) {
            const sentAtVal =
              values.sentAt instanceof Date
                ? values.sentAt.getTime()
                : values.sentAt === null
                  ? null
                  : Number(values.sentAt);
            const compiled = whereExpr
              ? compilePg(whereExpr, 'inbox_drafts', 1)
              : { sql: '1=1', params: [] };
            const rows = sqlite
              .query(`UPDATE inbox_drafts SET sent_at = ?1 WHERE ${compiled.sql} RETURNING *`)
              .all(sentAtVal, ...(compiled.params as any[])) as Record<string, any>[];
            return returningCols ? rows.map((r) => projectRow(mapDraftRow(r)!, returningCols)) : [];
          }
          return [];
        };
        const chain: any = {
          where: (expr: unknown) => {
            whereExpr = expr;
            return chain;
          },
          returning: (cols: Record<string, unknown>) => {
            returningCols = cols;
            return chain;
          },
          then: (resolve: (v: unknown) => unknown, reject?: (err: unknown) => unknown) =>
            thenable(exec).then(resolve, reject),
          catch: (reject: (err: unknown) => unknown) => thenable(exec).then(undefined, reject),
        };
        return chain;
      },
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        let returningCols: Record<string, unknown> | undefined = undefined;
        const exec = () => {
          if (table === inboxMessages) {
            const id = ++state.nextMessageId;
            state.messages.push({ id, ...values });
            return returningCols ? [projectRow({ id }, returningCols)] : [];
          }
          if (table === inboxOutboundDeliveries) {
            const acceptedAt =
              values.acceptedAt instanceof Date ? values.acceptedAt.getTime() : Date.now();
            const availableAt =
              values.availableAt instanceof Date ? values.availableAt.getTime() : acceptedAt;
            const createdAt =
              values.createdAt instanceof Date ? values.createdAt.getTime() : acceptedAt;
            const updatedAt =
              values.updatedAt instanceof Date ? values.updatedAt.getTime() : acceptedAt;
            const row = sqlite
              .query(
                `INSERT INTO inbox_outbound_deliveries (
                  delivery_uid, org_id, site_id, thread_id, message_id, provider,
                  provider_binding_key, status, accepted_at, available_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
              )
              .get(
                String(values.deliveryUid),
                String(values.orgId),
                Number(values.siteId),
                Number(values.threadId),
                Number(values.messageId),
                String(values.provider),
                values.providerBindingKey ? String(values.providerBindingKey) : null,
                String(values.status ?? 'queued'),
                acceptedAt,
                availableAt,
                createdAt,
                updatedAt,
              ) as Record<string, any>;
            return returningCols ? [projectRow(mapDeliveryRow(row)!, returningCols)] : [];
          }
          return [];
        };
        const chain: any = {
          returning: (cols: Record<string, unknown>) => {
            returningCols = cols;
            return chain;
          },
          then: (resolve: (v: unknown) => unknown, reject?: (err: unknown) => unknown) =>
            thenable(exec).then(resolve, reject),
        };
        return chain;
      },
    }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(handle),
  };
  return handle;
}

mock.module('@/db/client', () => ({ db: makeQueryDb() }));
mock.module('@/lib/audit', () => ({ logAudit: async () => {} }));
mock.module('@/lib/inbox-delivery-runner', () => ({
  kickInboxDeliveryRunner: () => undefined,
}));

const realInboxSpecifier: string = '@/lib/inbox?superseded-delivery=1';
const realInbox = (await import(realInboxSpecifier)) as typeof import('@/lib/inbox');
mock.module('@/lib/inbox', () => ({ ...realInbox }));

const draftsModSpecifier: string =
  '@/routes/api/sites/$id/inbox/threads/$threadId/drafts?superseded-delivery=1';
const { handler: draftsHandler } = (await import(
  draftsModSpecifier
)) as typeof import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts');

function seedDraft(opts: {
  id: number;
  siteId?: number;
  threadId?: number;
  bodyText: string;
  createdAt: Date | number;
}) {
  sqlite
    .query(
      `INSERT INTO inbox_drafts (id, site_id, thread_id, author_user_id, body_text, body_html, created_at, sent_at)
       VALUES (?, ?, ?, NULL, ?, NULL, ?, NULL)`,
    )
    .run(
      opts.id,
      opts.siteId ?? state.site.id,
      opts.threadId ?? state.thread.id,
      opts.bodyText,
      typeof opts.createdAt === 'number' ? opts.createdAt : opts.createdAt.getTime(),
    );
}

async function postDraftApprove(
  siteId: number,
  threadId: number,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const wrapped = async (req: any, res: any) => {
    req.user = USER;
    req.org = { orgId: state.site.orgId, siteConstraint: null, source: 'session' };
    req.apiKey = null;
    return draftsHandler(req, res);
  };
  const request = new Request(
    `http://localhost/api/sites/${siteId}/inbox/threads/${threadId}/drafts`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  const response = await runNextHandler(wrapped, request, {
    id: String(siteId),
    threadId: String(threadId),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

let prevResend: string | undefined;
let prevV2: string | undefined;
let prevBillingEnforced: string | undefined;

beforeEach(() => {
  prevResend = process.env.RESEND_API_KEY;
  prevV2 = process.env.EMAIL_INTEGRATION_V2_ENABLED;
  prevBillingEnforced = process.env.PLATFORM_BILLING_ENFORCED;
  process.env.RESEND_API_KEY = 're_test_platform_key';
  delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
  delete process.env.PLATFORM_BILLING_ENFORCED;

  sqlite.exec('DELETE FROM inbox_outbound_deliveries; DELETE FROM inbox_drafts;');
  state.messages.length = 0;
  state.nextMessageId = 100;
});

afterEach(() => {
  if (prevResend === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = prevResend;
  if (prevV2 === undefined) delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
  else process.env.EMAIL_INTEGRATION_V2_ENABLED = prevV2;
  if (prevBillingEnforced === undefined) delete process.env.PLATFORM_BILLING_ENFORCED;
  else process.env.PLATFORM_BILLING_ENFORCED = prevBillingEnforced;
});

describe('platform Resend draft approve retires superseded drafts atomically', () => {
  it('blocks a second approve on a thread with two drafts while first delivery is still queued', async () => {
    const siteId = 7;
    const threadId = 47901;
    state.site.id = siteId;
    state.thread.id = threadId;
    state.thread.siteId = siteId;

    seedDraft({
      id: 44,
      siteId,
      threadId,
      bodyText: 'Older draft A',
      createdAt: new Date('2026-11-24T10:00:00.000Z'),
    });
    seedDraft({
      id: 45,
      siteId,
      threadId,
      bodyText: 'Newer draft B',
      createdAt: new Date('2026-11-24T10:05:00.000Z'),
    });

    // 1st implicit approve picks newer draft B and leaves its delivery in `queued`.
    const first = await postDraftApprove(siteId, threadId, { action: 'approve' });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);

    const deliveriesAfterFirst = sqlite
      .query('SELECT * FROM inbox_outbound_deliveries ORDER BY id ASC')
      .all() as Array<Record<string, any>>;
    expect(deliveriesAfterFirst).toHaveLength(1);
    expect(deliveriesAfterFirst[0]!.status).toBe('queued');
    expect(deliveriesAfterFirst[0]!.provider).toBe('resend');

    const draftsAfterFirst = sqlite
      .query('SELECT id, sent_at FROM inbox_drafts ORDER BY id ASC')
      .all() as Array<{ id: number; sent_at: number | null }>;
    expect(draftsAfterFirst).toHaveLength(2);
    expect(draftsAfterFirst[0]!.sent_at).not.toBeNull();
    expect(draftsAfterFirst[1]!.sent_at).not.toBeNull();

    // 2nd implicit approve while B is still queued must NOT fall back to older draft A.
    const secondImplicit = await postDraftApprove(siteId, threadId, { action: 'approve' });
    expect(secondImplicit.status).toBe(409);
    expect(secondImplicit.body.error.code).toBe('no_unsent_draft');

    // Explicit approve targeting old draft A must also fail closed without a second delivery.
    const secondExplicitOld = await postDraftApprove(siteId, threadId, {
      action: 'approve',
      draftId: 44,
    });
    expect(secondExplicitOld.status).toBe(409);
    expect(secondExplicitOld.body.error.code).toBe('no_unsent_draft');

    const deliveriesAfterSecond = sqlite
      .query('SELECT * FROM inbox_outbound_deliveries')
      .all() as Array<Record<string, any>>;
    expect(deliveriesAfterSecond).toHaveLength(1);
  });

  it('retires older draft sharing the exact same createdAt timestamp on implicit approve', async () => {
    const siteId = 7;
    const threadId = 47902;
    state.site.id = siteId;
    state.thread.id = threadId;
    state.thread.siteId = siteId;

    const sameTime = new Date('2026-11-24T11:00:00.000Z');
    seedDraft({ id: 54, siteId, threadId, bodyText: 'Older draft 54', createdAt: sameTime });
    seedDraft({ id: 55, siteId, threadId, bodyText: 'Newer draft 55', createdAt: sameTime });

    const first = await postDraftApprove(siteId, threadId, { action: 'approve' });
    expect(first.status).toBe(200);

    const second = await postDraftApprove(siteId, threadId, { action: 'approve' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('no_unsent_draft');

    const deliveries = sqlite.query('SELECT * FROM inbox_outbound_deliveries').all();
    expect(deliveries).toHaveLength(1);
  });

  it('returns 409 draft_superseded when a stale draftId is claimed while a newer draft exists', async () => {
    const siteId = 7;
    const threadId = 47903;
    state.site.id = siteId;
    state.thread.id = threadId;
    state.thread.siteId = siteId;

    seedDraft({
      id: 64,
      siteId,
      threadId,
      bodyText: 'Stale draft A',
      createdAt: new Date('2026-11-24T12:00:00.000Z'),
    });
    seedDraft({
      id: 65,
      siteId,
      threadId,
      bodyText: 'Latest draft B',
      createdAt: new Date('2026-11-24T12:05:00.000Z'),
    });

    const staleApprove = await postDraftApprove(siteId, threadId, {
      action: 'approve',
      draftId: 64,
    });
    expect(staleApprove.status).toBe(409);
    expect(staleApprove.body.error.code).toBe('draft_superseded');

    const deliveries = sqlite.query('SELECT * FROM inbox_outbound_deliveries').all();
    expect(deliveries).toHaveLength(0);
  });

  it('preserves sub-millisecond createdAt precision when retiring superseded drafts', async () => {
    const siteId = 7;
    const threadId = 47904;
    state.site.id = siteId;
    state.thread.id = threadId;
    state.thread.siteId = siteId;

    // Both created within the same JS millisecond (.25ms vs .75ms), with higher ID
    // on the earlier timestamp so only sub-millisecond comparison retires draft 76.
    seedDraft({
      id: 76,
      siteId,
      threadId,
      bodyText: 'Older sub-ms draft',
      createdAt: 1732442400100.25,
    });
    seedDraft({
      id: 75,
      siteId,
      threadId,
      bodyText: 'Newer sub-ms draft',
      createdAt: 1732442400100.75,
    });

    const first = await postDraftApprove(siteId, threadId, { action: 'approve' });
    expect(first.status).toBe(200);

    const second = await postDraftApprove(siteId, threadId, { action: 'approve' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('no_unsent_draft');

    const deliveries = sqlite.query('SELECT * FROM inbox_outbound_deliveries').all();
    expect(deliveries).toHaveLength(1);
  });

  it('rejects draftId pointing to a rejected/superseded draft even when no newer unsent draft exists', async () => {
    const siteId = 7;
    const threadId = 47905;
    state.site.id = siteId;
    state.thread.id = threadId;
    state.thread.siteId = siteId;

    sqlite
      .query(
        `INSERT INTO inbox_drafts (id, site_id, thread_id, author_user_id, body_text, body_html, approval_status, created_at, sent_at)
         VALUES (?1, ?2, ?3, 1, 'Rejected draft A', NULL, 'rejected', ?4, NULL)`,
      )
      .run(81, siteId, threadId, new Date('2026-11-24T12:00:00.000Z').getTime());

    const res = await postDraftApprove(siteId, threadId, {
      action: 'approve',
      draftId: 81,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('draft_rejected');

    const deliveries = sqlite.query('SELECT * FROM inbox_outbound_deliveries').all();
    expect(deliveries).toHaveLength(0);
  });
});
