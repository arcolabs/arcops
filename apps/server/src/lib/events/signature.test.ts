// Signature unit tests (design §3 acceptance): roundtrip verify, plus
// rejection of tampered bodies, wrong secrets, malformed headers, and —
// the explicit acceptance item — timestamps outside the ±5min replay window.
import { describe, expect, test } from 'bun:test';

import {
  buildSignatureHeader,
  newWebhookSecret,
  signPayload,
  verifySignatureHeader,
  SIGNATURE_TOLERANCE_SECONDS,
} from './signature';

const SECRET = 'whsec_testsecret_0123456789abcdef';
const BODY = JSON.stringify({ id: 'evt_1', type: 'ping', data: {} });

describe('buildSignatureHeader / verifySignatureHeader', () => {
  test('roundtrip verifies', () => {
    const now = new Date('2026-07-18T08:00:00Z');
    const header = buildSignatureHeader(SECRET, BODY, now);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifySignatureHeader(SECRET, header, BODY, now)).toEqual({ ok: true });
  });

  test('rejects a tampered body', () => {
    const now = new Date();
    const header = buildSignatureHeader(SECRET, BODY, now);
    const result = verifySignatureHeader(SECRET, header, BODY + ' ', now);
    expect(result).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  test('rejects the wrong secret', () => {
    const now = new Date();
    const header = buildSignatureHeader(SECRET, BODY, now);
    const result = verifySignatureHeader('whsec_other', header, BODY, now);
    expect(result).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  test('rejects a timestamp older than the tolerance window', () => {
    const signedAt = new Date('2026-07-18T08:00:00Z');
    const header = buildSignatureHeader(SECRET, BODY, signedAt);
    const now = new Date(signedAt.getTime() + (SIGNATURE_TOLERANCE_SECONDS + 1) * 1000);
    const result = verifySignatureHeader(SECRET, header, BODY, now);
    expect(result).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });

  test('rejects a timestamp too far in the future', () => {
    const now = new Date('2026-07-18T08:00:00Z');
    const future = new Date(now.getTime() + (SIGNATURE_TOLERANCE_SECONDS + 1) * 1000);
    const header = buildSignatureHeader(SECRET, BODY, future);
    const result = verifySignatureHeader(SECRET, header, BODY, now);
    expect(result).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });

  test('accepts a timestamp at the edge of the window', () => {
    const signedAt = new Date('2026-07-18T08:00:00Z');
    const header = buildSignatureHeader(SECRET, BODY, signedAt);
    const now = new Date(signedAt.getTime() + SIGNATURE_TOLERANCE_SECONDS * 1000);
    expect(verifySignatureHeader(SECRET, header, BODY, now)).toEqual({ ok: true });
  });

  test('rejects malformed headers', () => {
    const now = new Date();
    for (const bad of [
      '',
      'v1=abc',
      't=abc,v1=def',
      `t=${Math.floor(now.getTime() / 1000)}`,
      't=1,v1=xyz',
    ]) {
      const result = verifySignatureHeader(SECRET, bad, BODY, now);
      expect(result.ok).toBe(false);
    }
  });
});

describe('signPayload', () => {
  test('matches a known Stripe-style vector', () => {
    // Independent recomputation of hex(hmac_sha256(secret, "{t}.{body}")).
    const crypto = require('crypto');
    const expected = crypto
      .createHmac('sha256', SECRET)
      .update(`1752744600.${BODY}`, 'utf8')
      .digest('hex');
    expect(signPayload(SECRET, 1752744600, BODY)).toBe(expected);
  });
});

describe('newWebhookSecret', () => {
  test('mints whsec_-prefixed base64 secrets', () => {
    const s = newWebhookSecret();
    expect(s.startsWith('whsec_')).toBe(true);
    expect(s.length).toBeGreaterThan(20);
    expect(newWebhookSecret()).not.toBe(s);
  });
});
