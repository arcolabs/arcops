import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { gscIndexSamples, gscSiteLinks, gscSitemapSnapshots, sites } from '@/db/schema';
import { systemDb, type TenantDB } from '@/lib/db/tenant';
import { getGscSitemapHealth, type GscSitemapHealth } from '@/lib/gsc';
import {
  cleanSiteDomain,
  fetchSiteSitemapUrls,
  sampleStratifiedSitemapUrls,
  type FetchLike,
} from '@/lib/gsc-anomalies';
import { GscProviderError } from '@/lib/gsc-reauthorization';
import {
  getSiteInspectionAccess,
  inspectGscUrl,
  type SiteInspectionAccess,
  type UrlInspectionResult,
} from '@/lib/gsc-url-inspection';
import { sendOpsAlert } from '@/lib/ops-alerts';
import { utcDayKey } from '@/lib/utc-day';
import type { LookupFn } from '@/lib/events/url-guard';

export const DEFAULT_DAILY_INDEX_SAMPLE_LIMIT = 50;
export const DEFAULT_INSPECTION_DELAY_MS = 250;
export const INDEXED_RATIO_ALERT_THRESHOLD = 0.5;
export const DISCOVERED_NOT_INDEXED_ALERT_THRESHOLD = 0.3;
export const NOINDEX_EXCLUDED_ALERT_THRESHOLD = 0.2;
export const MIN_SAMPLES_FOR_INDEX_ALERT = 10;
export const LEGACY_SITEMAP_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

export type GscIndexSampleSummary = {
  sampledDate: string | null;
  sampledCount: number;
  knownCount: number;
  unknownCount: number;
  indexedCount: number;
  indexedRatio: number | null;
  discoveredNotIndexedCount: number;
  discoveredNotIndexedRatio: number | null;
  crawledNotIndexedCount: number;
  noindexExcludedCount: number;
  noindexExcludedRatio: number | null;
  otherExcludedCount: number;
  coverageBreakdown: Array<{ state: string; count: number; pct: number }>;
  alerts: Array<{
    code: 'gsc_low_indexed_ratio' | 'gsc_high_discovered_not_indexed';
    severity: 'p1' | 'p2';
    message: string;
  }>;
};

export function isUnknownIndexSample(sample: {
  verdict: string | null;
  coverageState: string | null;
}): boolean {
  const verdict = (sample.verdict ?? '').trim().toUpperCase();
  const coverage = (sample.coverageState ?? '').trim();
  const hasVerdict = verdict.length > 0 && verdict !== 'VERDICT_UNSPECIFIED';
  return !hasVerdict && coverage.length === 0;
}

export function isUrlIndexedVerdict(sample: {
  verdict: string | null;
  coverageState: string | null;
}): boolean {
  const verdict = (sample.verdict ?? '').trim().toUpperCase();
  const coverage = (sample.coverageState ?? '').trim().toLowerCase();
  if (verdict === 'PASS') return true;
  return (
    coverage.includes('submitted and indexed') || coverage === 'indexed, not submitted in sitemap'
  );
}

export function isDiscoveredNotIndexed(sample: { coverageState: string | null }): boolean {
  const coverage = (sample.coverageState ?? '').trim().toLowerCase();
  return coverage.includes('discovered - currently not indexed');
}

export function isCrawledNotIndexed(sample: { coverageState: string | null }): boolean {
  const coverage = (sample.coverageState ?? '').trim().toLowerCase();
  return coverage.includes('crawled - currently not indexed');
}

export function isNoindexExcluded(sample: { coverageState: string | null }): boolean {
  const coverage = (sample.coverageState ?? '').trim().toLowerCase();
  return coverage.includes('noindex');
}

