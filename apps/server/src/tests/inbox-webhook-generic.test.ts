import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { InboundRoute, ParsedInbound } from '@/lib/inbox';
import {
  createGenericWebhookHandler,
  type GenericWebhookDeps,
  parseSiteWebhookSecretsEnv,
  verifyWebhookHmacSignature,
} from '@/routes/api/inbox/webhook/generic';
import { runNextHandler } from '@/server/next-shim';

const ORIGINAL_ENV = {
  INBOX_GENERIC_WEBHOOK_SECRET: process.env.INBOX_GENERIC_WEBHOOK_SECRET,
  INBOX_GENERIC_WEBHOOK_SITE_SECRETS: process.env.INBOX_GENERIC_WEBHOOK_SITE_SECRETS,
};

let recordedCalls: Array<{ inbound: ParsedInbound; route?: InboundRoute }> = [];
let activeSiteOrgById = new Map<number, string>([
  [1, 'org-1'],
  [7, 'org-7'],
]);
let apiKeyResult: Awaited<ReturnType<GenericWebhookDeps['resolveApiKey']>> = null;

function buildHandler() {
  return createGenericWebhookHandler(() => ({
    handleInboundWebhook: async (inbound, route) => {
      recordedCalls.push({ inbound, route });
      return { threadId: 101, messageId: 202, siteId: route?.siteId ?? 1 };
    },
    resolveApiKey: async () => apiKeyResult,
    loadActiveSiteOrgId: async (siteId) => activeSiteOrgById.get(siteId) ?? null,
    isMaintenance: () => false,
  }));
}

