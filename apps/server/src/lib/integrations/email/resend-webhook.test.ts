// Resend inbound webhook: svix signature verification (known vector) +
// parseInboundWebhook end-to-end mapping with a mocked Resend API.
//
// The known vector was computed OUTSIDE this test (openssl-equivalent, see
// values below) so a regression in the HMAC construction fails the test
// instead of silently agreeing with itself.

import { describe, it, expect } from 'bun:test';

import {
  ResendEmailProvider,
  verifySvixSignature,
  MAX_INBOUND_ATTACH_BYTES,
} from '@/lib/integrations/email/resend';
import { VerifyError } from '@/lib/integrations/types';

// whsec_ + base64("my-test-secret-key-123")
const SECRET = 'whsec_bXktdGVzdC1zZWNyZXQta2V5LTEyMw==';
const SVIX_ID = 'msg_2jvK5R2yq8Q9eJzL0xAMPLE';
const SVIX_TS = '1752800000';
const BODY = '{"type":"email.received","data":{"email_id":"56761188-7520-42d8-8898-ff6fc54ce618"}}';
// Precomputed: base64(HMAC-SHA256(key=base64-decoded secret, "${id}.${ts}.${body}"))
const EXPECTED_SIG = 'vtvz46PXLzFbPW+HcfHkgF+mbv93c1RNFZzC1UTNV/U=';

const NOW = Number(SVIX_TS) + 60; // 1 minute after the webhook was signed

function sigHeaders(sig: string): Record<string, string> {
  return { 'svix-id': SVIX_ID, 'svix-timestamp': SVIX_TS, 'svix-signature': sig };
}