export function isLegacyZombieSitemap(
  row: { path: string; lastDownloaded: string | null; lastSubmitted?: string | null },
  now: Date,
): boolean {
  if (!row.path.trim().toLowerCase().startsWith('http://')) return false;
  if (!row.lastDownloaded) return false;
  const downloadedMs = Date.parse(row.lastDownloaded);
  if (!Number.isFinite(downloadedMs)) return false;
  if (now.getTime() - downloadedMs <= LEGACY_SITEMAP_MAX_AGE_MS) return false;
  if (row.lastSubmitted) {
    const submittedMs = Date.parse(row.lastSubmitted);
    if (!Number.isFinite(submittedMs)) return false;
    if (now.getTime() - submittedMs <= LEGACY_SITEMAP_MAX_AGE_MS) return false;
  }
  return true;
}

export function summarizeIndexSamples(
  samples: ReadonlyArray<{
    verdict: string | null;
    coverageState: string | null;
  }>,
  sampledDate: string | null,
): GscIndexSampleSummary {
  const sampledCount = samples.length;
  if (sampledCount === 0) {
    return {
      sampledDate,
      sampledCount: 0,
      knownCount: 0,
      unknownCount: 0,
      indexedCount: 0,
      indexedRatio: null,
      discoveredNotIndexedCount: 0,
      discoveredNotIndexedRatio: null,
      crawledNotIndexedCount: 0,
      noindexExcludedCount: 0,
      noindexExcludedRatio: null,
      otherExcludedCount: 0,
      coverageBreakdown: [],
      alerts: [],
    };
  }

  let indexedCount = 0;
  let discoveredNotIndexedCount = 0;
  let crawledNotIndexedCount = 0;
  let noindexExcludedCount = 0;
  let unknownCount = 0;
  const countsByState = new Map<string, number>();

  for (const s of samples) {
    const state = s.coverageState?.trim() || s.verdict?.trim() || 'Unknown';
    countsByState.set(state, (countsByState.get(state) ?? 0) + 1);
    if (isUnknownIndexSample(s)) {
      unknownCount += 1;
    } else if (isUrlIndexedVerdict(s)) {
      indexedCount += 1;
    } else if (isDiscoveredNotIndexed(s)) {
      discoveredNotIndexedCount += 1;
    } else if (isCrawledNotIndexed(s)) {
      crawledNotIndexedCount += 1;
    } else if (isNoindexExcluded(s)) {
      noindexExcludedCount += 1;
    }
  }

  const knownCount = sampledCount - unknownCount;
  const otherExcludedCount =
    knownCount - indexedCount - discoveredNotIndexedCount - crawledNotIndexedCount;
  const round4 = (n: number) => Math.round(n * 10000) / 10000;
  const round1 = (n: number) => Math.round(n * 10) / 10;

  const indexedRatio = knownCount > 0 ? round4(indexedCount / knownCount) : null;
  const discoveredNotIndexedRatio =
    knownCount > 0 ? round4(discoveredNotIndexedCount / knownCount) : null;
  const noindexExcludedRatio = knownCount > 0 ? round4(noindexExcludedCount / knownCount) : null;

  const coverageBreakdown = [...countsByState.entries()]
    .map(([state, count]) => ({
      state,
      count,
      pct: round1((count / sampledCount) * 100),
    }))
    .sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));

  const alerts: GscIndexSampleSummary['alerts'] = [];
  if (
    knownCount >= MIN_SAMPLES_FOR_INDEX_ALERT &&
    indexedRatio !== null &&
    discoveredNotIndexedRatio !== null
  ) {
    if (indexedRatio < INDEXED_RATIO_ALERT_THRESHOLD) {
      const escalatedByNoindex =
        noindexExcludedRatio !== null && noindexExcludedRatio >= NOINDEX_EXCLUDED_ALERT_THRESHOLD;
      alerts.push({
        code: 'gsc_low_indexed_ratio',
        severity: escalatedByNoindex ? 'p1' : 'p2',
        message: escalatedByNoindex
          ? `Low GSC indexed ratio: ${round1(indexedRatio * 100)}% (${indexedCount}/${knownCount} known sampled URLs indexed; ${noindexExcludedCount}/${knownCount} (${round1(noindexExcludedRatio * 100)}%) excluded by noindex; threshold >= ${INDEXED_RATIO_ALERT_THRESHOLD * 100}%).`
          : `Low GSC indexed ratio: ${round1(indexedRatio * 100)}% (${indexedCount}/${knownCount} known sampled URLs indexed; threshold >= ${INDEXED_RATIO_ALERT_THRESHOLD * 100}%).`,
      });
    }
    if (discoveredNotIndexedRatio > DISCOVERED_NOT_INDEXED_ALERT_THRESHOLD) {
      alerts.push({
        code: 'gsc_high_discovered_not_indexed',
        severity: 'p2',
        message: `High "Discovered - currently not indexed" ratio: ${round1(discoveredNotIndexedRatio * 100)}% (${discoveredNotIndexedCount}/${knownCount} known sampled URLs; threshold <= ${DISCOVERED_NOT_INDEXED_ALERT_THRESHOLD * 100}%).`,
      });
    }
  }

  return {
    sampledDate,
    sampledCount,
    knownCount,
    unknownCount,
    indexedCount,
    indexedRatio,
    discoveredNotIndexedCount,
    discoveredNotIndexedRatio,
    crawledNotIndexedCount,
    noindexExcludedCount,
    noindexExcludedRatio,
    otherExcludedCount,
    coverageBreakdown,
    alerts,
  };
}

