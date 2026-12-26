import { afterEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';

import { churnBySite, mrrBySite, mtdChargesBySite, mtdRefundsBySite } from '@/lib/db/sites';
import type { TenantScope } from '@/lib/db/internal';

if (!process.env.DATABASE_URL) {
  mock.module('@/db/client', () => ({ db: {} }));
}
const { mergeScopedBackfillCursor, readScopedBackfillCursor, resetScopedBackfillStreams } =
  await import('@/lib/stripe-backfill');

const SERVER_SRC = path.join(import.meta.dir, '..');
const ANALYTICS_REVENUE_PATH = path.join(SERVER_SRC, 'routes/api/analytics/$siteId/revenue.ts');
const SITES_REVENUE_PATH = path.join(SERVER_SRC, 'routes/api/sites/$id/analytics/revenue.ts');

describe('stripe ownership scoping & detached MRR exclusion (arcops-server#480)', () => {
  const prevFlag = process.env.STRIPE_OWNERSHIP_SCOPING_ENABLED;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.STRIPE_OWNERSHIP_SCOPING_ENABLED;
    } else {
      process.env.STRIPE_OWNERSHIP_SCOPING_ENABLED = prevFlag;
    }
  });

  test('flag gates stripe_site_bindings + legacy mapping filter across mrr/charges/refunds/churn without dropping detached guard', async () => {
    const dialect = new PgDialect();
    const capture = async () => {
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const fakeScope = {
        orgId: 'org_test',
        exec: async (query: any) => {
          queries.push(dialect.sqlToQuery(query));
          return [];
        },
      } as unknown as TenantScope;

      await mrrBySite(fakeScope, [1]);
      await mtdChargesBySite(fakeScope, [1], '2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
      await mtdRefundsBySite(fakeScope, [1], '2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
      await churnBySite(fakeScope, [1], '2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
      return queries;
    };

    delete process.env.STRIPE_OWNERSHIP_SCOPING_ENABLED;
    const unflagged = await capture();
    expect(unflagged).toHaveLength(4);
    for (const q of unflagged) {
      expect(q.sql).not.toContain('stripe_site_bindings');
    }

    process.env.STRIPE_OWNERSHIP_SCOPING_ENABLED = '1';
    const flagged = await capture();
    expect(flagged).toHaveLength(4);
    for (const q of flagged) {
      expect(q.sql).toContain('stripe_site_bindings');
      expect(q.sql).toContain('stripe_account_mappings');
      expect(q.sql).toContain('IS NULL');
    }
    expect(flagged[0]?.sql).toContain("IS DISTINCT FROM 'detached'");
    expect(flagged[1]?.sql).toContain('FROM stripe_refunds sr');
    expect(flagged[2]?.sql).toContain('FROM stripe_charges sc');
    expect(flagged[3]?.sql).toContain("IS DISTINCT FROM 'detached'");
  });

  test('both revenue route handlers exclude detached subscriptions from MRR and include ownership scope hook', () => {
    for (const filePath of [ANALYTICS_REVENUE_PATH, SITES_REVENUE_PATH]) {
      const source = readFileSync(filePath, 'utf8');
      const mrrMatch = source.match(/const mrrRows = await db\.execute\(sql`([\s\S]*?)`\);/);
      expect(mrrMatch).not.toBeNull();
      expect(mrrMatch?.[1]).toContain("status IS DISTINCT FROM 'detached'");
      expect(source).toContain('stripeOwnershipScopeCondition');
    }
  });

  test('scoped backfill cursors isolate ownerships so remaining accounts never inherit unbound starting_after or __done__', () => {
    const accountACursor = {
      customers_after: '__done__',
      subscriptions_after: 'sub_acc_a_123',
      invoices_after: null,
      charges_after: 'ch_acc_a_456',
      refunds_after: null,
      disputes_after: '__done__',
    };
    const savedAfterA = mergeScopedBackfillCursor(null, 101, accountACursor);

    // Resuming under ownership 101 reads back its exact progress.
    expect(readScopedBackfillCursor(savedAfterA, 101)).toEqual(accountACursor);

    // After unbinding 101, failover to ownership 202 starts fresh instead of sending A's cursor IDs to B.
    expect(readScopedBackfillCursor(savedAfterA, 202)).toEqual({
      customers_after: null,
      subscriptions_after: null,
      invoices_after: null,
      charges_after: null,
      refunds_after: null,
      disputes_after: null,
    });

    // Legacy unscoped top-level cursor without matching ownership_id must also start clean for managed ownership 202.
    expect(
      readScopedBackfillCursor(
        {
          customers_after: '__done__',
          subscriptions_after: 'sub_legacy_only',
          invoices_after: null,
          charges_after: null,
          refunds_after: null,
          disputes_after: null,
        },
        202,
      ),
    ).toEqual({
      customers_after: null,
      subscriptions_after: null,
      invoices_after: null,
      charges_after: null,
      refunds_after: null,
      disputes_after: null,
    });

    // Updating ownership 202 preserves ownership 101 inside by_ownership for re-bind safety.
    const savedAfterB = mergeScopedBackfillCursor(savedAfterA, 202, {
      customers_after: 'cus_acc_b_999',
      subscriptions_after: null,
      invoices_after: null,
      charges_after: null,
      refunds_after: null,
      disputes_after: null,
    });
    expect(readScopedBackfillCursor(savedAfterB, 101)).toEqual(accountACursor);
    expect(readScopedBackfillCursor(savedAfterB, 202).customers_after).toBe('cus_acc_b_999');

    // Rolling back V2 (`ownershipId = null`) must NOT consume managed ownership 202's cursor.
    expect(readScopedBackfillCursor(savedAfterB, null)).toEqual({
      customers_after: null,
      subscriptions_after: null,
      invoices_after: null,
      charges_after: null,
      refunds_after: null,
      disputes_after: null,
    });

    // Legacy progress persists independently and leaves `by_ownership` intact when toggling back to V2.
    const savedAfterLegacy = mergeScopedBackfillCursor(savedAfterB, null, {
      customers_after: 'cus_legacy_111',
      subscriptions_after: null,
      invoices_after: null,
      charges_after: null,
      refunds_after: null,
      disputes_after: null,
    });
    expect(readScopedBackfillCursor(savedAfterLegacy, null).customers_after).toBe('cus_legacy_111');
    expect(readScopedBackfillCursor(savedAfterLegacy, 101)).toEqual(accountACursor);
    expect(readScopedBackfillCursor(savedAfterLegacy, 202).customers_after).toBe('cus_acc_b_999');
  });

  test('resetScopedBackfillStreams clears target invoice and charge cursors without erasing sibling streams or accounts', () => {
    const seededManaged = mergeScopedBackfillCursor(
      mergeScopedBackfillCursor(
        {
          customers_after: '__done__',
          subscriptions_after: '__done__',
          invoices_after: '__done__',
          charges_after: '__done__',
          refunds_after: '__done__',
          disputes_after: '__done__',
        },
        101,
        {
          customers_after: '__done__',
          subscriptions_after: '__done__',
          invoices_after: '__done__',
          charges_after: '__done__',
          refunds_after: '__done__',
          disputes_after: '__done__',
        },
      ),
      202,
      {
        customers_after: '__done__',
        subscriptions_after: '__done__',
        invoices_after: '__done__',
        charges_after: '__done__',
        refunds_after: '__done__',
        disputes_after: '__done__',
      },
    );

    const afterManagedReclassify = resetScopedBackfillStreams(seededManaged, 101, [
      'invoices_after',
      'charges_after',
    ]);
    expect(readScopedBackfillCursor(afterManagedReclassify, 101)).toEqual({
      customers_after: '__done__',
      subscriptions_after: '__done__',
      invoices_after: null,
      charges_after: null,
      refunds_after: '__done__',
      disputes_after: '__done__',
    });
    expect(readScopedBackfillCursor(afterManagedReclassify, 202).invoices_after).toBe('__done__');
    expect(readScopedBackfillCursor(afterManagedReclassify, 202).charges_after).toBe('__done__');

    const afterLegacyReclassify = resetScopedBackfillStreams(afterManagedReclassify, null, [
      'invoices_after',
      'charges_after',
    ]);
    expect(readScopedBackfillCursor(afterLegacyReclassify, null)).toEqual({
      customers_after: '__done__',
      subscriptions_after: '__done__',
      invoices_after: null,
      charges_after: null,
      refunds_after: '__done__',
      disputes_after: '__done__',
    });
    expect(readScopedBackfillCursor(afterLegacyReclassify, 202).invoices_after).toBe('__done__');
  });
});
