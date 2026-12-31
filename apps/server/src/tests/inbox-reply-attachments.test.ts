import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import { Readable } from 'node:stream';

import { toApiError } from '@/lib/api-error';
import { formatMikaDraftEnvelope, parseMikaDraftBody } from '@/lib/mika-draft-body';
import { runNextHandler } from '@/server/next-shim';

const SITE = {
  id: 7,
  orgId: 'org-test',
  name: 'examplestudio',
  domain: 'studio.example.com',
  cfEmailAccountId: 'cf-acct-1',
  cfEmailTokenEncrypted: 'enc-token',
};
const THREAD = {
  id: 479,
  subject: 'Need help',
  participantEmailsJson: ['customer@example.com'],
};
const DRAFT = {
  id: 45,
  bodyText: 'Hello from Mika',
  bodyHtml: null,
};
const USER = { userId: 1, email: 'kai@arco.test' };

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
const sendReplyCalls: Array<{ siteId: unknown; threadId: unknown; opts: Record<string, unknown> }> =
  [];
let sendReplyImpl: (
  siteId: unknown,
  threadId: unknown,
  opts: Record<string, unknown>,
) => Promise<Record<string, unknown>> = async () => ({ messageId: 999 });
let transactionCalled = false;

mock.module('@/db/client', () => ({
  db: {
    execute: async () => [{ org_id: 'org-test' }],
    select: () => thenable(selectQueue.shift() ?? []),
    update: () => thenable([{ id: DRAFT.id }]),
    insert: () => thenable([{ id: 123 }]),
    transaction: async (fn: any) => {
      transactionCalled = true;
      return fn({
        execute: async () => [{ id: THREAD.id }],
        select: () => thenable(selectQueue.shift() ?? []),
        update: () => thenable([{ id: DRAFT.id }]),
        insert: () => thenable([{ id: 123 }]),
      });
    },
  },
}));

mock.module('@/lib/audit', () => ({
  logAudit: async () => {},
}));

mock.module('@/lib/inbox-delivery-runner', () => ({
  kickInboxDeliveryRunner: () => undefined,
}));

const realInboxSpecifier: string = '@/lib/inbox?real-inbox-attachments=1';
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
    return sendReplyImpl(siteId, threadId, opts);
  },
}));

const draftsModSpecifier: string =
  '@/routes/api/sites/$id/inbox/threads/$threadId/drafts?reply-attachments=1';
const replyModSpecifier: string =
  '@/routes/api/sites/$id/inbox/threads/$threadId/reply?reply-attachments=1';

const { handler: draftsHandler, Route: DraftsRoute } = (await import(
  draftsModSpecifier
)) as typeof import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts');
const { handler: replyHandler } = (await import(
  replyModSpecifier
)) as typeof import('@/routes/api/sites/$id/inbox/threads/$threadId/reply');

async function invokeWithRequest(
  targetHandler: (req: any, res: any) => Promise<unknown>,
  request: Request,
  params: Record<string, string>,
  apiKey: { id: string; scope: string; source: string } | null = null,
): Promise<{ status: number; body: any }> {
  const wrapped = async (req: any, res: any) => {
    req.user = USER;
    req.org = { orgId: 'org-test', siteConstraint: null, source: 'session' };
    req.apiKey = apiKey;
    return targetHandler(req, res);
  };
  const response = await runNextHandler(wrapped, request, params, { maxBodyBytes: 26214400 });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function invokeWithFormData(
  targetHandler: (req: any, res: any) => Promise<unknown>,
  url: string,
  formData: FormData,
  params: Record<string, string>,
  apiKey: { id: string; scope: string; source: string } | null = null,
): Promise<{ status: number; body: any }> {
  const request = new Request(url, {
    method: 'POST',
    body: formData,
  });
  return invokeWithRequest(targetHandler, request, params, apiKey);
}

let unlinkSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  selectQueue.length = 0;
  sendReplyCalls.length = 0;
  transactionCalled = false;
  sendReplyImpl = async () => ({ messageId: 999 });
  unlinkSpy = spyOn(fs, 'unlinkSync');
});

afterEach(() => {
  unlinkSpy?.mockRestore();
  unlinkSpy = null;
});