export type GscIndexHealthRunDeps = {
  db?: typeof systemDb;
  getSitemapHealthFn?: (siteId: number) => Promise<GscSitemapHealth>;
  getInspectionAccessFn?: (siteId: number) => Promise<SiteInspectionAccess | null>;
  inspectUrlFn?: (input: {
    accessToken: string;
    siteUrl: string;
    inspectionUrl: string;
  }) => Promise<UrlInspectionResult>;
  fetchSitemapUrlsFn?: (domain: string) => Promise<string[]>;
  sendOpsAlertFn?: typeof sendOpsAlert;
  fetchFn?: FetchLike;
  lookupFn?: LookupFn;
  sampleLimitPerSite?: number;
  delayMs?: number;
  now?: Date;
};

export interface RunDailyGscIndexHealthResult {
  sitesChecked: number;
  sitemapsSnapshotted: number;
  urlsInspected: number;
  alertsSent: number;
  sitesFailed: number;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export async function runDailyGscIndexHealth(
  deps: GscIndexHealthRunDeps = {},
): Promise<RunDailyGscIndexHealthResult> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();
  const today = utcDayKey(now);
  const sampleLimit = Math.max(
    1,
    Math.min(50, deps.sampleLimitPerSite ?? DEFAULT_DAILY_INDEX_SAMPLE_LIMIT),
  );
  const delayMs = deps.delayMs ?? DEFAULT_INSPECTION_DELAY_MS;
  const getSitemapHealthFn = deps.getSitemapHealthFn ?? getGscSitemapHealth;
  const getInspectionAccessFn = deps.getInspectionAccessFn ?? getSiteInspectionAccess;
  const inspectUrlFn = deps.inspectUrlFn ?? ((input) => inspectGscUrl(input));
  const fetchSitemapUrlsFn =
    deps.fetchSitemapUrlsFn ??
    ((domain: string) =>
      fetchSiteSitemapUrls(domain, { fetchFn: deps.fetchFn, lookupFn: deps.lookupFn }));
  const opsAlert = deps.sendOpsAlertFn ?? sendOpsAlert;

  const linkedSites = await db
    .select({
      id: sites.id,
      domain: sites.domain,
      gscProperty: gscSiteLinks.gscProperty,
      bindingUid: gscSiteLinks.bindingUid,
      bindingVersion: gscSiteLinks.bindingVersion,
    })
    .from(gscSiteLinks)
    .innerJoin(sites, eq(sites.id, gscSiteLinks.siteId))
    .where(and(eq(gscSiteLinks.status, 'active'), isNull(sites.archivedAt)));

