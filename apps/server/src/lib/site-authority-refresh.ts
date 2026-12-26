import { and, eq, inArray } from 'drizzle-orm';

import { opsIssues, sites } from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import {
  AUTHORITY_LINKED_PAGE_MAX_PAGES,
  AUTHORITY_LINKED_PAGE_SIZE,
  authorityCallBoundUsd,
  authorityReservedUsd,
  isAuthoritySnapshotReusable,
} from '@/lib/dataforseo/authority-spend';
import {
  inspectAuthorityBroken,
  inspectAuthorityChanges,
  inspectAuthorityDomainRating,
  inspectAuthorityLinkedPages,
  inspectAuthorityReferringDomains,
  inspectAuthoritySummary,
  inspectAuthorityTopTargets,
  readDataForSeoConfig,
  verifyBrokenTargetsLive,
  type BrokenTargetProbeDiagnostic,
  type BrokenTargetRow,
} from '@/lib/dataforseo/client';
import type { LookupFn } from '@/lib/events/url-guard';
import {
  readLatestAuthoritySnapshotInRun,
  updateAuthoritySnapshotBrokenVerificationInRun,
  upsertAuthoritySnapshotInRun,
} from '@/lib/db/site-authority';
import { parseBrokenTargetDiagnostics } from '@/lib/tool-gateway/authority-snapshot-dto';
import { systemDb as db } from '@/lib/db/tenant';
import { isSelfHosted } from '@/lib/features/contracts';
import {
  OPS_ISSUE_ACTIVE_STATUSES,
  resolveDetectedOpsIssue,
  upsertDetectedOpsIssue,
} from '@/lib/ops-issues';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import { proxyManagedToolToCloud, shouldProxyToolToCloud } from '@/lib/tool-gateway/service';

export class EmployeeRuntimeStoreError extends Error {
  constructor(
    public readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = 'EmployeeRuntimeStoreError';
  }
}

function authorityWeekStart(now: Date): Date {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
}

function authorityFacingSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  const { gateway: _gateway, providerReceipts: _receipts, ...visible } = snapshot;
  return visible;
}

function snapshotHasDomainRating(
  summary: unknown,
  config: { gateway?: string; monidApiKey?: string | null },
): boolean {
  if (config.gateway !== 'monid' || !config.monidApiKey) return true;
  return Boolean(
    summary &&
    typeof summary === 'object' &&
    !Array.isArray(summary) &&
    'domainRating' in (summary as Record<string, unknown>),
  );
}

function groupBrokenTargetsByUrl<T extends { url: string }>(rows: readonly T[]) {
  const brokenByTarget = new Map<string, T[]>();
  for (const link of rows) {
    const sources = brokenByTarget.get(link.url) ?? [];
    sources.push(link);
    brokenByTarget.set(link.url, sources);
  }
  return [...brokenByTarget].map(([url, sources]) => ({ url, sources }));
}

export function parseBrokenTargetRows(raw: unknown): BrokenTargetRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): BrokenTargetRow[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.url !== 'string' || typeof record.sourceUrl !== 'string') return [];
    return [
      {
        ...record,
        url: record.url,
        sourceUrl: record.sourceUrl,
        sourceDomain: typeof record.sourceDomain === 'string' ? record.sourceDomain : null,
        statusCode: typeof record.statusCode === 'number' ? record.statusCode : null,
        rank: typeof record.rank === 'number' ? record.rank : null,
      },
    ];
  });
}

const MACHINE_SUBDOMAIN_RE = /^(?:api|mcp|ws|rpc|cdn|static|assets|media)\./i;
const API_PATH_SEGMENT_RE = /(?:^|\/)(?:api|v\d+)(?:\/|$)/i;
const TEMPLATE_PLACEHOLDER_RE =
  /\{\{|\}\}|%7b%7b|%7d%7d|\/\{[^/}]+\}(?:\/|$)|\/%7b[^/%]+%7d(?:\/|$)|\/<[^/>]+>(?:\/|$)|\/%3c[^/%]+%3e(?:\/|$)/i;

