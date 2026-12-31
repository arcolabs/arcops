// KEH-276: the draft path (create -> send) ships the HTML body, matching the
// reply/send paths from KEH-274. These tests pin:
//   1. POST drafts accepts + persists an optional `bodyHtml` (same wire
//      contract as reply.ts: camelCase, whitespace-only = absent) and echoes
//      it in the 201 response.
//   2. POST drafts WITHOUT bodyHtml is unchanged (no bodyHtml key written).
//   3. draft send passes the stored HTML through to sendReply, and a legacy
//      draft (body_html NULL) sends with bodyHtml === undefined — i.e. the
//      pre-KEH-276 text-only behavior, zero regression.
//   4. body_text validation (required / 50KB cap) is untouched.
//
// Placement: src/tests/, not under the filesystem-discovered API route tree.
//
// Module-mocks the leaves (@/db/client) per the collect.test.ts pattern; the
// routes run for real (raw handler + body parsing + sendReply call shape), with
// the actor stamped directly and sendReply captured. Keyless sends skip the
// idempotency store entirely
// (runIdempotent: `if (!key) return run()`), so no store mock is needed and
// the fingerprint/idempotency contract is not exercised here (pinned by
// src/lib/draft-send-replay.test.ts).
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { formatMikaDraftEnvelope, parseMikaDraftBody } from '@/lib/mika-draft-body';

const SITE = { id: 7 };
const THREAD = { id: 479 };
const DRAFT_ID = 45;
const USER = { userId: 1, email: 'kai@arco.test' };

// Generic thenable drip-chain (same shape as collect.test.ts): every
// intermediate call (.from/.where/.orderBy/.returning/.set) returns the chain
// again; awaiting resolves the bound result.
function thenable(result: unknown) {
  const base: any = {
    then: (resolve: (v: unknown) => unknown) => resolve(result),
  };
  return new Proxy(base, {
    get(t, k) {
      if (k === 'then') return t.then;
      return () => thenable(result);
    },
  });
}

const selectQueue: unknown[][] = [];
const insertValues: Record<string, unknown>[] = [];
let insertRow: Record<string, unknown> = {};
const sendReplyCalls: Array<{ siteId: unknown; threadId: unknown; opts: Record<string, unknown> }> =
  [];

function insertThenable(): unknown {
  const base: any = {
    then: (resolve: (v: unknown) => unknown) => resolve([insertRow]),
  };
  return new Proxy(base, {
    get(t, k) {
      if (k === 'then') return t.then;
      if (k === 'values')
        return (v: Record<string, unknown>) => {
          insertValues.push(v);
          // The route returns .returning()'s row verbatim; mirror the real
          // insert so response assertions see what was written.
          insertRow = { id: 123, sentAt: null, createdAt: new Date(), ...v };
          return insertThenable();
        };
      return () => insertThenable();
    },
  });
}

mock.module('@/db/client', () => ({
  db: {
    execute: async () => [{ org_id: 'org-test' }],
    select: () => thenable(selectQueue.shift() ?? []),
    insert: () => insertThenable(),
    // Atomic claim in draft send: UPDATE ... RETURNING id -> one row = won.
    update: () => thenable([{ id: DRAFT_ID }]),
  },
}));

mock.module('@/lib/audit', () => ({
  logAudit: async () => {},
}));

// Capture what draft send hands to sendReply - the core KEH-276 passthrough.
const realInboxSpecifier: string = '@/lib/inbox?real-inbox-drafts-html=1';
const realInbox = (await import(realInboxSpecifier)) as typeof import('@/lib/inbox');

mock.module('@/lib/inbox', () => ({
  ...realInbox,
  formatMikaDraftEnvelope,
  parseMikaDraftBody,
  recordMikaMailSessionEntries: async () => undefined,
  defaultArcopsMailboxAddress: (domain: string) => `mika@${domain}`,
  isInboxAsyncDeliveryEnabled: () => false,
  findAcceptedInboxDeliveryForRequest: async () => null,
  sendReply: async (siteId: unknown, threadId: unknown, opts: Record<string, unknown>) => {
    sendReplyCalls.push({ siteId, threadId, opts });
    return { messageId: 999 };
  },
}));

function fakeRes() {
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    setHeader(k: string, v: string) {
      res.headers[k.toLowerCase()] = v;
      return res;
    },
    status(n: number) {
      res.statusCode = n;
      return res;
    },
    json(o: unknown) {
      res.body = o;
      return res;
    },
    end() {
      return res;
    },
  };
  return res;
}

let draftsHandler: (req: any, res: any) => Promise<unknown>;
let sendHandler: (req: any, res: any) => Promise<unknown>;

