import { describe, expect, it } from 'bun:test';

import { decideInboxDeliveryFailure } from '@/lib/inbox-delivery-policy';
import { EmailSendError } from '@/lib/integrations/types';

const now = new Date('2026-07-31T12:00:00.000Z');
const recent = new Date('2026-07-31T11:00:00.000Z');

describe('decideInboxDeliveryFailure', () => {
  it('retries an ambiguous Resend attempt while the idempotency key is retained', () => {
    const decision = decideInboxDeliveryFailure({
      provider: 'resend',
      acceptedAt: recent,
      attemptCount: 1,
      error: new EmailSendError('resend', 'transport', 'timeout', 'unknown', true),
      now,
    });
    expect(decision.status).toBe('queued');
    expect(decision.availableAt.toISOString()).toBe('2026-07-31T12:00:01.000Z');
  });

  it('stops retrying an ambiguous Resend attempt after the key window', () => {
    const decision = decideInboxDeliveryFailure({
      provider: 'resend',
      acceptedAt: new Date('2026-07-30T12:00:00.000Z'),
      attemptCount: 2,
      error: new EmailSendError('resend', 'transport', 'timeout', 'unknown', true),
      now,
    });
    expect(decision.status).toBe('unknown');
  });

  it('never retries an ambiguous Cloudflare attempt', () => {
    const decision = decideInboxDeliveryFailure({
      provider: 'cloudflare_email',
      acceptedAt: recent,
      attemptCount: 1,
      error: new EmailSendError('cloudflare_email', 'transport', 'timeout', 'unknown', false),
      now,
    });
    expect(decision.status).toBe('unknown');
  });

  it('marks an explicit non-retryable rejection failed', () => {
    const decision = decideInboxDeliveryFailure({
      provider: 'resend',
      acceptedAt: recent,
      attemptCount: 1,
      error: new EmailSendError('resend', 'http_422', 'invalid recipient', 'not_accepted', false),
      now,
    });
    expect(decision.status).toBe('failed');
  });
});