/**
 * Returns true when a broken-backlink row points to a machine/API endpoint,
 * auth-gated/POST-only route, or documentation template placeholder rather
 * than a crawlable marketing/content web page.
 */
export function isNonPageBrokenBacklinkTarget(row: {
  url: string;
  statusCode?: number | null;
}): boolean {
  if (row.statusCode === 401 || row.statusCode === 405) {
    return true;
  }
  const raw = row.url?.trim() ?? '';
  if (!raw) return false;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (TEMPLATE_PLACEHOLDER_RE.test(raw) || TEMPLATE_PLACEHOLDER_RE.test(decoded)) {
    return true;
  }
  try {
    const parsed = new URL(raw);
    if (MACHINE_SUBDOMAIN_RE.test(parsed.hostname)) return true;
    if (API_PATH_SEGMENT_RE.test(parsed.pathname)) return true;
  } catch {
    // Fall back to raw path/placeholder check already done above
  }
  return false;
}

export async function syncAuthorityBrokenBacklinkIssuesForSite(input: {
  orgId: string;
  siteId: number;
  siteDomain: string;
  activeRows: readonly BrokenTargetRow[];
  resolvedRows?: readonly BrokenTargetRow[];
  activeIssueFingerprints?: readonly string[];
  snapshotComplete?: boolean;
  db?: DBOrTx;
  now?: Date;
  upsertIssueFn?: typeof upsertDetectedOpsIssue;
  resolveIssueFn?: typeof resolveDetectedOpsIssue;
}): Promise<{ upserted: number; resolved: number }> {
  const conn = input.db ?? db;
  const now = input.now ?? new Date();
  const upsertIssue = input.upsertIssueFn ?? upsertDetectedOpsIssue;
  const resolveIssue = input.resolveIssueFn ?? resolveDetectedOpsIssue;

  let upserted = 0;
  let resolved = 0;

  const pageActiveRows = input.activeRows.filter((row) => !isNonPageBrokenBacklinkTarget(row));
  const allGroups = groupBrokenTargetsByUrl(pageActiveRows);
  const allActiveFingerprints = new Set<string>(
    allGroups.map((group) => `authority_broken_backlink:${group.url}`),
  );
  const groups = allGroups.slice(0, 25);

  for (const group of groups) {
    const fp = `authority_broken_backlink:${group.url}`;
    const sourceUrls = Array.from(new Set(group.sources.map((s) => s.sourceUrl))).slice(0, 10);
    const sourceDomains = Array.from(
      new Set(
        group.sources
          .map((s) => s.sourceDomain)
          .filter((d): d is string => typeof d === 'string' && d.trim().length > 0),
      ),
    ).slice(0, 10);
    const statusCode = group.sources.find((s) => s.statusCode != null)?.statusCode ?? null;
    const statusLabel = statusCode != null ? `HTTP ${statusCode}` : 'broken link';
    const shortUrl = group.url.length > 120 ? `${group.url.slice(0, 117)}...` : group.url;

    const res = await upsertIssue(
      {
        orgId: input.orgId,
        siteId: input.siteId,
        kind: 'authority_broken_backlink',
        severity: 'warning',
        fingerprint: fp,
        title: `Broken backlink target (${shortUrl})`,
        summary: `${group.sources.length} referring link(s) point to ${group.url} (${statusLabel}).`,
        evidenceJson: {
          metric: 'authority_broken_backlink',
          url: group.url,
          status_code: statusCode,
          referring_links_count: group.sources.length,
          source_urls: sourceUrls,
          source_domains: sourceDomains,
          detail: `Restore ${group.url} or configure a 301 redirect on ${input.siteDomain}.`,
        },
        verificationMode: 'instant_probe',
        now,
      },
      conn,
    );
    if (res.action === 'created' || res.action === 'updated') {
      upserted += 1;
    }
  }

  const resolvedUrls = new Set<string>();
  for (const row of input.resolvedRows ?? []) {
    const fp = `authority_broken_backlink:${row.url}`;
    if (!allActiveFingerprints.has(fp)) {
      resolvedUrls.add(row.url);
    }
  }
  for (const url of resolvedUrls) {
    const res = await resolveIssue(
      input.orgId,
      input.siteId,
      `authority_broken_backlink:${url}`,
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: `Broken backlink target passed live HTTP verification: ${url}.`,
      },
      conn,
      now,
    );
    if (res) resolved += 1;
  }

  if (input.snapshotComplete !== true) {
    return { upserted, resolved };
  }

  let existingFingerprints = input.activeIssueFingerprints;
  if (!existingFingerprints) {
    const activeRows = await conn
      .select({ fingerprint: opsIssues.fingerprint })
      .from(opsIssues)
      .where(
        and(
          eq(opsIssues.orgId, input.orgId),
          eq(opsIssues.siteId, input.siteId),
          eq(opsIssues.kind, 'authority_broken_backlink'),
          inArray(opsIssues.status, [...OPS_ISSUE_ACTIVE_STATUSES]),
        ),
      );
    existingFingerprints = activeRows.map((r) => r.fingerprint);
  }

  for (const fp of existingFingerprints) {
    if (allActiveFingerprints.has(fp)) continue;
    const res = await resolveIssue(
      input.orgId,
      input.siteId,
      fp,
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: 'Broken backlink target cleared from latest authority snapshot.',
      },
      conn,
      now,
    );
    if (res) resolved += 1;
  }

  return { upserted, resolved };
}

