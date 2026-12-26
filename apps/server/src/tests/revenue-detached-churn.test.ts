import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';

import { churnBySite, mrrBySite } from '@/lib/db/sites';
import type { TenantScope } from '@/lib/db/internal';

const SERVER_SRC = path.join(import.meta.dir, '..');
const ANALYTICS_REVENUE_PATH = path.join(SERVER_SRC, 'routes/api/analytics/$siteId/revenue.ts');
const SITES_REVENUE_PATH = path.join(SERVER_SRC, 'routes/api/sites/$id/analytics/revenue.ts');

describe('detached subscription exclusion across churn & MRR queries (arcops-server#480)', () => {
  test('churnBySite and mrrBySite exclude detached rows in executed SQL', async () => {
    const dialect = new PgDialect();
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];

    const fakeScope = {
      orgId: 'org_test',
      exec: async (query: any) => {
        capturedQueries.push(dialect.sqlToQuery(query));
        return [
          {
            site_id: 15,
            active_at_start: 2,
            canceled_this_month: 0,
            committed_cents: 4900,
            past_due_cents: 0,
            trialing_cents: 0,
            active_subs: 1,
          },
        ];
      },
    } as unknown as TenantScope;

    const churnRows = await churnBySite(
      fakeScope,
      [15],
      '2026-11-01T00:00:00.000Z',
      '2026-11-30T23:59:59.000Z',
    );
    const mrrRows = await mrrBySite(fakeScope, [15]);

    expect(churnRows).toHaveLength(1);
    expect(mrrRows).toHaveLength(1);
    expect(capturedQueries).toHaveLength(2);
    for (const q of capturedQueries) {
      expect(q.sql).toContain("IS DISTINCT FROM 'detached'");
    }
  });

  test('both revenue route handlers exclude detached subscriptions from churn subqueries', () => {
    for (const filePath of [ANALYTICS_REVENUE_PATH, SITES_REVENUE_PATH]) {
      const source = readFileSync(filePath, 'utf8');
      const churnBlockMatch = source.match(
        /const churnRows = await db\.execute\(sql`([\s\S]*?)`\);/,
      );
      expect(churnBlockMatch).not.toBeNull();
      const churnSql = churnBlockMatch?.[1] ?? '';
      const matches = churnSql.match(/status IS DISTINCT FROM 'detached'/g) ?? [];
      expect(matches).toHaveLength(2);
    }
  });
});
