import { describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';

import { parseResendWebhookEnvelope, verifyResendWebhookSignature } from './webhooks';

describe('Resend webhook envelope', () => {
  it('keeps only bounded values needed before provider parsing', () => {
    const envelope = parseResendWebhookEnvelope(
      Buffer.from(
        JSON.stringify({
          type: 'email.delivered',
          created_at: '2026-08-01T00:00:00.000Z',
          data: {
            email_id: 'provider-message',
            to: ['person@example.com'],
            subject: 'Subject',
            tags: { arcops_delivery: 'idl_delivery' },
            ignored: { secret: true },
          },
          ignored: true,
        }),
      ),
    );

    expect(envelope).toEqual({
      type: 'email.delivered',
      created_at: '2026-08-01T00:00:00.000Z',
      data: {
        email_id: 'provider-message',
        created_at: undefined,
        from: undefined,
        to: ['person@example.com'],
        cc: undefined,
        bcc: undefined,
        subject: 'Subject',
        tags: { arcops_delivery: 'idl_delivery' },
      },
    });
  });

  it('rejects malformed collection members instead of leaking them downstream', () => {
    const envelope = parseResendWebhookEnvelope(
      Buffer.from(
        JSON.stringify({
          type: 'email.received',
          data: {
            email_id: 'provider-message',
            to: ['valid@example.com', { address: 'not-a-string' }],
            tags: { arcops_delivery: 42 },
          },
        }),
      ),
    );

    expect(envelope.data?.to).toBeUndefined();
    expect(envelope.data?.tags).toBeUndefined();
  });

  it('returns an empty envelope for invalid JSON', () => {
    expect(parseResendWebhookEnvelope(Buffer.from('{'))).toEqual({});
  });

  it('accepts an unexpired previous secret but rejects it after retirement', () => {
    const nowMs = Date.parse('2026-08-01T00:00:00.000Z');
    const timestamp = String(Math.floor(nowMs / 1_000));
    const id = 'svix-previous-secret';
    const body = JSON.stringify({ type: 'email.delivered', data: { email_id: 'email-1' } });
    const previousKey = Buffer.from('previous-secret').toString('base64');
    const signature = crypto
      .createHmac('sha256', Buffer.from(previousKey, 'base64'))
      .update(`${id}.${timestamp}.${body}`)
      .digest('base64');
    const headers = {
      'svix-id': id,
      'svix-timestamp': timestamp,
      'svix-signature': `v1,${signature}`,
    };
    expect(
      verifyResendWebhookSignature(
        body,
        headers,
        `whsec_${Buffer.from('current-secret').toString('base64')}`,
        [
          {
            signingSecret: `whsec_${previousKey}`,
            expiresAt: '2026-08-02T00:00:00.000Z',
          },
        ],
        nowMs,
      ),
    ).toBe('previous');
    expect(() =>
      verifyResendWebhookSignature(
        body,
        headers,
        `whsec_${Buffer.from('current-secret').toString('base64')}`,
        [
          {
            signingSecret: `whsec_${previousKey}`,
            expiresAt: '2026-07-31T00:00:00.000Z',
          },
        ],
        nowMs,
      ),
    ).toThrow('signature mismatch');
  });
});
