import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { gscDailyAiPages, gscDailyAiTotals } from '@/db/schema';
import { GscProviderError } from './gsc-reauthorization';
import { GSC_GENERATIVE_AI_AVAILABLE_FROM } from './gsc-generative-ai';
import { utcDayKey } from '@/lib/utc-day';

function expectedEndDate(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 2);
  return utcDayKey(d);
}

let mockLink: {
  siteId: number;
  orgId: string;
  gscProperty: string;
  status: string;
  bindingUid: string;
  bindingVersion: number;
  workspaceConnectionId: number | null;
  linkedAt: Date;
  aiTotalsSyncedThrough: string | null;
  aiPagesSyncedThrough: string | null;
};

let liveBindingRow: {
  orgId: string;
  gscProperty: string;
  bindingUid: string;
  bindingVersion: number;
  workspaceConnectionId: number | null;
  status: string;
} | null = null;

const recordedCalls: Array<{
  dimensions?: string[];
  startDate?: string;
  endDate?: string;
  rowLimit?: number;
  startRow?: number;
  scope?: string;
  type?: string;
}> = [];
let aiFetchImpl:
  | ((params: {
      dimensions: string[];
      startDate: string;
      endDate: string;
      rowLimit: number;
      startRow: number;
    }) => Promise<unknown[]>)
  | null = null;
let updateSets: Array<Record<string, unknown>> = [];
let updateWheres: Array<{ set: Record<string, unknown>; where: unknown }> = [];
let insertedTables: Array<{ table: unknown; rows: unknown[] }> = [];
let deletedCount = 0;

function bindingMatchesExpected(): boolean {
  return Boolean(
    liveBindingRow &&
    liveBindingRow.status !== 'disabled' &&
    liveBindingRow.orgId === mockLink.orgId &&
    liveBindingRow.gscProperty === mockLink.gscProperty &&
    liveBindingRow.bindingUid === mockLink.bindingUid &&
    liveBindingRow.bindingVersion === mockLink.bindingVersion &&
    (liveBindingRow.workspaceConnectionId ?? null) === (mockLink.workspaceConnectionId ?? null),
  );
}

function makeInsertChain(table: unknown) {
  const chain: any = {
    values: (rows: unknown[]) => {
      insertedTables.push({ table, rows });
      return chain;
    },
    onConflictDoUpdate: () => Promise.resolve(),
  };
  return chain;
}

function makeUpdateChain() {
  let currentSet: Record<string, unknown> = {};
  const chain: any = {
    set: (vals: Record<string, unknown>) => {
      currentSet = vals;
      updateSets.push(vals);
      return chain;
    },
    where: (clause: unknown) => {
      updateWheres.push({ set: currentSet, where: clause });
      const rows = bindingMatchesExpected() ? [{ siteId: mockLink.siteId }] : [];
      return {
        returning: async () => rows,
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(undefined).then(resolve, reject),
      };
    },
  };
  return chain;
}

const mockDb = {
  execute: async () => [],
  insert: (table: unknown) => makeInsertChain(table),
  update: () => makeUpdateChain(),
  delete: () => ({
    where: async () => {
      deletedCount++;
    },
  }),
  transaction: async (fn: (tx: any) => Promise<unknown>) =>
    fn({
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => (liveBindingRow ? [liveBindingRow] : []),
            }),
          }),
        }),
      }),
      update: () => makeUpdateChain(),
      delete: () => ({ where: async () => {} }),
      insert: (table: unknown) => makeInsertChain(table),
    }),
};

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
const realDbMod = await import('@/db/client');
const { db: origDb, ...restRealDbMod } = realDbMod;
const realGsc = await import('./gsc');
const {
  getSiteLink: origGetSiteLink,
  getSiteConnection: origGetSiteConnection,
  getDecryptedRefreshToken: origGetDecryptedRefreshToken,
  refreshAccessToken: origRefreshAccessToken,
  markGscWorkspaceReconnectRequired: origMarkGscWorkspaceReconnectRequired,
  querySearchAnalytics: origQuerySearchAnalytics,
  isGscConfigured: origIsGscConfigured,
  ...restRealGsc
} = realGsc;
let active = false;

const dbProxy = new Proxy(origDb as unknown as Record<string, unknown>, {
  get(target, prop, receiver) {
    if (active && prop in mockDb) {
      return (mockDb as Record<PropertyKey, unknown>)[prop];
    }
    return Reflect.get(target, prop, receiver);
  },
});