beforeEach(async () => {
  selectQueue.length = 0;
  insertValues.length = 0;
  insertRow = {};
  sendReplyCalls.length = 0;
  if (!draftsHandler) {
    ({ handler: draftsHandler } =
      await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts'));
  }
  if (!sendHandler) {
    ({ handler: sendHandler } =
      await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/send'));
  }
});

function postDrafts(body: Record<string, unknown>) {
  selectQueue.push([SITE], [THREAD]);
  const res = fakeRes();
  return {
    res,
    done: draftsHandler(
      {
        method: 'POST',
        query: { id: '7', threadId: '479' },
        body,
        headers: {},
        user: USER,
        org: { orgId: 'org-test', siteConstraint: null, source: 'session' },
      },
      res,
    ),
  };
}

function postSend(draft: Record<string, unknown>) {
  selectQueue.push([THREAD], [draft]);
  const res = fakeRes();
  return {
    res,
    done: sendHandler(
      {
        method: 'POST',
        query: { id: '7', threadId: '479', draftId: String(DRAFT_ID) },
        headers: {},
        user: USER,
        org: { orgId: 'org-test', siteConstraint: null, source: 'session' },
      },
      res,
    ),
  };
}

describe('draft create bodyHtml (KEH-276)', () => {
  it('accepts + persists + echoes an optional bodyHtml', async () => {
    const { res, done } = postDrafts({
      body_text: 'Hello **there**',
      bodyHtml: '<p>Hello <strong>there</strong></p>',
    });
    await done;
    expect(res.statusCode).toBe(201);
    expect(insertValues).toHaveLength(1);
    expect(insertValues[0]).toMatchObject({
      siteId: 7,
      threadId: 479,
      authorUserId: USER.userId,
      bodyText: 'Hello **there**',
      bodyHtml: '<p>Hello <strong>there</strong></p>',
    });
    expect((res.body as any).draft.bodyHtml).toBe('<p>Hello <strong>there</strong></p>');
  });

  it('without bodyHtml writes no bodyHtml key (legacy contract unchanged)', async () => {
    const { res, done } = postDrafts({ body_text: 'plain only' });
    await done;
    expect(res.statusCode).toBe(201);
    expect(insertValues[0]).toMatchObject({ bodyText: 'plain only' });
    expect('bodyHtml' in insertValues[0]).toBe(false);
  });

  it('whitespace-only bodyHtml is treated as absent (reply.ts semantics)', async () => {
    const { res, done } = postDrafts({ body_text: 'plain only', bodyHtml: '   \n ' });
    await done;
    expect(res.statusCode).toBe(201);
    expect('bodyHtml' in insertValues[0]).toBe(false);
  });

  it('non-string bodyHtml is ignored, not 500', async () => {
    const { res, done } = postDrafts({ body_text: 'plain only', bodyHtml: 42 });
    await done;
    expect(res.statusCode).toBe(201);
    expect('bodyHtml' in insertValues[0]).toBe(false);
  });

  it('oversized bodyHtml -> 422 body_html_too_large', async () => {
    const { res, done } = postDrafts({ body_text: 'ok', bodyHtml: 'x'.repeat(200_001) });
    await done;
    expect(res.statusCode).toBe(422);
    expect((res.body as any).error.code).toBe('body_html_too_large');
    expect(insertValues).toHaveLength(0);
  });

  it('body_text validation is untouched (required + 50KB cap)', async () => {
    const missing = postDrafts({ bodyHtml: '<p>html but no text</p>' });
    await missing.done;
    expect(missing.res.statusCode).toBe(422);
    expect((missing.res.body as any).error.code).toBe('body_text_required');

    const tooLarge = postDrafts({ body_text: 'x'.repeat(50_001) });
    await tooLarge.done;
    expect(tooLarge.res.statusCode).toBe(422);
    expect((tooLarge.res.body as any).error.code).toBe('body_text_too_large');
    expect(insertValues).toHaveLength(0);
  });
});

describe('draft send bodyHtml passthrough (KEH-276)', () => {
  it('passes the stored HTML part to sendReply', async () => {
    const { res, done } = postSend({
      id: DRAFT_ID,
      threadId: THREAD.id,
      siteId: SITE.id,
      bodyText: 'Hello **there**',
      bodyHtml: '<p>Hello <strong>there</strong></p>',
      sentAt: null,
    });
    await done;
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, messageId: 999 });
    expect(sendReplyCalls).toHaveLength(1);
    expect(sendReplyCalls[0]).toMatchObject({
      siteId: 7,
      threadId: 479,
      opts: {
        body: 'Hello **there**',
        bodyHtml: '<p>Hello <strong>there</strong></p>',
        operatorEmail: USER.email,
      },
    });
  });

  it('legacy draft (body_html NULL) -> sendReply gets NO bodyHtml (text-only, zero regression)', async () => {
    const { res, done } = postSend({
      id: DRAFT_ID,
      threadId: THREAD.id,
      siteId: SITE.id,
      bodyText: 'plain only',
      bodyHtml: null,
      sentAt: null,
    });
    await done;
    expect(res.statusCode).toBe(200);
    expect(sendReplyCalls).toHaveLength(1);
    expect(sendReplyCalls[0].opts.body).toBe('plain only');
    expect(sendReplyCalls[0].opts.bodyHtml).toBeUndefined();
    expect('bodyHtml' in sendReplyCalls[0].opts).toBe(false);
  });
});
