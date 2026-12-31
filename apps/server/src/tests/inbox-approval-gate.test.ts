import { beforeEach, describe, expect, it } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Readable } from 'node:stream';

process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test';
process.env.BETTER_AUTH_SECRET ??= '0123456789abcdef0123456789abcdef';

import type { InboxDecisionPolicy } from '@/lib/inbox-decision-policy';

const {
  DEFAULT_INBOX_DECISION_POLICY,
  hasAllowApiKeyDirectSendField,
  isApiKeyRequest,
  isAttributableHumanEmail,
  isHumanApprovedDraft,
  isHumanApprovedSentDraft,
  mergeInboxDecisionPolicy,
  readInboxDecisionPolicy,
  resolveHumanApproverEmail,
} = await import('@/lib/inbox-decision-policy');
const { claimDraftForReplyInTx } = await import('@/lib/inbox');
const { runIdempotent } = await import('@/lib/idempotency');
const { createAgentPolicyHandler } = await import('@/routes/api/sites/$id/agent-policy');
const { createDecisionPolicyPatchHandler, decisionPolicyPatchSchema } =
  await import('@/routes/api/sites/$id/inbox/decision-policy');
const { createDraftApproveHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/approve');
const { createDraftSendHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/send');
const { createInboxReplyHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/reply');
const { createInboxSendHandler } = await import('@/routes/api/sites/$id/inbox/send');

const dialect = new PgDialect();

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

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
      return res;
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

function jsonStreamReq(payload: Record<string, unknown>, extra: Record<string, unknown>): any {
  const stream = Readable.from([Buffer.from(JSON.stringify(payload))]);
  return Object.assign(stream, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...extra,
  });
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
    m = clean.match(/"([^"]+)"\."([^"]+)"\s+is\s+not\s+null$/i);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      if (val === null || val === undefined) return false;
      continue;
    }
    m = clean.match(/btrim\("([^"]+)"\."([^"]+)"\)\s*<>\s*''$/i);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      if (typeof val !== 'string' || val.trim() === '') return false;
      continue;
    }
    m = clean.match(/lower\(btrim\("([^"]+)"\."([^"]+)"\)\)\s+not\s+like\s+'([^']+)%'$/i);
    if (m) {
      const val = row[snakeToCamel(m[2])];
      if (typeof val === 'string' && val.trim().toLowerCase().startsWith(m[3].toLowerCase())) {
        return false;
      }
      continue;
    }
    m = clean.match(/"([^"]+)"\."([^"]+)"\s*<>\s*\$(\d+)$/);
    if (m) {
      const target = params[Number(m[3]) - 1];
      if (row[snakeToCamel(m[2])] === target) return false;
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

describe('inbox approval gate helpers & policy', () => {
  it('defaults allowApiKeyDirectSend to false and validates boolean opt-in cleanly', () => {
    expect(DEFAULT_INBOX_DECISION_POLICY.allowApiKeyDirectSend).toBe(false);
    expect(readInboxDecisionPolicy(null).allowApiKeyDirectSend).toBe(false);
    expect(readInboxDecisionPolicy({ inboxDecision: {} }).allowApiKeyDirectSend).toBe(false);
    expect(
      readInboxDecisionPolicy({ inboxDecision: { allowApiKeyDirectSend: 'true' } })
        .allowApiKeyDirectSend,
    ).toBe(false);
    expect(
      readInboxDecisionPolicy({ inboxDecision: { allowApiKeyDirectSend: true } })
        .allowApiKeyDirectSend,
    ).toBe(true);

    const enabled = mergeInboxDecisionPolicy(DEFAULT_INBOX_DECISION_POLICY, {
      allowApiKeyDirectSend: true,
    });
    expect(enabled.allowApiKeyDirectSend).toBe(true);
    const preserved = mergeInboxDecisionPolicy(enabled, { profile: 'saas_support' });
    expect(preserved.allowApiKeyDirectSend).toBe(true);
    const disabled = mergeInboxDecisionPolicy(preserved, { allowApiKeyDirectSend: false });
    expect(disabled.allowApiKeyDirectSend).toBe(false);
  });

  it('distinguishes human browser sessions from API keys and validates human approval attribution', () => {
    const humanReq = {
      apiKey: null,
      user: { userId: 1, email: 'agent@acme.test' },
      org: { orgId: 'org-1', source: 'session' },
    };
    const baKeyReq = {
      apiKey: { id: 'key-1', scope: 'send', source: 'ba-key' },
      user: { userId: null, email: 'api-key:key-1', viaToken: true },
      org: { orgId: 'org-1', source: 'ba-key' },
    };
    const tsTokenReq = {
      apiKey: { id: 'tok-1', scope: 'send', source: 'ts-token' },
      user: { userId: 1, email: 'kai@acme.test', viaToken: true },
      org: { orgId: 'org-1', source: 'ts-token' },
    };
    const shareReq = {
      shareLink: { id: 1 },
      org: { orgId: 'org-1', source: 'session' },
    };

    expect(isApiKeyRequest(humanReq)).toBe(false);
    expect(isApiKeyRequest(baKeyReq)).toBe(true);
    expect(isApiKeyRequest(tsTokenReq)).toBe(true);
    expect(isApiKeyRequest({ user: { viaToken: true } })).toBe(true);

    expect(resolveHumanApproverEmail(humanReq)).toBe('agent@acme.test');
    expect(resolveHumanApproverEmail(baKeyReq)).toBeNull();
    expect(resolveHumanApproverEmail(tsTokenReq)).toBeNull();
    expect(resolveHumanApproverEmail(shareReq)).toBeNull();
    expect(resolveHumanApproverEmail({ user: { email: 'api-key:spoofed' } })).toBeNull();
    expect(resolveHumanApproverEmail({ user: { email: 'API-KEY:upper' } })).toBeNull();
    expect(resolveHumanApproverEmail({ user: { email: 'system:superseded' } })).toBeNull();
    expect(resolveHumanApproverEmail({ user: { email: '   ' } })).toBeNull();

    expect(isAttributableHumanEmail('kai@acme.test')).toBe(true);
    expect(isAttributableHumanEmail('api-key:123')).toBe(false);
    expect(isAttributableHumanEmail('')).toBe(false);

    const now = new Date();
    expect(
      isHumanApprovedDraft({
        approvalStatus: 'approved',
        approvedAt: now,
        approvedByEmail: 'kai@acme.test',
      }),
    ).toBe(true);
    expect(
      isHumanApprovedDraft({
        approvalStatus: 'draft',
        approvedAt: now,
        approvedByEmail: 'kai@acme.test',
      }),
    ).toBe(false);
    expect(
      isHumanApprovedDraft({
        approvalStatus: 'pending_approval',
        approvedAt: now,
        approvedByEmail: 'kai@acme.test',
      }),
    ).toBe(false);
    expect(
      isHumanApprovedDraft({
        approvalStatus: 'approved',
        approvedAt: null,
        approvedByEmail: 'kai@acme.test',
      }),
    ).toBe(false);
    expect(
      isHumanApprovedDraft({
        approvalStatus: 'approved',
        approvedAt: now,
        approvedByEmail: 'api-key:key-1',
      }),
    ).toBe(false);
    expect(
      isHumanApprovedDraft({
        approvalStatus: 'approved',
        approvedAt: now,
        approvedByEmail: '   ',
      }),
    ).toBe(false);
  });
});

describe('inbox approval gate endpoints', () => {
  const store: {
    sites: Array<Record<string, any>>;
    threads: Array<Record<string, any>>;
    drafts: Array<Record<string, any>>;
    contextNodes: Array<Record<string, any>>;
    audits: Array<Record<string, any>>;
  } = {
    sites: [],
    threads: [],
    drafts: [],
    contextNodes: [],
    audits: [],
  };

  let policyBySite: Map<number, InboxDecisionPolicy>;
  let decisionPolicyReads: number[];
  let sentReplies: Array<{ siteId: unknown; threadId: unknown; opts: any }>;
  let sentNewMessages: Array<{ siteId: unknown; opts: any }>;
  let onBeforeTxHook: (() => void) | null = null;

  function rowsForTable(name: string): Array<Record<string, any>> {
    switch (name) {
      case 'sites':
        return store.sites;
      case 'inbox_threads':
        return store.threads;
      case 'inbox_drafts':
        return store.drafts;
      case 'site_context_nodes':
        return store.contextNodes;
      default:
        return [];
    }
  }

  const mockDb: any = {
    async transaction(fn: (tx: any) => Promise<any>) {
      if (onBeforeTxHook) {
        const hook = onBeforeTxHook;
        onBeforeTxHook = null;
        hook();
      }
      return fn(mockDb);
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
          return Promise.resolve(rows.slice(0, limitN).map((r) => ({ ...r }))).then(resolve);
        },
      };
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
              updated.push({ ...r });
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
  };

  const verifySiteAccess = async (req: any) => req.org?.orgId ?? 'org-1';
  const logAuditFn = async (entry: any) => {
    store.audits.push(entry);
  };
  const runIdempotentFn: any = async (_store: any, opts: any) => opts.run({ recordId: undefined });

  const approveHandler = createDraftApproveHandler({
    db: mockDb,
    logAuditFn: logAuditFn as any,
    verifySiteAccess,
    sendReplyFn: async (siteId, threadId, opts) => {
      sentReplies.push({ siteId, threadId, opts });
      return { messageId: 701 };
    },
    runIdempotentFn,
  });

  const draftSendHandler = createDraftSendHandler({
    db: mockDb,
    logAuditFn: logAuditFn as any,
    verifySiteAccess,
    isAsyncDeliveryEnabledFn: () => false,
    sendReplyFn: async (siteId, threadId, opts) => {
      sentReplies.push({ siteId, threadId, opts });
      return { messageId: 702 };
    },
    runIdempotentFn,
  });

  const replyHandler = createInboxReplyHandler({
    getDecisionPolicyFn: async (siteId) => {
      decisionPolicyReads.push(siteId);
      return policyBySite.get(siteId) ?? { ...DEFAULT_INBOX_DECISION_POLICY };
    },
    logAuditFn: logAuditFn as any,
    verifySiteAccess,
    isAsyncDeliveryEnabledFn: () => false,
    sendReplyFn: async (siteId, threadId, opts) => {
      sentReplies.push({ siteId, threadId, opts });
      return { messageId: 703 };
    },
    runIdempotentFn,
  });

  const inboxSendHandler = createInboxSendHandler({
    getDecisionPolicyFn: async (siteId) => {
      decisionPolicyReads.push(siteId);
      return policyBySite.get(siteId) ?? { ...DEFAULT_INBOX_DECISION_POLICY };
    },
    logAuditFn: logAuditFn as any,
    verifySiteAccess,
    isAsyncDeliveryEnabledFn: () => false,
    sendNewMessageFn: async (siteId, opts) => {
      sentNewMessages.push({ siteId, opts });
      return { threadId: 88, messageId: 704 } as any;
    },
    runIdempotentFn,
  });

  beforeEach(() => {
    store.sites = [{ id: 1, orgId: 'org-1', domain: 'example.com' }];
    store.threads = [
      {
        id: 10,
        siteId: 1,
        channel: 'email',
        visibility: 'private',
        tgBotId: null,
        tgUsername: null,
      },
    ];
    store.drafts = [
      {
        id: 50,
        siteId: 1,
        threadId: 10,
        bodyText: 'Thanks for contacting support.',
        bodyHtml: null,
        approvalStatus: 'pending_approval',
        approvedByEmail: null,
        approvedAt: null,
        sentAt: null,
        createdAt: new Date('2026-12-30T00:00:00.000Z'),
      },
    ];
    store.contextNodes = [];
    store.audits = [];
    policyBySite = new Map();
    decisionPolicyReads = [];
    sentReplies = [];
    sentNewMessages = [];
    onBeforeTxHook = null;
  });

  describe('POST .../drafts/$draftId/approve', () => {
    it('rejects org-scoped BA send API key with 403 human_approval_required and leaves draft untouched', async () => {
      const { res, out } = makeRes();
      await approveHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          body: { send: true },
          user: { userId: null, email: 'api-key:ba-key-1', viaToken: true },
          org: { orgId: 'org-1', source: 'ba-key' },
          apiKey: { id: 'ba-key-1', scope: 'send', source: 'ba-key', createdByUserId: 'u1' },
        },
        res,
      );

      expect(out.statusCode).toBe(403);
      expect(out.body.error.code).toBe('human_approval_required');
      expect(store.drafts[0]!.approvalStatus).toBe('pending_approval');
      expect(store.drafts[0]!.approvedByEmail).toBeNull();
      expect(sentReplies).toHaveLength(0);
      expect(store.audits).toHaveLength(0);
    });

    it('rejects legacy ts-token API key and synthetic api-key:* actor email with 403 human_approval_required', async () => {
      const tsRes = makeRes();
      await approveHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          body: { send: false },
          user: { userId: 1, email: 'kai@example.com', viaToken: true },
          org: { orgId: 'org-1', source: 'ts-token' },
          apiKey: { id: 'ts-1', scope: 'send', source: 'ts-token', createdByUserId: null },
        },
        tsRes.res,
      );
      expect(tsRes.out.statusCode).toBe(403);
      expect(tsRes.out.body.error.code).toBe('human_approval_required');

      const syntheticRes = makeRes();
      await approveHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          body: { send: false },
          user: { userId: null, email: 'api-key:forged' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        },
        syntheticRes.res,
      );
      expect(syntheticRes.out.statusCode).toBe(403);
      expect(syntheticRes.out.body.error.code).toBe('human_approval_required');
      expect(sentReplies).toHaveLength(0);
    });

    it('allows human browser session to approve-only and approve-and-send with real human email', async () => {
      const approveOnly = makeRes();
      await approveHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          body: { send: false },
          user: { userId: 2, email: 'support-member@example.com' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        },
        approveOnly.res,
      );

      expect(approveOnly.out.statusCode).toBe(200);
      expect(store.drafts[0]!.approvalStatus).toBe('approved');
      expect(store.drafts[0]!.approvedByEmail).toBe('support-member@example.com');
      expect(store.drafts[0]!.approvedAt).toBeInstanceOf(Date);
      expect(sentReplies).toHaveLength(0);

      const approveSend = makeRes();
      await approveHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          body: { send: true },
          user: { userId: 2, email: 'support-member@example.com' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        },
        approveSend.res,
      );

      expect(approveSend.out.statusCode).toBe(200);
      expect(approveSend.out.body.messageId).toBe(701);
      expect(sentReplies).toHaveLength(1);
      expect(sentReplies[0]!.opts.operatorEmail).toBe('support-member@example.com');
    });
  });

  describe('POST .../drafts/$draftId/send', () => {
    const apiKeyCtx = {
      user: { userId: null, email: 'api-key:ba-key-1', viaToken: true },
      org: { orgId: 'org-1', source: 'ba-key' },
      apiKey: { id: 'ba-key-1', scope: 'send', source: 'ba-key', createdByUserId: 'u1' },
    };

    it('rejects API key when draft is not human-approved (draft, pending_approval, missing approvedAt, api-key:* approver, empty approver)', async () => {
      const unapprovedVariants = [
        { approvalStatus: 'draft', approvedAt: null, approvedByEmail: null },
        { approvalStatus: 'pending_approval', approvedAt: null, approvedByEmail: null },
        { approvalStatus: 'approved', approvedAt: null, approvedByEmail: 'kai@example.com' },
        { approvalStatus: 'approved', approvedAt: new Date(), approvedByEmail: null },
        { approvalStatus: 'approved', approvedAt: new Date(), approvedByEmail: '   ' },
        { approvalStatus: 'approved', approvedAt: new Date(), approvedByEmail: 'api-key:ba-key-1' },
        { approvalStatus: 'approved', approvedAt: new Date(), approvedByEmail: 'system:auto' },
      ];

      for (const variant of unapprovedVariants) {
        Object.assign(store.drafts[0]!, variant, { sentAt: null });
        const { res, out } = makeRes();
        await draftSendHandler(
          {
            method: 'POST',
            query: { id: '1', threadId: '10', draftId: '50' },
            headers: {},
            ...apiKeyCtx,
          },
          res,
        );
        expect(out.statusCode).toBe(403);
        expect(out.body.error.code).toBe('draft_approval_required');
      }
      expect(sentReplies).toHaveLength(0);
    });

    it('enforces approval inside atomic claim transaction against TOCTOU revocation', async () => {
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'approved',
        approvedAt: new Date('2026-12-30T01:00:00.000Z'),
        approvedByEmail: 'kai@example.com',
        sentAt: null,
      });
      onBeforeTxHook = () => {
        store.drafts[0]!.approvalStatus = 'pending_approval';
        store.drafts[0]!.approvedAt = null;
        store.drafts[0]!.approvedByEmail = null;
      };

      const { res, out } = makeRes();
      await draftSendHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          ...apiKeyCtx,
        },
        res,
      );

      expect(out.statusCode).toBe(403);
      expect(out.body.error.code).toBe('draft_approval_required');
      expect(sentReplies).toHaveLength(0);
    });

    it('allows API key to send a human-approved draft', async () => {
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'approved',
        approvedAt: new Date('2026-12-30T01:00:00.000Z'),
        approvedByEmail: 'kai@example.com',
        sentAt: null,
      });

      const { res, out } = makeRes();
      await draftSendHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          ...apiKeyCtx,
        },
        res,
      );

      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ ok: true, messageId: 702 });
      expect(sentReplies).toHaveLength(1);
      expect(store.drafts[0]!.approvalStatus).toBe('sent');
      expect(store.drafts[0]!.approvedByEmail).toBe('kai@example.com');
    });

    it('keeps human browser session able to send unapproved drafts directly from UI', async () => {
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'draft',
        approvedAt: null,
        approvedByEmail: null,
        sentAt: null,
      });

      const { res, out } = makeRes();
      await draftSendHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          user: { userId: 1, email: 'kai@example.com' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        },
        res,
      );

      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ ok: true, messageId: 702 });
      expect(sentReplies).toHaveLength(1);
    });

    it('replays cached result on API-key idempotent retry of an already-sent human-approved draft and returns 409 on mismatched/keyless retry', async () => {
      const records = new Map<string, any>();
      let nextRecId = 1;
      const memStore: any = {
        async tryInsert(a: any) {
          const k = `${a.siteId}:${a.key}`;
          if (records.has(k)) return null;
          const row = {
            id: nextRecId++,
            siteId: a.siteId,
            key: a.key,
            fingerprint: a.fingerprint,
            status: 'in_progress',
            responseStatus: null,
            responseBody: null,
            createdAt: new Date(),
            expiresAt: a.expiresAt,
          };
          records.set(k, row);
          return row;
        },
        async find(siteId: number, key: string) {
          return records.get(`${siteId}:${key}`) ?? null;
        },
        async reclaim() {
          return null;
        },
        async commit(id: number, result: any) {
          for (const r of records.values()) {
            if (r.id === id) {
              r.status = 'done';
              r.responseStatus = result.status;
              r.responseBody = result.body;
            }
          }
        },
      };

      const idempotentDraftSendHandler = createDraftSendHandler({
        db: mockDb,
        logAuditFn: logAuditFn as any,
        verifySiteAccess,
        isAsyncDeliveryEnabledFn: () => false,
        findAcceptedDeliveryFn: async () => null,
        sendReplyFn: async (siteId, threadId, opts) => {
          sentReplies.push({ siteId, threadId, opts });
          return { messageId: 777 };
        },
        runIdempotentFn: (_store, opts) => runIdempotent(memStore, opts),
      });

      const approvedAt = new Date('2026-12-30T01:00:00.000Z');
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'approved',
        approvedAt,
        approvedByEmail: 'kai@example.com',
        sentAt: null,
      });

      // 1st call succeeds and marks draft sent while preserving human approval attribution.
      const first = makeRes();
      await idempotentDraftSendHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: { 'idempotency-key': 'idem-approved-1' },
          ...apiKeyCtx,
        },
        first.res,
      );
      expect(first.out.statusCode).toBe(200);
      expect(first.out.body).toEqual({ ok: true, messageId: 777 });
      expect(sentReplies).toHaveLength(1);
      expect(isHumanApprovedSentDraft(store.drafts[0]!)).toBe(true);

      // 2nd call with the SAME Idempotency-Key replays 200 without re-sending (NOT 403).
      const replay = makeRes();
      await idempotentDraftSendHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: { 'idempotency-key': 'idem-approved-1' },
          ...apiKeyCtx,
        },
        replay.res,
      );
      expect(replay.out.statusCode).toBe(200);
      expect(replay.out.body).toEqual({ ok: true, messageId: 777 });
      expect(sentReplies).toHaveLength(1);

      // 3rd call without Idempotency-Key returns 409 draft_already_sent (NOT 403 and NOT double-send).
      const keyless = makeRes();
      await idempotentDraftSendHandler(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          ...apiKeyCtx,
        },
        keyless.res,
      );
      expect(keyless.out.statusCode).toBe(409);
      expect(keyless.out.body.error.code).toBe('draft_already_sent');
      expect(sentReplies).toHaveLength(1);
    });

    it('enforces atomic human approval and preserves human approver attribution on the async durable claim path', async () => {
      const approvedAt = new Date('2026-12-30T01:00:00.000Z');
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'approved',
        approvedAt,
        approvedByEmail: 'kai@example.com',
        sentAt: null,
      });

      // Async draft-send route passes requireHumanApproval: true to sendReply for API-key callers
      // and maps draft_approval_required back to HTTP 403.
      let asyncOptsSeen: any = null;
      const asyncHandlerOk = createDraftSendHandler({
        db: mockDb,
        logAuditFn: logAuditFn as any,
        verifySiteAccess,
        isAsyncDeliveryEnabledFn: () => true,
        sendReplyFn: async (_siteId, _threadId, opts) => {
          asyncOptsSeen = opts;
          return { messageId: 801, delivery: { uid: 'dlv_1', status: 'queued' } as any };
        },
        runIdempotentFn,
      });
      const asyncOk = makeRes();
      await asyncHandlerOk(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          ...apiKeyCtx,
        },
        asyncOk.res,
      );
      expect(asyncOk.out.statusCode).toBe(202);
      expect(asyncOptsSeen?.requireHumanApproval).toBe(true);
      expect(asyncOptsSeen?.claimDraftId).toBe(50);

      const asyncHandlerRevoked = createDraftSendHandler({
        db: mockDb,
        logAuditFn: logAuditFn as any,
        verifySiteAccess,
        isAsyncDeliveryEnabledFn: () => true,
        sendReplyFn: async () => {
          throw new Error('draft_approval_required');
        },
        runIdempotentFn,
      });
      const asyncRevoked = makeRes();
      await asyncHandlerRevoked(
        {
          method: 'POST',
          query: { id: '1', threadId: '10', draftId: '50' },
          headers: {},
          ...apiKeyCtx,
        },
        asyncRevoked.res,
      );
      expect(asyncRevoked.out.statusCode).toBe(403);
      expect(asyncRevoked.out.body.error.code).toBe('draft_approval_required');

      // Direct claimDraftForReplyInTx: unapproved or api-key-approved drafts throw draft_approval_required.
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'pending_approval',
        approvedAt: null,
        approvedByEmail: null,
        sentAt: null,
      });
      await expect(
        claimDraftForReplyInTx(mockDb, {
          siteId: 1,
          threadId: 10,
          claimDraftId: 50,
          operatorEmail: 'api-key:ba-key-1',
          requireHumanApproval: true,
          now: new Date('2026-12-30T02:00:00.000Z'),
        }),
      ).rejects.toThrow('draft_approval_required');

      Object.assign(store.drafts[0]!, {
        approvalStatus: 'approved',
        approvedAt,
        approvedByEmail: 'api-key:ba-key-1',
        sentAt: null,
      });
      await expect(
        claimDraftForReplyInTx(mockDb, {
          siteId: 1,
          threadId: 10,
          claimDraftId: 50,
          operatorEmail: 'api-key:ba-key-1',
          requireHumanApproval: true,
          now: new Date('2026-12-30T02:00:00.000Z'),
        }),
      ).rejects.toThrow('draft_approval_required');

      // Direct claimDraftForReplyInTx: human-approved draft succeeds and preserves human attribution!
      Object.assign(store.drafts[0]!, {
        approvalStatus: 'approved',
        approvedAt,
        approvedByEmail: 'kai@example.com',
        sentAt: null,
      });
      const claimTime = new Date('2026-12-30T02:00:00.000Z');
      await claimDraftForReplyInTx(mockDb, {
        siteId: 1,
        threadId: 10,
        claimDraftId: 50,
        operatorEmail: 'api-key:ba-key-1',
        requireHumanApproval: true,
        now: claimTime,
      });
      expect(store.drafts[0]!.approvalStatus).toBe('sent');
      expect(store.drafts[0]!.sentAt).toEqual(claimTime);
      expect(store.drafts[0]!.approvedByEmail).toBe('kai@example.com');
      expect(store.drafts[0]!.approvedAt).toEqual(approvedAt);
    });
  });

  describe('POST .../inbox/threads/$threadId/reply', () => {
    it('blocks API key by default (allowApiKeyDirectSend=false) with 403 human_approval_required', async () => {
      const { res, out } = makeRes();
      await replyHandler(
        jsonStreamReq(
          { body: 'Direct agent reply' },
          {
            query: { id: '1', threadId: '10' },
            user: { userId: null, email: 'api-key:ba-key-1', viaToken: true },
            org: { orgId: 'org-1', source: 'ba-key' },
            apiKey: { id: 'ba-key-1', scope: 'send', source: 'ba-key', createdByUserId: 'u1' },
          },
        ),
        res,
      );

      expect(out.statusCode).toBe(403);
      expect(out.body.error.code).toBe('human_approval_required');
      expect(out.body.error.message).toContain(
        'POST /api/sites/:id/inbox/threads/:threadId/drafts',
      );
      expect(out.body.error.message).toContain('allowApiKeyDirectSend');
      expect(decisionPolicyReads).toEqual([1]);
      expect(sentReplies).toHaveLength(0);
    });

    it('allows API key reply when site opts in with allowApiKeyDirectSend=true', async () => {
      policyBySite.set(1, { ...DEFAULT_INBOX_DECISION_POLICY, allowApiKeyDirectSend: true });
      const { res, out } = makeRes();
      await replyHandler(
        jsonStreamReq(
          { body: 'Opt-in direct reply' },
          {
            query: { id: '1', threadId: '10' },
            user: { userId: null, email: 'api-key:ba-key-1', viaToken: true },
            org: { orgId: 'org-1', source: 'ba-key' },
            apiKey: { id: 'ba-key-1', scope: 'send', source: 'ba-key', createdByUserId: 'u1' },
          },
        ),
        res,
      );

      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ messageId: 703 });
      expect(sentReplies).toHaveLength(1);
    });

    it('allows human browser session reply even when allowApiKeyDirectSend=false', async () => {
      const { res, out } = makeRes();
      await replyHandler(
        jsonStreamReq(
          { body: 'Human browser reply' },
          {
            query: { id: '1', threadId: '10' },
            user: { userId: 1, email: 'kai@example.com' },
            org: { orgId: 'org-1', source: 'session' },
            apiKey: null,
          },
        ),
        res,
      );

      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ messageId: 703 });
      expect(decisionPolicyReads).toEqual([]);
      expect(sentReplies).toHaveLength(1);
    });
  });

  describe('POST .../inbox/send', () => {
    const sendPayload = {
      to: ['customer@example.com'],
      subject: 'Hello',
      body: 'Direct outbound email',
    };

    it('blocks API key by default (allowApiKeyDirectSend=false) with 403 human_approval_required', async () => {
      const { res, out } = makeRes();
      await inboxSendHandler(
        jsonStreamReq(sendPayload, {
          query: { id: '1' },
          user: { userId: null, email: 'api-key:ba-key-1', viaToken: true },
          org: { orgId: 'org-1', source: 'ba-key' },
          apiKey: { id: 'ba-key-1', scope: 'send', source: 'ba-key', createdByUserId: 'u1' },
        }),
        res,
      );

      expect(out.statusCode).toBe(403);
      expect(out.body.error.code).toBe('human_approval_required');
      expect(out.body.error.message).toContain(
        'POST /api/sites/:id/inbox/threads/:threadId/drafts',
      );
      expect(out.body.error.message).toContain('allowApiKeyDirectSend');
      expect(decisionPolicyReads).toEqual([1]);
      expect(sentNewMessages).toHaveLength(0);
    });

    it('allows API key send when site opts in with allowApiKeyDirectSend=true', async () => {
      policyBySite.set(1, { ...DEFAULT_INBOX_DECISION_POLICY, allowApiKeyDirectSend: true });
      const { res, out } = makeRes();
      await inboxSendHandler(
        jsonStreamReq(sendPayload, {
          query: { id: '1' },
          user: { userId: null, email: 'api-key:ba-key-1', viaToken: true },
          org: { orgId: 'org-1', source: 'ba-key' },
          apiKey: { id: 'ba-key-1', scope: 'send', source: 'ba-key', createdByUserId: 'u1' },
        }),
        res,
      );

      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ threadId: 88, messageId: 704 });
      expect(sentNewMessages).toHaveLength(1);
    });

    it('allows human browser session send even when allowApiKeyDirectSend=false', async () => {
      const { res, out } = makeRes();
      await inboxSendHandler(
        jsonStreamReq(sendPayload, {
          query: { id: '1' },
          user: { userId: 1, email: 'kai@example.com' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        }),
        res,
      );

      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ threadId: 88, messageId: 704 });
      expect(decisionPolicyReads).toEqual([]);
      expect(sentNewMessages).toHaveLength(1);
    });
  });

  describe('PATCH .../inbox/decision-policy allowApiKeyDirectSend', () => {
    it('validates schema strictly and requires interactive human browser workspace admin with audit log', async () => {
      expect(decisionPolicyPatchSchema.safeParse({ allowApiKeyDirectSend: true }).success).toBe(
        true,
      );
      expect(decisionPolicyPatchSchema.safeParse({ allowApiKeyDirectSend: 'true' }).success).toBe(
        false,
      );

      let current: InboxDecisionPolicy = { ...DEFAULT_INBOX_DECISION_POLICY };
      const patchHandler = createDecisionPolicyPatchHandler({
        updatePolicyFn: async (_siteId, patch) => {
          current = mergeInboxDecisionPolicy(current, patch);
          return current;
        },
        logAuditFn: logAuditFn as any,
      });

      const tdb = { assertSiteInOrg: async () => {} };

      // Legacy ts-token admin cannot flip allowApiKeyDirectSend
      const tokenRes = makeRes();
      await patchHandler({
        req: {
          user: { userId: 1, email: 'kai@example.com', viaToken: true },
          org: { orgId: 'org-1', source: 'ts-token' },
          apiKey: { id: 'ts-1', scope: 'write', source: 'ts-token' },
        },
        res: tokenRes.res,
        siteId: 1,
        tdb,
        body: { allowApiKeyDirectSend: true },
        actor: { source: 'ts-token' },
      });
      expect(tokenRes.out.statusCode).toBe(403);
      expect(tokenRes.out.body.error.code).toBe('human_approval_required');
      expect(current.allowApiKeyDirectSend).toBe(false);
      expect(store.audits).toHaveLength(0);

      // Interactive browser workspace admin succeeds and emits audit event
      const browserRes = makeRes();
      await patchHandler({
        req: {
          user: { userId: 1, email: 'kai@example.com' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        },
        res: browserRes.res,
        siteId: 1,
        tdb,
        body: { allowApiKeyDirectSend: true },
        actor: { source: 'browser' },
      });
      expect(browserRes.out.statusCode).toBe(200);
      expect(browserRes.out.body.policy.allowApiKeyDirectSend).toBe(true);
      expect(store.audits).toHaveLength(1);
      expect(store.audits[0]!.action).toBe('inbox.decision_policy_updated');
      expect(store.audits[0]!.metadata.allowApiKeyDirectSend).toBe(true);
    });
  });

  describe('PUT/PATCH .../agent-policy allowApiKeyDirectSend gate', () => {
    it('blocks legacy ts-token admin from writing rateLimitsJson.inboxDecision.allowApiKeyDirectSend while allowing browser admin with audit log', async () => {
      expect(
        hasAllowApiKeyDirectSendField({ inboxDecision: { allowApiKeyDirectSend: true } }),
      ).toBe(true);
      expect(hasAllowApiKeyDirectSendField({ inboxDecision: { profile: 'saas_support' } })).toBe(
        false,
      );

      const upserts: Array<{ siteId: number; patch: any }> = [];
      const agentPolicyHandler = createAgentPolicyHandler({
        db: mockDb,
        siteInRequestOrgFn: async () => true,
        requireCurrentOrgAdminActorFn: async (req) =>
          req.apiKey?.source === 'ts-token'
            ? {
                baUserId: 'ba-1',
                actor: 'ts-token:user:1',
                source: 'ts-token',
                orgId: 'org-1',
                role: 'owner',
              }
            : {
                baUserId: 'ba-1',
                actor: 'browser:user:1',
                source: 'browser',
                orgId: 'org-1',
                role: 'owner',
              },
        upsertSiteAgentPolicyFn: async (siteId, patch) => {
          upserts.push({ siteId, patch });
          return { siteId, rateLimitsJson: patch.rateLimitsJson ?? null } as any;
        },
        logAuditFn: logAuditFn as any,
      });

      // ts-token admin attempting to enable allowApiKeyDirectSend via agent-policy -> 403
      for (const method of ['PUT', 'PATCH']) {
        const denied = makeRes();
        await agentPolicyHandler(
          {
            method,
            query: { id: '1' },
            body: { rateLimitsJson: { inboxDecision: { allowApiKeyDirectSend: true } } },
            user: { userId: 1, email: 'kai@example.com', viaToken: true },
            org: { orgId: 'org-1', source: 'ts-token' },
            apiKey: { id: 'ts-1', scope: 'write', source: 'ts-token' },
          },
          denied.res,
        );
        expect(denied.out.statusCode).toBe(403);
        expect(denied.out.body.error.code).toBe('human_approval_required');
      }
      expect(upserts).toHaveLength(0);
      expect(store.audits).toHaveLength(0);

      // Unrelated agent-policy write via ts-token admin still works.
      const unrelated = makeRes();
      await agentPolicyHandler(
        {
          method: 'PATCH',
          query: { id: '1' },
          body: { tone: 'concise' },
          user: { userId: 1, email: 'kai@example.com', viaToken: true },
          org: { orgId: 'org-1', source: 'ts-token' },
          apiKey: { id: 'ts-1', scope: 'write', source: 'ts-token' },
        },
        unrelated.res,
      );
      expect(unrelated.out.statusCode).toBe(200);
      expect(upserts).toHaveLength(1);

      // Interactive browser workspace admin succeeds and emits inbox.decision_policy_updated audit.
      const browserAllowed = makeRes();
      await agentPolicyHandler(
        {
          method: 'PATCH',
          query: { id: '1' },
          body: { rateLimitsJson: { inboxDecision: { allowApiKeyDirectSend: true } } },
          user: { userId: 1, email: 'kai@example.com' },
          org: { orgId: 'org-1', source: 'session' },
          apiKey: null,
        },
        browserAllowed.res,
      );
      expect(browserAllowed.out.statusCode).toBe(200);
      expect(upserts).toHaveLength(2);
      expect(store.audits).toHaveLength(1);
      expect(store.audits[0]!.action).toBe('inbox.decision_policy_updated');
      expect(store.audits[0]!.metadata.allowApiKeyDirectSend).toBe(true);
    });
  });
});