describe('drafts.ts multipart attachment approve', () => {
  it('forwards multipart attachments to sendReply on action=approve and cleans up temp files', async () => {
    selectQueue.push([SITE], [THREAD], [DRAFT]);

    const fd = new FormData();
    fd.append('action', 'approve');
    fd.append('draftId', String(DRAFT.id));
    fd.append('body_text', 'Attached is the fix.');
    fd.append(
      'attachments',
      new File([Buffer.from('file-bytes-1')], 'report.pdf', { type: 'application/pdf' }),
    );
    fd.append(
      'attachments',
      new File([Buffer.from('file-bytes-2')], 'notes.txt', { type: 'text/plain' }),
    );

    const { status, body } = await invokeWithFormData(
      draftsHandler,
      'http://localhost/api/sites/7/inbox/threads/479/drafts',
      fd,
      { id: '7', threadId: '479' },
    );

    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, messageId: 999 });
    expect(sendReplyCalls).toHaveLength(1);
    expect(sendReplyCalls[0]!.siteId).toBe(7);
    expect(sendReplyCalls[0]!.threadId).toBe(479);
    expect(sendReplyCalls[0]!.opts.body).toBe('Attached is the fix.');
    expect(sendReplyCalls[0]!.opts.claimDraftId).toBe(DRAFT.id);
    const attachments = sendReplyCalls[0]!.opts.attachments as Array<{
      filename: string;
      contentType: string;
      content: Buffer;
    }>;
    const byName = Object.fromEntries(attachments.map((a) => [a.filename, a]));
    expect(attachments).toHaveLength(2);
    expect(byName['report.pdf']?.contentType).toBe('application/pdf');
    expect(byName['report.pdf']?.content.toString('utf8')).toBe('file-bytes-1');
    expect(byName['notes.txt']?.contentType).toMatch(/^text\/plain\b/);
    expect(byName['notes.txt']?.content.toString('utf8')).toBe('file-bytes-2');

    const unlinkedPaths = (unlinkSpy?.mock.calls ?? []).map((call) => String(call[0]));
    expect(unlinkedPaths.length).toBe(2);
    for (const p of unlinkedPaths) {
      expect(fs.existsSync(p)).toBe(false);
    }
  });

  it('maps payload_too_large from sendReply to HTTP 413 with Cloudflare message', async () => {
    selectQueue.push([SITE], [THREAD], [DRAFT]);
    sendReplyImpl = async () => {
      throw new Error('payload_too_large');
    };

    const fd = new FormData();
    fd.append('action', 'approve');
    fd.append('draftId', String(DRAFT.id));
    fd.append('body_text', 'Too big');
    fd.append(
      'attachments',
      new File([Buffer.from('payload')], 'big.bin', { type: 'application/octet-stream' }),
    );

    const { status, body } = await invokeWithFormData(
      draftsHandler,
      'http://localhost/api/sites/7/inbox/threads/479/drafts',
      fd,
      { id: '7', threadId: '479' },
    );

    expect(status).toBe(413);
    expect(body).toEqual({
      error: {
        code: 'payload_too_large',
        message:
          'Email and attachments exceed the provider size limit (5 MB encoded for Cloudflare Email).',
      },
    });
  });

  it('returns 422 attachments_require_send_channel instead of dropping attachments when unconfigured', async () => {
    const prevResend = process.env.RESEND_API_KEY;
    const prevV2 = process.env.EMAIL_INTEGRATION_V2_ENABLED;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
    try {
      selectQueue.push(
        [{ ...SITE, cfEmailAccountId: null, cfEmailTokenEncrypted: null }],
        [THREAD],
        [DRAFT],
      );

      const fd = new FormData();
      fd.append('action', 'approve');
      fd.append('draftId', String(DRAFT.id));
      fd.append('body_text', 'Hello');
      fd.append('attachments', new File([Buffer.from('abc')], 'a.txt', { type: 'text/plain' }));

      const { status, body } = await invokeWithFormData(
        draftsHandler,
        'http://localhost/api/sites/7/inbox/threads/479/drafts',
        fd,
        { id: '7', threadId: '479' },
      );

      expect(status).toBe(422);
      expect(body.error.code).toBe('attachments_require_send_channel');
      expect(transactionCalled).toBe(false);
      expect(sendReplyCalls).toHaveLength(0);
    } finally {
      if (prevResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevResend;
      if (prevV2 === undefined) delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
      else process.env.EMAIL_INTEGRATION_V2_ENABLED = prevV2;
    }
  });

  it('enforces max 10 attachments with 413 too_many_attachments and cleans up temp files', async () => {
    selectQueue.push([SITE], [THREAD]);

    const fd = new FormData();
    fd.append('action', 'approve');
    fd.append('body_text', 'Hello');
    for (let i = 0; i < 11; i++) {
      fd.append(
        'attachments',
        new File([Buffer.from(`f${i}`)], `f${i}.txt`, { type: 'text/plain' }),
      );
    }

    const { status, body } = await invokeWithFormData(
      draftsHandler,
      'http://localhost/api/sites/7/inbox/threads/479/drafts',
      fd,
      { id: '7', threadId: '479' },
    );

    expect(status).toBe(413);
    expect(body.error.code).toBe('too_many_attachments');
    const unlinkedPaths = (unlinkSpy?.mock.calls ?? []).map((call) => String(call[0]));
    expect(unlinkedPaths.length).toBe(11);
    for (const p of unlinkedPaths) {
      expect(fs.existsSync(p)).toBe(false);
    }
  });

  it('enforces 20 MB cap with 413 attachments_too_large and cleans up temp files', async () => {
    selectQueue.push([SITE], [THREAD]);

    const fd = new FormData();
    fd.append('action', 'approve');
    fd.append('body_text', 'Hello');
    fd.append(
      'attachments',
      new File([Buffer.alloc(1024, 0x61)], 'small.bin', { type: 'application/octet-stream' }),
    );
    fd.append(
      'attachments',
      new File([Buffer.alloc(20 * 1024 * 1024 + 1, 0x62)], 'huge.bin', {
        type: 'application/octet-stream',
      }),
    );

    const { status, body } = await invokeWithFormData(
      draftsHandler,
      'http://localhost/api/sites/7/inbox/threads/479/drafts',
      fd,
      { id: '7', threadId: '479' },
    );

    expect(status).toBe(413);
    expect(body.error.code).toBe('attachments_too_large');
    const unlinkedPaths = (unlinkSpy?.mock.calls ?? []).map((call) => String(call[0]));
    expect(unlinkedPaths.length).toBeGreaterThanOrEqual(1);
    for (const p of unlinkedPaths) {
      expect(fs.existsSync(p)).toBe(false);
    }
  });

  it('returns 404 (not 422) on bodyless probe when site is absent / cross-org', async () => {
    selectQueue.push([]);
    const req = Object.assign(Readable.from([]), {
      method: 'POST',
      query: { id: '7', threadId: '479' },
      headers: {},
      user: USER,
      org: { orgId: 'org-test', siteConstraint: null, source: 'session' },
    });
    let statusCode = 0;
    let body: any = null;
    const res: any = {
      status(n: number) {
        statusCode = n;
        return res;
      },
      json(o: unknown) {
        body = o;
        return res;
      },
      setHeader() {
        return res;
      },
    };
    await draftsHandler(req, res);
    expect(statusCode).toBe(404);
    expect(body.error.code).toBe('site_not_found');
  });

  it('Route allows >1 MB multipart payload via maxBodyBytes: 26214400', async () => {
    const fd = new FormData();
    fd.append('action', 'approve');
    fd.append(
      'attachments',
      new File([Buffer.alloc(1_200_000, 0x61)], 'over-1mb.bin', {
        type: 'application/octet-stream',
      }),
    );
    const request = new Request('http://localhost/api/sites/7/inbox/threads/479/drafts', {
      method: 'POST',
      body: fd,
    });
    const postHandler = (DraftsRoute.options?.server?.handlers as any)?.POST;
    expect(typeof postHandler).toBe('function');
    const response = await postHandler({ request, params: { id: '7', threadId: '479' } });
    // Passes readRawBody (>1 MB allowed by maxBodyBytes: 26214400) and hits auth (401), not 413.
    expect(response.status).toBe(401);
  });

  it('rejects write-scoped and send-scoped API keys on action=approve with 403 human_approval_required', async () => {
    for (const apiKey of [
      { id: 'key-write', scope: 'write', source: 'ba-key' },
      { id: 'key-send', scope: 'send', source: 'ba-key' },
    ]) {
      selectQueue.length = 0;
      selectQueue.push([SITE], [THREAD]);

      const fd = new FormData();
      fd.append('action', 'approve');
      fd.append('draftId', String(DRAFT.id));
      fd.append('body_text', 'Should require human browser session');
      fd.append('attachments', new File([Buffer.from('abc')], 'a.txt', { type: 'text/plain' }));

      const { status, body } = await invokeWithFormData(
        draftsHandler,
        'http://localhost/api/sites/7/inbox/threads/479/drafts',
        fd,
        { id: '7', threadId: '479' },
        apiKey,
      );

      expect(status).toBe(403);
      expect(body.error.code).toBe('human_approval_required');
      expect(sendReplyCalls).toHaveLength(0);

      // JSON action=approve must also reject API keys with 403 human_approval_required.
      selectQueue.length = 0;
      selectQueue.push([SITE], [THREAD]);
      const jsonReq = new Request('http://localhost/api/sites/7/inbox/threads/479/drafts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'approve',
          draftId: DRAFT.id,
          body_text: 'Should require human browser session',
        }),
      });
      const jsonRes = await invokeWithRequest(
        draftsHandler,
        jsonReq,
        { id: '7', threadId: '479' },
        apiKey,
      );
      expect(jsonRes.status).toBe(403);
      expect(jsonRes.body.error.code).toBe('human_approval_required');
      expect(sendReplyCalls).toHaveLength(0);
    }
  });

  it('rejects attachments on non-approve drafts POST with 422 instead of dropping them', async () => {
    selectQueue.push([SITE], [THREAD]);

    const fd = new FormData();
    fd.append('body_text', 'Draft only');
    fd.append('attachments', new File([Buffer.from('abc')], 'a.txt', { type: 'text/plain' }));

    const { status, body } = await invokeWithFormData(
      draftsHandler,
      'http://localhost/api/sites/7/inbox/threads/479/drafts',
      fd,
      { id: '7', threadId: '479' },
    );

    expect(status).toBe(422);
    expect(body.error.code).toBe('attachments_not_supported');
  });

  it('forwards multipart attachments on action=approve when only platform RESEND_API_KEY is configured', async () => {
    const prevResend = process.env.RESEND_API_KEY;
    const prevV2 = process.env.EMAIL_INTEGRATION_V2_ENABLED;
    process.env.RESEND_API_KEY = 're_test_platform_key';
    delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
    try {
      selectQueue.push(
        [{ ...SITE, cfEmailAccountId: null, cfEmailTokenEncrypted: null }],
        [THREAD],
        [DRAFT],
      );

      const fd = new FormData();
      fd.append('action', 'approve');
      fd.append('draftId', String(DRAFT.id));
      fd.append('body_text', 'Sent via platform Resend');
      fd.append(
        'attachments',
        new File([Buffer.from('hello-resend')], 'note.txt', { type: 'text/plain' }),
      );

      const { status, body } = await invokeWithFormData(
        draftsHandler,
        'http://localhost/api/sites/7/inbox/threads/479/drafts',
        fd,
        { id: '7', threadId: '479' },
      );

      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, messageId: 999 });
      expect(sendReplyCalls).toHaveLength(1);
      const attachments = sendReplyCalls[0]!.opts.attachments as Array<{
        filename: string;
        contentType: string;
        content: Buffer;
      }>;
      expect(attachments).toHaveLength(1);
      expect(attachments[0]!.filename).toBe('note.txt');
      expect(attachments[0]!.content.toString('utf8')).toBe('hello-resend');
    } finally {
      if (prevResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevResend;
      if (prevV2 === undefined) delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
      else process.env.EMAIL_INTEGRATION_V2_ENABLED = prevV2;
    }
  });

  it('rejects drafts multipart when an attachments part omits Content-Type header', async () => {
    selectQueue.push([SITE], [THREAD]);
    const boundary = '----arcops-headerless-drafts';
    const rawBody = [
      `--${boundary}\r\nContent-Disposition: form-data; name="action"\r\n\r\napprove\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="draftId"\r\n\r\n${DRAFT.id}\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="body_text"\r\n\r\nHello\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="headerless.txt"\r\n\r\nsecret\r\n`,
      `--${boundary}--\r\n`,
    ].join('');

    const request = new Request('http://localhost/api/sites/7/inbox/threads/479/drafts', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: rawBody,
    });
    const { status, body } = await invokeWithRequest(draftsHandler, request, {
      id: '7',
      threadId: '479',
    });

    expect(status).toBe(400);
    expect(body.error.code).toBe('attachments_invalid_part');
    expect(sendReplyCalls).toHaveLength(0);
  });

  it('rejects explicit invalid draftId on multipart and JSON approve instead of falling back to latest draft', async () => {
    for (const invalidDraftId of ['abc', '', '0']) {
      selectQueue.length = 0;
      selectQueue.push([SITE], [THREAD], [DRAFT]);

      const fd = new FormData();
      fd.append('action', 'approve');
      fd.append('draftId', invalidDraftId);
      fd.append('body_text', 'Should not send');
      fd.append('attachments', new File([Buffer.from('abc')], 'a.txt', { type: 'text/plain' }));

      const { status, body } = await invokeWithFormData(
        draftsHandler,
        'http://localhost/api/sites/7/inbox/threads/479/drafts',
        fd,
        { id: '7', threadId: '479' },
      );

      expect(status).toBe(400);
      expect(body.error.code).toBe('invalid_draft_id');
      expect(sendReplyCalls).toHaveLength(0);
    }

    for (const invalidJsonDraftId of ['bad', -1, 1.5, null]) {
      selectQueue.length = 0;
      selectQueue.push([SITE], [THREAD], [DRAFT]);

      const request = new Request('http://localhost/api/sites/7/inbox/threads/479/drafts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'approve',
          draftId: invalidJsonDraftId,
          body_text: 'Should not send',
        }),
      });
      const { status, body } = await invokeWithRequest(draftsHandler, request, {
        id: '7',
        threadId: '479',
      });

      expect(status).toBe(400);
      expect(body.error.code).toBe('invalid_draft_id');
      expect(sendReplyCalls).toHaveLength(0);
    }
  });

  it('routes discord and web_widget draft approvals through sendReply even when no email send provider is configured', async () => {
    const prevResend = process.env.RESEND_API_KEY;
    const prevV2 = process.env.EMAIL_INTEGRATION_V2_ENABLED;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
    try {
      for (const channel of ['discord', 'web_widget'] as const) {
        selectQueue.length = 0;
        sendReplyCalls.length = 0;
        transactionCalled = false;
        selectQueue.push(
          [{ ...SITE, cfEmailAccountId: null, cfEmailTokenEncrypted: null }],
          [{ ...THREAD, channel, visibility: 'private' }],
          [DRAFT],
        );

        const request = new Request('http://localhost/api/sites/7/inbox/threads/479/drafts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'approve',
            draftId: DRAFT.id,
            body_text: `Channel reply for ${channel}`,
          }),
        });
        const { status, body } = await invokeWithRequest(draftsHandler, request, {
          id: '7',
          threadId: '479',
        });

        expect(status).toBe(200);
        expect(body).toEqual({ ok: true, messageId: 999 });
        expect(sendReplyCalls).toHaveLength(1);
        expect(sendReplyCalls[0]!.opts.claimDraftId).toBe(DRAFT.id);
        expect(transactionCalled).toBe(false);
      }
    } finally {
      if (prevResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevResend;
      if (prevV2 === undefined) delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
      else process.env.EMAIL_INTEGRATION_V2_ENABLED = prevV2;
    }
  });
});

