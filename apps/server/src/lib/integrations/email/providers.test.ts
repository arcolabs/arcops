// Outbound payload mapping for the S8b email providers (KEH-141 HTML part).
// Everything rides an injected fetchImpl — no real email is ever sent.
//
// The keystone assertions:
//   - NO html -> the CF payload is byte-identical to the pre-S8b wire format
//     (from/to/subject/text/headers, no `html` key anywhere).
//   - WITH html -> text + html both present (the provider API builds
//     multipart/alternative from the two parts).
//   - Non-ASCII bodies stay ASCII-escaped on the CF wire (the prod
//     ByteString incident guard).

import { describe, it, expect } from 'bun:test';

import {
  assertCloudflareEmailSize,
  CloudflareEmailProvider,
  legacyCloudflareEmailBinding,
} from '@/lib/integrations/email/cloudflare';
import { ResendEmailProvider } from '@/lib/integrations/email/resend';
import { EmailSendError } from '@/lib/integrations/types';

type CapturedCall = { url: string; body: string; headers: Record<string, string> };

function mockFetchJson(json: unknown, ok = true, status = 200) {
  const calls: CapturedCall[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: String(init?.body ?? ''),
      headers: Object.fromEntries(Object.entries(init?.headers ?? {})),
    });
    return new Response(JSON.stringify(json), { status: ok ? status : status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const CF_OK = {
  success: true,
  errors: [],
  result: {
    message_id: 'cf_msg_123',
    delivered: ['jane@example.com'],
    permanent_bounces: [],
    queued: [],
  },
};

describe('CloudflareEmailProvider.send payload mapping', () => {
  it('freezes a legacy credential set without exposing the token', () => {
    const binding = legacyCloudflareEmailBinding({ accountId: 'acct-1', token: 'tok-1' });
    expect(binding).toBe(legacyCloudflareEmailBinding({ accountId: 'acct-1', token: 'tok-1' }));
    expect(binding).not.toBe(legacyCloudflareEmailBinding({ accountId: 'acct-1', token: 'tok-2' }));
    expect(binding).not.toContain('tok-1');
  });

  it('without html: payload is byte-identical to the legacy text-only shape', async () => {
    const { calls, fetchImpl } = mockFetchJson(CF_OK);
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    const result = await p.send({
      from: 'support@example.com',
      to: ['jane@example.com'],
      subject: 'Re: Hello',
      text: 'plain body',
      headers: { 'In-Reply-To': '<abc@x>' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct-1/email/sending/send',
    );
    expect(calls[0].headers['Authorization']).toBe('Bearer tok-1');
    expect(result.messageId).toBe('cf_msg_123');
    const payload = JSON.parse(calls[0].body);
    expect(payload).toEqual({
      from: 'support@example.com',
      to: ['jane@example.com'],
      subject: 'Re: Hello',
      text: 'plain body',
      headers: { 'In-Reply-To': '<abc@x>' },
    });
    expect('html' in payload).toBe(false);
  });

  it('with html: text + html both present (multipart/alternative parts)', async () => {
    const { calls, fetchImpl } = mockFetchJson(CF_OK);
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await p.send({
      from: 'support@example.com',
      to: ['jane@example.com'],
      subject: 'Re: Hello',
      text: 'plain body',
      html: '<p>rich <strong>body</strong></p>',
      headers: {},
    });
    const payload = JSON.parse(calls[0].body);
    expect(payload.text).toBe('plain body');
    expect(payload.html).toBe('<p>rich <strong>body</strong></p>');
  });

  it('attachments are base64-encoded with filename + MIME type', async () => {
    const { calls, fetchImpl } = mockFetchJson(CF_OK);
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await p.send({
      from: 'support@example.com',
      to: ['jane@example.com'],
      subject: 's',
      text: 'b',
      attachments: [
        { filename: 'a.pdf', content: Buffer.from('PDF-BYTES'), contentType: 'application/pdf' },
      ],
    });
    const payload = JSON.parse(calls[0].body);
    expect(payload.attachments).toEqual([
      {
        content: Buffer.from('PDF-BYTES').toString('base64'),
        filename: 'a.pdf',
        type: 'application/pdf',
        disposition: 'attachment',
      },
    ]);
  });

  it('non-ASCII bodies are \\uXXXX-escaped on the wire (pure ASCII body)', async () => {
    const { calls, fetchImpl } = mockFetchJson(CF_OK);
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await p.send({
      from: 's@example.com',
      to: ['j@example.com'],
      subject: '你好',
      text: '正文 emoji 🎉',
    });
    // Every byte of the wire body must be < 128.
    for (const ch of calls[0].body) expect(ch.charCodeAt(0)).toBeLessThan(128);
    // And the escapes decode back to the original characters.
    const payload = JSON.parse(calls[0].body);
    expect(payload.subject).toBe('你好');
    expect(payload.text).toBe('正文 emoji 🎉');
  });

  it('CF rejection throws cf_send_failed with the upstream reason', async () => {
    const { fetchImpl } = mockFetchJson(
      {
        success: false,
        errors: [{ code: 9001, message: 'email.sending.error.email.invalid' }],
        result: null,
      },
      false,
      400,
    );
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).rejects.toThrow('cf_send_failed: email.sending.error.email.invalid');
  });

  it('classifies a Cloudflare transport failure as unknown and unsafe to retry', async () => {
    const fetchImpl = (async () => {
      throw new Error('socket closed');
    }) as unknown as typeof fetch;
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    let error: unknown;
    try {
      await p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as EmailSendError).outcome).toBe('unknown');
    expect((error as EmailSendError).retryable).toBe(false);
  });

  it('accepts provider-queued recipients and preserves the recipient summary', async () => {
    const { fetchImpl } = mockFetchJson({
      success: true,
      errors: [],
      result: {
        message_id: 'cf_msg_queued',
        delivered: [],
        permanent_bounces: [],
        queued: ['j@example.com'],
      },
    });
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).resolves.toEqual({
      messageId: 'cf_msg_queued',
      recipientSummary: {
        expected: 1,
        delivered: 0,
        queued: 1,
        permanentBounces: 0,
      },
    });
  });

  it('accepts a message-id success when Cloudflare omits recipient outcomes', async () => {
    const { fetchImpl } = mockFetchJson({
      success: true,
      errors: [],
      result: { message_id: 'cf_msg_accepted', delivered: [], permanent_bounces: [], queued: [] },
    });
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).resolves.toEqual({ messageId: 'cf_msg_accepted' });
  });

  it('fails closed on a malformed Cloudflare success response', async () => {
    const { fetchImpl } = mockFetchJson({
      success: true,
      errors: [],
      result: {
        message_id: 'cf_msg_malformed',
        delivered: { recipient: 'j@example.com' },
        permanent_bounces: [],
        queued: [],
      },
    });
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).rejects.toMatchObject({
      code: 'cloudflare_invalid_success',
      outcome: 'unknown',
      retryable: false,
    });
  });

  it('accepts the provider request while preserving a permanent-bounce outcome', async () => {
    const { fetchImpl } = mockFetchJson({
      success: true,
      errors: [],
      result: {
        message_id: 'cf_msg_bounced',
        delivered: [],
        permanent_bounces: ['j@example.com'],
        queued: [],
      },
    });
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).resolves.toEqual({
      messageId: 'cf_msg_bounced',
      providerEventStatus: 'bounced',
      recipientSummary: {
        expected: 1,
        delivered: 0,
        queued: 0,
        permanentBounces: 1,
      },
    });
  });

  it('does not mark an inconsistent mixed Cloudflare recipient outcome as delivered', async () => {
    const { fetchImpl } = mockFetchJson({
      success: true,
      errors: [],
      result: {
        message_id: 'cf_msg_mixed',
        delivered: ['j@example.com'],
        permanent_bounces: [],
        queued: ['j@example.com'],
      },
    });
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).resolves.toEqual({
      messageId: 'cf_msg_mixed',
      recipientSummary: {
        expected: 1,
        delivered: 1,
        queued: 1,
        permanentBounces: 0,
      },
    });
  });

  it('marks a Cloudflare 401 auth error as not_accepted and retryable for OAuth propagation lag', async () => {
    const { fetchImpl } = mockFetchJson(
      {
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }],
        result: null,
      },
      false,
      401,
    );
    const p = new CloudflareEmailProvider({ accountId: 'acct-1', token: 'tok-1' }, { fetchImpl });
    await expect(
      p.send({ from: 's@example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).rejects.toMatchObject({
      code: 'cloudflare_http_401',
      outcome: 'not_accepted',
      retryable: true,
    });
  });

  it('rejects a message whose encoded Cloudflare wire body exceeds 5 MiB', () => {
    expect(() =>
      assertCloudflareEmailSize({
        from: 's@example.com',
        to: ['j@example.com'],
        subject: 's',
        text: 'b',
        attachments: [{ filename: 'large.bin', content: Buffer.alloc(4 * 1024 * 1024) }],
      }),
    ).toThrow('payload_too_large');
  });
});

