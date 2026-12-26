import { describe, expect, test } from 'bun:test';

import type { LegacyAuditRow } from './audit-backfill';
import {
  backfillIdempotencyKey,
  backfilledPayload,
  mapLegacyRow,
  summarizeBackfill,
} from './audit-backfill';

const row = (over: Partial<LegacyAuditRow> = {}): LegacyAuditRow => ({
  id: 1,
  userId: 7,
  userEmail: 'operator@example.test',
  action: 'inbox.thread.close',
  targetType: 'inbox_thread',
  targetId: 'thr_1',
  metadata: { domain: 'example.test' },
  orgId: 'org_a',
  apiKeyId: null,
  scope: null,
  siteId: 2,
  createdAt: new Date('2026-05-01T09:00:00.000Z'),
  ...over,
});

describe('audit backfill', () => {
  test('derives the idempotency key from the legacy row id', () => {
    expect(backfillIdempotencyKey(41)).toBe('legacy-audit-log:41');
    // Same input, same key: this is what makes a re-run a no-op instead of a
    // second copy of the archive.
    expect(backfillIdempotencyKey(41)).toBe(backfillIdempotencyKey(41));
    expect(backfillIdempotencyKey(42)).not.toBe(backfillIdempotencyKey(41));
  });

  test('keeps the row where it happened, and names its actor', () => {
    const mapped = mapLegacyRow(row());
    expect(mapped.ledger?.occurredAt.toISOString()).toBe('2026-05-01T09:00:00.000Z');
    expect(mapped.ledger?.actor).toBe('user:7');
    expect(mapped.ledger?.action).toBe('inbox.thread.close');
    expect(mapped.ledger?.subjectType).toBe('inbox_thread');
    expect(mapped.ledger?.subjectId).toBe('thr_1');
    expect(mapped.ledger?.vocabulary).toBe('ported');
  });

  test('falls back to the email, then the api key, for the actor', () => {
    expect(mapLegacyRow(row({ userId: null })).ledger?.actor).toBe('user:operator@example.test');
    expect(
      mapLegacyRow(row({ userId: null, userEmail: null, apiKeyId: 'key_9' })).ledger?.actor,
    ).toBe('api_key:key_9');
    // The key's identity is kept in the payload when a human is also known: the
    // ledger has no column for it and losing it would lose attribution.
    expect(mapLegacyRow(row({ apiKeyId: 'key_9', scope: 'write' })).ledger?.payloadJson).toEqual({
      domain: 'example.test',
      apiKeyId: 'key_9',
      scope: 'write',
    });
  });

  test('leaves platform-level rows outside the ledger', () => {
    const mapped = mapLegacyRow(row({ orgId: null }));
    expect(mapped.ledger).toBeNull();
  });

  test('tags every ported row so the run is identifiable', () => {
    const mapped = mapLegacyRow(row());
    expect(backfilledPayload(mapped.ledger!, 1)).toEqual({
      domain: 'example.test',
      legacyAuditLogId: 1,
    });
  });

  test('summarizes what an apply would do, before it does it', () => {
    const summary = summarizeBackfill(
      [
        row({ id: 1 }),
        row({ id: 2, orgId: null }),
        row({ id: 3, userId: null, userEmail: null, apiKeyId: 'key_9' }),
        row({ id: 4, action: 'Mark_Read', targetType: null, targetId: null }),
      ],
      new Set(['org_a']),
    );
    expect(summary.scanned).toBe(4);
    expect(summary.mapped).toBe(3);
    expect(summary.platformOnly).toBe(1);
    expect(summary.actorNamespaces).toEqual({ user: 2, api_key: 1 });
    // The row with no target falls back to the site it belongs to.
    expect(summary.subjectTypes).toEqual({ inbox_thread: 2, site: 1 });
    expect(summary.perOrg).toEqual({ org_a: 3 });
    expect(summary.unresolvableOrgs).toEqual([]);
    expect(summary.degradedActions).toEqual(['Mark_Read']);
  });

  test('refuses to plan rows whose org the database does not have', () => {
    const summary = summarizeBackfill([row({ id: 1, orgId: 'org_ghost' })], new Set(['org_a']));
    expect(summary.unresolvableOrgs).toEqual(['org_ghost']);
  });
});