function mergeResolvedBrokenTargets(
  existing: readonly BrokenTargetRow[],
  newlyResolved: readonly BrokenTargetRow[],
): BrokenTargetRow[] {
  const merged = new Map<string, BrokenTargetRow>();
  for (const row of existing) {
    merged.set(`${row.url}\0${row.sourceUrl}`, row);
  }
  for (const row of newlyResolved) {
    merged.set(`${row.url}\0${row.sourceUrl}`, row);
  }
  return [...merged.values()];
}

export interface AuthoritySummaryBundle {
  costUsd: number;
  receipts: unknown[];
  summary: Awaited<ReturnType<typeof inspectAuthoritySummary>>;
  domainRating: Awaited<ReturnType<typeof inspectAuthorityDomainRating>>;
  changes: Awaited<ReturnType<typeof inspectAuthorityChanges>>;
  topTargets: Awaited<ReturnType<typeof inspectAuthorityTopTargets>>;
  broken: Awaited<ReturnType<typeof inspectAuthorityBroken>>;
  referringDomains: Awaited<ReturnType<typeof inspectAuthorityReferringDomains>>;
  linkedPages: string[];
  linkedPagesComplete: boolean;
}

export async function fetchAuthoritySummaryBundle(
  domain: string,
  config = readDataForSeoConfig(),
): Promise<AuthoritySummaryBundle> {
  const reservedUsd = authorityReservedUsd('summary', 25);
  let costUsd = 0;
  const receipts: unknown[] = [];
  let callOverBound = false;
  const fits = (rows: number) =>
    !callOverBound && costUsd + authorityCallBoundUsd(rows) <= reservedUsd + 1e-9;
  const call = async <T extends { costUsd: number; gateway?: unknown }>(
    rows: number,
    fetch: () => Promise<T>,
  ): Promise<T> => {
    if (!fits(rows)) throw new EmployeeRuntimeStoreError('dataforseo_run_cost_limit');
    const result = await fetch();
    costUsd += result.costUsd;
    if (result.costUsd > authorityCallBoundUsd(rows)) callOverBound = true;
    if (result.gateway) receipts.push(result.gateway);
    return result;
  };

  const input = { domain, config };
  const summary = await call(1, () => inspectAuthoritySummary(input));
  const domainRating = await call(1, () =>
    inspectAuthorityDomainRating(input).catch(() => ({
      provider: 'ahrefs' as const,
      endpoint: '/site-explorer/domain-rating' as const,
      costUsd: 0,
      domainRating: null,
      ahrefsRank: null,
    })),
  );
  const changes = await call(1, () => inspectAuthorityChanges(input));
  const topTargets = await call(25, () => inspectAuthorityTopTargets({ ...input, limit: 25 }));
  const broken = await call(100, () => inspectAuthorityBroken({ ...input, limit: 100 }));
  const referringDomains = await call(25, () =>
    inspectAuthorityReferringDomains({ ...input, limit: 25 }),
  );
  const linkedPages: string[] = [];
  let complete = false;
  for (
    let offset = 0;
    offset < AUTHORITY_LINKED_PAGE_SIZE * AUTHORITY_LINKED_PAGE_MAX_PAGES;
    offset += AUTHORITY_LINKED_PAGE_SIZE
  ) {
    if (!fits(AUTHORITY_LINKED_PAGE_SIZE)) break;
    const page = await call(AUTHORITY_LINKED_PAGE_SIZE, () =>
      inspectAuthorityLinkedPages({ ...input, offset, limit: AUTHORITY_LINKED_PAGE_SIZE }),
    );
    linkedPages.push(...page.rows.map((item) => item.url));
    if (page.complete) {
      complete = true;
      break;
    }
  }

  return {
    costUsd,
    receipts,
    summary,
    domainRating,
    changes,
    topTargets,
    broken,
    referringDomains,
    linkedPages,
    linkedPagesComplete: complete && broken.complete,
  };
}