beforeEach(() => {
  recordedCalls = [];
  apiKeyResult = null;
  activeSiteOrgById = new Map([
    [1, 'org-1'],
    [7, 'org-7'],
  ]);
  delete process.env.INBOX_GENERIC_WEBHOOK_SECRET;
  delete process.env.INBOX_GENERIC_WEBHOOK_SITE_SECRETS;
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('verifyWebhookHmacSignature & parseSiteWebhookSecretsEnv', () => {
  test('parses JSON and colon-delimited per-site secret maps', () => {
    expect(parseSiteWebhookSecretsEnv('{"1":"sec-a","7":"sec-b"}')).toEqual(
      new Map([
        [1, 'sec-a'],
        [7, 'sec-b'],
      ]),
    );
    expect(parseSiteWebhookSecretsEnv('1:sec-a, 7:sec-b')).toEqual(
      new Map([
        [1, 'sec-a'],
        [7, 'sec-b'],
      ]),
    );
  });

  test('verifies sha256= and timestamped t=...,v1=... HMAC signatures', () => {
    const secret = 'test-webhook-secret';
    const raw = Buffer.from('{"hello":"world"}', 'utf8');
    const now = 1_700_000_000;

    const rawHex = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    expect(
      verifyWebhookHmacSignature({
        secret,
        signatureHeader: `sha256=${rawHex}`,
        rawBody: raw,
        nowSec: now,
      }),
    ).toBe(true);

    const tsHex = crypto.createHmac('sha256', secret).update(`${now}.`).update(raw).digest('hex');
    expect(
      verifyWebhookHmacSignature({
        secret,
        signatureHeader: `t=${now},v1=${tsHex}`,
        rawBody: raw,
        nowSec: now + 60,
      }),
    ).toBe(true);

    expect(
      verifyWebhookHmacSignature({
        secret,
        signatureHeader: `t=${now},v1=${tsHex}`,
        rawBody: raw,
        nowSec: now + 600,
      }),
    ).toBe(false);
  });
});

describe('POST /api/inbox/webhook/generic', () => {
  test('returns 500 secret_not_configured when no global or per-site secret is configured', async () => {
    const res = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'alice@example.com', to: 'support@acme.test', text: 'Hi' }),
      }),
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'secret_not_configured' });
  });

  test('rejects invalid Bearer token with 401', async () => {
    process.env.INBOX_GENERIC_WEBHOOK_SECRET = 'correct-secret';

    const res = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic', {
        method: 'POST',
        headers: {
          authorization: 'Bearer wrong-secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ from: 'alice@example.com', to: 'support@acme.test', text: 'Hi' }),
      }),
    );

    expect(res.status).toBe(401);
    expect(recordedCalls).toHaveLength(0);
  });

  test('accepts JSON email payload authenticated via global Bearer secret', async () => {
    process.env.INBOX_GENERIC_WEBHOOK_SECRET = 'global-secret-123';

    const res = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic', {
        method: 'POST',
        headers: {
          authorization: 'Bearer global-secret-123',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Alice Customer <Alice@Customer.Test>',
          to: ['Support@Acme.Test'],
          subject: 'Need invoice',
          text: 'Could you send my invoice?',
          headers: { 'Auto-Submitted': 'no' },
          attachments: [
            {
              filename: 'receipt.txt',
              contentType: 'text/plain',
              content: Buffer.from('hello', 'utf8').toString('base64'),
            },
          ],
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, result: { threadId: 101 } });
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.inbound).toMatchObject({
      envelopeTo: 'support@acme.test',
      from: { email: 'alice@customer.test', name: 'Alice Customer' },
      to: ['support@acme.test'],
      subject: 'Need invoice',
      text: 'Could you send my invoice?',
    });
    expect(recordedCalls[0]?.inbound.attachments[0]).toMatchObject({
      filename: 'receipt.txt',
      content_type: 'text/plain',
      size: 5,
    });
    expect(recordedCalls[0]?.route).toBeUndefined();
  });

  test('accepts raw RFC 5322 MIME payload authenticated via HMAC signature', async () => {
    const secret = 'hmac-secret-456';
    process.env.INBOX_GENERIC_WEBHOOK_SECRET = secret;

    const rawMime = [
      'From: "Bob" <bob@customer.test>',
      'To: support@acme.test',
      'Subject: Login issue',
      'Message-ID: <mime-1@customer.test>',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Cannot log in.',
    ].join('\r\n');
    const rawBuf = Buffer.from(rawMime, 'utf8');
    const sig = crypto.createHmac('sha256', secret).update(rawBuf).digest('hex');

    const res = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic', {
        method: 'POST',
        headers: {
          'content-type': 'message/rfc822',
          'x-envelope-to': 'support@acme.test',
          'x-webhook-signature': `sha256=${sig}`,
        },
        body: rawMime,
      }),
    );

    expect(res.status).toBe(200);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.inbound).toMatchObject({
      messageId: '<mime-1@customer.test>',
      envelopeTo: 'support@acme.test',
      from: { email: 'bob@customer.test', name: 'Bob' },
      subject: 'Login issue',
    });
    expect(recordedCalls[0]?.inbound.text?.trim()).toBe('Cannot log in.');
  });

  test('authenticates per-site secret and pins InboundRoute to that siteId', async () => {
    process.env.INBOX_GENERIC_WEBHOOK_SITE_SECRETS = JSON.stringify({ 7: 'site-7-secret' });

    const body = JSON.stringify({
      siteId: 7,
      from: 'carol@customer.test',
      envelopeTo: 'help@site7.example',
      subject: 'Help',
      text: 'Hello',
    });
    const sig = crypto.createHmac('sha256', 'site-7-secret').update(body).digest('hex');

    const res = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-arcops-signature': `sha256=${sig}`,
        },
        body,
      }),
    );

    expect(res.status).toBe(200);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.route).toEqual({
      siteId: 7,
      expectedAddress: 'help@site7.example',
    });
  });

  test('authenticates per-site org API key with write/send scope and blocks cross-org site', async () => {
    apiKeyResult = {
      orgId: 'org-7',
      scope: 'write',
      source: 'ba-key',
      siteConstraint: 7,
      userId: null,
      email: null,
      viaToken: null,
      keyId: 'key-7',
    };

    const allowed = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic?siteId=7', {
        method: 'POST',
        headers: {
          authorization: 'Bearer arcops_key_7',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: 'dave@customer.test',
          to: 'support@site7.example',
          text: 'Via API key',
        }),
      }),
    );
    expect(allowed.status).toBe(200);
    expect(recordedCalls[0]?.route).toEqual({
      siteId: 7,
      expectedAddress: 'support@site7.example',
    });

    const crossOrg = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic?siteId=1', {
        method: 'POST',
        headers: {
          authorization: 'Bearer arcops_key_7',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: 'dave@customer.test',
          to: 'support@site1.example',
          text: 'Cross org attempt',
        }),
      }),
    );
    expect(crossOrg.status).toBe(401);
  });

  test('ignores x-arcops-auth-results header so generic API-key and MIME callers cannot spoof trustedAuthResults', async () => {
    apiKeyResult = {
      orgId: 'org-7',
      scope: 'write',
      source: 'ba-key',
      siteConstraint: 7,
      userId: null,
      email: null,
      viaToken: null,
      keyId: 'key-7',
    };

    const jsonRes = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic?siteId=7', {
        method: 'POST',
        headers: {
          authorization: 'Bearer arcops_key_7',
          'content-type': 'application/json',
          'x-arcops-auth-results':
            'mx.cloudflare.net; dmarc=pass header.from=notify.cloudflare.com',
        },
        body: JSON.stringify({
          from: 'noreply@notify.cloudflare.com',
          to: 'support@site7.example',
          subject: 'Notice',
          text: 'Spoofed protected sender via generic write key',
        }),
      }),
    );
    expect(jsonRes.status).toBe(200);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.inbound.trustedAuthResults ?? null).toBeNull();

    const secret = 'hmac-secret-456';
    process.env.INBOX_GENERIC_WEBHOOK_SECRET = secret;
    const rawMime = [
      'From: noreply@notify.cloudflare.com',
      'To: support@site7.example',
      'Subject: Notice',
      'Message-ID: <spoof-auth@notify.cloudflare.com>',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Spoofed protected sender via generic MIME.',
    ].join('\r\n');
    const sig = crypto
      .createHmac('sha256', secret)
      .update(Buffer.from(rawMime, 'utf8'))
      .digest('hex');

    const mimeRes = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic', {
        method: 'POST',
        headers: {
          'content-type': 'message/rfc822',
          'x-envelope-to': 'support@site7.example',
          'x-webhook-signature': `sha256=${sig}`,
          'x-arcops-auth-results':
            'mx.cloudflare.net; dmarc=pass header.from=notify.cloudflare.com',
        },
        body: rawMime,
      }),
    );
    expect(mimeRes.status).toBe(200);
    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[1]?.inbound.trustedAuthResults ?? null).toBeNull();
  });

  test('enforces multi-site siteConstraints on generic webhook bearer keys', async () => {
    activeSiteOrgById.set(8, 'org-7');
    activeSiteOrgById.set(9, 'org-7');
    apiKeyResult = {
      orgId: 'org-7',
      scope: 'write',
      source: 'ba-key',
      siteConstraint: null,
      siteConstraints: [7, 8],
      userId: null,
      email: null,
      viaToken: null,
      keyId: 'key-multi-7-8',
    };

    const allowed = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic?siteId=8', {
        method: 'POST',
        headers: {
          authorization: 'Bearer arcops_key_multi',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: 'dave@customer.test',
          to: 'support@site8.example',
          text: 'Allowed multi-site webhook',
        }),
      }),
    );
    expect(allowed.status).toBe(200);
    expect(recordedCalls[0]?.route?.siteId).toBe(8);

    const denied = await runNextHandler(
      buildHandler(),
      new Request('http://localhost/api/inbox/webhook/generic?siteId=9', {
        method: 'POST',
        headers: {
          authorization: 'Bearer arcops_key_multi',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: 'dave@customer.test',
          to: 'support@site9.example',
          text: 'Unauthorized site webhook',
        }),
      }),
    );
    expect(denied.status).toBe(401);
  });
});