mock.module('@/db/client', () => ({ ...restRealDbMod, db: dbProxy }));
mock.module('./gsc', () => ({
  ...restRealGsc,
  getSiteLink: async (siteId: number) => (active ? mockLink : origGetSiteLink(siteId)),
  getSiteConnection: async (siteId: number) =>
    active
      ? {
          source: 'workspace' as const,
          connectionId: 7,
          authorizationVersion: 1,
          credentialVersion: 1,
          refreshToken: 'enc',
        }
      : origGetSiteConnection(siteId),
  getDecryptedRefreshToken: (conn: Parameters<typeof origGetDecryptedRefreshToken>[0]) =>
    active ? 'rt' : origGetDecryptedRefreshToken(conn),
  refreshAccessToken: async (token: Parameters<typeof origRefreshAccessToken>[0]) =>
    active ? 'at' : origRefreshAccessToken(token),
  markGscWorkspaceReconnectRequired: async (
    params: Parameters<typeof origMarkGscWorkspaceReconnectRequired>[0],
  ) => {
    if (!active) return origMarkGscWorkspaceReconnectRequired(params);
    updateSets.push({ _reconnectMarked: true });
  },
  querySearchAnalytics: async (params: Parameters<typeof origQuerySearchAnalytics>[0]) => {
    if (!active) return origQuerySearchAnalytics(params);
    recordedCalls.push({
      dimensions: params.dimensions,
      startDate: params.startDate,
      endDate: params.endDate,
      rowLimit: params.rowLimit,
      startRow: params.startRow,
      scope: params.scope,
      type: params.type,
    });
    if (params.scope === 'generativeAi') {
      if (aiFetchImpl) {
        return aiFetchImpl({
          dimensions: params.dimensions ?? [],
          startDate: params.startDate ?? '',
          endDate: params.endDate ?? '',
          rowLimit: params.rowLimit ?? 25000,
          startRow: params.startRow ?? 0,
        });
      }
      return [];
    }
    return [];
  },
  isGscConfigured: async () => (active ? true : origIsGscConfigured()),
}));

const { syncSite } = await import('./gsc-sync');

beforeEach(() => {
  active = true;
  mockLink = {
    siteId: 42,
    orgId: 'org-1',
    gscProperty: 'sc-domain:example.com',
    status: 'active',
    bindingUid: 'gsl_incarnation_1',
    bindingVersion: 1,
    workspaceConnectionId: 7,
    linkedAt: new Date('2026-12-01T00:00:00.123Z'),
    aiTotalsSyncedThrough: null,
    aiPagesSyncedThrough: null,
  };
  liveBindingRow = {
    orgId: 'org-1',
    gscProperty: 'sc-domain:example.com',
    bindingUid: 'gsl_incarnation_1',
    bindingVersion: 1,
    workspaceConnectionId: 7,
    status: 'active',
  };
  recordedCalls.length = 0;
  aiFetchImpl = null;
  updateSets = [];
  updateWheres = [];
  insertedTables = [];
  deletedCount = 0;
});

afterEach(() => {
  active = false;
});

function latestField(field: string): unknown {
  for (let i = updateSets.length - 1; i >= 0; i--) {
    if (field in updateSets[i]) return updateSets[i][field];
  }
  return undefined;
}

