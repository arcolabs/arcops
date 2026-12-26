import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  agentRuntimes,
  appSettings,
  emailProviderConnections,
  emailSiteChannels,
  gscSiteConnections,
  gscSiteLinks,
  gscWorkspaceConnections,
  opsIssues,
  siteAgentPolicies,
  siteContextNodes,
  sites,
  stripeWebhookEvents,
  telegramBots,
} from '@/db/schema';
import type {
  OpsIssueClaimedByType,
  OpsIssueKind,
  OpsIssueSeverity,
  OpsIssueStatus,
  OpsIssueVerificationMode,
} from '@/db/schema/ops-issues';
import type { DBOrTx } from '@/db/types';
import { systemDb } from '@/lib/db/tenant';
import { emitSiteEvent } from '@/lib/events/emit';
import type { FetchLike } from '@/lib/gsc-anomalies';
import { parseSiteGa4Binding } from '@/lib/gsc';
import type { LookupFn } from '@/lib/events/url-guard';
import { isFactStale } from '@/lib/facts';
import { isAutoDraftEnabledByPolicy } from '@/lib/agent-jobs';
import { buildOpsIssuePlaybook, type OpsIssuePlaybook } from '@/lib/ops-playbooks';

export {
  OPS_ISSUE_CLAIMED_BY_TYPES,
  OPS_ISSUE_KINDS,
  OPS_ISSUE_SEVERITIES,
  OPS_ISSUE_STATUSES,
  OPS_ISSUE_VERIFICATION_MODES,
  type OpsIssueClaimedByType,
  type OpsIssueKind,
  type OpsIssueSeverity,
  type OpsIssueStatus,
  type OpsIssueVerificationMode,
} from '@/db/schema/ops-issues';

export const OPS_ISSUE_ACTIVE_STATUSES: readonly OpsIssueStatus[] = [
  'open',
  'in_progress',
  'verifying',
];

const METRIC_WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
const DAEMON_OFFLINE_THRESHOLD_MS = 15 * 60 * 1000;
const WEBHOOK_SILENCE_WINDOW_MS = 72 * 60 * 60 * 1000;

export type OpsIssueRow = typeof opsIssues.$inferSelect;

export type OpsIssueVerificationResult = {
  passed: boolean | null;
  checked_at: string;
  pending_window?: boolean;
  verify_after?: string | null;
  detail: string;
  probe?: Record<string, unknown>;
};

export type OpsIssueDto = {
  id: number;
  issue_uid: string;
  site_id: number;
  site_name: string;
  site_domain: string;
  site_logo_url: string | null;
  kind: OpsIssueKind;
  severity: OpsIssueSeverity;
  status: OpsIssueStatus;
  fingerprint: string;
  title: string;
  summary: string;
  evidence_json: Record<string, unknown>;
  verification_mode: OpsIssueVerificationMode;
  verification_result_json: Record<string, unknown> | null;
  claimed_by_type: OpsIssueClaimedByType | null;
  claimed_by_label: string | null;
  claimed_at: string | null;
  pr_url: string | null;
  resolution_note: string | null;
  verifying_since: string | null;
  verify_after: string | null;
  snoozed_until: string | null;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  handoff_prompt: string;
  playbook: OpsIssuePlaybook;
};

export function buildIssueHandoffPrompt(
  issue: Pick<OpsIssueRow, 'id' | 'title'>,
  siteDomain: string,
): string {
  return `Investigate and fix Arcops issue #${issue.id} (${issue.title}) for ${siteDomain}. Run "arcops issue show ${issue.id}" to inspect verified evidence, claim it with "arcops issue claim ${issue.id}", fix the root cause in this repo, open a PR, and submit with "arcops issue submit ${issue.id} --pr <pr-url>".`;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toIsoRequired(value: Date | string | null | undefined): string {
  return toIso(value) ?? new Date(0).toISOString();
}

export function toOpsIssueDto(
  row: OpsIssueRow,
  site: { name: string; domain: string; logoUrl?: string | null },
): OpsIssueDto {
  return {
    id: row.id,
    issue_uid: row.issueUid,
    site_id: row.siteId,
    site_name: site.name,
    site_domain: site.domain,
    site_logo_url: site.logoUrl ?? null,
    kind: row.kind,
    severity: row.severity,
    status: row.status,
    fingerprint: row.fingerprint,
    title: row.title,
    summary: row.summary,
    evidence_json: (row.evidenceJson ?? {}) as Record<string, unknown>,
    verification_mode: row.verificationMode,
    verification_result_json:
      (row.verificationResultJson as Record<string, unknown> | null) ?? null,
    claimed_by_type: row.claimedByType ?? null,
    claimed_by_label: row.claimedByLabel ?? null,
    claimed_at: toIso(row.claimedAt),
    pr_url: row.prUrl ?? null,
    resolution_note: row.resolutionNote ?? null,
    verifying_since: toIso(row.verifyingSince),
    verify_after: toIso(row.verifyAfter),
    snoozed_until: toIso(row.snoozedUntil),
    first_seen_at: toIsoRequired(row.firstSeenAt),
    last_seen_at: toIsoRequired(row.lastSeenAt),
    resolved_at: toIso(row.resolvedAt),
    created_at: toIsoRequired(row.createdAt),
    updated_at: toIsoRequired(row.updatedAt),
    handoff_prompt: buildIssueHandoffPrompt(row, site.domain),
    playbook: buildOpsIssuePlaybook(
      {
        id: row.id,
        kind: row.kind,
        fingerprint: row.fingerprint,
        title: row.title,
        evidenceJson: (row.evidenceJson ?? {}) as Record<string, unknown>,
      },
      site.domain,
    ),
  };
}

export function validatePrUrl(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'pr_url must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'pr_url cannot be empty.' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: 'pr_url exceeds 2048 characters.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'pr_url must use http: or https: protocol.' };
    }
    return { ok: true, value: parsed.toString() };
  } catch {
    return { ok: false, error: 'pr_url must be a valid URL.' };
  }
}