  async function isBindingStillCurrent(
    site: {
      id: number;
      gscProperty?: string | null;
      bindingUid?: string | null;
      bindingVersion?: number | null;
    },
    conn: Pick<typeof systemDb, 'select'> = db,
    lockForShare = false,
  ): Promise<boolean> {
    if (site.gscProperty == null && site.bindingUid == null && site.bindingVersion == null) {
      return true;
    }
    const baseQuery = conn
      .select({
        gscProperty: gscSiteLinks.gscProperty,
        bindingUid: gscSiteLinks.bindingUid,
        bindingVersion: gscSiteLinks.bindingVersion,
        status: gscSiteLinks.status,
      })
      .from(gscSiteLinks)
      .where(eq(gscSiteLinks.siteId, site.id));
    const [current] = await (lockForShare &&
    typeof (baseQuery as { for?: unknown }).for === 'function'
      ? baseQuery.for('share').limit(1)
      : baseQuery.limit(1));
    if (!current || current.status !== 'active') return false;
    if (site.gscProperty != null && current.gscProperty !== site.gscProperty) return false;
    if (site.bindingUid != null && current.bindingUid !== site.bindingUid) return false;
    if (site.bindingVersion != null && current.bindingVersion !== site.bindingVersion) return false;
    return true;
  }

  async function runIfBindingCurrent<T>(
    site: {
      id: number;
      gscProperty?: string | null;
      bindingUid?: string | null;
      bindingVersion?: number | null;
    },
    writeFn: (tx: typeof systemDb) => Promise<T>,
  ): Promise<boolean> {
    if (typeof (db as { transaction?: unknown }).transaction === 'function') {
      return db.transaction(async (tx) => {
        if (!(await isBindingStillCurrent(site, tx, true))) return false;
        await writeFn(tx as unknown as typeof systemDb);
        return true;
      });
    }
    if (!(await isBindingStillCurrent(site, db, false))) return false;
    await writeFn(db);
    return true;
  }

  const summary: RunDailyGscIndexHealthResult = {
    sitesChecked: 0,
    sitemapsSnapshotted: 0,
    urlsInspected: 0,
    alertsSent: 0,
    sitesFailed: 0,
  };

