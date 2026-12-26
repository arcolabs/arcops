import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  siteAuthorityPlacements,
  siteGeoCitationGaps,
  siteGeoPromptRuns,
  siteGeoPrompts,
  sites,
  type GeoCitationGapStatus,
  type GeoCitedUrlItem,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { systemDb, type TenantDB } from '@/lib/db/tenant';
import { executeManagedTool, type ToolUsageReceiptDto } from '@/lib/tool-gateway/service';
import { utcDayKey } from '@/lib/utc-day';
import {
  classifyUrlClass,
  extractGeoObservation,
  normalizeCitedUrl,
  normalizeHostnameLoose,
  type RawProviderObservation,
} from './extract';
import {
  buildGeoProbeCacheKey,
  ENGINE_ESTIMATED_RAW_COST_USD,
  getGeoProbeSkipReason,
  runGroundedGeoProbe,
  type GeoProbeEngine,
} from './providers';
import { computeGapPriorityScore, hasNonOverlappingDrop, wilsonInterval95 } from './stats';

function addDaysUtc(dayStr: string, offset: number): string {
  const dt = new Date(`${dayStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + offset);
  return utcDayKey(dt);
}

/**
 * Rebuilds `site_geo_citation_gaps` from trailing 30d `site_geo_prompt_runs`
 * deterministically: excludes own domain + competitor domains, cross-joins
 * `site_authority_placements` to discount already-live domains, and ranks by
 * frequency × engines × BOFU weight × competitor co-mention × ds_authority.
 */
async function refreshCitationGapsWithTx(
  conn: DBOrTx,
  orgId: string,
  siteId: number,
  siteDomain: string,
  opts: { now?: Date; windowDays?: number } = {},
): Promise<{ upserted: number; resolved: number }> {
  const siteCheck = (await conn.execute(
    sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${orgId} FOR SHARE`,
  )) as unknown as Array<{ id: number }>;
  if (siteCheck.length === 0) {
    return { upserted: 0, resolved: 0 };
  }
  // Serialize concurrent citation-gap refreshes per site so duplicate-URL
  // inserts and rolling 30d expirations never race or revert manual status edits.
  await conn.execute(sql`SELECT pg_advisory_xact_lock(70125, ${siteId})`);

  const now = opts.now ?? new Date();
  const windowDays = opts.windowDays ?? 30;
  const todayStr = utcDayKey(now);
  const startDate = addDaysUtc(todayStr, -(windowDays - 1));
  const ownDomain = normalizeHostnameLoose(siteDomain);

  const [prompts, runs, placements] = await Promise.all([
    conn
      .select({
        id: siteGeoPrompts.id,
        funnelStage: siteGeoPrompts.funnelStage,
        competitorDomainsJson: siteGeoPrompts.competitorDomainsJson,
      })
      .from(siteGeoPrompts)
      .where(and(eq(siteGeoPrompts.orgId, orgId), eq(siteGeoPrompts.siteId, siteId))),
    conn
      .select()
      .from(siteGeoPromptRuns)
      .where(
        and(
          eq(siteGeoPromptRuns.orgId, orgId),
          eq(siteGeoPromptRuns.siteId, siteId),
          eq(siteGeoPromptRuns.status, 'ok'),
          gte(siteGeoPromptRuns.runDate, startDate),
          lte(siteGeoPromptRuns.runDate, todayStr),
        ),
      ),
    conn
      .select({
        id: siteAuthorityPlacements.id,
        placementKey: siteAuthorityPlacements.placementKey,
        listingUrl: siteAuthorityPlacements.listingUrl,
        sourceDomain: siteAuthorityPlacements.sourceDomain,
        status: siteAuthorityPlacements.status,
      })
      .from(siteAuthorityPlacements)
      .where(
        and(eq(siteAuthorityPlacements.orgId, orgId), eq(siteAuthorityPlacements.siteId, siteId)),
      ),
  ]);

  const promptById = new Map(prompts.map((p) => [p.id, p]));
  const excludedDomains = new Set<string>();
  if (ownDomain) excludedDomains.add(ownDomain);
  for (const p of prompts) {
    for (const c of p.competitorDomainsJson ?? []) {
      const n = normalizeHostnameLoose(c);
      if (n) excludedDomains.add(n);
    }
  }

  const liveDomainSet = new Set<string>();
  const placementByListingUrl = new Map<string, { id: number; status: string }>();
  const placementById = new Map<number, { id: number; status: string }>();
  for (const pl of placements) {
    placementById.set(pl.id, { id: pl.id, status: pl.status });
    const dom = normalizeHostnameLoose(pl.sourceDomain);
    if (dom && pl.status === 'live') liveDomainSet.add(dom);
    if (pl.listingUrl) {
      const normUrl = normalizeCitedUrl(pl.listingUrl);
      if (normUrl && !placementByListingUrl.has(normUrl.normalizedUrl)) {
        placementByListingUrl.set(normUrl.normalizedUrl, { id: pl.id, status: pl.status });
      }
    }
  }

  type Agg = {
    urlKey: string;
    citedUrl: string;
    sourceDomain: string;
    citations30d: number;
    engines: Set<string>;
    promptIds: Set<number>;
    competitors: Set<string>;
    compAnswerCount: number;
    brandPresentAny: boolean;
    maxAuthority: number | null;
    bofuWeightSum: number;
  };
  const agg = new Map<string, Agg>();

  for (const run of runs) {
    const prompt = promptById.get(run.promptId);
    const bofuWeight =
      prompt?.funnelStage === 'bofu' ? 2.0 : prompt?.funnelStage === 'mofu' ? 1.25 : 0.75;
    const citedList = (run.citedUrlsJson ?? []) as GeoCitedUrlItem[];
    for (const item of citedList) {
      const norm = normalizeCitedUrl(item.normalizedUrl || item.url);
      if (!norm) continue;
      if (
        [...excludedDomains].some(
          (excl) => norm.domain === excl || norm.domain.endsWith(`.${excl}`),
        )
      ) {
        continue;
      }
      const key = norm.normalizedUrl.slice(0, 500);
      let entry = agg.get(key);
      if (!entry) {
        entry = {
          urlKey: key,
          citedUrl: norm.url,
          sourceDomain: norm.domain,
          citations30d: 0,
          engines: new Set(),
          promptIds: new Set(),
          competitors: new Set(),
          compAnswerCount: 0,
          brandPresentAny: false,
          maxAuthority: null,
          bofuWeightSum: 0,
        };
        agg.set(key, entry);
      }
      entry.citations30d += 1;
      entry.engines.add(run.engine);
      entry.promptIds.add(run.promptId);
      entry.bofuWeightSum += bofuWeight;
      if (run.brandMentioned) entry.brandPresentAny = true;
      const comps = run.competitorsMentionedJson ?? [];
      if (comps.length > 0) {
        entry.compAnswerCount += 1;
        for (const c of comps) entry.competitors.add(c);
      }
      if (typeof item.authority === 'number' && item.authority >= 0) {
        const authInt = Math.round(item.authority);
        entry.maxAuthority =
          entry.maxAuthority === null ? authInt : Math.max(entry.maxAuthority, authInt);
      }
    }
  }

  let upserted = 0;
  let resolved = 0;
  const activeUrlKeys = new Set<string>();
  for (const entry of agg.values()) {
    activeUrlKeys.add(entry.urlKey);
    const { urlClass, actionHint } = classifyUrlClass(entry.sourceDomain, entry.citedUrl);
    const exactPlacement = placementByListingUrl.get(entry.urlKey) ?? null;
    const domainHasLive = liveDomainSet.has(entry.sourceDomain);
    const exactIsLive = exactPlacement?.status === 'live';
    const avgBofuWeight = entry.bofuWeightSum / Math.max(1, entry.citations30d);
    const compRate = entry.compAnswerCount / Math.max(1, entry.citations30d);
    const priorityScore = computeGapPriorityScore({
      citations30d: entry.citations30d,
      enginesCount: entry.engines.size,
      bofuWeight: avgBofuWeight,
      competitorCoMentionRate: compRate,
      dsAuthority: entry.maxAuthority,
      alreadyLivePlacement: exactIsLive || domainHasLive,
    });

    const [existing] = await conn
      .select({
        id: siteGeoCitationGaps.id,
        status: siteGeoCitationGaps.status,
        citations30d: siteGeoCitationGaps.citations30d,
        linkedPlacementId: siteGeoCitationGaps.linkedPlacementId,
      })
      .from(siteGeoCitationGaps)
      .where(
        and(
          eq(siteGeoCitationGaps.orgId, orgId),
          eq(siteGeoCitationGaps.siteId, siteId),
          eq(siteGeoCitationGaps.urlKey, entry.urlKey),
        ),
      )
      .for('update')
      .limit(1);

    const anyPlacementId = existing?.linkedPlacementId ?? exactPlacement?.id ?? null;

    // Preserve user-curated statuses (dismissed, manual resolved with prior citations,
    // promoted) while automatically re-opening previously auto-expired gaps (citations30d === 0)
    // if they re-appear inside the rolling 30d window without an exact live placement.
    const nextStatus: GeoCitationGapStatus =
      existing?.status === 'dismissed'
        ? 'dismissed'
        : existing?.status === 'resolved' && existing.citations30d > 0
          ? 'resolved'
          : exactIsLive
            ? 'resolved'
            : existing?.status === 'promoted'
              ? 'promoted'
              : 'open';

    if (existing) {
      await conn
        .update(siteGeoCitationGaps)
        .set({
          citedUrl: entry.citedUrl,
          urlClass,
          actionHint,
          citations30d: entry.citations30d,
          enginesCount: entry.engines.size,
          promptIdsJson: [...entry.promptIds],
          competitorsPresentJson: [...entry.competitors],
          brandPresentInAnswer: entry.brandPresentAny,
          dsAuthority: entry.maxAuthority,
          priorityScore,
          linkedPlacementId: anyPlacementId,
          status: nextStatus,
          lastSeenAt: now,
        })
        .where(and(eq(siteGeoCitationGaps.id, existing.id), eq(siteGeoCitationGaps.orgId, orgId)));
      if (existing.status !== 'resolved' && nextStatus === 'resolved') resolved += 1;
    } else {
      const [upsertedRow] = await conn
        .insert(siteGeoCitationGaps)
        .values({
          orgId,
          siteId,
          urlKey: entry.urlKey,
          citedUrl: entry.citedUrl,
          sourceDomain: entry.sourceDomain,
          urlClass,
          actionHint,
          citations30d: entry.citations30d,
          enginesCount: entry.engines.size,
          promptIdsJson: [...entry.promptIds],
          competitorsPresentJson: [...entry.competitors],
          brandPresentInAnswer: entry.brandPresentAny,
          dsAuthority: entry.maxAuthority,
          priorityScore,
          linkedPlacementId: anyPlacementId,
          status: nextStatus,
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: [siteGeoCitationGaps.siteId, siteGeoCitationGaps.urlKey],
          setWhere: eq(siteGeoCitationGaps.orgId, orgId),
          set: {
            citedUrl: entry.citedUrl,
            urlClass,
            actionHint,
            citations30d: entry.citations30d,
            enginesCount: entry.engines.size,
            promptIdsJson: [...entry.promptIds],
            competitorsPresentJson: [...entry.competitors],
            brandPresentInAnswer: entry.brandPresentAny,
            dsAuthority: entry.maxAuthority,
            priorityScore,
            linkedPlacementId: sql`COALESCE(${siteGeoCitationGaps.linkedPlacementId}, ${anyPlacementId})`,
            status: sql`CASE
              WHEN ${siteGeoCitationGaps.status} = 'dismissed' THEN 'dismissed'
              WHEN ${siteGeoCitationGaps.status} = 'resolved' AND ${siteGeoCitationGaps.citations30d} > 0 THEN 'resolved'
              WHEN ${exactIsLive} THEN 'resolved'
              WHEN ${siteGeoCitationGaps.status} = 'promoted' THEN 'promoted'
              ELSE 'open'
            END`,
            lastSeenAt: now,
          },
        })
        .returning({ id: siteGeoCitationGaps.id });
      if (!upsertedRow) {
        throw new Error('citation_gap_org_conflict');
      }
    }
    upserted += 1;
  }

  // Zero out rolling 30d stats on ALL rows outside the current window (keeping
  // user-curated dismissed/resolved/promoted statuses intact while expiring open rows).
  const existingGaps = await conn
    .select({
      id: siteGeoCitationGaps.id,
      urlKey: siteGeoCitationGaps.urlKey,
      sourceDomain: siteGeoCitationGaps.sourceDomain,
      status: siteGeoCitationGaps.status,
      citations30d: siteGeoCitationGaps.citations30d,
      linkedPlacementId: siteGeoCitationGaps.linkedPlacementId,
    })
    .from(siteGeoCitationGaps)
    .where(and(eq(siteGeoCitationGaps.orgId, orgId), eq(siteGeoCitationGaps.siteId, siteId)))
    .for('update');

  for (const row of existingGaps) {
    if (activeUrlKeys.has(row.urlKey)) continue;
    const preservedPlacementId = row.linkedPlacementId;
    const preservedPlacement = preservedPlacementId
      ? (placementById.get(preservedPlacementId) ?? null)
      : null;
    const exactMatch = !preservedPlacementId
      ? (placementByListingUrl.get(row.urlKey) ?? null)
      : null;
    const effectivePlacement = preservedPlacement ?? exactMatch;
    const effectiveLiveId = effectivePlacement?.status === 'live' ? effectivePlacement.id : null;
    if (effectiveLiveId && row.status !== 'dismissed' && row.status !== 'resolved') {
      await conn
        .update(siteGeoCitationGaps)
        .set({
          citations30d: 0,
          enginesCount: 0,
          priorityScore: 0,
          linkedPlacementId: preservedPlacementId ?? effectiveLiveId,
          status: 'resolved',
        })
        .where(and(eq(siteGeoCitationGaps.id, row.id), eq(siteGeoCitationGaps.orgId, orgId)));
      resolved += 1;
    } else if (row.status === 'open') {
      await conn
        .update(siteGeoCitationGaps)
        .set({ citations30d: 0, enginesCount: 0, priorityScore: 0, status: 'resolved' })
        .where(and(eq(siteGeoCitationGaps.id, row.id), eq(siteGeoCitationGaps.orgId, orgId)));
      resolved += 1;
    } else if (row.citations30d !== 0) {
      await conn
        .update(siteGeoCitationGaps)
        .set({ citations30d: 0, enginesCount: 0, priorityScore: 0 })
        .where(and(eq(siteGeoCitationGaps.id, row.id), eq(siteGeoCitationGaps.orgId, orgId)));
    }
  }

  return { upserted, resolved };
}