/** Check whether this ISO week's authority snapshot is reusable without calling paid providers. */
export async function hasReusableSiteAuthoritySnapshot(
  orgId: string,
  siteId: number,
  now = new Date(),
): Promise<boolean> {
  const config = readDataForSeoConfig();
  const cached = await db.transaction(async (tx) =>
    readLatestAuthoritySnapshotInRun(tx, orgId, siteId),
  );
  return Boolean(
    cached &&
    isAuthoritySnapshotReusable(cached.fetchedAt, now) &&
    snapshotHasDomainRating(cached.summary, config),
  );
}

/** Refresh (or reuse this ISO week's cached) backlink authority snapshot for a site. */
export async function refreshSiteAuthoritySnapshot(
  orgId: string,
  siteId: number,
  now = new Date(),
  opts: { skipCapabilityCheck?: boolean; bypassCache?: boolean; cacheOnly?: boolean } = {},
): Promise<Record<string, unknown>> {
  const config = readDataForSeoConfig();
  if (
    !opts.skipCapabilityCheck &&
    !isSelfHosted() &&
    !(await assertWorkspaceCapability(orgId, 'dataforseo_research')).allowed
  ) {
    throw new EmployeeRuntimeStoreError('runtime_autonomous_spend_blocked');
  }

  const prepared = await db.transaction(async (tx) => {
    const [site] = await tx
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
      .for('update')
      .limit(1);
    if (!site) throw new EmployeeRuntimeStoreError('runtime_site_not_found');

    const cached = opts.bypassCache
      ? null
      : await readLatestAuthoritySnapshotInRun(tx, orgId, siteId);
    if (
      cached &&
      isAuthoritySnapshotReusable(cached.fetchedAt, now) &&
      snapshotHasDomainRating(cached.summary, config)
    ) {
      const cachedSummary =
        cached.summary && typeof cached.summary === 'object' && !Array.isArray(cached.summary)
          ? (cached.summary as Record<string, unknown>)
          : {};
      const cachedBrokenTargets = parseBrokenTargetRows(cachedSummary.brokenTargets);
      if (cachedBrokenTargets.length > 0 || (cached.brokenBacklinks ?? 0) > 0) {
        return {
          cached: true as const,
          needsLiveVerification: true as const,
          snapshotId: cached.id,
          snapshotFetchedAt: cached.fetchedAt,
          siteDomain: site.domain,
          snapshot: cachedSummary,
          brokenTargets: cachedBrokenTargets,
        };
      }
      return {
        cached: true as const,
        needsLiveVerification: false as const,
        siteDomain: site.domain,
        snapshot: cachedSummary,
      };
    }

    return {
      cached: false as const,
      siteDomain: site.domain,
    };
  });

  if (prepared.cached) {
    let snapshot = prepared.snapshot;
    let resolvedBrokenRows: BrokenTargetRow[] = [];
    if (prepared.needsLiveVerification) {
      const verifiedBroken = await verifyBrokenTargetsLive(
        prepared.brokenTargets,
        prepared.siteDomain,
      );
      resolvedBrokenRows = verifiedBroken.resolvedRows;
      snapshot = await db.transaction(async (tx) => {
        const [site] = await tx
          .select({ id: sites.id })
          .from(sites)
          .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
          .for('update')
          .limit(1);
        if (!site) throw new EmployeeRuntimeStoreError('runtime_site_not_found');

        const latest = await readLatestAuthoritySnapshotInRun(tx, orgId, siteId);
        if (!latest) return prepared.snapshot;
        const latestSummary =
          latest.summary && typeof latest.summary === 'object' && !Array.isArray(latest.summary)
            ? (latest.summary as Record<string, unknown>)
            : {};
        if (
          latest.id !== prepared.snapshotId ||
          new Date(latest.fetchedAt).getTime() !== new Date(prepared.snapshotFetchedAt).getTime()
        ) {
          return latestSummary;
        }
        const existingResolved = parseBrokenTargetRows(latestSummary.resolvedBrokenTargets);
        const resolvedBrokenTargets = mergeResolvedBrokenTargets(
          existingResolved,
          verifiedBroken.resolvedRows,
        );
        const existingDiagnostics = parseBrokenTargetDiagnostics(
          latestSummary.brokenTargetDiagnostics,
        );
        const brokenTargetDiagnostics: Record<string, BrokenTargetProbeDiagnostic> = {
          ...existingDiagnostics,
          ...verifiedBroken.diagnosticsByUrl,
        };
        const brokenTargetGroups = groupBrokenTargetsByUrl(verifiedBroken.activeRows);
        const previousBrokenCount = latest.brokenBacklinks ?? prepared.brokenTargets.length;
        const brokenBacklinks = Math.max(
          verifiedBroken.activeRows.length,
          Math.max(0, previousBrokenCount - verifiedBroken.resolvedRows.length),
        );
        const updatedSummary: Record<string, unknown> = {
          ...latestSummary,
          brokenBacklinks,
          brokenTargets: verifiedBroken.activeRows,
          brokenTargetGroups,
          resolvedBrokenTargets,
          brokenTargetDiagnostics,
          brokenTargetsVerifiedAt: now.toISOString(),
        };
        await updateAuthoritySnapshotBrokenVerificationInRun(tx, orgId, siteId, latest.id, {
          brokenBacklinks,
          summary: updatedSummary,
          fetchedAt: now,
        });
        return updatedSummary;
      });
    }
    await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId,
      siteId,
      siteDomain: prepared.siteDomain,
      activeRows: parseBrokenTargetRows(snapshot.brokenTargets),
      resolvedRows: resolvedBrokenRows,
      snapshotComplete: snapshot.brokenTargetsComplete === true,
      db,
      now,
    }).catch((err) => {
      console.error(
        `[site-authority-refresh] ops issue sync failed site=${siteId}: ${(err as Error).message}`,
      );
    });
    return {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      mode: 'summary',
      cached: true,
      costUsd: 0,
      snapshot: authorityFacingSnapshot(snapshot),
    };
  }

  if (opts.cacheOnly) {
    return {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      mode: 'summary',
      cached: false,
      cacheMiss: true,
      costUsd: 0,
    };
  }

  let bundle: AuthoritySummaryBundle;
  let effectiveCostUsd: number;
  if (shouldProxyToolToCloud()) {
    const proxied = await proxyManagedToolToCloud<AuthoritySummaryBundle>({
      toolName: 'authority.summary',
      domain: prepared.siteDomain,
      bypassCache: opts.bypassCache,
    });
    bundle = proxied.data;
    effectiveCostUsd = proxied.actualRawCostUsd ?? bundle.costUsd;
  } else {
    bundle = await fetchAuthoritySummaryBundle(prepared.siteDomain, config);
    effectiveCostUsd = bundle.costUsd;
  }

  const {
    receipts,
    summary,
    domainRating,
    changes,
    topTargets,
    broken,
    referringDomains,
    linkedPages,
    linkedPagesComplete,
  } = bundle;
  const costUsd = effectiveCostUsd;

  const verifiedBroken = await verifyBrokenTargetsLive(broken.rows, prepared.siteDomain);
  const brokenTargetGroups = groupBrokenTargetsByUrl(verifiedBroken.activeRows);
  const brokenBacklinks = broken.complete
    ? verifiedBroken.activeRows.length
    : Math.max(
        0,
        (summary.brokenBacklinks ?? verifiedBroken.activeRows.length) -
          verifiedBroken.resolvedRows.length,
      );

  const snapshot: Record<string, unknown> = {
    siteId,
    ...summary,
    ...changes,
    domainRating: domainRating.domainRating,
    ahrefsRank: domainRating.ahrefsRank,
    brokenBacklinks,
    topTargets: topTargets.rows,
    brokenTargets: verifiedBroken.activeRows,
    brokenTargetsComplete: broken.complete,
    brokenTargetGroups,
    resolvedBrokenTargets: verifiedBroken.resolvedRows,
    brokenTargetDiagnostics: verifiedBroken.diagnosticsByUrl,
    brokenTargetsVerifiedAt: now.toISOString(),
    topReferringDomains: referringDomains.rows,
    linkedPages: [
      ...new Set([
        ...linkedPages,
        ...topTargets.rows.map((row) => row.url),
        ...broken.rows.map((row) => row.url),
      ]),
    ],
    linkedPagesComplete,
    providerReceipts: receipts,
  };

  await db.transaction(async (tx) => {
    await upsertAuthoritySnapshotInRun(tx, orgId, siteId, {
      weekStart: authorityWeekStart(now),
      referringDomains: snapshot.referringDomains as number | null,
      referringMainDomains: snapshot.referringMainDomains as number | null,
      backlinks: snapshot.backlinks as number | null,
      dofollowReferringDomains: snapshot.dofollowReferringDomains as number | null,
      rank: snapshot.rank as number | null,
      spamScore: snapshot.spamScore as number | null,
      brokenBacklinks: snapshot.brokenBacklinks as number | null,
      newReferringDomains: snapshot.newReferringDomains as number | null,
      lostReferringDomains: snapshot.lostReferringDomains as number | null,
      topTargets: snapshot.topTargets,
      linkedPages: snapshot.linkedPages,
      linkedPagesComplete: snapshot.linkedPagesComplete as boolean,
      summary: snapshot,
      providerReceipts: receipts,
      fetchedAt: now,
    });
  });

  await syncAuthorityBrokenBacklinkIssuesForSite({
    orgId,
    siteId,
    siteDomain: prepared.siteDomain,
    activeRows: verifiedBroken.activeRows,
    resolvedRows: verifiedBroken.resolvedRows,
    snapshotComplete: broken.complete,
    db,
    now,
  }).catch((err) => {
    console.error(
      `[site-authority-refresh] ops issue sync failed site=${siteId}: ${(err as Error).message}`,
    );
  });

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    mode: 'summary',
    cached: false,
    costUsd,
    snapshot: authorityFacingSnapshot(snapshot),
  };
}