describe('ResendEmailProvider.send payload mapping', () => {
  const RESEND_OK = { id: 're_msg_123' };

  it('text-only: no html key; text+html: both parts; headers pass through', async () => {
    const { calls, fetchImpl } = mockFetchJson(RESEND_OK);
    const p = new ResendEmailProvider(
      { apiKey: 're_key', signingSecret: 'whsec_x', fromDomain: 'mail.example.com' },
      { fetchImpl },
    );
    const r = await p.send({
      from: 'support@mail.example.com',
      to: ['jane@example.com'],
      cc: ['ops@example.com'],
      subject: 'Re: Hello',
      text: 'plain',
      html: '<p>rich</p>',
      headers: { 'In-Reply-To': '<abc@x>' },
    });
    expect(r.messageId).toBe('re_msg_123');
    expect(calls[0].url).toBe('https://api.resend.com/emails');
    expect(calls[0].headers['Authorization']).toBe('Bearer re_key');
    const payload = JSON.parse(calls[0].body);
    expect(payload).toEqual({
      from: 'support@mail.example.com',
      to: ['jane@example.com'],
      cc: ['ops@example.com'],
      subject: 'Re: Hello',
      text: 'plain',
      html: '<p>rich</p>',
      headers: { 'In-Reply-To': '<abc@x>' },
    });
  });

  it('Resend rejection throws resend_send_failed with the upstream reason', async () => {
    const { fetchImpl } = mockFetchJson({ message: 'Invalid to address' }, false, 422);
    const p = new ResendEmailProvider(
      { apiKey: 're_key', signingSecret: 'whsec_x', fromDomain: 'mail.example.com' },
      { fetchImpl },
    );
    await expect(
      p.send({ from: 's@mail.example.com', to: ['bad'], subject: 's', text: 'b' }),
    ).rejects.toThrow('resend_send_failed: Invalid to address');
  });

  it('surfaces a Resend quota exhaustion as a non-retryable provider error', async () => {
    const { fetchImpl } = mockFetchJson(
      {
        name: 'monthly_quota_exceeded',
        message: 'You have reached your monthly email quota.',
      },
      false,
      429,
    );
    const p = new ResendEmailProvider(
      { apiKey: 're_key', signingSecret: 'whsec_x', fromDomain: 'mail.example.com' },
      { fetchImpl },
    );
    let error: unknown;
    try {
      await p.send({ from: 's@mail.example.com', to: ['j@example.com'], subject: 's', text: 'b' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as EmailSendError).code).toBe('resend_monthly_quota_exceeded');
    expect((error as EmailSendError).retryable).toBe(false);
    expect((error as EmailSendError).outcome).toBe('not_accepted');
  });

  it('fails closed when Resend success omits a bounded message id', async () => {
    const { fetchImpl } = mockFetchJson({ id: { unexpected: true } });
    const p = new ResendEmailProvider(
      { apiKey: 're_key', signingSecret: 'whsec_x', fromDomain: 'mail.example.com' },
      { fetchImpl },
    );
    await expect(
      p.send({ from: 's@mail.example.com', to: ['j@example.com'], subject: 's', text: 'b' }),
    ).rejects.toMatchObject({ code: 'resend_invalid_success', outcome: 'unknown' });
  });

  it('passes a stable idempotency key to Resend', async () => {
    const { calls, fetchImpl } = mockFetchJson(RESEND_OK);
    const p = new ResendEmailProvider(
      { apiKey: 're_key', signingSecret: 'whsec_x', fromDomain: 'mail.example.com' },
      { fetchImpl },
    );
    await p.send(
      { from: 's@mail.example.com', to: ['j@example.com'], subject: 's', text: 'b' },
      { idempotencyKey: 'idl_123' },
    );
    expect(calls[0].headers['Idempotency-Key']).toBe('idl_123');
    expect(JSON.parse(calls[0].body).tags).toEqual([{ name: 'arcops_delivery', value: 'idl_123' }]);
  });
});