export async function refreshCitationGapsForSite(
  orgId: string,
  siteId: number,
  siteDomain: string,
  opts: { now?: Date; windowDays?: number; conn?: DBOrTx } = {},
): Promise<{ upserted: number; resolved: number }> {
  if (opts.conn) {
    return refreshCitationGapsWithTx(opts.conn, orgId, siteId, siteDomain, opts);
  }
  return systemDb.transaction((tx) =>
    refreshCitationGapsWithTx(tx, orgId, siteId, siteDomain, opts),
  );
}

/**
 * Free daily expiry pass (zero paid API calls) so rolling 30d citation gaps
 * expire even for sites with manual-only prompts or no recent prompt runs.
 */
export async function refreshExpiredCitationGapsForActiveSites(
  now = new Date(),
): Promise<{ sitesRefreshed: number; resolved: number }> {
  const candidates = await systemDb
    .selectDistinct({
      orgId: sites.orgId,
      siteId: sites.id,
      domain: sites.domain,
    })
    .from(siteGeoCitationGaps)
    .innerJoin(
      sites,
      and(
        eq(sites.id, siteGeoCitationGaps.siteId),
        eq(sites.orgId, siteGeoCitationGaps.orgId),
        isNull(sites.archivedAt),
      ),
    )
    .where(or(gt(siteGeoCitationGaps.citations30d, 0), eq(siteGeoCitationGaps.status, 'open')));

  let sitesRefreshed = 0;
  let resolved = 0;
  for (const row of candidates) {
    if (!row.domain) continue;
    const out = await refreshCitationGapsForSite(row.orgId, row.siteId, row.domain, { now });
    sitesRefreshed += 1;
    resolved += out.resolved;
  }
  return { sitesRefreshed, resolved };
}