export function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === '23505' || e.cause?.code === '23505';
}

export type UpsertDetectedOpsIssueInput = {
  orgId: string;
  siteId: number;
  kind: OpsIssueKind;
  severity: OpsIssueSeverity;
  fingerprint: string;
  title: string;
  summary: string;
  evidenceJson?: Record<string, unknown>;
  verificationMode?: OpsIssueVerificationMode;
  now?: Date;
  emitEventFn?: typeof emitSiteEvent;
};

export type UpsertDetectedOpsIssueResult = {
  issue: OpsIssueRow;
  action: 'created' | 'updated' | 'snoozed';
};

/**
 * Deduplicate against an active row for (site_id, fingerprint) and respect
 * active snoozes on recently dismissed/snoozed rows. Emits `ops.issue.opened`
 * once on creation for critical/warning issues.
 */
export async function upsertDetectedOpsIssue(
  input: UpsertDetectedOpsIssueInput,
  db: DBOrTx = systemDb,
): Promise<UpsertDetectedOpsIssueResult> {
  const now = input.now ?? new Date();
  const evidenceJson = input.evidenceJson ?? {};
  const verificationMode = input.verificationMode ?? 'manual';
  const emitFn = input.emitEventFn ?? emitSiteEvent;

  const [active] = await db
    .select()
    .from(opsIssues)
    .where(
      and(
        eq(opsIssues.orgId, input.orgId),
        eq(opsIssues.siteId, input.siteId),
        eq(opsIssues.fingerprint, input.fingerprint),
        inArray(opsIssues.status, [...OPS_ISSUE_ACTIVE_STATUSES]),
      ),
    )
    .limit(1);

  if (active) {
    const [updated] = await db
      .update(opsIssues)
      .set({
        kind: input.kind,
        severity: input.severity,
        title: input.title,
        summary: input.summary,
        evidenceJson,
        verificationMode,
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(and(eq(opsIssues.id, active.id), eq(opsIssues.orgId, input.orgId)))
      .returning();
    return { issue: updated ?? active, action: 'updated' };
  }

  // Respect an active snooze on a dismissed/historical row for the same (org_id, site_id, fingerprint).
  const [snoozed] = await db
    .select()
    .from(opsIssues)
    .where(
      and(
        eq(opsIssues.orgId, input.orgId),
        eq(opsIssues.siteId, input.siteId),
        eq(opsIssues.fingerprint, input.fingerprint),
        sql`${opsIssues.snoozedUntil} > ${now.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(desc(opsIssues.updatedAt), desc(opsIssues.id))
    .limit(1);

  if (snoozed) {
    return { issue: snoozed, action: 'snoozed' };
  }

  let inserted: OpsIssueRow | undefined;
  try {
    const rows = await db
      .insert(opsIssues)
      .values({
        issueUid: `iss_${randomUUID()}`,
        orgId: input.orgId,
        siteId: input.siteId,
        kind: input.kind,
        severity: input.severity,
        status: 'open',
        fingerprint: input.fingerprint,
        title: input.title,
        summary: input.summary,
        evidenceJson,
        verificationMode,
        firstSeenAt: now,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    inserted = rows[0];
  } catch (err) {
    if (!isPgUniqueViolation(err)) throw err;
    const [racedActive] = await db
      .select()
      .from(opsIssues)
      .where(
        and(
          eq(opsIssues.orgId, input.orgId),
          eq(opsIssues.siteId, input.siteId),
          eq(opsIssues.fingerprint, input.fingerprint),
          inArray(opsIssues.status, [...OPS_ISSUE_ACTIVE_STATUSES]),
        ),
      )
      .limit(1);
    if (!racedActive) throw err;
    const [updated] = await db
      .update(opsIssues)
      .set({
        kind: input.kind,
        severity: input.severity,
        title: input.title,
        summary: input.summary,
        evidenceJson,
        verificationMode,
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(and(eq(opsIssues.id, racedActive.id), eq(opsIssues.orgId, input.orgId)))
      .returning();
    return { issue: updated ?? racedActive, action: 'updated' };
  }

  if (inserted && (inserted.severity === 'critical' || inserted.severity === 'warning')) {
    try {
      await emitFn(
        input.siteId,
        'ops.issue.opened',
        {
          issue_id: inserted.id,
          issue_uid: inserted.issueUid,
          kind: inserted.kind,
          severity: inserted.severity,
          title: inserted.title,
          summary: inserted.summary,
          fingerprint: inserted.fingerprint,
          verification_mode: inserted.verificationMode,
          evidence: inserted.evidenceJson,
        },
        db,
      );
    } catch (err) {
      console.error(
        `[ops-issues] failed to emit ops.issue.opened issue=${inserted.id}: ${(err as Error).message}`,
      );
    }
  }

  return { issue: inserted!, action: 'created' };
}

/**
 * Auto-resolve an active (open | in_progress | verifying) issue when a
 * deterministic probe confirms the underlying condition cleared.
 */
export async function resolveDetectedOpsIssue(
  orgId: string,
  siteId: number,
  fingerprint: string,
  verificationResult: OpsIssueVerificationResult | Record<string, unknown>,
  db: DBOrTx = systemDb,
  now = new Date(),
): Promise<OpsIssueRow | null> {
  const [resolved] = await db
    .update(opsIssues)
    .set({
      status: 'resolved',
      resolvedAt: now,
      updatedAt: now,
      verificationResultJson: verificationResult as Record<string, unknown>,
    })
    .where(
      and(
        eq(opsIssues.orgId, orgId),
        eq(opsIssues.siteId, siteId),
        eq(opsIssues.fingerprint, fingerprint),
        or(
          inArray(opsIssues.status, ['open', 'in_progress']),
          and(
            eq(opsIssues.status, 'verifying'),
            ne(opsIssues.verificationMode, 'metric_window_7d'),
          ),
        ),
      ),
    )
    .returning();

  return resolved ?? null;
}

export async function verifyOpsIssueNow(
  issue: Pick<
    OpsIssueRow,
    | 'id'
    | 'orgId'
    | 'siteId'
    | 'kind'
    | 'fingerprint'
    | 'evidenceJson'
    | 'verificationMode'
    | 'verifyAfter'
  >,
  opts: {
    db?: DBOrTx;
    siteDomain?: string;
    fetchFn?: FetchLike;
    lookupFn?: LookupFn;
    now?: Date;
    probeKeyUrlHealthFn?: typeof import('@/lib/gsc-anomalies').probeKeyUrlHealth;
    evalRevenueAnomalyFn?: typeof import('@/lib/events/revenue-anomaly').evaluateSiteRevenueAnomalyCondition;
    verifyBrokenTargetsLiveFn?: typeof import('@/lib/dataforseo/client').verifyBrokenTargetsLive;
  } = {},
): Promise<OpsIssueVerificationResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const checkedAt = now.toISOString();

  if (issue.verificationMode === 'metric_window_7d' || issue.verificationMode === 'manual') {
    return {
      passed: null,
      checked_at: checkedAt,
      pending_window: true,
      verify_after: toIso(issue.verifyAfter),
      detail:
        issue.verificationMode === 'metric_window_7d'
          ? '7-day metric window verification cannot be completed instantaneously; waiting for verify_after window.'
          : 'Manual verification required before marking this issue resolved.',
    };
  }

  // instant_probe
  if (issue.kind === 'url_probe') {
    let siteDomain = opts.siteDomain;
    if (!siteDomain) {
      const [siteRow] = await db
        .select({ domain: sites.domain })
        .from(sites)
        .where(eq(sites.id, issue.siteId))
        .limit(1);
      siteDomain = siteRow?.domain ?? '';
    }
    const evidence = (issue.evidenceJson ?? {}) as Record<string, unknown>;
    const rawUrl =
      typeof evidence.url === 'string' && evidence.url.trim()
        ? evidence.url.trim()
        : Array.isArray(evidence.urls) && typeof evidence.urls[0] === 'string'
          ? evidence.urls[0].trim()
          : siteDomain
            ? `https://${siteDomain}/`
            : '';
    if (!rawUrl) {
      return {
        passed: false,
        checked_at: checkedAt,
        detail: 'No target URL available for URL probe verification.',
      };
    }

    const targetMetric = typeof evidence.metric === 'string' ? evidence.metric : null;

    if (
      targetMetric === 'geo_ai_search_bot_blocked' ||
      targetMetric === 'geo_robots_waf_mismatch'
    ) {
      if (!siteDomain) {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: 'No site domain available for GEO crawler verification.',
        };
      }
      const { runGeoReadinessProbeForDomain } = await import('@/lib/geo/readiness');
      const probe = await runGeoReadinessProbeForDomain(siteDomain, { lookup: opts.lookupFn });
      const critical = probe.crawlerProbes.filter((p) => p.critical);
      const passed =
        probe.robotsStatus === 200 &&
        critical.length > 0 &&
        critical.every(
          (p) =>
            p.httpStatus !== null &&
            p.httpStatus >= 200 &&
            p.httpStatus < 300 &&
            p.error === null &&
            !p.blocked &&
            p.robotsAllowed === true,
        );
      return {
        passed,
        checked_at: checkedAt,
        detail: passed
          ? 'All critical AI search/user-fetch bots returned HTTP 2xx and are allowed in robots.txt.'
          : `GEO readiness check did not confirm recovery (summary=${probe.summaryStatus}, robots=${probe.robotsStatus}, mismatches=${probe.wafMismatchBots.join(',') || 'none'}).`,
        probe: {
          summaryStatus: probe.summaryStatus,
          robotsStatus: probe.robotsStatus,
          wafMismatchBots: probe.wafMismatchBots,
        },
      };
    }

    if (targetMetric === 'ai_crawler_blocked_403') {
      if (!siteDomain) {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: 'No site domain available for AI crawler verification.',
        };
      }
      const { probeAiCrawlerAccessStatus } = await import('@/lib/gsc-anomalies');
      const outcome = await probeAiCrawlerAccessStatus(siteDomain, {
        fetchFn: opts.fetchFn,
        lookupFn: opts.lookupFn,
      });
      if (outcome.status === 'anomaly') {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: outcome.anomalies.map((a) => a.detail).join(' '),
          probe: { status: outcome.status, anomalies: outcome.anomalies },
        };
      }
      if (outcome.status === 'unknown') {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: outcome.detail,
          probe: { status: outcome.status },
        };
      }
      return {
        passed: true,
        checked_at: checkedAt,
        detail: outcome.detail,
        probe: { status: outcome.status },
      };
    }

    if (targetMetric === 'url_plaintext_http_200') {
      if (!siteDomain) {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: 'No site domain available for plaintext HTTP redirect verification.',
        };
      }
      const { probePlaintextHttpRedirectStatus } = await import('@/lib/gsc-anomalies');
      const outcome = await probePlaintextHttpRedirectStatus(siteDomain, {
        fetchFn: opts.fetchFn,
        lookupFn: opts.lookupFn,
      });
      if (outcome.status === 'anomaly') {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: outcome.anomalies.map((a) => a.detail).join(' '),
          probe: { status: outcome.status, anomalies: outcome.anomalies },
        };
      }
      if (outcome.status === 'unknown') {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: outcome.detail,
          probe: { status: outcome.status },
        };
      }
      return {
        passed: true,
        checked_at: checkedAt,
        detail: outcome.detail,
        probe: { status: outcome.status },
      };
    }

    if (targetMetric === 'gsc_http_url_indexed') {
      if (!siteDomain) {
        return {
          passed: false,
          checked_at: checkedAt,
          detail: 'No site domain available for GSC indexed http:// verification.',
        };
      }
      const {
        checkIndexedHttpUrlStatus,
        probeHttpUrlRedirectsToHttps,
        HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD,
      } = await import('@/lib/gsc-anomalies');
      const result = await checkIndexedHttpUrlStatus(issue.siteId, rawUrl || null, db as any, now);
      if (result.status === 'ok') {
        return {
          passed: true,
          checked_at: checkedAt,
          detail: result.detail,
          probe: result as unknown as Record<string, unknown>,
        };
      }
      if (
        result.status === 'still_indexed' &&
        rawUrl &&
        rawUrl.toLowerCase().startsWith('http://') &&
        (result.clicks ?? 0) < HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD
      ) {
        const redirectOutcome = await probeHttpUrlRedirectsToHttps(rawUrl, {
          fetchFn: opts.fetchFn,
          lookupFn: opts.lookupFn,
        });
        if (redirectOutcome.status === 'ok') {
          return {
            passed: true,
            checked_at: checkedAt,
            detail: `Live ${rawUrl} already redirects cleanly to HTTPS (${redirectOutcome.detail}) and legacy GSC tail has ${result.clicks ?? 0} clicks (< ${HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD} in 30d).`,
            probe: {
              ...result,
              plaintext_http_status: redirectOutcome.status,
            } as unknown as Record<string, unknown>,
          };
        }
      }
      return {
        passed: false,
        checked_at: checkedAt,
        detail: result.detail,
        probe: result as unknown as Record<string, unknown>,
      };
    }

    if (targetMetric === 'url_noindex_detected' && rawUrl) {
      try {
        const { isUtilityOrAuthPathname } = await import('@/lib/gsc-anomalies');
        if (isUtilityOrAuthPathname(new URL(rawUrl).pathname)) {
          return {
            passed: true,
            checked_at: checkedAt,
            detail: `Utility/authenticated route (${rawUrl}) is expected to carry noindex.`,
            probe: { url: rawUrl, utility_route_exempt: true },
          };
        }
      } catch {
        // Invalid URL falls through to normal probe error handling
      }
    }

    const probeFn =
      opts.probeKeyUrlHealthFn ?? (await import('@/lib/gsc-anomalies')).probeKeyUrlHealth;
    const probe = await probeFn(rawUrl, {
      fetchFn: opts.fetchFn,
      lookupFn: opts.lookupFn,
    });

    const matchingAnomalies = targetMetric
      ? probe.anomalies.filter((a) => a.metric === targetMetric)
      : probe.anomalies;

    if (probe.error) {
      return {
        passed: false,
        checked_at: checkedAt,
        detail: `URL probe failed guard/fetch (${probe.error}) for ${rawUrl}.`,
        probe: probe as unknown as Record<string, unknown>,
      };
    }
    if (probe.http_status == null || probe.http_status >= 400) {
      return {
        passed: false,
        checked_at: checkedAt,
        detail: `URL probe returned HTTP ${probe.http_status ?? 'unknown'} for ${rawUrl}; cannot confirm SEO health.`,
        probe: probe as unknown as Record<string, unknown>,
      };
    }
    if (matchingAnomalies.length > 0) {
      return {
        passed: false,
        checked_at: checkedAt,
        detail: matchingAnomalies.map((a) => a.detail).join(' '),
        probe: probe as unknown as Record<string, unknown>,
      };
    }
    return {
      passed: true,
      checked_at: checkedAt,
      detail: `URL probe passed (HTTP ${probe.http_status ?? 200}) for ${rawUrl}.`,
      probe: probe as unknown as Record<string, unknown>,
    };
  }

  if (issue.kind === 'fact_sheet_stale') {
    const rows = await db
      .select({
        path: siteContextNodes.path,
        status: siteContextNodes.status,
        staleAfter: siteContextNodes.staleAfter,
      })
      .from(siteContextNodes)
      .where(
        and(
          eq(siteContextNodes.siteId, issue.siteId),
          inArray(siteContextNodes.factKind, ['auto_derived', 'policy']),
          ne(siteContextNodes.status, 'archived'),
        ),
      );

    const stalePaths = rows
      .filter((r) => isFactStale(r.staleAfter ?? null, now) || r.status === 'stale')
      .map((r) => r.path);

    if (stalePaths.length === 0) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: 'All active Fact Sheet nodes are fresh.',
        probe: { total_nodes: rows.length, stale_count: 0 },
      };
    }
    return {
      passed: false,
      checked_at: checkedAt,
      detail: `${stalePaths.length} stale Fact Sheet node(s) remain: ${stalePaths.slice(0, 5).join(', ')}.`,
      probe: { total_nodes: rows.length, stale_count: stalePaths.length, stale_paths: stalePaths },
    };
  }

  if (issue.kind === 'authority_broken_backlink') {
    let siteDomain = opts.siteDomain;
    if (!siteDomain) {
      const [siteRow] = await db
        .select({ domain: sites.domain })
        .from(sites)
        .where(eq(sites.id, issue.siteId))
        .limit(1);
      siteDomain = siteRow?.domain ?? '';
    }
    const evidence = (issue.evidenceJson ?? {}) as Record<string, unknown>;
    const rawUrl =
      typeof evidence.url === 'string' && evidence.url.trim()
        ? evidence.url.trim()
        : issue.fingerprint.startsWith('authority_broken_backlink:')
          ? issue.fingerprint.slice('authority_broken_backlink:'.length).trim()
          : '';
    if (!rawUrl || !siteDomain) {
      return {
        passed: false,
        checked_at: checkedAt,
        detail: 'No target URL or site domain available for broken backlink probe.',
      };
    }
    const { isNonPageBrokenBacklinkTarget } = await import('@/lib/site-authority-refresh');
    const evidenceStatus = typeof evidence.status_code === 'number' ? evidence.status_code : null;
    if (isNonPageBrokenBacklinkTarget({ url: rawUrl, statusCode: evidenceStatus })) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: `Non-page API endpoint or template placeholder URL (${rawUrl}) is excluded from broken-backlink alerts.`,
        probe: { url: rawUrl, non_page_exempt: true, status_code: evidenceStatus },
      };
    }
    const verifyFn =
      opts.verifyBrokenTargetsLiveFn ??
      (await import('@/lib/dataforseo/client')).verifyBrokenTargetsLive;
    const verified = await verifyFn(
      [{ url: rawUrl, sourceUrl: rawUrl, statusCode: null }],
      siteDomain,
      { fetchImpl: opts.fetchFn as typeof fetch | undefined, lookup: opts.lookupFn },
    );
    if (verified.resolvedRows.length > 0) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: `Broken backlink target now responds HTTP ${verified.resolvedRows[0]?.statusCode ?? 200}: ${rawUrl}.`,
        probe: { url: rawUrl, status_code: verified.resolvedRows[0]?.statusCode ?? 200 },
      };
    }
    const activeRow = verified.activeRows[0];
    return {
      passed: false,
      checked_at: checkedAt,
      detail: `Backlink target still failing (HTTP ${activeRow?.statusCode ?? 'unreachable'}) for ${rawUrl}.`,
      probe: { url: rawUrl, status_code: activeRow?.statusCode ?? null },
    };
  }

  if (issue.kind === 'revenue_anomaly') {
    if (
      issue.fingerprint === 'revenue_zero_24h' ||
      /^revenue_zero_24h:[a-z0-9_-]+$/.test(issue.fingerprint)
    ) {
      const evalFn =
        opts.evalRevenueAnomalyFn ??
        (await import('@/lib/events/revenue-anomaly')).evaluateSiteRevenueAnomalyCondition;
      const evalRes = await evalFn(
        issue.siteId,
        issue.fingerprint as import('@/lib/events/revenue-anomaly').RevenueAnomalyMetric,
        now,
        db,
      );
      return {
        passed: evalRes.cleared,
        checked_at: checkedAt,
        detail: evalRes.detail,
        probe: { threshold: evalRes.threshold, observed: evalRes.observed },
      };
    }
    if (issue.fingerprint !== 'webhook_silence_72h') {
      return {
        passed: null,
        checked_at: checkedAt,
        pending_window: true,
        detail: `No instant probe verifier defined for revenue anomaly "${issue.fingerprint}".`,
      };
    }
    // webhook_silence_72h uses instant_probe; check recent stripe_webhook_events.
    const cutoff = new Date(now.getTime() - WEBHOOK_SILENCE_WINDOW_MS);
    const [row] = await db
      .select({
        n: sql<number>`COUNT(*)::int`,
        latestAt: sql<Date | null>`MAX(${stripeWebhookEvents.receivedAt})`,
      })
      .from(stripeWebhookEvents)
      .where(
        and(
          eq(stripeWebhookEvents.siteId, issue.siteId),
          gte(stripeWebhookEvents.receivedAt, cutoff),
        ),
      );
    const count72h = Number(row?.n ?? 0);
    if (count72h > 0) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: `Stripe webhooks active (${count72h} event(s) in last 72h).`,
        probe: { events_72h: count72h, latest_received_at: toIso(row?.latestAt ?? null) },
      };
    }
    return {
      passed: false,
      checked_at: checkedAt,
      detail: 'Zero Stripe webhook events received in the last 72 hours.',
      probe: { events_72h: 0 },
    };
  }

  if (issue.kind === 'integration_health') {
    return verifyIntegrationHealthNow(issue, db, now);
  }

  return {
    passed: null,
    checked_at: checkedAt,
    pending_window: true,
    detail: `No instant probe verifier defined for kind "${issue.kind}".`,
  };
}

