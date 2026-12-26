import type { EmailSendError, InboxDeliveryProvider } from '@/lib/integrations/types';

const RESEND_IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

export type InboxDeliveryFailureDecision = {
  status: 'queued' | 'failed' | 'unknown';
  availableAt: Date;
};

export function decideInboxDeliveryFailure(input: {
  provider: InboxDeliveryProvider;
  acceptedAt: Date;
  attemptCount: number;
  error: EmailSendError;
  now?: Date;
}): InboxDeliveryFailureDecision {
  const now = input.now ?? new Date();
  const withinResendWindow =
    input.provider === 'resend' &&
    now.getTime() - input.acceptedAt.getTime() < RESEND_IDEMPOTENCY_WINDOW_MS;
  const canRetry =
    input.error.retryable &&
    input.attemptCount < MAX_ATTEMPTS &&
    (input.provider !== 'resend' || withinResendWindow);
  if (canRetry) {
    const backoffMs = Math.min(60_000, 1000 * 2 ** Math.max(0, input.attemptCount - 1));
    const retryAfterMs =
      typeof input.error.evidence?.retryAfterMs === 'number' &&
      Number.isFinite(input.error.evidence.retryAfterMs) &&
      input.error.evidence.retryAfterMs > 0
        ? Math.round(input.error.evidence.retryAfterMs)
        : 0;
    const delayMs = Math.max(backoffMs, retryAfterMs);
    return { status: 'queued', availableAt: new Date(now.getTime() + delayMs) };
  }
  return {
    status: input.error.outcome === 'unknown' ? 'unknown' : 'failed',
    availableAt: now,
  };
}