/**
 * Promotes an open citation gap into `site_authority_placements` with
 * `status: 'planned'`, linking the two rows deterministically.
 */
export async function promoteCitationGapToPlacement(
  tdb: TenantDB,
  siteId: number,
  gapId: number,
): Promise<{ gapId: number; placementId: number; placementKey: string }> {
  return systemDb.transaction(async (tx) => {
    const siteCheck = (await tx.execute(
      sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${tdb.orgId} FOR SHARE`,
    )) as unknown as Array<{ id: number }>;
    if (siteCheck.length === 0) {
      throw new Error('gap_not_found');
    }
    // Same lock order as refreshCitationGapsWithTx: sites FOR SHARE -> site advisory lock -> gap FOR UPDATE.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(70125, ${siteId})`);

    const [gap] = await tx
      .select()
      .from(siteGeoCitationGaps)
      .where(
        and(
          eq(siteGeoCitationGaps.id, gapId),
          eq(siteGeoCitationGaps.siteId, siteId),
          eq(siteGeoCitationGaps.orgId, tdb.orgId),
        ),
      )
      .for('update')
      .limit(1);

    if (!gap) {
      throw new Error('gap_not_found');
    }
    if (gap.linkedPlacementId) {
      const [existingPlacement] = await tx
        .select({
          id: siteAuthorityPlacements.id,
          placementKey: siteAuthorityPlacements.placementKey,
        })
        .from(siteAuthorityPlacements)
        .where(
          and(
            eq(siteAuthorityPlacements.id, gap.linkedPlacementId),
            eq(siteAuthorityPlacements.siteId, siteId),
            eq(siteAuthorityPlacements.orgId, tdb.orgId),
          ),
        )
        .limit(1);
      if (existingPlacement) {
        const [updatedExisting] = await tx
          .update(siteGeoCitationGaps)
          .set({ status: 'promoted' })
          .where(
            and(
              eq(siteGeoCitationGaps.id, gapId),
              eq(siteGeoCitationGaps.siteId, siteId),
              eq(siteGeoCitationGaps.orgId, tdb.orgId),
            ),
          )
          .returning({ id: siteGeoCitationGaps.id });
        if (!updatedExisting) throw new Error('gap_not_found');
        return {
          gapId,
          placementId: existingPlacement.id,
          placementKey: existingPlacement.placementKey,
        };
      }
    }

    const placementKey = `geo-gap-${gap.sourceDomain}-${gap.id}`.slice(0, 280);
    const kind: 'registry' | 'article' | 'directory' =
      gap.urlClass === 'developer_registry'
        ? 'registry'
        : gap.urlClass === 'directory'
          ? 'directory'
          : 'article';

    const [created] = await tx
      .insert(siteAuthorityPlacements)
      .values({
        orgId: tdb.orgId,
        siteId,
        placementKey,
        kind,
        sourceDomain: gap.sourceDomain,
        title: `GEO Gap: ${gap.sourceDomain} (${gap.actionHint})`,
        listingUrl: gap.citedUrl,
        targetUrls: [],
        status: 'planned',
        linkRel: 'unknown',
        notes: `Promoted from geo_citation_gap #${gap.id}; citations_30d=${gap.citations30d}; engines=${gap.enginesCount}; prompt_ids=${JSON.stringify(gap.promptIdsJson ?? [])}`,
      })
      .onConflictDoUpdate({
        target: [siteAuthorityPlacements.siteId, siteAuthorityPlacements.placementKey],
        setWhere: eq(siteAuthorityPlacements.orgId, tdb.orgId),
        set: {
          listingUrl: gap.citedUrl,
          updatedAt: new Date(),
        },
      })
      .returning({
        id: siteAuthorityPlacements.id,
        placementKey: siteAuthorityPlacements.placementKey,
      });
    if (!created) {
      throw new Error('placement_org_conflict');
    }

    const [updatedGap] = await tx
      .update(siteGeoCitationGaps)
      .set({
        linkedPlacementId: created.id,
        status: 'promoted',
      })
      .where(
        and(
          eq(siteGeoCitationGaps.id, gapId),
          eq(siteGeoCitationGaps.siteId, siteId),
          eq(siteGeoCitationGaps.orgId, tdb.orgId),
        ),
      )
      .returning({ id: siteGeoCitationGaps.id });
    if (!updatedGap) {
      throw new Error('gap_not_found');
    }

    return {
      gapId,
      placementId: created.id,
      placementKey: created.placementKey,
    };
  });
}

const GEO_RETRY_BACKOFF_ERROR_MS = 6 * 3600_000;
const GEO_RETRY_BACKOFF_SKIPPED_MS = 24 * 3600_000;
const PROBE_CONCURRENCY = 4;

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!hasError && nextIdx < items.length) {
        const idx = nextIdx;
        nextIdx += 1;
        try {
          await worker(items[idx]!);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          break;
        }
      }
    }),
  );
  if (hasError) throw firstError;
}

