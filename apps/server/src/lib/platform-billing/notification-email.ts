import { createHash } from 'node:crypto';

const RESEND_API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

export type PlatformPaymentFailedEmail = {
  email: string;
  siteName: string;
  manageUrl: string;
  graceEndsAt: string | null;
  siteId: number;
};

function emailContent({ siteName, manageUrl, graceEndsAt }: PlatformPaymentFailedEmail) {
  const subject = `Action needed: payment failed for ${siteName}`;
  const graceLine = graceEndsAt
    ? `We'll keep retrying your card until ${new Date(graceEndsAt).toUTCString()}. After that, daily execution pauses until a payment succeeds.`
    : `We'll keep retrying your card for a few days. After that, daily execution pauses until a payment succeeds.`;
  const text = [
    `The latest payment for your Arcops Growth subscription (${siteName}) failed.`,
    '',
    graceLine,
    '',
    'Already-published work stays live and your history, receipts, and rollback handles are kept. Update your payment method to keep daily execution running:',
    manageUrl,
    '',
    '— Arcops',
  ].join('\n');
  const html = [
    `<p>The latest payment for your Arcops Growth subscription (<strong>${siteName}</strong>) failed.</p>`,
    `<p>${graceLine}</p>`,
    `<p>Already-published work stays live and your history, receipts, and rollback handles are kept.</p>`,
    `<p><a href="${manageUrl}">Update your payment method</a> to keep daily execution running.</p>`,
    `<p>— Arcops</p>`,
  ].join('');
  return { subject, text, html };
}

/**
 * Sends the payment-failed notification. Called once per transition into
 * past_due (the persistence layer gates repeats and webhook replays). The
 * caller catches failures: a notification error must never fail webhook
 * processing or reconciliation.
 */
export async function sendPlatformPaymentFailedEmail(
  input: PlatformPaymentFailedEmail,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const content = emailContent(input);
  const resendApiKey = process.env.RESEND_API_KEY;

  if (resendApiKey) {
    const idempotencyKey = createHash('sha256')
      .update(`arcops-billing-payment-failed:${input.siteId}:${input.graceEndsAt ?? 'none'}`)
      .digest('hex');
    const response = await fetchImpl(RESEND_API_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${resendApiKey}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        from:
          process.env.PLATFORM_BILLING_EMAIL_FROM ??
          process.env.AUTH_EMAIL_FROM ??
          'Arcops <billing@arcops.cc>',
        to: [input.email],
        subject: content.subject,
        text: content.text,
        html: content.html,
        tags: [
          { name: 'category', value: 'billing' },
          { name: 'kind', value: 'payment-failed' },
        ],
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Resend billing email failed: ${response.status} ${detail}`.trim());
    }
    return;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Billing email provider is not configured');
  }

  console.info(
    `[platform-billing-email] payment failed notice for ${input.email}: ${input.manageUrl}`,
  );
}
