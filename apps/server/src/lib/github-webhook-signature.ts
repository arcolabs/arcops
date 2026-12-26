import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyGithubWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
): boolean {
  const secret = process.env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  if (!secret || !signature?.startsWith('sha256=')) return false;
  const actual = Buffer.from(signature.slice('sha256='.length), 'hex');
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'), 'hex');
  return (
    actual.length === expected.length && actual.length > 0 && timingSafeEqual(actual, expected)
  );
}
