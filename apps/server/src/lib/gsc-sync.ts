import { db } from './db';
import {
  getSiteLink,
  getSiteConnection,
  getDecryptedRefreshToken,
  refreshAccessToken,
  markGscWorkspaceReconnectRequired,
  querySearchAnalytics,
  isGscConfigured,
} from './gsc';
import { isGscCredentialInvalidError } from './gsc-reauthorization';
import {
  bisectDateRange,
  GSC_GENERATIVE_AI_AVAILABLE_FROM,
  maxIsoDate,
  minIsoDate,
  splitDateRange,
} from './gsc-generative-ai';
import {
  gscDaily,
  gscDailyPages,
  gscDailyTotals,
  gscDailyCountries,
  gscDailyDevices,
  gscDailyQueryPage,
  gscDailyAiTotals,
  gscDailyAiPages,
  gscTrends,
  gscPageTrends,
  gscSiteLinks,
  sites,
} from '@/db/schema';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { utcDayKey } from '@/lib/utc-day';

// We retain a full year of GSC data so the 12-month canned period actually
// resolves to 12 months.
const RETENTION_DAYS = 365;
const AI_PAGE_CHUNK_DAYS = 30;
const MAX_AI_PAGE_REQUESTS_PER_CHUNK = 10;
const MAX_AI_TOTAL_REQUESTS = 40;

function fmtDate(d: Date): string {
  return utcDayKey(d);
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d;
}

// Batch insert helper — splits large arrays into chunks to stay within postgres limits.
async function batchUpsert<T>(rows: T[], inserter: (batch: T[]) => Promise<any>, size = 500) {
  for (let i = 0; i < rows.length; i += size) {
    await inserter(rows.slice(i, i + size));
  }
}

/**
 * Sync a single site. If `backfill` is true, fetches the full retention
 * window; otherwise fetches just the last few days (incremental).
 */