describe('verifySvixSignature', () => {
  it('accepts the known-vector signature', () => {
    expect(() =>
      verifySvixSignature(BODY, sigHeaders(`v1,${EXPECTED_SIG}`), SECRET, NOW),
    ).not.toThrow();
  });

  it('accepts a matching signature among multiple v1 candidates (rotation)', () => {
    expect(() =>
      verifySvixSignature(BODY, sigHeaders(`v1,bm90LXRoZS1zaWc= v1,${EXPECTED_SIG}`), SECRET, NOW),
    ).not.toThrow();
  });

  it('rejects a wrong signature', () => {
    expect(() =>
      verifySvixSignature(
        BODY,
        sigHeaders('v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
        SECRET,
        NOW,
      ),
    ).toThrow(VerifyError);
  });

  it('rejects a tampered body', () => {
    expect(() =>
      verifySvixSignature(
        BODY.replace('5676', '9676'),
        sigHeaders(`v1,${EXPECTED_SIG}`),
        SECRET,
        NOW,
      ),
    ).toThrow(VerifyError);
  });

  it('rejects a timestamp outside the 5-minute tolerance', () => {
    expect(() =>
      verifySvixSignature(BODY, sigHeaders(`v1,${EXPECTED_SIG}`), SECRET, NOW + 600),
    ).toThrow(/tolerance/);
  });

  it('rejects missing svix headers', () => {
    expect(() => verifySvixSignature(BODY, {}, SECRET, NOW)).toThrow(VerifyError);
  });

  it('rejects a timestamp with a valid numeric prefix and trailing data', () => {
    expect(() =>
      verifySvixSignature(
        BODY,
        { ...sigHeaders(`v1,${EXPECTED_SIG}`), 'svix-timestamp': `${SVIX_TS}garbage` },
        SECRET,
        NOW,
      ),
    ).toThrow(VerifyError);
  });
});

describe('ResendEmailProvider.parseInboundWebhook', () => {
  const CONFIG = { apiKey: 're_key', signingSecret: SECRET, fromDomain: 'mail.example.com' };

  // A body larger than the 25 MiB inbound cap. Reused across the cap tests:
  // the Response wraps it in a read-only stream, so reads never mutate it.
  const OVERSIZED = Buffer.alloc(MAX_INBOUND_ATTACH_BYTES + 1, 0x41);

  function providerWithApi(api: {
    email?: unknown;
    attachmentUrls?: Record<string, string>;
    attachmentBytes?: Record<string, BodyInit>;
  }) {
    const requested: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const u = String(url);
      requested.push(u);
      if (u === 'https://api.resend.com/emails/receiving/email-1') {
        return new Response(JSON.stringify(api.email ?? {}), { status: 200 });
      }
      const attachMatch = u.match(/\/attachments\/(.+)$/);
      if (attachMatch && api.attachmentUrls) {
        const dl = api.attachmentUrls[attachMatch[1]];
        return dl
          ? new Response(JSON.stringify({ download_url: dl }), { status: 200 })
          : new Response('{}', { status: 404 });
      }
      if (api.attachmentBytes && u in api.attachmentBytes) {
        return new Response(api.attachmentBytes[u], { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    return { provider: new ResendEmailProvider(CONFIG, { fetchImpl }), requested };
  }

  function sign(body: string): Record<string, string> {
    // Re-derive a valid signature for arbitrary bodies (test-local, mirrors
    // the vector algorithm; the vector test above pins the algorithm itself).
    const crypto = require('crypto') as typeof import('crypto');
    const key = Buffer.from(SECRET.replace(/^whsec_/, ''), 'base64');
    const sig = crypto
      .createHmac('sha256', key)
      .update(`${SVIX_ID}.${SVIX_TS}.${body}`)
      .digest('base64');
    return sigHeaders(`v1,${sig}`);
  }

  it('verifies, fetches content, and maps to a canonical InboundEmail', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      created_at: '2026-07-18T00:00:00Z',
      data: {
        email_id: 'email-1',
        from: 'jane@customer.com',
        to: ['support@example.com'],
        cc: [],
        subject: 'Need help',
        message_id: '<m1@customer.com>',
        attachments: [
          {
            id: 'att-1',
            filename: 'a.png',
            content_type: 'image/png',
            content_disposition: 'attachment',
          },
        ],
      },
    });
    const { provider } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'jane@customer.com',
        to: ['support@example.com'],
        subject: 'Need help',
        message_id: '<m1@customer.com>',
        text: 'plain body',
        html: '<p>plain body</p>',
        headers: { from: 'Jane Doe <jane@customer.com>' },
        created_at: '2026-07-18T00:00:01Z',
        attachments: [
          {
            id: 'att-1',
            filename: 'a.png',
            content_type: 'image/png',
            content_disposition: 'attachment',
            size: 4,
          },
        ],
      },
      attachmentUrls: { 'att-1': 'https://inbound-cdn.resend.com/a.png' },
      attachmentBytes: { 'https://inbound-cdn.resend.com/a.png': 'PNGS' },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      expect(email.threadKey).toBe('<m1@customer.com>');
      // headers.from (display name preserved) wins over the bare address.
      expect(email.from).toBe('Jane Doe <jane@customer.com>');
      expect(email.to).toEqual(['support@example.com']);
      expect(email.subject).toBe('Need help');
      expect(email.text).toBe('plain body');
      expect(email.html).toBe('<p>plain body</p>');
      expect(email.providerMessageId).toBe('email-1');
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments![0].filename).toBe('a.png');
      expect(email.attachments![0].content!.toString()).toBe('PNGS');
      expect(email.receivedAt.toISOString()).toBe('2026-07-18T00:00:01.000Z');
    } finally {
      Date.now = origNow;
    }
  });

  it('falls back to a stable synthetic threadKey when message_id is absent', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      data: { email_id: 'email-1', from: 'a@b.com', to: ['s@example.com'], subject: 's' },
    });
    const { provider } = providerWithApi({
      email: { id: 'email-1', from: 'a@b.com', to: ['s@example.com'], text: 't', html: null },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      expect(email.threadKey).toBe('<resend-email-1@inbox-ingest.local>');
    } finally {
      Date.now = origNow;
    }
  });

  it('rejects a bad signature before any API call', async () => {
    const { provider, requested } = providerWithApi({ email: {} });
    await expect(
      provider.parseInboundWebhook(
        BODY,
        sigHeaders('v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
      ),
    ).rejects.toThrow(VerifyError);
    expect(requested).toHaveLength(0);
  });

  it('rejects non-email.received events', async () => {
    const body = JSON.stringify({ type: 'email.bounced', data: { email_id: 'email-1' } });
    const { provider } = providerWithApi({ email: {} });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      await expect(provider.parseInboundWebhook(body, sign(body))).rejects.toThrow(VerifyError);
    } finally {
      Date.now = origNow;
    }
  });

  it('drops an attachment URL outside the Resend inbound CDN without fetching it', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      data: {
        email_id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [{ id: 'att-1', filename: 'unsafe.bin' }],
      },
    });
    const unsafeUrl = 'https://internal.example/attachment';
    const { provider, requested } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [{ id: 'att-1', filename: 'unsafe.bin' }],
      },
      attachmentUrls: { 'att-1': unsafeUrl },
      attachmentBytes: { [unsafeUrl]: 'unsafe' },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      // Dropped bytes, kept record: the loss is visible, not silent.
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments![0]).toMatchObject({
        filename: 'unsafe.bin',
        attachmentError: 'fetch_failed',
      });
      expect(email.attachments![0].content).toBeUndefined();
      expect(requested).not.toContain(unsafeUrl);
    } finally {
      Date.now = origNow;
    }
  });

  // Inbound attachment hard cap (Gate finding on KEH-166): metadata `size` is
  // untrusted (Resend's webhook fallback omits it; an upstream can understate
  // it), so the cap must be enforced on ACTUAL bytes streamed from the signed
  // download URL. An oversized attachment is aborted mid-download and its
  // bytes dropped - never buffered whole or persisted - while a marked
  // placeholder record (attachmentError) preserves the loss, and a legit
  // sibling still gets stored.
  it('drops an oversized attachment when metadata omits size', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      created_at: '2026-07-18T00:00:00Z',
      data: {
        email_id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream' },
        ],
      },
    });
    const { provider, requested } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        created_at: '2026-07-18T00:00:00Z',
        // No `size` - mirrors Resend's metadata-only webhook fallback.
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream' },
        ],
      },
      attachmentUrls: { 'att-1': 'https://inbound-cdn.resend.com/big' },
      attachmentBytes: { 'https://inbound-cdn.resend.com/big': OVERSIZED },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      // No over-limit bytes persisted; a marked record preserves the loss.
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments![0]).toMatchObject({
        filename: 'big.bin',
        attachmentError: 'oversized',
      });
      expect(email.attachments![0].content).toBeUndefined();
      // No `size` -> advisory skip does not fire; the body IS fetched then
      // aborted mid-stream by the hard cap (proving the cap runs on real bytes).
      expect(requested).toContain('https://inbound-cdn.resend.com/big');
    } finally {
      Date.now = origNow;
    }
  });

  it('drops an oversized attachment when metadata size is understated', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      created_at: '2026-07-18T00:00:00Z',
      data: {
        email_id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream' },
        ],
      },
    });
    const { provider } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        created_at: '2026-07-18T00:00:00Z',
        // Declared 4 bytes (a lie) - must NOT let the real cap be bypassed.
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream', size: 4 },
        ],
      },
      attachmentUrls: { 'att-1': 'https://inbound-cdn.resend.com/big' },
      attachmentBytes: { 'https://inbound-cdn.resend.com/big': OVERSIZED },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      // Declared size is advisory only; the actual-byte cap still drops it.
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments![0]).toMatchObject({
        filename: 'big.bin',
        attachmentError: 'oversized',
      });
      expect(email.attachments![0].content).toBeUndefined();
    } finally {
      Date.now = origNow;
    }
  });

  it('skips a single attachment whose declared size alone exceeds the cap (no download)', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      created_at: '2026-07-18T00:00:00Z',
      data: {
        email_id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream' },
        ],
      },
    });
    const { provider, requested } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        created_at: '2026-07-18T00:00:00Z',
        // Honestly declared over the cap -> advisory pre-download skip.
        attachments: [
          {
            id: 'att-1',
            filename: 'big.bin',
            content_type: 'application/octet-stream',
            size: MAX_INBOUND_ATTACH_BYTES + 1,
          },
        ],
      },
      attachmentUrls: { 'att-1': 'https://inbound-cdn.resend.com/big' },
      attachmentBytes: { 'https://inbound-cdn.resend.com/big': Buffer.alloc(10, 0x42) },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments![0]).toMatchObject({
        filename: 'big.bin',
        attachmentError: 'oversized',
      });
      expect(email.attachments![0].content).toBeUndefined();
      // Declared oversize -> the signed download URL is never fetched.
      expect(requested).not.toContain('https://inbound-cdn.resend.com/big');
    } finally {
      Date.now = origNow;
    }
  });

  it('still stores a legit attachment alongside a dropped oversized one', async () => {
    const body = JSON.stringify({
      type: 'email.received',
      created_at: '2026-07-18T00:00:00Z',
      data: {
        email_id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [
          { id: 'att-big', filename: 'big.bin', content_type: 'application/octet-stream' },
          { id: 'att-ok', filename: 'ok.txt', content_type: 'text/plain' },
        ],
      },
    });
    const { provider } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        created_at: '2026-07-18T00:00:00Z',
        attachments: [
          { id: 'att-big', filename: 'big.bin', content_type: 'application/octet-stream' },
          { id: 'att-ok', filename: 'ok.txt', content_type: 'text/plain', size: 4 },
        ],
      },
      attachmentUrls: {
        'att-big': 'https://inbound-cdn.resend.com/big',
        'att-ok': 'https://inbound-cdn.resend.com/ok',
      },
      attachmentBytes: {
        'https://inbound-cdn.resend.com/big': OVERSIZED,
        'https://inbound-cdn.resend.com/ok': 'OK!!',
      },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      // Oversized marked (no bytes), legit stored - no over-limit bytes persisted.
      expect(email.attachments).toHaveLength(2);
      const legit = email.attachments!.find((a) => a.filename === 'ok.txt')!;
      expect(legit.content!.toString()).toBe('OK!!');
      const dropped = email.attachments!.find((a) => a.filename === 'big.bin')!;
      expect(dropped).toMatchObject({ attachmentError: 'oversized' });
      expect(dropped.content).toBeUndefined();
    } finally {
      Date.now = origNow;
    }
  });

  it('aborts the download mid-stream when bytes cross the cap (does not buffer whole)', async () => {
    // A chunked source (1 MiB/enqueue, 50 enqueues => 50 MiB) that would far
    // exceed the 25 MiB cap if read to completion. `pulls` counts how many
    // chunks the provider actually consumed - proving the reader stops early
    // instead of buffering the entire body before checking.
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 50) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
      },
    });
    const body = JSON.stringify({
      type: 'email.received',
      created_at: '2026-07-18T00:00:00Z',
      data: {
        email_id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream' },
        ],
      },
    });
    const { provider } = providerWithApi({
      email: {
        id: 'email-1',
        from: 'a@b.com',
        to: ['s@example.com'],
        subject: 's',
        created_at: '2026-07-18T00:00:00Z',
        attachments: [
          { id: 'att-1', filename: 'big.bin', content_type: 'application/octet-stream' },
        ],
      },
      attachmentUrls: { 'att-1': 'https://inbound-cdn.resend.com/big' },
      attachmentBytes: { 'https://inbound-cdn.resend.com/big': stream },
    });
    const origNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const email = await provider.parseInboundWebhook(body, sign(body));
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments![0]).toMatchObject({ attachmentError: 'oversized' });
      expect(email.attachments![0].content).toBeUndefined();
      // Cap is 25 MiB at 1 MiB/chunk -> the reader stops around chunk 26, well
      // before the 50-chunk source is exhausted (50 would mean it buffered all).
      expect(pulls).toBeGreaterThanOrEqual(26);
      expect(pulls).toBeLessThan(40);
    } finally {
      Date.now = origNow;
    }
  });
});