function promptCadenceIntervalMs(cadence: string): number {
  return cadence === '3x_week' ? 56 * 3600_000 : 168 * 3600_000;
}

function isEngineDueByLatestRun(
  latest: { status: string; createdAt: Date } | undefined,
  cadence: string,
  nowMs: number,
): boolean {
  if (!latest) return true;
  const ageMs = nowMs - latest.createdAt.getTime();
  if (latest.status === 'ok') return ageMs >= promptCadenceIntervalMs(cadence);
  if (latest.status === 'skipped') return ageMs >= GEO_RETRY_BACKOFF_SKIPPED_MS;
  return ageMs >= GEO_RETRY_BACKOFF_ERROR_MS;
}

export async function runPromptProbesForSite(input: {
  orgId: string;
  siteId: number;
  siteDomain: string;
  siteName?: string | null;
  actorType: 'human' | 'api_token' | 'system';
  promptIds?: number[];
  enginesOverride?: GeoProbeEngine[];
  bypassCache?: boolean;
  /** When true (scheduled sweep), enforce per-engine cadence and failure backoff to avoid re-billing already-succeeded engines. */
  respectCadence?: boolean;
}): Promise<{
  runsCreated: number;
  usageReceipts: ToolUsageReceiptDto[];
  gapsUpdated: number;
  errors: Array<{ promptId: number; engine: string; error: string }>;
}> {
  const prompts = await systemDb
    .select()
    .from(siteGeoPrompts)
    .where(
      and(
        eq(siteGeoPrompts.orgId, input.orgId),
        eq(siteGeoPrompts.siteId, input.siteId),
        eq(siteGeoPrompts.isActive, true),
        ...(input.promptIds && input.promptIds.length > 0
          ? [inArray(siteGeoPrompts.id, input.promptIds.slice(0, 25))]
          : []),
      ),
    )
    .limit(25);

  const now = new Date();
  const nowMs = now.getTime();
  const runDate = utcDayKey(now);
  let runsCreated = 0;
  const usageReceipts: ToolUsageReceiptDto[] = [];
  const errors: Array<{ promptId: number; engine: string; error: string }> = [];

  const insertRunWithSiteLock = async (
    promptId: number,
    values: Omit<
      typeof siteGeoPromptRuns.$inferInsert,
      'orgId' | 'siteId' | 'promptId' | 'runDate'
    >,
  ): Promise<boolean> => {
    return systemDb.transaction(async (tx) => {
      const siteCheck = await tx.execute(
        sql`SELECT id FROM sites WHERE id = ${input.siteId} AND org_id = ${input.orgId} FOR SHARE`,
      );
      if ((siteCheck as unknown as Array<{ id: number }>).length === 0) return false;
      const [ownedPrompt] = await tx
        .select({ id: siteGeoPrompts.id })
        .from(siteGeoPrompts)
        .where(
          and(
            eq(siteGeoPrompts.id, promptId),
            eq(siteGeoPrompts.siteId, input.siteId),
            eq(siteGeoPrompts.orgId, input.orgId),
          ),
        )
        .limit(1);
      if (!ownedPrompt) return false;
      await tx.insert(siteGeoPromptRuns).values({
        orgId: input.orgId,
        siteId: input.siteId,
        promptId,
        runDate,
        ...values,
      });
      return true;
    });
  };

  type PromptProbeTask = {
    prompt: (typeof prompts)[number];
    engine: GeoProbeEngine;
    stats: { attempted: number; failed: number };
  };
  const promptStats: Array<{ promptId: number; stats: { attempted: number; failed: number } }> = [];
  const tasks: PromptProbeTask[] = [];

  for (const prompt of prompts) {
    const engines = Array.from(
      new Set(
        (input.enginesOverride && input.enginesOverride.length > 0
          ? input.enginesOverride
          : (prompt.enginesJson ?? ['chatgpt_search', 'perplexity_sonar', 'deepseek_search'])
        ).filter(
          (e): e is GeoProbeEngine =>
            e === 'chatgpt_search' || e === 'perplexity_sonar' || e === 'deepseek_search',
        ),
      ),
    );

    const latestByEngine = new Map<string, { status: string; createdAt: Date }>();
    if (input.respectCadence && engines.length > 0) {
      const recentRuns = await systemDb
        .select({
          engine: siteGeoPromptRuns.engine,
          status: siteGeoPromptRuns.status,
          createdAt: siteGeoPromptRuns.createdAt,
        })
        .from(siteGeoPromptRuns)
        .where(
          and(
            eq(siteGeoPromptRuns.orgId, input.orgId),
            eq(siteGeoPromptRuns.siteId, input.siteId),
            eq(siteGeoPromptRuns.promptId, prompt.id),
            inArray(siteGeoPromptRuns.engine, engines),
            // Exclude manually imported historical rows (status='ok' with toolUsageUid=NULL)
            // so backfills never distort live probe cadence or retry backoff.
            or(ne(siteGeoPromptRuns.status, 'ok'), isNotNull(siteGeoPromptRuns.toolUsageUid)),
            gte(siteGeoPromptRuns.createdAt, new Date(nowMs - 8 * 86_400_000)),
          ),
        )
        .orderBy(desc(siteGeoPromptRuns.createdAt));
      for (const r of recentRuns) {
        if (!latestByEngine.has(r.engine)) {
          latestByEngine.set(r.engine, { status: r.status, createdAt: r.createdAt });
        }
      }
    }

    const stats = { attempted: 0, failed: 0 };
    promptStats.push({ promptId: prompt.id, stats });
    for (const engine of engines) {
      if (
        input.respectCadence &&
        !isEngineDueByLatestRun(latestByEngine.get(engine), prompt.cadence, nowMs)
      ) {
        continue;
      }
      tasks.push({ prompt, engine, stats });
    }
  }

  await runWithConcurrency(tasks, PROBE_CONCURRENCY, async ({ prompt, engine, stats }) => {
    const skipReason = getGeoProbeSkipReason(engine, prompt.country, prompt.language);
    if (skipReason) {
      if (input.respectCadence) {
        await insertRunWithSiteLock(prompt.id, {
          engine,
          status: 'skipped',
          brandMentioned: false,
          brandPosition: null,
          ownDomainCited: false,
          competitorsMentionedJson: [],
          citedUrlsJson: [],
          fanoutQueriesJson: [],
          responseExcerpt: skipReason.slice(0, 120),
          rawCostMicros: 0,
          toolUsageUid: null,
        });
      } else {
        stats.failed += 1;
        errors.push({ promptId: prompt.id, engine, error: skipReason });
      }
      return;
    }

    stats.attempted += 1;
    const cacheKey = buildGeoProbeCacheKey({
      engine,
      country: prompt.country,
      language: prompt.language,
      promptText: prompt.promptText,
      day: runDate,
    });
    try {
      const out = await executeManagedTool<RawProviderObservation>({
        orgId: input.orgId,
        siteId: input.siteId,
        actorType: input.actorType,
        toolName: 'geo.prompt_probe',
        provider: engine,
        cacheKey,
        cacheTtlSeconds: 12 * 3600,
        estimatedRawCostUsd: ENGINE_ESTIMATED_RAW_COST_USD[engine],
        bypassCache: input.bypassCache,
        requestMeta: { prompt_id: prompt.id, engine, via: 'geo/prompts/run' },
        run: async () => {
          const obs = await runGroundedGeoProbe({
            engine,
            prompt: prompt.promptText,
            country: prompt.country,
            language: prompt.language,
          });
          return {
            data: obs,
            actualRawCostUsd:
              typeof obs.rawCostMicros === 'number' ? obs.rawCostMicros / 1_000_000 : undefined,
          };
        },
      });
      usageReceipts.push(out.usage);
      // Deduplicate per (org, site, prompt, engine, runDate) on cache_hit so
      // repeated calls on the same site never inflate Wilson CI sample counts,
      // while sibling sites sharing org cache still get their own first run.
      if (out.usage.cache_hit) {
        const [alreadyRecorded] = await systemDb
          .select({ id: siteGeoPromptRuns.id })
          .from(siteGeoPromptRuns)
          .where(
            and(
              eq(siteGeoPromptRuns.orgId, input.orgId),
              eq(siteGeoPromptRuns.siteId, input.siteId),
              eq(siteGeoPromptRuns.promptId, prompt.id),
              eq(siteGeoPromptRuns.engine, engine),
              eq(siteGeoPromptRuns.runDate, runDate),
              eq(siteGeoPromptRuns.status, 'ok'),
            ),
          )
          .limit(1);
        if (alreadyRecorded) return;
      }
      const extracted = extractGeoObservation({
        siteDomain: input.siteDomain,
        siteName: input.siteName,
        brandAliases: prompt.brandAliasesJson ?? [],
        competitorDomains: prompt.competitorDomainsJson ?? [],
        observation: out.data,
      });

      const inserted = await insertRunWithSiteLock(prompt.id, {
        engine,
        status: 'ok',
        brandMentioned: extracted.brandMentioned,
        brandPosition: extracted.brandPosition,
        ownDomainCited: extracted.ownDomainCited,
        competitorsMentionedJson: extracted.competitorsMentioned,
        citedUrlsJson: extracted.citedUrls,
        fanoutQueriesJson: extracted.fanoutQueries,
        responseExcerpt: extracted.responseExcerpt,
        rawCostMicros: out.usage.cache_hit ? 0 : extracted.rawCostMicros,
        toolUsageUid: out.usage.usage_uid,
      });
      if (inserted) {
        runsCreated += 1;
      }
    } catch (err) {
      stats.failed += 1;
      const errMsg = err instanceof Error ? err.message.slice(0, 80) : 'probe_failed';
      errors.push({
        promptId: prompt.id,
        engine,
        error: errMsg,
      });
      const isTimeout = /timeout|abort/i.test(errMsg);
      if (input.respectCadence) {
        await insertRunWithSiteLock(prompt.id, {
          engine,
          status: isTimeout ? 'timeout' : 'error',
          brandMentioned: false,
          brandPosition: null,
          ownDomainCited: false,
          competitorsMentionedJson: [],
          citedUrlsJson: [],
          fanoutQueriesJson: [],
          responseExcerpt: errMsg,
          rawCostMicros: 0,
          toolUsageUid: null,
        });
      }
    }
  });

  for (const { promptId, stats } of promptStats) {
    if (stats.failed === 0 && stats.attempted > 0) {
      await systemDb
        .update(siteGeoPrompts)
        .set({ lastRunAt: now, updatedAt: now })
        .where(
          and(
            eq(siteGeoPrompts.id, promptId),
            eq(siteGeoPrompts.siteId, input.siteId),
            eq(siteGeoPrompts.orgId, input.orgId),
          ),
        );
    }
  }

  const gapRes = await refreshCitationGapsForSite(input.orgId, input.siteId, input.siteDomain, {
    now,
  });

  return { runsCreated, usageReceipts, gapsUpdated: gapRes.upserted, errors };
}