describe('reply.ts multipart attachments & payload_too_large', () => {
  it('maps payload_too_large from sendReply to HTTP 413 and cleans up temp files', async () => {
    sendReplyImpl = async () => {
      throw new Error('payload_too_large');
    };

    const fd = new FormData();
    fd.append('body', 'Here is the file.');
    fd.append(
      'attachments',
      new File([Buffer.from('attachment-bytes')], 'clip.png', { type: 'image/png' }),
    );

    const { status, body } = await invokeWithFormData(
      replyHandler,
      'http://localhost/api/sites/7/inbox/threads/479/reply',
      fd,
      { id: '7', threadId: '479' },
    );

    expect(status).toBe(413);
    expect(body).toEqual({
      error: {
        code: 'payload_too_large',
        message: 'Email payload (body + attachments) is too large.',
      },
    });
    expect(sendReplyCalls).toHaveLength(1);
    const unlinkedPaths = (unlinkSpy?.mock.calls ?? []).map((call) => String(call[0]));
    expect(unlinkedPaths.length).toBe(1);
    for (const p of unlinkedPaths) {
      expect(fs.existsSync(p)).toBe(false);
    }
  });

  it('rejects reply multipart when an attachments part omits Content-Type and cleans up valid temp files', async () => {
    const boundary = '----arcops-headerless-reply';
    const rawBody = [
      `--${boundary}\r\nContent-Disposition: form-data; name="body"\r\n\r\nHere is the file.\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="valid.txt"\r\nContent-Type: text/plain\r\n\r\nvalid-bytes\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="headerless.txt"\r\n\r\nmissing-type\r\n`,
      `--${boundary}--\r\n`,
    ].join('');

    const request = new Request('http://localhost/api/sites/7/inbox/threads/479/reply', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: rawBody,
    });
    const { status, body } = await invokeWithRequest(replyHandler, request, {
      id: '7',
      threadId: '479',
    });

    expect(status).toBe(400);
    expect(body.error.code).toBe('attachments_invalid_part');
    expect(sendReplyCalls).toHaveLength(0);
    const unlinkedPaths = (unlinkSpy?.mock.calls ?? []).map((call) => String(call[0]));
    expect(unlinkedPaths.length).toBe(1);
    for (const p of unlinkedPaths) {
      expect(fs.existsSync(p)).toBe(false);
    }
  });

  it('toApiError maps payload_too_large directly to 413', () => {
    const apiErr = toApiError(new Error('payload_too_large'));
    expect(apiErr.httpStatus).toBe(413);
    expect(apiErr.code).toBe('payload_too_large');
  });
});