export type BrokenTargetsRecheckResult = {
  snapshotFound: boolean;
  checkedCount: number;
  resolvedCount: number;
  activeCount: number;
  verifiedAt: string;
  targetUrl: string | null;
  targetOutcome: 'resolved' | 'broken' | null;
  statusCode: number | null;
};

/**
 * Re-verifies currently tracked broken (or single previously resolved) targets against
 * live HTTP origins with zero paid DataForSEO/Ahrefs calls, persisting diagnostics.
 */
export async function recheckSiteAuthorityBrokenTargets(
  orgId: string,
  siteId: number,
  opts: {
    targetUrl?: string;
    now?: Date;
    fetchImpl?: typeof fetch;
    lookup?: LookupFn;
    hostDelayMs?: number;
  } = {},
): Promise<BrokenTargetsRecheckResult> {
  const now = opts.now ?? new Date();
  const verifiedAt = now.toISOString();
  const requestedUrl = opts.targetUrl?.trim() || null;

  const prepared = await db.transaction(async (tx) => {
    const [site] = await tx
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
      .limit(1);
    if (!site) throw new EmployeeRuntimeStoreError('runtime_site_not_found');

    const latest = await readLatestAuthoritySnapshotInRun(tx, orgId, siteId);
    if (!latest) {
      return { found: false as const, siteDomain: site.domain };
    }
    const summary =
      latest.summary && typeof latest.summary === 'object' && !Array.isArray(latest.summary)
        ? (latest.summary as Record<string, unknown>)
        : {};
    const activeRows = parseBrokenTargetRows(summary.brokenTargets);
    const resolvedRows = parseBrokenTargetRows(summary.resolvedBrokenTargets);
    return {
      found: true as const,
      siteDomain: site.domain,
      snapshotId: latest.id,
      activeRows,
      resolvedRows,
    };
  });

  if (!prepared.found) {
    return {
      snapshotFound: false,
      checkedCount: 0,
      resolvedCount: 0,
      activeCount: 0,
      verifiedAt,
      targetUrl: requestedUrl,
      targetOutcome: null,
      statusCode: null,
    };
  }

  let rowsToProbe: BrokenTargetRow[];
  if (requestedUrl) {
    rowsToProbe = [
      ...prepared.activeRows.filter((r) => r.url === requestedUrl),
      ...prepared.resolvedRows.filter((r) => r.url === requestedUrl),
    ];
    if (rowsToProbe.length === 0) {
      throw new EmployeeRuntimeStoreError(
        'broken_target_not_found',
        'Requested target URL is not present in the latest authority snapshot.',
      );
    }
  } else {
    rowsToProbe = prepared.activeRows;
    if (rowsToProbe.length === 0) {
      return {
        snapshotFound: true,
        checkedCount: 0,
        resolvedCount: 0,
        activeCount: 0,
        verifiedAt,
        targetUrl: null,
        targetOutcome: null,
        statusCode: null,
      };
    }
  }

  const verifiedBroken = await verifyBrokenTargetsLive(rowsToProbe, prepared.siteDomain, {
    fetchImpl: opts.fetchImpl,
    lookup: opts.lookup,
    hostDelayMs: opts.hostDelayMs,
    maxProbes: 100,
  });
  const probedUrlSet = new Set(Object.keys(verifiedBroken.diagnosticsByUrl));

  const persisted = await db.transaction(async (tx) => {
    const [lockedSite] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
      .for('update')
      .limit(1);
    if (!lockedSite) return null;

    const latest = await readLatestAuthoritySnapshotInRun(tx, orgId, siteId);
    if (!latest) return null;
    const latestSummary =
      latest.summary && typeof latest.summary === 'object' && !Array.isArray(latest.summary)
        ? (latest.summary as Record<string, unknown>)
        : {};
    const latestActive = parseBrokenTargetRows(latestSummary.brokenTargets);
    const latestResolved = parseBrokenTargetRows(latestSummary.resolvedBrokenTargets);
    const existingDiagnostics = parseBrokenTargetDiagnostics(latestSummary.brokenTargetDiagnostics);

    const probedActiveRows = verifiedBroken.activeRows.filter((r) => probedUrlSet.has(r.url));
    const probedResolvedRows = verifiedBroken.resolvedRows.filter((r) => probedUrlSet.has(r.url));

    let nextActive: BrokenTargetRow[];
    let nextResolved: BrokenTargetRow[];
    if (requestedUrl) {
      const remainingActive = latestActive.filter((r) => r.url !== requestedUrl);
      const remainingResolved = latestResolved.filter((r) => r.url !== requestedUrl);
      nextActive = probedUrlSet.has(requestedUrl)
        ? [...remainingActive, ...probedActiveRows]
        : latestActive;
      nextResolved = probedUrlSet.has(requestedUrl)
        ? mergeResolvedBrokenTargets(remainingResolved, probedResolvedRows)
        : latestResolved;
    } else {
      const untouchedActive = latestActive.filter((r) => !probedUrlSet.has(r.url));
      nextActive = [...untouchedActive, ...probedActiveRows];
      nextResolved = mergeResolvedBrokenTargets(latestResolved, probedResolvedRows);
    }

    const brokenTargetDiagnostics: Record<string, BrokenTargetProbeDiagnostic> = {
      ...existingDiagnostics,
      ...verifiedBroken.diagnosticsByUrl,
    };
    const brokenTargetGroups = groupBrokenTargetsByUrl(nextActive);
    const delta = nextActive.length - latestActive.length;
    const brokenBacklinks =
      latestSummary.brokenTargetsComplete === true
        ? nextActive.length
        : Math.max(nextActive.length, (latest.brokenBacklinks ?? latestActive.length) + delta);

    const updatedSummary: Record<string, unknown> = {
      ...latestSummary,
      brokenBacklinks,
      brokenTargets: nextActive,
      brokenTargetGroups,
      resolvedBrokenTargets: nextResolved,
      brokenTargetDiagnostics,
      brokenTargetsVerifiedAt: verifiedAt,
    };

    await updateAuthoritySnapshotBrokenVerificationInRun(tx, orgId, siteId, latest.id, {
      brokenBacklinks,
      summary: updatedSummary,
      fetchedAt: latest.fetchedAt,
    });

    return {
      nextActive,
      nextResolved,
      snapshotComplete: latestSummary.brokenTargetsComplete === true,
    };
  });

  if (persisted) {
    await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId,
      siteId,
      siteDomain: prepared.siteDomain,
      activeRows: persisted.nextActive,
      resolvedRows: persisted.nextResolved,
      snapshotComplete: persisted.snapshotComplete,
      db,
      now,
    }).catch((err) => {
      console.error(
        `[site-authority-refresh] ops issue sync failed site=${siteId}: ${(err as Error).message}`,
      );
    });
  }

  const singleDiag = requestedUrl ? verifiedBroken.diagnosticsByUrl[requestedUrl] : undefined;
  const targetOutcome = requestedUrl
    ? verifiedBroken.resolvedRows.length > 0 && verifiedBroken.activeRows.length === 0
      ? 'resolved'
      : 'broken'
    : null;

  const probedActiveCount = groupBrokenTargetsByUrl(
    verifiedBroken.activeRows.filter((r) => probedUrlSet.has(r.url)),
  ).length;
  const probedResolvedCount = groupBrokenTargetsByUrl(
    verifiedBroken.resolvedRows.filter((r) => probedUrlSet.has(r.url)),
  ).length;

  return {
    snapshotFound: true,
    checkedCount: probedUrlSet.size,
    resolvedCount: probedResolvedCount,
    activeCount: probedActiveCount,
    verifiedAt,
    targetUrl: requestedUrl,
    targetOutcome,
    statusCode: singleDiag?.statusCode ?? null,
  };
}