export async function getRollingVisibilitySummary(orgId: string, siteId: number, windowDays = 28) {
  const today = utcDayKey(new Date());
  const currentStart = addDaysUtc(today, -(windowDays - 1));
  const prevEnd = addDaysUtc(currentStart, -1);
  const prevStart = addDaysUtc(prevEnd, -(windowDays - 1));

  const [currRuns, prevRuns] = await Promise.all([
    systemDb
      .select({
        promptId: siteGeoPromptRuns.promptId,
        engine: siteGeoPromptRuns.engine,
        brandMentioned: siteGeoPromptRuns.brandMentioned,
        ownDomainCited: siteGeoPromptRuns.ownDomainCited,
      })
      .from(siteGeoPromptRuns)
      .where(
        and(
          eq(siteGeoPromptRuns.orgId, orgId),
          eq(siteGeoPromptRuns.siteId, siteId),
          eq(siteGeoPromptRuns.status, 'ok'),
          gte(siteGeoPromptRuns.runDate, currentStart),
          lte(siteGeoPromptRuns.runDate, today),
        ),
      ),
    systemDb
      .select({
        engine: siteGeoPromptRuns.engine,
        brandMentioned: siteGeoPromptRuns.brandMentioned,
      })
      .from(siteGeoPromptRuns)
      .where(
        and(
          eq(siteGeoPromptRuns.orgId, orgId),
          eq(siteGeoPromptRuns.siteId, siteId),
          eq(siteGeoPromptRuns.status, 'ok'),
          gte(siteGeoPromptRuns.runDate, prevStart),
          lte(siteGeoPromptRuns.runDate, prevEnd),
        ),
      ),
  ]);

  const overallMentionCi = wilsonInterval95(
    currRuns.filter((r) => r.brandMentioned).length,
    currRuns.length,
  );
  const overallCitationCi = wilsonInterval95(
    currRuns.filter((r) => r.ownDomainCited).length,
    currRuns.length,
  );
  const prevOverallCi = wilsonInterval95(
    prevRuns.filter((r) => r.brandMentioned).length,
    prevRuns.length,
  );

  const byEngine: Record<
    string,
    { mention: ReturnType<typeof wilsonInterval95>; citation: ReturnType<typeof wilsonInterval95> }
  > = {};
  const engines = new Set(currRuns.map((r) => r.engine));
  for (const eng of engines) {
    const sub = currRuns.filter((r) => r.engine === eng);
    byEngine[eng] = {
      mention: wilsonInterval95(sub.filter((r) => r.brandMentioned).length, sub.length),
      citation: wilsonInterval95(sub.filter((r) => r.ownDomainCited).length, sub.length),
    };
  }

  return {
    windowDays,
    runsCount: currRuns.length,
    mention: overallMentionCi,
    citation: overallCitationCi,
    previousMention: prevOverallCi,
    significantDrop: hasNonOverlappingDrop(overallMentionCi, prevOverallCi),
    byEngine,
  };
}

