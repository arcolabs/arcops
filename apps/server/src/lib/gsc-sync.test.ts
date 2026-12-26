import { describe, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const active = { siteId: 1, lastSyncAt: null };
const archived = { siteId: 2, lastSyncAt: null };
let joinedSites = false;
let archivedPredicate: SQL | undefined;

const db = {
  select: () => ({
    from: () => {
      const query: any = {
        innerJoin: () => {
          joinedSites = true;
          return query;
        },
        where: (predicate: SQL) => {
          archivedPredicate = predicate;
          return Promise.resolve([active]);
        },
        then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
          Promise.resolve([active, archived]).then(resolve, reject),
      };
      return query;
    },
  }),
};

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
mock.module('@/db/client', () => ({ db }));
const { refreshAccessToken: realRefreshAccessToken } = await import('./gsc');
mock.module('./gsc', () => ({
  getSiteLink: async () => null,
  getSiteConnection: async () => null,
  getDecryptedRefreshToken: () => null,
  refreshAccessToken: realRefreshAccessToken,
  markGscWorkspaceReconnectRequired: async () => {},
  querySearchAnalytics: async () => {
    throw new Error('not used by this suite');
  },
  isGscConfigured: async () => true,
}));

const { syncAllConnections } = await import('./gsc-sync');

describe('scheduled GSC synchronization', () => {
  test('enumerates only links whose joined Site is not archived', async () => {
    const result = await syncAllConnections();

    expect(result).toEqual({
      synced: 1,
      results: [{ siteId: active.siteId, skipped: true }],
    });
    expect(joinedSites).toBe(true);
    expect(archivedPredicate).toBeDefined();
    const predicateSql = new PgDialect().sqlToQuery(archivedPredicate!).sql;
    expect(predicateSql).toContain('archived_at');
    expect(predicateSql).toMatch(/IS NULL/i);
  });
});