function isHealthStatusError(status: string | null | undefined): boolean {
  return status === 'fail' || status === 'error';
}

async function verifyIntegrationHealthNow(
  issue: Pick<OpsIssueRow, 'orgId' | 'siteId' | 'fingerprint' | 'evidenceJson'>,
  db: DBOrTx,
  now: Date,
): Promise<OpsIssueVerificationResult> {
  const checkedAt = now.toISOString();
  const fp = issue.fingerprint;

  if (fp === 'integration_health:google_gsc') {
    const [link] = await db
      .select({
        status: gscSiteLinks.status,
        workspaceConnectionId: gscSiteLinks.workspaceConnectionId,
      })
      .from(gscSiteLinks)
      .where(eq(gscSiteLinks.siteId, issue.siteId))
      .limit(1);

    const [ga4Row] = await db
      .select({ value: appSettings.value })
      .from(appSettings)
      .where(eq(appSettings.key, `ga4_site_${issue.siteId}`))
      .limit(1);
    const ga4Binding = parseSiteGa4Binding(ga4Row?.value);
    const hasGa4 = Boolean(ga4Binding);
    const hasGsc = Boolean(link && link.status !== 'disabled');

    if (!hasGsc && !hasGa4) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: 'Site has no active GSC or GA4 binding.',
      };
    }

    const orgWsConns = await db
      .select({
        id: gscWorkspaceConnections.id,
        connectionUid: gscWorkspaceConnections.connectionUid,
        googleEmail: gscWorkspaceConnections.googleEmail,
        status: gscWorkspaceConnections.status,
        lastHealthStatus: gscWorkspaceConnections.lastHealthStatus,
        lastHealthError: gscWorkspaceConnections.lastHealthError,
      })
      .from(gscWorkspaceConnections)
      .where(eq(gscWorkspaceConnections.orgId, issue.orgId));

    const wsById = new Map(orgWsConns.map((c) => [c.id, c]));
    const activeOrgWsConns = orgWsConns.filter((c) => c.status !== 'disconnected');
    const gscWsConn =
      hasGsc && link?.workspaceConnectionId != null
        ? wsById.get(link.workspaceConnectionId)
        : undefined;
    const ga4WsConn = hasGa4
      ? ga4Binding?.workspaceConnectionId != null
        ? wsById.get(ga4Binding.workspaceConnectionId)
        : ga4Binding?.connectionUid
          ? orgWsConns.find((c) => c.connectionUid === ga4Binding.connectionUid)
          : ga4Binding?.googleEmail
            ? (activeOrgWsConns.find(
                (c) =>
                  c.status === 'active' &&
                  c.googleEmail?.toLowerCase() === ga4Binding.googleEmail?.toLowerCase(),
              ) ??
              activeOrgWsConns.find(
                (c) => c.googleEmail?.toLowerCase() === ga4Binding.googleEmail?.toLowerCase(),
              ))
            : link?.workspaceConnectionId != null
              ? wsById.get(link.workspaceConnectionId)
              : activeOrgWsConns.length === 1
                ? activeOrgWsConns[0]
                : undefined
      : undefined;

    const boundWsConns = [gscWsConn, ga4WsConn].filter((c): c is NonNullable<typeof c> =>
      Boolean(c),
    );
    const wsConn = boundWsConns[0];
    const [legacySiteConn] =
      boundWsConns.length === 0
        ? await db
            .select({ status: gscSiteConnections.status, lastError: gscSiteConnections.lastError })
            .from(gscSiteConnections)
            .where(eq(gscSiteConnections.siteId, issue.siteId))
            .limit(1)
        : [undefined];

    if (boundWsConns.length > 0) {
      const missingBoundGsc = hasGsc && link?.workspaceConnectionId != null && !gscWsConn;
      const missingBoundGa4 =
        hasGa4 &&
        (ga4Binding?.workspaceConnectionId != null || Boolean(ga4Binding?.connectionUid)) &&
        !ga4WsConn;
      const failing = boundWsConns.find(
        (c) => c.status !== 'active' || isHealthStatusError(c.lastHealthStatus),
      );
      const ok = !missingBoundGsc && !missingBoundGa4 && !failing;
      const bad = failing ?? wsConn!;
      return {
        passed: ok,
        checked_at: checkedAt,
        detail: ok
          ? 'Workspace Google connection is active and healthy.'
          : missingBoundGsc || missingBoundGa4
            ? 'Bound GSC/GA4 site has no active Google connection.'
            : `Workspace Google connection unhealthy (status=${bad.status}, health=${bad.lastHealthStatus ?? 'unknown'}${bad.lastHealthError ? `: ${bad.lastHealthError}` : ''}).`,
        probe: {
          status: bad.status,
          last_health_status: bad.lastHealthStatus,
        },
      };
    }

    if (legacySiteConn) {
      const ok = legacySiteConn.status === 'active' && !legacySiteConn.lastError;
      return {
        passed: ok,
        checked_at: checkedAt,
        detail: ok
          ? 'Site Google connection is active.'
          : `Site Google connection unhealthy (status=${legacySiteConn.status}).`,
      };
    }

    return {
      passed: false,
      checked_at: checkedAt,
      detail: 'Bound GSC/GA4 site has no active Google connection.',
    };
  }

  if (fp === 'integration_health:email') {
    const channels = await db
      .select({
        id: emailSiteChannels.id,
        direction: emailSiteChannels.direction,
        channelStatus: emailSiteChannels.status,
        channelHealth: emailSiteChannels.lastHealthStatus,
        connStatus: emailProviderConnections.status,
        connHealth: emailProviderConnections.lastHealthStatus,
        provider: emailProviderConnections.provider,
      })
      .from(emailSiteChannels)
      .innerJoin(
        emailProviderConnections,
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      )
      .where(
        and(eq(emailSiteChannels.siteId, issue.siteId), ne(emailSiteChannels.status, 'disabled')),
      );

    const unhealthy = channels.filter(
      (c) =>
        c.channelStatus === 'error' ||
        isHealthStatusError(c.channelHealth) ||
        c.connStatus !== 'active' ||
        isHealthStatusError(c.connHealth),
    );

    if (unhealthy.length === 0) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail:
          channels.length > 0
            ? 'All bound email channels and provider connections are healthy.'
            : 'No active email channel bindings remain.',
      };
    }
    return {
      passed: false,
      checked_at: checkedAt,
      detail: `${unhealthy.length} bound email channel(s) unhealthy (${unhealthy.map((u) => `${u.provider}/${u.direction}:${u.connStatus}`).join(', ')}).`,
      probe: { unhealthy },
    };
  }

  if (fp.startsWith('integration_health:telegram')) {
    const botIdStr = fp.split(':')[2];
    const botId = botIdStr ? Number(botIdStr) : NaN;
    const bots = await db
      .select({
        id: telegramBots.id,
        status: telegramBots.status,
        botUsername: telegramBots.botUsername,
      })
      .from(telegramBots)
      .where(
        Number.isInteger(botId) && botId > 0
          ? and(eq(telegramBots.siteId, issue.siteId), eq(telegramBots.id, botId))
          : eq(telegramBots.siteId, issue.siteId),
      );

    const errored = bots.filter((b) => b.status === 'error');
    if (errored.length === 0) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: 'Telegram bot is no longer in error state.',
      };
    }
    return {
      passed: false,
      checked_at: checkedAt,
      detail: `Telegram bot ${errored.map((b) => (b.botUsername ? `@${b.botUsername}` : `#${b.id}`)).join(', ')} is still in error state.`,
    };
  }

  if (fp === 'integration_health:agent_daemon') {
    const [policy] = await db
      .select({ enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson })
      .from(siteAgentPolicies)
      .where(eq(siteAgentPolicies.siteId, issue.siteId))
      .limit(1);

    if (!isAutoDraftEnabledByPolicy(policy?.enabledWorkflowsJson)) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: 'Auto-draft on inbound is disabled for this site.',
      };
    }

    const cutoff = new Date(now.getTime() - DAEMON_OFFLINE_THRESHOLD_MS);
    const runtimes = await db
      .select({
        id: agentRuntimes.id,
        siteId: agentRuntimes.siteId,
        siteIdsJson: agentRuntimes.siteIdsJson,
        status: agentRuntimes.status,
        lastHeartbeatAt: agentRuntimes.lastHeartbeatAt,
      })
      .from(agentRuntimes)
      .where(eq(agentRuntimes.orgId, issue.orgId));

    const siteRuntimes = runtimes.filter((r) => isRuntimeEligibleForSite(r, issue.siteId));
    const online = siteRuntimes.some(
      (r) => r.status === 'online' && r.lastHeartbeatAt.getTime() >= cutoff.getTime(),
    );

    if (siteRuntimes.length === 0 || online) {
      return {
        passed: true,
        checked_at: checkedAt,
        detail: online
          ? 'Local Support Daemon is online and heartbeating.'
          : 'No local runtime configured for this site.',
      };
    }
    return {
      passed: false,
      checked_at: checkedAt,
      detail: 'Local Support Daemon has not heartbeated in the last 15 minutes.',
    };
  }

  return {
    passed: null,
    checked_at: checkedAt,
    pending_window: true,
    detail: `Unknown integration_health fingerprint "${fp}".`,
  };
}

export function isRuntimeEligibleForSite(
  runtime: { siteId?: number | null; siteIdsJson?: readonly number[] | null },
  siteId: number,
): boolean {
  const siteIds = Array.isArray(runtime.siteIdsJson)
    ? runtime.siteIdsJson.filter(
        (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
      )
    : [];
  if (siteIds.length > 0) {
    return siteIds.includes(siteId);
  }
  return runtime.siteId == null || runtime.siteId === siteId;
}

export function computeVerifyAfter7d(now = new Date()): Date {
  return new Date(now.getTime() + METRIC_WINDOW_7D_MS);
}