  for (const site of linkedSites) {
    summary.sitesChecked += 1;
    try {
      // 1. Snapshot Sitemaps API health (preserving submitted + indexed URLs).
      try {
        const sitemapHealth = await getSitemapHealthFn(site.id);
        let bindingActiveForSitemaps = true;
        for (const row of sitemapHealth.rows) {
          const wrote = await runIfBindingCurrent(site, async (tx) => {
            await tx
              .insert(gscSitemapSnapshots)
              .values({
                siteId: site.id,
                snapshotDate: today,
                sitemapPath: row.path,
                type: row.type,
                isPending: row.isPending,
                isSitemapsIndex: row.isSitemapsIndex,
                errors: row.errors,
                warnings: row.warnings,
                submittedUrls: row.submittedUrls,
                indexedUrls: row.indexedUrls,
                lastSubmitted: row.lastSubmitted ? new Date(row.lastSubmitted) : null,
                lastDownloaded: row.lastDownloaded ? new Date(row.lastDownloaded) : null,
                checkedAt: now,
              })
              .onConflictDoUpdate({
                target: [
                  gscSitemapSnapshots.siteId,
                  gscSitemapSnapshots.snapshotDate,
                  gscSitemapSnapshots.sitemapPath,
                ],
                set: {
                  type: sql`excluded.type`,
                  isPending: sql`excluded.is_pending`,
                  isSitemapsIndex: sql`excluded.is_sitemaps_index`,
                  errors: sql`excluded.errors`,
                  warnings: sql`excluded.warnings`,
                  submittedUrls: sql`excluded.submitted_urls`,
                  indexedUrls: sql`excluded.indexed_urls`,
                  lastSubmitted: sql`excluded.last_submitted`,
                  lastDownloaded: sql`excluded.last_downloaded`,
                  checkedAt: sql`excluded.checked_at`,
                },
              });
          });
          if (!wrote) {
            bindingActiveForSitemaps = false;
            break;
          }
          summary.sitemapsSnapshotted += 1;
        }
        if (!bindingActiveForSitemaps) continue;
        const activeSitemapRows = sitemapHealth.rows.filter(
          (row) => !isLegacyZombieSitemap(row, now),
        );
        const activeSitemapErrors = activeSitemapRows.reduce(
          (total, row) => total + (row.errors || 0),
          0,
        );
        const legacySitemapErrors = sitemapHealth.rows.reduce(
          (total, row) => total + (isLegacyZombieSitemap(row, now) ? row.errors || 0 : 0),
          0,
        );
        if (activeSitemapErrors > 0 && (await isBindingStillCurrent(site))) {
          const delivered = await opsAlert({
            code: 'gsc_sitemap_errors',
            siteId: site.id,
            siteDomain: site.domain,
            severity: 'p1',
            title: `GSC sitemap errors (${activeSitemapErrors}) on ${site.domain}`,
            detail: {
              sitemaps: sitemapHealth.totals.sitemaps,
              activeSitemaps: activeSitemapRows.length,
              errors: activeSitemapErrors,
              legacyErrorsIgnored: legacySitemapErrors,
              warnings: sitemapHealth.totals.warnings,
              submittedUrls: sitemapHealth.totals.submittedUrls,
              indexedUrls: sitemapHealth.totals.indexedUrls,
            },
          });
          if (delivered) summary.alertsSent += 1;
        }
      } catch (err) {
        if (err instanceof GscProviderError && err.code === 'credential_invalid') {
          throw err;
        }
        // Sitemap API read failure should not prevent URL Inspection sampling.
      }

      // 2. Stratified URL Inspection sampling (up to 50 URLs/site/day).
      const access = await getInspectionAccessFn(site.id);
      if (!access) continue;

      const cleanDomain = cleanSiteDomain(site.domain);
      const sitemapUrls = await fetchSitemapUrlsFn(site.domain);
      const candidatePool =
        sitemapUrls.length > 0 ? sitemapUrls : cleanDomain ? [`https://${cleanDomain}/`] : [];
      const daySeed = Math.floor(now.getTime() / (24 * 60 * 60 * 1000)) + site.id;
      const sampleUrls = sampleStratifiedSitemapUrls(candidatePool, sampleLimit, daySeed);

      const inspectedResults: Array<{
        url: string;
        verdict: string | null;
        coverageState: string | null;
      }> = [];

      let bindingInvalidated = false;
      for (let i = 0; i < sampleUrls.length; i += 1) {
        const url = sampleUrls[i]!;
        if (i > 0 && delayMs > 0) await sleep(delayMs);
        try {
          const result = await inspectUrlFn({
            accessToken: access.accessToken,
            siteUrl: access.siteUrl,
            inspectionUrl: url,
          });
          const wrote = await runIfBindingCurrent(site, async (tx) => {
            await tx
              .insert(gscIndexSamples)
              .values({
                siteId: site.id,
                sampledDate: today,
                url,
                verdict: result.verdict,
                coverageState: result.coverageState,
                indexingState: result.indexingState,
                pageFetchState: result.pageFetchState,
                lastCrawlTime: result.lastCrawlTime ? new Date(result.lastCrawlTime) : null,
                googleCanonical: result.googleCanonical,
                inspectedAt: now,
              })
              .onConflictDoUpdate({
                target: [gscIndexSamples.siteId, gscIndexSamples.sampledDate, gscIndexSamples.url],
                set: {
                  verdict: sql`excluded.verdict`,
                  coverageState: sql`excluded.coverage_state`,
                  indexingState: sql`excluded.indexing_state`,
                  pageFetchState: sql`excluded.page_fetch_state`,
                  lastCrawlTime: sql`excluded.last_crawl_time`,
                  googleCanonical: sql`excluded.google_canonical`,
                  inspectedAt: sql`excluded.inspected_at`,
                },
              });
          });
          if (!wrote) {
            bindingInvalidated = true;
            break;
          }
          inspectedResults.push({
            url,
            verdict: result.verdict,
            coverageState: result.coverageState,
          });
          summary.urlsInspected += 1;
        } catch (err) {
          // Stop immediately for this site on credential/quota failure.
          if (err instanceof GscProviderError && err.code === 'credential_invalid') {
            break;
          }
          if (inspectedResults.length === 0 && i >= 2) {
            break;
          }
        }
      }

      if (bindingInvalidated || !(await isBindingStillCurrent(site))) {
        continue;
      }

      if (sampleUrls.length > 0 && inspectedResults.length === 0) {
        summary.sitesFailed += 1;
        continue;
      }

      const indexSummary = summarizeIndexSamples(inspectedResults, today);
      for (const alert of indexSummary.alerts) {
        const delivered = await opsAlert({
          code: alert.code,
          siteId: site.id,
          siteDomain: site.domain,
          severity: alert.severity,
          title: `${site.domain}: ${alert.message}`,
          detail: {
            sampledDate: today,
            sampledCount: indexSummary.sampledCount,
            knownCount: indexSummary.knownCount,
            unknownCount: indexSummary.unknownCount,
            indexedCount: indexSummary.indexedCount,
            indexedRatio: indexSummary.indexedRatio,
            discoveredNotIndexedCount: indexSummary.discoveredNotIndexedCount,
            discoveredNotIndexedRatio: indexSummary.discoveredNotIndexedRatio,
            noindexExcludedCount: indexSummary.noindexExcludedCount,
            noindexExcludedRatio: indexSummary.noindexExcludedRatio,
          },
        });
        if (delivered) summary.alertsSent += 1;
      }
    } catch {
      summary.sitesFailed += 1;
    }
  }