export async function syncSite(
  siteId: number,
  {
    backfill = false,
    aiPageRowLimit = 25000,
    aiPageMaxRequestsPerChunk = MAX_AI_PAGE_REQUESTS_PER_CHUNK,
    aiPageMaxTotalRequests = MAX_AI_TOTAL_REQUESTS,
  }: {
    backfill?: boolean;
    aiPageRowLimit?: number;
    aiPageMaxRequestsPerChunk?: number;
    aiPageMaxTotalRequests?: number;
  } = {},
) {
  const link = await getSiteLink(siteId);
  if (!link || link.status === 'disabled') return { skipped: true };

  const userConn = await getSiteConnection(siteId);
  if (!userConn) {
    await db
      .update(gscSiteLinks)
      .set({ lastError: 'Google account not connected for this site' })
      .where(eq(gscSiteLinks.siteId, siteId));
    return { error: 'no site connection' };
  }

  const refreshToken = getDecryptedRefreshToken(userConn);
  if (!refreshToken) {
    await db
      .update(gscSiteLinks)
      .set({ lastError: 'Google authorization is no longer available' })
      .where(eq(gscSiteLinks.siteId, siteId));
    return { error: 'missing refresh token' };
  }

  let accessToken: string;
  try {
    accessToken = await refreshAccessToken(refreshToken);
  } catch (error) {
    if (
      userConn.source === 'workspace' &&
      userConn.connectionId != null &&
      userConn.authorizationVersion != null &&
      userConn.credentialVersion != null &&
      isGscCredentialInvalidError(error)
    ) {
      await markGscWorkspaceReconnectRequired({
        orgId: link.orgId,
        connectionId: userConn.connectionId,
        authorizationVersion: userConn.authorizationVersion,
        credentialVersion: userConn.credentialVersion,
      });
    }
    await db
      .update(gscSiteLinks)
      .set({
        lastError: isGscCredentialInvalidError(error)
          ? 'credential_invalid'
          : 'google_refresh_failed',
      })
      .where(eq(gscSiteLinks.siteId, siteId));
    return { error: 'google_refresh_failed' };
  }

  // GSC data lags ~2-3 days
  const endDate = fmtDate(daysAgo(2));
  const startDate = backfill ? fmtDate(daysAgo(RETENTION_DAYS + 2)) : fmtDate(daysAgo(3));
  const prevAiTotalsThrough = link.aiTotalsSyncedThrough ?? null;
  const prevAiPagesThrough = link.aiPagesSyncedThrough ?? null;
  const aiFullBackfillStart = maxIsoDate(
    fmtDate(daysAgo(RETENTION_DAYS + 2)),
    GSC_GENERATIVE_AI_AVAILABLE_FROM,
  );
  const aiTotalsStartDate =
    backfill || !prevAiTotalsThrough
      ? aiFullBackfillStart
      : maxIsoDate(minIsoDate(prevAiTotalsThrough, startDate), GSC_GENERATIVE_AI_AVAILABLE_FROM);
  const aiPagesStartDate =
    backfill || !prevAiPagesThrough
      ? aiFullBackfillStart
      : maxIsoDate(minIsoDate(prevAiPagesThrough, startDate), GSC_GENERATIVE_AI_AVAILABLE_FROM);

  type AiTotalsResult = { ok: boolean; rows: any[]; syncedThrough: string | null };
  type AiPagesResult = {
    upsertedRows: number;
    completedThrough: string | null;
    incomplete: boolean;
    superseded: boolean;
  };
  const expectedBinding = {
    siteId,
    orgId: link.orgId,
    gscProperty: link.gscProperty,
    bindingUid: link.bindingUid,
    bindingVersion: link.bindingVersion,
    workspaceConnectionId: link.workspaceConnectionId ?? null,
  };

  function bindingWhereClause() {
    return and(
      eq(gscSiteLinks.siteId, expectedBinding.siteId),
      eq(gscSiteLinks.orgId, expectedBinding.orgId),
      eq(gscSiteLinks.gscProperty, expectedBinding.gscProperty),
      eq(gscSiteLinks.bindingUid, expectedBinding.bindingUid),
      eq(gscSiteLinks.bindingVersion, expectedBinding.bindingVersion),
      expectedBinding.workspaceConnectionId === null
        ? isNull(gscSiteLinks.workspaceConnectionId)
        : eq(gscSiteLinks.workspaceConnectionId, expectedBinding.workspaceConnectionId),
    );
  }

  async function isBindingCurrent(tx: any): Promise<boolean> {
    const [row] = await tx
      .select({
        orgId: gscSiteLinks.orgId,
        gscProperty: gscSiteLinks.gscProperty,
        bindingUid: gscSiteLinks.bindingUid,
        bindingVersion: gscSiteLinks.bindingVersion,
        status: gscSiteLinks.status,
        workspaceConnectionId: gscSiteLinks.workspaceConnectionId,
      })
      .from(gscSiteLinks)
      .where(eq(gscSiteLinks.siteId, expectedBinding.siteId))
      .for('update')
      .limit(1);
    return Boolean(
      row &&
      row.status !== 'disabled' &&
      row.orgId === expectedBinding.orgId &&
      row.gscProperty === expectedBinding.gscProperty &&
      row.bindingUid === expectedBinding.bindingUid &&
      row.bindingVersion === expectedBinding.bindingVersion &&
      (row.workspaceConnectionId ?? null) === expectedBinding.workspaceConnectionId,
    );
  }

  async function upsertAiPagesChunk(rows: any[], chunkEndDate: string): Promise<boolean> {
    const valid = rows.filter((r) => r.keys?.[0] && r.keys?.[1]);
    return db.transaction(async (tx) => {
      if (!(await isBindingCurrent(tx))) return false;
      for (let i = 0; i < valid.length; i += 500) {
        const batch = valid.slice(i, i + 500);
        await tx
          .insert(gscDailyAiPages)
          .values(
            batch.map((r) => ({
              siteId,
              date: r.keys[0],
              page: r.keys[1],
              clicks: r.clicks || 0,
              impressions: r.impressions || 0,
              ctr: r.ctr || 0,
            })),
          )
          .onConflictDoUpdate({
            target: [gscDailyAiPages.siteId, gscDailyAiPages.date, gscDailyAiPages.page],
            set: {
              clicks: sql`excluded.clicks`,
              impressions: sql`excluded.impressions`,
              ctr: sql`excluded.ctr`,
            },
          });
      }
      const [updated] = await tx
        .update(gscSiteLinks)
        .set({ aiPagesSyncedThrough: chunkEndDate })
        .where(bindingWhereClause())
        .returning({ siteId: gscSiteLinks.siteId });
      return Boolean(updated);
    });
  }

  async function fetchGenerativeAiTotals(): Promise<AiTotalsResult> {
    if (aiTotalsStartDate > endDate) {
      return { ok: true, rows: [], syncedThrough: endDate };
    }
    try {
      const rows = await querySearchAnalytics({
        accessToken,
        property: link!.gscProperty,
        startDate: aiTotalsStartDate,
        endDate,
        dimensions: ['date'],
        rowLimit: 1000,
        scope: 'generativeAi',
        type: 'web',
      });
      return { ok: true, rows: Array.isArray(rows) ? rows : [], syncedThrough: endDate };
    } catch (error) {
      if (isGscCredentialInvalidError(error)) throw error;
      console.warn('[gsc-sync] generativeAi totals fetch failed', {
        siteId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, rows: [], syncedThrough: null };
    }
  }

  async function syncGenerativeAiPages(): Promise<AiPagesResult> {
    const initialChunks = splitDateRange(aiPagesStartDate, endDate, AI_PAGE_CHUNK_DAYS);
    if (initialChunks.length === 0) {
      return { upsertedRows: 0, completedThrough: endDate, incomplete: false, superseded: false };
    }
    // Reverse onto a LIFO stack so chunks run chronologically and bisected
    // sub-chunks stay in order.
    const stack = [...initialChunks].reverse();
    let totalRequests = 0;
    let upsertedRows = 0;
    let completedThrough: string | null = null;
    let incomplete = false;
    let superseded = false;

    try {
      while (stack.length > 0) {
        const chunk = stack.pop()!;
        const chunkRows: any[] = [];
        let chunkComplete = false;
        let budgetExhausted = false;

        for (let pageIdx = 0; pageIdx < aiPageMaxRequestsPerChunk; pageIdx++) {
          if (totalRequests >= aiPageMaxTotalRequests) {
            budgetExhausted = true;
            break;
          }
          totalRequests++;
          const batch = await querySearchAnalytics({
            accessToken,
            property: link!.gscProperty,
            startDate: chunk.startDate,
            endDate: chunk.endDate,
            dimensions: ['date', 'page'],
            rowLimit: aiPageRowLimit,
            startRow: pageIdx * aiPageRowLimit,
            scope: 'generativeAi',
            type: 'web',
          });
          const rows = Array.isArray(batch) ? batch : [];
          chunkRows.push(...rows);
          if (rows.length < aiPageRowLimit) {
            chunkComplete = true;
            break;
          }
        }

        if (budgetExhausted) {
          console.warn('[gsc-sync] generativeAi pages paused at request budget', {
            siteId,
            chunk,
            completedThrough,
            totalRequests,
          });
          incomplete = true;
          break;
        }

        if (chunkComplete) {
          const persisted = await upsertAiPagesChunk(chunkRows, chunk.endDate);
          if (!persisted) {
            incomplete = true;
            superseded = true;
            break;
          }
          upsertedRows += chunkRows.length;
          completedThrough = chunk.endDate;
          continue;
        }

        const halves = bisectDateRange(chunk.startDate, chunk.endDate);
        if (halves) {
          stack.push(halves[1], halves[0]);
          continue;
        }

        console.warn('[gsc-sync] generativeAi single-day page response hit pagination cap', {
          siteId,
          date: chunk.startDate,
          rowLimit: aiPageRowLimit,
          maxRequestsPerChunk: aiPageMaxRequestsPerChunk,
        });
        incomplete = true;
        break;
      }
    } catch (error) {
      if (isGscCredentialInvalidError(error)) throw error;
      console.warn('[gsc-sync] generativeAi pages fetch failed', {
        siteId,
        completedThrough,
        error: error instanceof Error ? error.message : String(error),
      });
      incomplete = true;
    }

    return { upsertedRows, completedThrough, incomplete, superseded };
  }

  let queryRows: any[],
    pageRows: any[],
    totalRows: any[],
    countryRows: any[],
    deviceRows: any[],
    queryPageRows: any[],
    aiTotalsResult: AiTotalsResult,
    aiPagesResult: AiPagesResult;
  try {
    [
      queryRows,
      pageRows,
      totalRows,
      countryRows,
      deviceRows,
      queryPageRows,
      aiTotalsResult,
      aiPagesResult,
    ] = await Promise.all([
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate,
        endDate,
        dimensions: ['date', 'query'],
        rowLimit: 25000,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate,
        endDate,
        dimensions: ['date', 'page'],
        rowLimit: 25000,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate,
        endDate,
        dimensions: ['date'],
        rowLimit: 1000,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate,
        endDate,
        dimensions: ['date', 'country'],
        rowLimit: 25000,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate,
        endDate,
        dimensions: ['date', 'device'],
        rowLimit: 5000,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate,
        endDate,
        dimensions: ['date', 'query', 'page'],
        rowLimit: 25000,
      }),
      fetchGenerativeAiTotals(),
      syncGenerativeAiPages(),
    ]);
  } catch (error) {
    // Mirror the refresh path: a credential failure marks the workspace
    // connection reconnect_required and records a stable diagnostic code —
    // it is not a transient sync failure and must not retry forever.
    const credentialInvalid = isGscCredentialInvalidError(error);
    if (
      credentialInvalid &&
      userConn.source === 'workspace' &&
      userConn.connectionId != null &&
      userConn.authorizationVersion != null &&
      userConn.credentialVersion != null
    ) {
      await markGscWorkspaceReconnectRequired({
        orgId: link.orgId,
        connectionId: userConn.connectionId,
        authorizationVersion: userConn.authorizationVersion,
        credentialVersion: userConn.credentialVersion,
      });
    }
    await db
      .update(gscSiteLinks)
      .set({
        lastError: credentialInvalid ? 'credential_invalid' : 'google_search_analytics_failed',
      })
      .where(eq(gscSiteLinks.siteId, siteId));
    return { error: credentialInvalid ? 'credential_invalid' : 'google_search_analytics_failed' };
  }

  // Batch-upsert each dimension into its table. Using VALUES arrays beats N
  // separate INSERT statements; chunk at 500 to stay under postgres limits.
  await batchUpsert(
    queryRows.filter((r) => r.keys?.[0] && r.keys?.[1]),
    (batch) =>
      db
        .insert(gscDaily)
        .values(
          batch.map((r) => ({
            siteId,
            date: r.keys[0],
            query: r.keys[1],
            page: '',
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: r.ctr || 0,
            position: r.position || 0,
          })),
        )
        .onConflictDoUpdate({
          target: [gscDaily.siteId, gscDaily.date, gscDaily.query, gscDaily.page],
          set: {
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        }),
  );

  await batchUpsert(
    pageRows.filter((r) => r.keys?.[0] && r.keys?.[1]),
    (batch) =>
      db
        .insert(gscDailyPages)
        .values(
          batch.map((r) => ({
            siteId,
            date: r.keys[0],
            page: r.keys[1],
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: r.ctr || 0,
            position: r.position || 0,
          })),
        )
        .onConflictDoUpdate({
          target: [gscDailyPages.siteId, gscDailyPages.date, gscDailyPages.page],
          set: {
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        }),
  );

  await batchUpsert(
    totalRows.filter((r) => r.keys?.[0]),
    (batch) =>
      db
        .insert(gscDailyTotals)
        .values(
          batch.map((r) => ({
            siteId,
            date: r.keys[0],
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: r.ctr || 0,
            position: r.position || 0,
          })),
        )
        .onConflictDoUpdate({
          target: [gscDailyTotals.siteId, gscDailyTotals.date],
          set: {
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        }),
  );

  await batchUpsert(
    countryRows.filter((r) => r.keys?.[0] && r.keys?.[1]),
    (batch) =>
      db
        .insert(gscDailyCountries)
        .values(
          batch.map((r) => ({
            siteId,
            date: r.keys[0],
            country: r.keys[1],
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: r.ctr || 0,
            position: r.position || 0,
          })),
        )
        .onConflictDoUpdate({
          target: [gscDailyCountries.siteId, gscDailyCountries.date, gscDailyCountries.country],
          set: {
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        }),
  );

  await batchUpsert(
    deviceRows.filter((r) => r.keys?.[0] && r.keys?.[1]),
    (batch) =>
      db
        .insert(gscDailyDevices)
        .values(
          batch.map((r) => ({
            siteId,
            date: r.keys[0],
            device: r.keys[1],
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: r.ctr || 0,
            position: r.position || 0,
          })),
        )
        .onConflictDoUpdate({
          target: [gscDailyDevices.siteId, gscDailyDevices.date, gscDailyDevices.device],
          set: {
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        }),
  );

  await batchUpsert(
    queryPageRows.filter((r) => r.keys?.[0] && r.keys?.[1] && r.keys?.[2]),
    (batch) =>
      db
        .insert(gscDailyQueryPage)
        .values(
          batch.map((r) => ({
            siteId,
            date: r.keys[0],
            query: r.keys[1],
            page: r.keys[2],
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: r.ctr || 0,
            position: r.position || 0,
          })),
        )
        .onConflictDoUpdate({
          target: [
            gscDailyQueryPage.siteId,
            gscDailyQueryPage.date,
            gscDailyQueryPage.query,
            gscDailyQueryPage.page,
          ],
          set: {
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        }),
  );

  let aiTotalsPersisted = false;
  if (aiTotalsResult.ok && aiTotalsResult.syncedThrough) {
    const validTotals = aiTotalsResult.rows.filter((r) => r.keys?.[0]);
    const syncedThrough = aiTotalsResult.syncedThrough;
    aiTotalsPersisted = await db.transaction(async (tx) => {
      if (!(await isBindingCurrent(tx))) return false;
      for (let i = 0; i < validTotals.length; i += 500) {
        const batch = validTotals.slice(i, i + 500);
        await tx
          .insert(gscDailyAiTotals)
          .values(
            batch.map((r) => ({
              siteId,
              date: r.keys[0],
              clicks: r.clicks || 0,
              impressions: r.impressions || 0,
              ctr: r.ctr || 0,
            })),
          )
          .onConflictDoUpdate({
            target: [gscDailyAiTotals.siteId, gscDailyAiTotals.date],
            set: {
              clicks: sql`excluded.clicks`,
              impressions: sql`excluded.impressions`,
              ctr: sql`excluded.ctr`,
            },
          });
      }
      const [updated] = await tx
        .update(gscSiteLinks)
        .set({ aiTotalsSyncedThrough: syncedThrough })
        .where(bindingWhereClause())
        .returning({ siteId: gscSiteLinks.siteId });
      return Boolean(updated);
    });
  }

  // Retention prune — compute cutoff in JS to avoid SQLite date() function
  const cutoffStr = fmtDate(daysAgo(RETENTION_DAYS));
  await Promise.all([
    db
      .delete(gscDaily)
      .where(sql`${gscDaily.siteId} = ${siteId} AND ${gscDaily.date} < ${cutoffStr}`),
    db
      .delete(gscDailyPages)
      .where(sql`${gscDailyPages.siteId} = ${siteId} AND ${gscDailyPages.date} < ${cutoffStr}`),
    db
      .delete(gscDailyTotals)
      .where(sql`${gscDailyTotals.siteId} = ${siteId} AND ${gscDailyTotals.date} < ${cutoffStr}`),
    db
      .delete(gscDailyCountries)
      .where(
        sql`${gscDailyCountries.siteId} = ${siteId} AND ${gscDailyCountries.date} < ${cutoffStr}`,
      ),
    db
      .delete(gscDailyDevices)
      .where(sql`${gscDailyDevices.siteId} = ${siteId} AND ${gscDailyDevices.date} < ${cutoffStr}`),
    db
      .delete(gscDailyQueryPage)
      .where(
        sql`${gscDailyQueryPage.siteId} = ${siteId} AND ${gscDailyQueryPage.date} < ${cutoffStr}`,
      ),
    db
      .delete(gscDailyAiTotals)
      .where(
        sql`${gscDailyAiTotals.siteId} = ${siteId} AND ${gscDailyAiTotals.date} < ${cutoffStr}`,
      ),
    db
      .delete(gscDailyAiPages)
      .where(sql`${gscDailyAiPages.siteId} = ${siteId} AND ${gscDailyAiPages.date} < ${cutoffStr}`),
  ]);

  await computeTrends(siteId);
  await computePageTrends(siteId);

  await db
    .update(gscSiteLinks)
    .set({
      status: 'active',
      lastSyncAt: sql`now()`,
      lastError: null,
    })
    .where(bindingWhereClause());

  return {
    queries: queryRows.length,
    pages: pageRows.length,
    queryPages: queryPageRows.length,
    days: totalRows.length,
    aiDays: aiTotalsPersisted ? aiTotalsResult.rows.length : 0,
    aiPages: aiPagesResult.upsertedRows,
    aiSyncIncomplete:
      !aiTotalsResult.ok ||
      !aiTotalsPersisted ||
      aiPagesResult.incomplete ||
      aiPagesResult.superseded,
  };
}

// The query and page trend passes share one pipeline: aggregate the 28d
// current-vs-previous windows, classify the delta, then atomically replace
// the site's rows. Delete+insert run in ONE transaction — outside one,
// readers could observe an empty or half-written trends table mid-refresh
// (and the old onConflictDoUpdate was unreachable behind the delete).
type TrendAggregateRow = {
  dimension_key: string;
  clicks_28d: number | string;
  clicks_prev_28d: number | string;
  imps_28d: number | string;
  imps_prev_28d: number | string;
  pos_28d: number | string;
  pos_prev_28d: number | string;
};

function buildTrendRow(r: TrendAggregateRow, siteId: number, dimension: 'query' | 'page') {
  const clicks28 = Number(r.clicks_28d) || 0;
  const clicksPrev = Number(r.clicks_prev_28d) || 0;
  const imps28 = Number(r.imps_28d) || 0;
  const impsPrev = Number(r.imps_prev_28d) || 0;
  const pos28 = Number(r.pos_28d) || 0;
  const posPrev = Number(r.pos_prev_28d) || 0;
  const deltaClicks = clicks28 - clicksPrev;
  const deltaPosition = posPrev && pos28 ? posPrev - pos28 : 0;
  const ctr = imps28 > 0 ? clicks28 / imps28 : 0;

  let status: string;
  if (clicksPrev === 0 && clicks28 > 0) status = 'new';
  else if (clicks28 === 0 && clicksPrev > 0) status = 'lost';
  else if (deltaClicks > 0 || deltaPosition > 0.5) status = 'growing';
  else if (deltaClicks < 0 || deltaPosition < -0.5) status = 'declining';
  else status = 'stable';

  return {
    siteId,
    [dimension]: r.dimension_key,
    clicks28d: clicks28,
    clicksPrev28d: clicksPrev,
    deltaClicks,
    impressions28d: imps28,
    impressionsPrev28d: impsPrev,
    position28d: pos28,
    positionPrev28d: posPrev,
    deltaPosition,
    ctr28d: ctr,
    status,
  };
}

async function computeDimensionTrends(siteId: number, dimension: 'query' | 'page') {
  const cutoff30 = fmtDate(daysAgo(30));
  const cutoff58 = fmtDate(daysAgo(58));
  const sourceTable = dimension === 'query' ? gscDaily : gscDailyPages;

  const aggregate = await db.execute(sql`
    SELECT ${sql.raw(dimension)} AS dimension_key,
      SUM(CASE WHEN date >= ${cutoff30} THEN clicks ELSE 0 END) AS clicks_28d,
      SUM(CASE WHEN date < ${cutoff30} AND date >= ${cutoff58} THEN clicks ELSE 0 END) AS clicks_prev_28d,
      SUM(CASE WHEN date >= ${cutoff30} THEN impressions ELSE 0 END) AS imps_28d,
      SUM(CASE WHEN date < ${cutoff30} AND date >= ${cutoff58} THEN impressions ELSE 0 END) AS imps_prev_28d,
      AVG(CASE WHEN date >= ${cutoff30} THEN position ELSE NULL END) AS pos_28d,
      AVG(CASE WHEN date < ${cutoff30} AND date >= ${cutoff58} THEN position ELSE NULL END) AS pos_prev_28d
    FROM ${sourceTable}
    WHERE site_id = ${siteId}
    GROUP BY ${sql.raw(dimension)}
  `);

  const rows: any[] = (aggregate as unknown as TrendAggregateRow[]).map((r) =>
    buildTrendRow(r, siteId, dimension),
  );

  await db.transaction(async (tx) => {
    if (dimension === 'query') {
      await tx.delete(gscTrends).where(eq(gscTrends.siteId, siteId));
      if (rows.length > 0) {
        await batchUpsert(rows, (batch) => tx.insert(gscTrends).values(batch));
      }
    } else {
      await tx.delete(gscPageTrends).where(eq(gscPageTrends.siteId, siteId));
      if (rows.length > 0) {
        await batchUpsert(rows, (batch) => tx.insert(gscPageTrends).values(batch));
      }
    }
  });
}

export async function computeTrends(siteId: number) {
  return computeDimensionTrends(siteId, 'query');
}

export async function computePageTrends(siteId: number) {
  return computeDimensionTrends(siteId, 'page');
}

export async function syncAllConnections() {
  if (!(await isGscConfigured())) return { skipped: 'not configured' };
  const conns = await db
    .select({ siteId: gscSiteLinks.siteId, lastSyncAt: gscSiteLinks.lastSyncAt })
    .from(gscSiteLinks)
    .innerJoin(sites, and(eq(sites.id, gscSiteLinks.siteId), eq(sites.orgId, gscSiteLinks.orgId)))
    .where(isNull(sites.archivedAt));
  const results: any[] = [];
  for (const c of conns) {
    if (c.lastSyncAt) {
      const last = c.lastSyncAt.getTime();
      if (Date.now() - last < 12 * 60 * 60 * 1000) continue;
    }
    try {
      const r = await syncSite(c.siteId, { backfill: !c.lastSyncAt });
      results.push({ siteId: c.siteId, ...r });
    } catch {
      results.push({ siteId: c.siteId, error: 'google_sync_failed' });
    }
  }
  return { synced: results.length, results };
}