export async function runScheduledGeoPromptSweep(): Promise<{
  sitesChecked: number;
  runsCreated: number;
  errors: number;
}> {
  const now = Date.now();
  const activeSites = await systemDb
    .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain, name: sites.name })
    .from(sites)
    .where(isNull(sites.archivedAt));

  let sitesChecked = 0;
  let runsCreated = 0;
  let errors = 0;

  for (const site of activeSites) {
    if (!site.domain) continue;
    const prompts = await systemDb
      .select()
      .from(siteGeoPrompts)
      .where(
        and(
          eq(siteGeoPrompts.orgId, site.orgId),
          eq(siteGeoPrompts.siteId, site.id),
          eq(siteGeoPrompts.isActive, true),
        ),
      );
    const schedulablePrompts = prompts.filter((p) => p.cadence !== 'manual');
    if (schedulablePrompts.length === 0) continue;

    const recentRuns = await systemDb
      .select({
        promptId: siteGeoPromptRuns.promptId,
        engine: siteGeoPromptRuns.engine,
        status: siteGeoPromptRuns.status,
        createdAt: siteGeoPromptRuns.createdAt,
      })
      .from(siteGeoPromptRuns)
      .where(
        and(
          eq(siteGeoPromptRuns.orgId, site.orgId),
          eq(siteGeoPromptRuns.siteId, site.id),
          inArray(
            siteGeoPromptRuns.promptId,
            schedulablePrompts.map((p) => p.id),
          ),
          // Exclude manually imported historical rows (status='ok' with toolUsageUid=NULL)
          // so backfills never distort live probe cadence or retry backoff.
          or(ne(siteGeoPromptRuns.status, 'ok'), isNotNull(siteGeoPromptRuns.toolUsageUid)),
          gte(siteGeoPromptRuns.createdAt, new Date(now - 8 * 86_400_000)),
        ),
      )
      .orderBy(desc(siteGeoPromptRuns.createdAt));

    const latestByPromptEngine = new Map<string, { status: string; createdAt: Date }>();
    for (const r of recentRuns) {
      const key = `${r.promptId}:${r.engine}`;
      if (!latestByPromptEngine.has(key)) {
        latestByPromptEngine.set(key, { status: r.status, createdAt: r.createdAt });
      }
    }

    const dueIds = schedulablePrompts
      .filter((p) => {
        const engines = (
          p.enginesJson ?? ['chatgpt_search', 'perplexity_sonar', 'deepseek_search']
        ).filter(
          (e): e is GeoProbeEngine =>
            e === 'chatgpt_search' || e === 'perplexity_sonar' || e === 'deepseek_search',
        );
        return engines.some((engine) =>
          isEngineDueByLatestRun(latestByPromptEngine.get(`${p.id}:${engine}`), p.cadence, now),
        );
      })
      .map((p) => p.id)
      .slice(0, 10);

    if (dueIds.length === 0) continue;
    sitesChecked += 1;
    try {
      const out = await runPromptProbesForSite({
        orgId: site.orgId,
        siteId: site.id,
        siteDomain: site.domain,
        siteName: site.name,
        actorType: 'system',
        promptIds: dueIds,
        respectCadence: true,
      });
      runsCreated += out.runsCreated;
      errors += out.errors.length;
    } catch {
      errors += 1;
    }
  }
  return { sitesChecked, runsCreated, errors };
}

export async function updateCitationGapStatus(
  tdb: TenantDB,
  siteId: number,
  gapId: number,
  status: GeoCitationGapStatus,
) {
  const [updated] = await systemDb
    .update(siteGeoCitationGaps)
    .set({ status })
    .where(
      and(
        eq(siteGeoCitationGaps.id, gapId),
        eq(siteGeoCitationGaps.siteId, siteId),
        eq(siteGeoCitationGaps.orgId, tdb.orgId),
      ),
    )
    .returning();
  return updated ?? null;
}

export async function getLatestReadinessCheck(orgId: string, siteId: number) {
  const { siteGeoReadinessChecks } = await import('@/db/schema');
  const [latest] = await systemDb
    .select()
    .from(siteGeoReadinessChecks)
    .where(and(eq(siteGeoReadinessChecks.orgId, orgId), eq(siteGeoReadinessChecks.siteId, siteId)))
    .orderBy(desc(siteGeoReadinessChecks.checkedDate))
    .limit(1);
  return latest ?? null;
}
