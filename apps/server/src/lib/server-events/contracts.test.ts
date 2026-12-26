import { describe, expect, test } from 'bun:test';
import {
  SERVER_EVENTS_MAX_BATCH,
  SERVER_EVENT_PROPS_MAX_BYTES,
  fingerprintServerEvent,
  parseServerEventsRequest,
  syntheticSessionId,
  syntheticVisitorId,
} from './contracts';

const NOW = new Date('2026-11-27T12:00:00.000Z');

function one(event: Record<string, unknown>) {
  return parseServerEventsRequest({ events: [event] }, NOW);
}

const base = { idempotency_key: 'stripe:evt_1:pack_purchased', name: 'pack_purchased' };

describe('server events contract', () => {
  test('accepts a minimal event and defaults occurred_at to receive time', () => {
    const parsed = one(base);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.events[0].occurredAt.toISOString()).toBe(NOW.toISOString());
    expect(parsed.events[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test('rejects names outside the allowlisted pattern or length', () => {
    for (const name of [
      'Pack Purchased',
      '$pageview',
      '1st',
      'a'.repeat(65),
      'x..y',
      '',
      'pack-purchased',
    ]) {
      const parsed = one({ ...base, name });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.field).toBe('events.0.name');
    }
    for (const name of [
      'pack_purchased',
      'billing.subscription_started',
      'a:b_c',
      'a'.repeat(64),
    ]) {
      expect(one({ ...base, name }).ok).toBe(true);
    }
  });

  test('requires a bounded idempotency key', () => {
    expect(one({ name: 'x' }).ok).toBe(false);
    expect(one({ ...base, idempotency_key: '' }).ok).toBe(false);
    expect(one({ ...base, idempotency_key: 'k'.repeat(201) }).ok).toBe(false);
    expect(one({ ...base, idempotency_key: 'has space' }).ok).toBe(false);
    expect(one({ ...base, idempotency_key: 'k'.repeat(200) }).ok).toBe(true);
  });

  test('caps props size and key count, and props must be an object', () => {
    const big = { blob: 'x'.repeat(SERVER_EVENT_PROPS_MAX_BYTES) };
    const tooBig = one({ ...base, props: big });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.field).toBe('events.0.props');
    const manyKeys = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i]));
    expect(one({ ...base, props: manyKeys }).ok).toBe(false);
    expect(one({ ...base, props: ['a'] }).ok).toBe(false);
    expect(one({ ...base, props: 'string' }).ok).toBe(false);
    expect(one({ ...base, props: { plan: 'pro', amount_cents: 999 } }).ok).toBe(true);
  });

  test('bounds batch size and rejects duplicate keys in one request', () => {
    expect(parseServerEventsRequest({ events: [] }, NOW).ok).toBe(false);
    const batch = Array.from({ length: SERVER_EVENTS_MAX_BATCH + 1 }, (_, i) => ({
      ...base,
      idempotency_key: `k-${i}`,
    }));
    expect(parseServerEventsRequest({ events: batch }, NOW).ok).toBe(false);
    expect(
      parseServerEventsRequest({ events: batch.slice(0, SERVER_EVENTS_MAX_BATCH) }, NOW).ok,
    ).toBe(true);
    const dup = parseServerEventsRequest({ events: [base, base] }, NOW);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.field).toBe('events.1.idempotency_key');
  });

  test('rejects NUL characters anywhere in the payload', () => {
    expect(one({ ...base, props: { note: 'a\u0000b' } }).ok).toBe(false);
    expect(one({ ...base, props: { ['k\u0000']: 1 } }).ok).toBe(false);
    expect(one({ ...base, user_id: 'u\u0000' }).ok).toBe(false);
    expect(one({ ...base, props: { note: 'literal \\u0000 text' } }).ok).toBe(true);
  });

  test('rejects unknown fields and non-object bodies', () => {
    expect(one({ ...base, revenue: 10 }).ok).toBe(false);
    expect(parseServerEventsRequest({ events: [base], extra: true }, NOW).ok).toBe(false);
    expect(parseServerEventsRequest('{"events":[]}', NOW).ok).toBe(false);
    expect(parseServerEventsRequest(undefined, NOW).ok).toBe(false);
  });

  test('bounds occurred_at skew and clamps small future skew', () => {
    const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
    expect(one({ ...base, occurred_at: iso(-8 * 24 * 3600_000) }).ok).toBe(false);
    expect(one({ ...base, occurred_at: iso(10 * 60_000) }).ok).toBe(false);
    expect(one({ ...base, occurred_at: 'yesterday' }).ok).toBe(false);
    const old = one({ ...base, occurred_at: iso(-3 * 24 * 3600_000) });
    expect(old.ok && old.events[0].occurredAt.toISOString()).toBe(iso(-3 * 24 * 3600_000));
    const ahead = one({ ...base, occurred_at: iso(2 * 60_000) });
    expect(ahead.ok && ahead.events[0].occurredAt.toISOString()).toBe(NOW.toISOString());
  });

  test('fingerprint ignores key order but not content', () => {
    const a = fingerprintServerEvent({ ...base, props: { a: 1, b: 2 } });
    const b = fingerprintServerEvent({
      name: base.name,
      idempotency_key: base.idempotency_key,
      props: { b: 2, a: 1 },
    });
    const c = fingerprintServerEvent({ ...base, props: { a: 1, b: 3 } });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  test('synthetic coordinates are prefixed and stable', () => {
    expect(syntheticVisitorId({ idempotency_key: 'k', user_id: 'u1' })).toBe('srv:u:u1');
    expect(syntheticVisitorId({ idempotency_key: 'k', account_id: 'a1' })).toBe('srv:a:a1');
    expect(syntheticVisitorId({ idempotency_key: 'k' })).toBe('srv:k:k');
    expect(syntheticSessionId({ idempotency_key: 'k' })).toBe('srv:s:k');
  });
});
