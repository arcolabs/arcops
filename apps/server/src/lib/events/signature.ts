// Stripe-style timestamped webhook signatures (design §3).
//
// Header format:
//   arcops-signature: t=<unix_seconds>,v1=<hex(hmac_sha256(secret, "{t}.{raw_body}"))>
//
// The timestamp binds the signature to a moment in time; consumers verify
// |now - t| <= TOLERANCE to reject replays of captured deliveries. The
// per-endpoint secret is minted at endpoint creation (`whsec_` + base64) and
// shown in plaintext exactly once (create / rotate response); only the
// AES-GCM ciphertext lives in notification_endpoints.encrypted_config.
import crypto from 'crypto';

export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

// Mint a new per-endpoint signing secret. Plaintext return — the caller
// surfaces it once and stores only encrypt(secret).
export function newWebhookSecret(): string {
  return 'whsec_' + crypto.randomBytes(32).toString('base64');
}

export function signPayload(secret: string, timestampSec: number, rawBody: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
}

// Build the arcops-signature header value for an outbound delivery.
export function buildSignatureHeader(
  secret: string,
  rawBody: string,
  now: Date = new Date(),
): string {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${signPayload(secret, t, rawBody)}`;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: 'malformed_header' | 'timestamp_out_of_tolerance' | 'signature_mismatch' };

// Consumer-side verification (used by tests + mirrored in the docs sample).
// Rejects malformed headers, replays outside the tolerance window, and
// signature mismatches; comparison is constant-time.
export function verifySignatureHeader(
  secret: string,
  header: string,
  rawBody: string,
  now: Date = new Date(),
  toleranceSec: number = SIGNATURE_TOLERANCE_SECONDS,
): VerifyResult {
  const parts = new Map<string, string>();
  for (const kv of header.split(',')) {
    const eq = kv.indexOf('=');
    if (eq > 0) parts.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
  }
  const tRaw = parts.get('t');
  const v1 = parts.get('v1');
  const t = tRaw != null && /^\d+$/.test(tRaw) ? Number(tRaw) : NaN;
  if (!Number.isFinite(t) || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) {
    return { ok: false, reason: 'malformed_header' };
  }
  const nowSec = Math.floor(now.getTime() / 1000);
  if (Math.abs(nowSec - t) > toleranceSec) {
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  }
  const expected = Buffer.from(signPayload(secret, t, rawBody), 'utf8');
  const actual = Buffer.from(v1.toLowerCase(), 'utf8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}