  return summary;
}

export async function getStoredSiteGscIndexHealth(tdb: TenantDB, siteId: number) {
  await tdb.assertSiteInOrg(siteId);

  const [activeLink] = await systemDb
    .select({
      gscProperty: gscSiteLinks.gscProperty,
      updatedAt: gscSiteLinks.updatedAt,
    })
    .from(gscSiteLinks)
    .where(and(eq(gscSiteLinks.siteId, siteId), eq(gscSiteLinks.status, 'active')))
    .limit(1);

  if (!activeLink) {
    const empty = summarizeIndexSamples([], null);
    return {
      sampled_date: null,
      sampled_count: 0,
      known_count: 0,
      unknown_count: 0,
      indexed_count: 0,
      indexed_ratio: null,
      discovered_not_indexed_count: 0,
      discovered_not_indexed_ratio: null,
      crawled_not_indexed_count: 0,
      other_excluded_count: 0,
      coverage_breakdown: empty.coverageBreakdown,
      alerts: empty.alerts,
      sitemap_snapshot_date: null,
      sitemap_snapshots: [],
      samples: [],
    };
  }

  const bindingFloor = activeLink.updatedAt;
  const [latestSampleDateRow] = await systemDb
    .select({ sampledDate: gscIndexSamples.sampledDate })
    .from(gscIndexSamples)
    .where(and(eq(gscIndexSamples.siteId, siteId), gte(gscIndexSamples.inspectedAt, bindingFloor)))
    .orderBy(desc(gscIndexSamples.sampledDate))
    .limit(1);

  const sampledDate = latestSampleDateRow?.sampledDate ?? null;
  const sampleRows = sampledDate
    ? await systemDb
        .select({
          url: gscIndexSamples.url,
          verdict: gscIndexSamples.verdict,
          coverageState: gscIndexSamples.coverageState,
          indexingState: gscIndexSamples.indexingState,
          pageFetchState: gscIndexSamples.pageFetchState,
          lastCrawlTime: gscIndexSamples.lastCrawlTime,
          googleCanonical: gscIndexSamples.googleCanonical,
          inspectedAt: gscIndexSamples.inspectedAt,
        })
        .from(gscIndexSamples)
        .where(
          and(
            eq(gscIndexSamples.siteId, siteId),
            eq(gscIndexSamples.sampledDate, sampledDate),
            gte(gscIndexSamples.inspectedAt, bindingFloor),
          ),
        )
        .orderBy(desc(gscIndexSamples.inspectedAt))
        .limit(100)
    : [];

  const [latestSitemapDateRow] = await systemDb
    .select({ snapshotDate: gscSitemapSnapshots.snapshotDate })
    .from(gscSitemapSnapshots)
    .where(
      and(eq(gscSitemapSnapshots.siteId, siteId), gte(gscSitemapSnapshots.checkedAt, bindingFloor)),
    )
    .orderBy(desc(gscSitemapSnapshots.snapshotDate))
    .limit(1);

  const snapshotDate = latestSitemapDateRow?.snapshotDate ?? null;
  const sitemapSnapshots = snapshotDate
    ? await systemDb
        .select({
          path: gscSitemapSnapshots.sitemapPath,
          type: gscSitemapSnapshots.type,
          isPending: gscSitemapSnapshots.isPending,
          isSitemapsIndex: gscSitemapSnapshots.isSitemapsIndex,
          errors: gscSitemapSnapshots.errors,
          warnings: gscSitemapSnapshots.warnings,
          submittedUrls: gscSitemapSnapshots.submittedUrls,
          indexedUrls: gscSitemapSnapshots.indexedUrls,
          lastSubmitted: gscSitemapSnapshots.lastSubmitted,
          lastDownloaded: gscSitemapSnapshots.lastDownloaded,
          checkedAt: gscSitemapSnapshots.checkedAt,
        })
        .from(gscSitemapSnapshots)
        .where(
          and(
            eq(gscSitemapSnapshots.siteId, siteId),
            eq(gscSitemapSnapshots.snapshotDate, snapshotDate),
            gte(gscSitemapSnapshots.checkedAt, bindingFloor),
          ),
        )
        .orderBy(gscSitemapSnapshots.sitemapPath)
    : [];

  const summary = summarizeIndexSamples(sampleRows, sampledDate);
  return {
    sampled_date: summary.sampledDate,
    sampled_count: summary.sampledCount,
    known_count: summary.knownCount,
    unknown_count: summary.unknownCount,
    indexed_count: summary.indexedCount,
    indexed_ratio: summary.indexedRatio,
    discovered_not_indexed_count: summary.discoveredNotIndexedCount,
    discovered_not_indexed_ratio: summary.discoveredNotIndexedRatio,
    crawled_not_indexed_count: summary.crawledNotIndexedCount,
    other_excluded_count: summary.otherExcludedCount,
    coverage_breakdown: summary.coverageBreakdown,
    alerts: summary.alerts,
    sitemap_snapshot_date: snapshotDate,
    sitemap_snapshots: sitemapSnapshots,
    samples: sampleRows.map((row) => ({
      url: row.url,
      verdict: row.verdict,
      coverage_state: row.coverageState,
      indexing_state: row.indexingState,
      page_fetch_state: row.pageFetchState,
      last_crawl_time: row.lastCrawlTime?.toISOString() ?? null,
      google_canonical: row.googleCanonical,
      inspected_at: row.inspectedAt.toISOString(),
    })),
  };
}