describe('syncSite generativeAi watermarks, bisection, and resume', () => {
  it('advances both watermarks even on a successful empty response', async () => {
    const end = expectedEndDate();
    const result = await syncSite(42, { backfill: false });

    const aiTotalCall = recordedCalls.find(
      (c) => c.scope === 'generativeAi' && c.dimensions?.length === 1 && c.dimensions[0] === 'date',
    );
    const aiPageCalls = recordedCalls.filter(
      (c) => c.scope === 'generativeAi' && c.dimensions?.length === 2,
    );

    expect(aiTotalCall?.startDate).toBe(GSC_GENERATIVE_AI_AVAILABLE_FROM);
    expect(aiPageCalls[0]?.startDate).toBe(GSC_GENERATIVE_AI_AVAILABLE_FROM);
    expect(result).toMatchObject({ aiDays: 0, aiPages: 0, aiSyncIncomplete: false });
    expect(latestField('aiTotalsSyncedThrough')).toBe(end);
    expect(latestField('aiPagesSyncedThrough')).toBe(end);
    expect(deletedCount).toBe(8);
  });

  it('holds back aiPagesSyncedThrough on failure and recovers missed dates on the next sync', async () => {
    const end = expectedEndDate();
    const missedStart = (() => {
      const d = new Date(`${end}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 10);
      return utcDayKey(d);
    })();
    mockLink.aiTotalsSyncedThrough = end;
    mockLink.aiPagesSyncedThrough = missedStart;
    aiFetchImpl = async ({ dimensions }) => {
      if (dimensions.length === 1) {
        return [{ keys: [end], clicks: 2, impressions: 20, ctr: 0.1 }];
      }
      throw new GscProviderError('provider_request_failed');
    };

    const first = await syncSite(42, { backfill: false });
    expect('error' in first).toBe(false);
    expect(first).toMatchObject({ aiDays: 1, aiPages: 0, aiSyncIncomplete: true });
    expect(latestField('aiTotalsSyncedThrough')).toBe(end);
    expect(latestField('aiPagesSyncedThrough')).toBeUndefined();
    expect(insertedTables.some((t) => t.table === gscDailyAiTotals)).toBe(true);
    expect(insertedTables.some((t) => t.table === gscDailyAiPages)).toBe(false);

    // Next scheduled incremental run retries from the held-back watermark (not just daysAgo(3)).
    recordedCalls.length = 0;
    aiFetchImpl = async ({ dimensions }) =>
      dimensions.length === 2
        ? [
            {
              keys: [missedStart, 'https://example.com/recovered'],
              clicks: 1,
              impressions: 5,
              ctr: 0.2,
            },
          ]
        : [];
    const second = await syncSite(42, { backfill: false });
    const retryCalls = recordedCalls.filter(
      (c) => c.scope === 'generativeAi' && c.dimensions?.length === 2,
    );
    expect(retryCalls[0]?.startDate).toBe(missedStart);
    expect(second).toMatchObject({ aiPages: 1, aiSyncIncomplete: false });
    expect(latestField('aiPagesSyncedThrough')).toBe(end);
  });

  it('bisects a multi-day chunk when it hits the pagination cap and persists all sub-chunks', async () => {
    const end = expectedEndDate();
    const startDate = (() => {
      const d = new Date(`${end}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 3);
      return utcDayKey(d);
    })();
    mockLink.aiTotalsSyncedThrough = end;
    mockLink.aiPagesSyncedThrough = startDate;

    aiFetchImpl = async ({ dimensions, startDate: s, endDate: e }) => {
      if (dimensions.length === 1) return [];
      // Initial 4-day chunk hits the cap (rowLimit=2, maxRequestsPerChunk=1).
      if (s === startDate && e === end) {
        return [
          { keys: [s, 'https://example.com/p1'], clicks: 1, impressions: 10, ctr: 0.1 },
          { keys: [e, 'https://example.com/p2'], clicks: 1, impressions: 10, ctr: 0.1 },
        ];
      }
      // Bisected halves return fewer than rowLimit rows and complete cleanly.
      return [{ keys: [s, `https://example.com/${s}`], clicks: 1, impressions: 5, ctr: 0.2 }];
    };

    const result = await syncSite(42, {
      backfill: false,
      aiPageRowLimit: 2,
      aiPageMaxRequestsPerChunk: 1,
      aiPageMaxTotalRequests: 10,
    });

    const pageCalls = recordedCalls.filter(
      (c) => c.scope === 'generativeAi' && c.dimensions?.length === 2,
    );
    expect(pageCalls.length).toBe(3); // 1 capped + 2 bisected halves
    expect(result).toMatchObject({ aiPages: 2, aiSyncIncomplete: false });
    expect(latestField('aiPagesSyncedThrough')).toBe(end);
    const pageRows = insertedTables
      .filter((t) => t.table === gscDailyAiPages)
      .flatMap((t) => t.rows);
    expect(pageRows).toHaveLength(2);
  });

  it('persists completed chunks and advances watermark to chunk 1 endDate when chunk 2 fails', async () => {
    const end = expectedEndDate();
    mockLink.aiTotalsSyncedThrough = end;
    mockLink.aiPagesSyncedThrough = null;
    let firstChunkEnd: string | null = null;

    aiFetchImpl = async ({ dimensions, endDate: e }) => {
      if (dimensions.length === 1) return [];
      if (firstChunkEnd === null) {
        firstChunkEnd = e;
        return [{ keys: [e, 'https://example.com/c1'], clicks: 1, impressions: 10, ctr: 0.1 }];
      }
      throw new GscProviderError('provider_request_failed');
    };

    const result = await syncSite(42, { backfill: false });
    expect(firstChunkEnd).not.toBeNull();
    expect(firstChunkEnd! < end).toBe(true);
    expect(result).toMatchObject({ aiPages: 1, aiSyncIncomplete: true });
    expect(latestField('aiPagesSyncedThrough')).toBe(firstChunkEnd);
    expect(insertedTables.some((t) => t.table === gscDailyAiPages)).toBe(true);
  });

  it('propagates credential_invalid errors from generativeAi and marks reconnect_required', async () => {
    mockLink.aiTotalsSyncedThrough = expectedEndDate();
    mockLink.aiPagesSyncedThrough = expectedEndDate();
    aiFetchImpl = async () => {
      throw new GscProviderError('credential_invalid');
    };

    const result = await syncSite(42, { backfill: false });
    expect(result).toEqual({ error: 'credential_invalid' });
    expect(updateSets.some((u) => u._reconnectMarked === true)).toBe(true);
  });

  it('discards AI rows and skips watermark updates when the site binding changed mid-sync', async () => {
    const end = expectedEndDate();
    mockLink.aiTotalsSyncedThrough = end;
    mockLink.aiPagesSyncedThrough = end;
    aiFetchImpl = async ({ dimensions }) => {
      // Simulate a concurrent property switch while provider requests are in flight.
      liveBindingRow = {
        orgId: 'org-1',
        gscProperty: 'sc-domain:replacement.example.com',
        bindingUid: 'gsl_incarnation_1',
        bindingVersion: 2,
        workspaceConnectionId: 7,
        status: 'active',
      };
      return dimensions.length === 1
        ? [{ keys: [end], clicks: 5, impressions: 50, ctr: 0.1 }]
        : [{ keys: [end, 'https://example.com/stale'], clicks: 5, impressions: 50, ctr: 0.1 }];
    };

    const result = await syncSite(42, { backfill: false });
    expect(result).toMatchObject({ aiDays: 0, aiPages: 0, aiSyncIncomplete: true });
    expect(insertedTables.some((t) => t.table === gscDailyAiTotals)).toBe(false);
    expect(insertedTables.some((t) => t.table === gscDailyAiPages)).toBe(false);
    expect(updateSets.some((u) => 'aiTotalsSyncedThrough' in u)).toBe(false);
    expect(updateSets.some((u) => 'aiPagesSyncedThrough' in u)).toBe(false);
  });

  it('discards AI rows and skips watermark updates when the same property is disconnected and relinked at bindingVersion 1', async () => {
    const end = expectedEndDate();
    mockLink.aiTotalsSyncedThrough = end;
    mockLink.aiPagesSyncedThrough = end;
    aiFetchImpl = async ({ dimensions }) => {
      // Simulate disconnect (DELETE) followed by a fresh link of the exact same
      // property and workspace connection (bindingVersion resets to 1, new binding_uid).
      liveBindingRow = {
        orgId: 'org-1',
        gscProperty: 'sc-domain:example.com',
        bindingUid: 'gsl_incarnation_2',
        bindingVersion: 1,
        workspaceConnectionId: 7,
        status: 'active',
      };
      return dimensions.length === 1
        ? [{ keys: [end], clicks: 5, impressions: 50, ctr: 0.1 }]
        : [{ keys: [end, 'https://example.com/stale-aba'], clicks: 5, impressions: 50, ctr: 0.1 }];
    };

    const result = await syncSite(42, { backfill: false });
    expect(result).toMatchObject({ aiDays: 0, aiPages: 0, aiSyncIncomplete: true });
    expect(insertedTables.some((t) => t.table === gscDailyAiTotals)).toBe(false);
    expect(insertedTables.some((t) => t.table === gscDailyAiPages)).toBe(false);
    expect(updateSets.some((u) => 'aiTotalsSyncedThrough' in u)).toBe(false);
    expect(updateSets.some((u) => 'aiPagesSyncedThrough' in u)).toBe(false);
  });

  it('fences all three gsc_site_links updates on binding_uid without referencing linked_at', async () => {
    const end = expectedEndDate();
    mockLink.aiTotalsSyncedThrough = end;
    mockLink.aiPagesSyncedThrough = end;
    const result = await syncSite(42, { backfill: false });
    expect(result).toMatchObject({ aiSyncIncomplete: false });

    const aiPagesUpdate = updateWheres.find((u) => 'aiPagesSyncedThrough' in u.set);
    const aiTotalsUpdate = updateWheres.find((u) => 'aiTotalsSyncedThrough' in u.set);
    const finalStatusUpdate = updateWheres.find((u) => 'lastSyncAt' in u.set);
    expect(aiPagesUpdate).toBeDefined();
    expect(aiTotalsUpdate).toBeDefined();
    expect(finalStatusUpdate).toBeDefined();

    const dialect = new PgDialect();
    for (const entry of [aiPagesUpdate!, aiTotalsUpdate!, finalStatusUpdate!]) {
      const query = dialect.sqlToQuery(entry.where as SQL);
      expect(query.sql).toContain('"binding_uid"');
      expect(query.sql).toContain('"binding_version"');
      expect(query.sql).not.toContain('"linked_at"');
      expect(query.params).toContain('gsl_incarnation_1');
    }
  });
});
