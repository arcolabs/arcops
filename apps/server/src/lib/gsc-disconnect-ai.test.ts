import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import { gscDailyAiPages, gscDailyAiTotals, gscDailyPages, gscDailyTotals } from '@/db/schema';

const deletedTables: unknown[] = [];
const txDeletedTables: unknown[] = [];

const mockDelete = (table: unknown) => ({
  where: async () => {
    deletedTables.push(table);
  },
});

const mockSystemDb = {
  transaction: async (fn: (tx: any) => Promise<unknown>) =>
    fn({
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => [],
            }),
          }),
        }),
      }),
      delete: (table: unknown) => ({
        where: async () => {
          txDeletedTables.push(table);
        },
      }),
      insert: () => ({
        values: async () => {},
      }),
    }),
};

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
const realTenant = await import('./db/tenant');
const { systemDb: origSystemDb, ...restRealTenant } = realTenant;
const realAudit = await import('./transactional-audit');
const {
  insertTransactionalCredentialAudit: origInsertTransactionalCredentialAudit,
  ...restRealAudit
} = realAudit;
let active = false;

const systemDbProxy = new Proxy(origSystemDb as unknown as Record<string, unknown>, {
  get(target, prop, receiver) {
    if (active && prop === 'transaction') return mockSystemDb.transaction;
    return Reflect.get(target, prop, receiver);
  },
});

mock.module('./db/tenant', () => ({ ...restRealTenant, systemDb: systemDbProxy }));
mock.module('./transactional-audit', () => ({
  ...restRealAudit,
  insertTransactionalCredentialAudit: async (
    ...args: Parameters<typeof origInsertTransactionalCredentialAudit>
  ) => {
    if (!active) return origInsertTransactionalCredentialAudit(...args);
  },
}));

const { db } = await import('./db');
const { disconnectSiteGsc, unlinkSite } = await import('./gsc');
const mutableDb = db as unknown as Record<string, unknown>;
const originalDbDelete = mutableDb.delete;

beforeEach(() => {
  active = true;
  deletedTables.length = 0;
  txDeletedTables.length = 0;
  mutableDb.delete = mockDelete;
});

afterEach(() => {
  active = false;
  mutableDb.delete = originalDbDelete;
});

describe('GSC unlink and disconnect clear AI Search caches', () => {
  it('unlinkSite deletes both AI Search cache tables alongside overall GSC tables', async () => {
    await unlinkSite(99);
    expect(deletedTables).toContain(gscDailyTotals);
    expect(deletedTables).toContain(gscDailyPages);
    expect(deletedTables).toContain(gscDailyAiTotals);
    expect(deletedTables).toContain(gscDailyAiPages);
  });

  it('disconnectSiteGsc deletes both AI Search cache tables inside its transaction', async () => {
    await disconnectSiteGsc({
      siteId: 99,
      orgId: 'org-1',
      auditActorEmail: 'admin@example.com',
    });
    expect(txDeletedTables).toContain(gscDailyTotals);
    expect(txDeletedTables).toContain(gscDailyPages);
    expect(txDeletedTables).toContain(gscDailyAiTotals);
    expect(txDeletedTables).toContain(gscDailyAiPages);
  });
});
