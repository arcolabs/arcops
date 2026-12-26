import { createHash } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import {
  campaigns,
  funnels,
  inboxDrafts,
  inboxThreads,
  siteGeoCitationGaps,
  sites,
} from '@/db/schema';
import { parseDateRange, previousPeriod } from '@/lib/analytics';
import { getBingSearchSnapshot } from '@/lib/bing';
import { buildCampaignUrl } from '@/lib/campaigns';
import { queryCustomerDossier } from '@/lib/customer-dossier';
import type {
  PortfolioOverviewPayload,
  PortfolioOverviewSummary,
  PortfolioPendingApprovalItem,
} from '@/lib/db/portfolio-overview';
import { systemDb, TenantDB, TenantError } from '@/lib/db/tenant';
import { resolveSiteForbiddenTerms } from '@/lib/facts';
import { computeFunnel, normalizeSteps } from '@/lib/funnels';
import { getThread } from '@/lib/inbox';
import {
  checkInboxOutboundSafety,
  type InboxChannel,
  type InboxOutboundSafetyResult,
  type InboxVisibility,
} from '@/lib/inbox-safety';
import { formatMikaDraftEnvelope, parseMikaDraftBody } from '@/lib/mika-draft-body';
import { parseAllowedOrigins } from '@/lib/origin';
import { buildPollutedReferrerConditionSql } from '@/lib/referrer-filter';
import { resolveTelegramThreadSafetyContext } from '@/lib/telegram/safety-context';
import { utcDayKey } from '@/lib/utc-day';
import { getYandexSearchSnapshot, resolveYandexCalendarWindows } from '@/lib/yandex';
import { truncateText } from './compliance';

const MAX_OPS_PULSE_APPROVALS = 20;
const MAX_OPS_PULSE_DRAFT_CHARS = 4_000;
const MAX_OPS_PULSE_INBOUND_CHARS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type OpsPulsePendingApprovalItem = PortfolioPendingApprovalItem & {
  draft_body_truncated: boolean;
  draft_body_sha256: string;
};

export type OpsPulseSummary = Omit<
  PortfolioOverviewSummary,
  'online_runtimes' | 'total_runtimes'
> & {
  online_runtimes: number | null;
  total_runtimes: number | null;
};

export type OpsPulsePayload = Omit<PortfolioOverviewPayload, 'summary' | 'pending_approvals'> & {
  generated_at: string;
  summary: OpsPulseSummary;
  pending_approvals: OpsPulsePendingApprovalItem[];
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export type OpsPulseDeps = {
  db?: typeof systemDb;
  getThreadFn?: typeof getThread;
  queryCustomerDossierFn?: typeof queryCustomerDossier;
  getBingSearchSnapshotFn?: (
    siteId: number,
    window: Parameters<typeof getBingSearchSnapshot>[1],
  ) => Promise<Awaited<ReturnType<typeof getBingSearchSnapshot>> | null>;
  getYandexSearchSnapshotFn?: (
    siteId: number,
    orgId: string,
    window: Parameters<typeof getYandexSearchSnapshot>[2],
    opts?: Parameters<typeof getYandexSearchSnapshot>[3],
  ) => Promise<Awaited<ReturnType<typeof getYandexSearchSnapshot>> | null>;
  computeFunnelFn?: typeof computeFunnel;
  resolveTelegramThreadSafetyContextFn?: typeof resolveTelegramThreadSafetyContext;
  resolveSiteForbiddenTermsFn?: typeof resolveSiteForbiddenTerms;
};

export function utcWindowBounds(
  days: number,
  now: Date = new Date(),
): {
  from: string;
  toExclusive: string;
  previousFrom: string;
  previousToExclusive: string;
} {
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const toExclusiveDate = new Date(todayUtc.getTime() + DAY_MS);
  const fromDate = new Date(toExclusiveDate.getTime() - days * DAY_MS);
  const prevToExclusiveDate = new Date(fromDate.getTime());
  const prevFromDate = new Date(prevToExclusiveDate.getTime() - days * DAY_MS);
  return {
    from: utcDayKey(fromDate),
    toExclusive: utcDayKey(toExclusiveDate),
    previousFrom: utcDayKey(prevFromDate),
    previousToExclusive: utcDayKey(prevToExclusiveDate),
  };
}

function capApproval(item: PortfolioPendingApprovalItem): OpsPulsePendingApprovalItem {
  const fullBody = item.draft_body ?? '';
  const draftBodyTruncated = fullBody.length > MAX_OPS_PULSE_DRAFT_CHARS;
  return {
    ...item,
    draft_preview: truncateText(item.draft_preview, 180),
    draft_body: truncateText(fullBody, MAX_OPS_PULSE_DRAFT_CHARS),
    draft_body_truncated: draftBodyTruncated,
    draft_body_sha256: sha256Hex(fullBody),
    investigation_summary: item.investigation_summary
      ? truncateText(item.investigation_summary, 500)
      : null,
    latest_inbound_text: item.latest_inbound_text
      ? truncateText(item.latest_inbound_text, MAX_OPS_PULSE_INBOUND_CHARS)
      : null,
  };
}

export async function buildOpsPulsePayload(
  tdb: TenantDB,
  opts: {
    siteId?: number | null;
    siteConstraints?: number[] | null;
  } = {},
): Promise<OpsPulsePayload> {
  const raw = await tdb.getWorkspacePortfolioOverview(new Date());
  const allowedIds =
    opts.siteId != null
      ? new Set([opts.siteId])
      : opts.siteConstraints && opts.siteConstraints.length > 0
        ? new Set(opts.siteConstraints)
        : null;

  const products = allowedIds ? raw.products.filter((p) => allowedIds.has(p.id)) : raw.products;

  const pendingApprovals = (
    allowedIds
      ? raw.pending_approvals.filter((a) => allowedIds.has(a.site_id))
      : raw.pending_approvals
  )
    .slice(0, MAX_OPS_PULSE_APPROVALS)
    .map(capApproval);

  const summary: OpsPulseSummary = allowedIds
    ? {
        total_products: products.length,
        net_revenue_30d_cents: products.reduce((sum, p) => sum + p.net_revenue_30d_cents, 0),
        gross_revenue_30d_cents: products.reduce((sum, p) => sum + p.gross_revenue_30d_cents, 0),
        mrr_cents: products.reduce((sum, p) => sum + p.mrr_cents, 0),
        charge_count_30d: products.reduce((sum, p) => sum + p.charge_count_30d, 0),
        unread_threads: products.reduce((sum, p) => sum + p.unread_threads, 0),
        open_threads: products.reduce((sum, p) => sum + p.open_threads, 0),
        pending_approvals_count: products.reduce((sum, p) => sum + p.pending_approvals, 0),
        open_issues_count: products.reduce((sum, p) => sum + p.open_issues_count, 0),
        critical_issues_count: products.reduce((sum, p) => sum + p.critical_issues_count, 0),
        in_progress_issues_count: 0,
        verifying_issues_count: 0,
        online_runtimes: null,
        total_runtimes: null,
      }
    : raw.summary;

  return {
    generated_at: new Date().toISOString(),
    summary,
    products,
    pending_approvals: pendingApprovals,
  };
}

export function formatOpsPulseSummaryText(payload: OpsPulsePayload): string {
  const { summary, products, pending_approvals } = payload;
  const lines: string[] = [
    `Portfolio Ops Pulse (${summary.total_products} product${summary.total_products === 1 ? '' : 's'})`,
    `- Net revenue (30d): ${(summary.net_revenue_30d_cents / 100).toFixed(2)} USD (${summary.charge_count_30d} charges)`,
    `- Monthly recurring: ${(summary.mrr_cents / 100).toFixed(2)} USD`,
    `- Open support threads: ${summary.open_threads} (${summary.unread_threads} unread)`,
    `- Pending approval drafts: ${summary.pending_approvals_count}`,
    `- Open issues: ${summary.open_issues_count} (${summary.critical_issues_count} critical)`,
  ];
  if (products.length > 0) {
    lines.push('', 'Products:');
    for (const p of products.slice(0, 12)) {
      lines.push(
        `- #${p.id} ${p.name} (${p.domain}): ${p.visitors_7d} visitors/7d, ${(p.net_revenue_30d_cents / 100).toFixed(2)} net/30d, ${p.gsc_clicks_30d} search clicks/30d, ${p.pending_approvals} pending draft${p.pending_approvals === 1 ? '' : 's'}`,
      );
    }
  }
  if (pending_approvals.length > 0) {
    lines.push('', 'Pending approval drafts:');
    for (const d of pending_approvals.slice(0, 5)) {
      lines.push(
        `- Draft #${d.draft_id} on thread #${d.thread_id} (${d.site_name}, ${d.channel}): ${truncateText(d.draft_preview, 100)}`,
      );
    }
  }
  return lines.join('\n');
}

export async function buildProductMetrics(
  tdb: TenantDB,
  siteId: number,
  period: '24h' | '7d' | '30d' | '90d' = '30d',
) {
  await tdb.assertSiteInOrg(siteId);
  const site = (await tdb.siteWithSignals(siteId)) as {
    id: number;
    name: string;
    domain: string;
    has_stripe?: boolean;
    has_gsc?: boolean;
  } | null;
  if (!site) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const range = parseDateRange({ period });
  const days = period === '24h' ? 1 : period === '7d' ? 7 : period === '90d' ? 90 : 30;
  const bounds =
    period === '24h'
      ? (() => {
          const fromMs = new Date(range.fromDt).getTime();
          const toMs = new Date(range.toDt).getTime();
          const spanMs = Math.max(1_000, toMs - fromMs);
          return {
            from: range.fromDt,
            toExclusive: range.toDt,
            previousFrom: new Date(fromMs - spanMs).toISOString(),
            previousToExclusive: range.fromDt,
          };
        })()
      : utcWindowBounds(days);
  const revenueFrom = period === '24h' ? range.fromDt : `${bounds.from}T00:00:00.000Z`;
  const revenueTo = period === '24h' ? range.toDt : `${bounds.toExclusive}T00:00:00.000Z`;

  const [sessionRows, sparkRows, mrrRows, chargeRows, refundRows, churnRows, lastChargeRows] =
    await Promise.all([
      tdb.sessionAggregatesByRange([siteId], bounds),
      tdb.visitorSparklineByRange([siteId], {
        from: bounds.from,
        toExclusive: bounds.toExclusive,
      }),
      tdb.mrrBySite([siteId]),
      tdb.mtdChargesBySite([siteId], revenueFrom, revenueTo),
      tdb.mtdRefundsBySite([siteId], revenueFrom, revenueTo),
      tdb.churnBySite([siteId], revenueFrom, revenueTo),
      tdb.lastChargeBySite([siteId]),
    ]);

  const sess = (sessionRows[0] ?? {}) as Record<string, unknown>;
  const mrr = (mrrRows[0] ?? {}) as Record<string, unknown>;
  const charges = (chargeRows[0] ?? {}) as Record<string, unknown>;
  const refunds = (refundRows[0] ?? {}) as Record<string, unknown>;
  const churn = (churnRows[0] ?? {}) as Record<string, unknown>;
  const lastCharge = (lastChargeRows[0] ?? {}) as Record<string, unknown>;

  const visitors = Number(sess.visitors_now ?? 0);
  const visitorsPrev = Number(sess.visitors_prev ?? 0);
  const sessions = Number(sess.sessions_now ?? 0);
  const pageviews = Number(sess.pageviews_now ?? 0);
  const grossCents = Number(charges.gross_cents ?? 0);
  const refundCents = Number(refunds.refund_cents ?? 0);
  const disputeWithdrawnCents = Number(refunds.dispute_withdrawn_cents ?? 0);
  const disputeReversedCents = Number(refunds.dispute_reversed_cents ?? 0);
  const netCents = grossCents - refundCents - disputeWithdrawnCents + disputeReversedCents;
  const activeAtStart = Number(churn.active_at_start ?? 0);
  const canceledInWindow = Number(churn.canceled_this_month ?? 0);

  return {
    product: {
      id: site.id,
      name: site.name,
      domain: site.domain,
      has_payments: Boolean(site.has_stripe),
      has_search_console: Boolean(site.has_gsc),
    },
    period,
    window: { from: range.from, to: range.to },
    traffic: {
      visitors,
      visitors_prev: visitorsPrev,
      visitors_delta_ratio:
        visitorsPrev > 0 ? (visitors - visitorsPrev) / visitorsPrev : visitors > 0 ? 1 : 0,
      sessions,
      sessions_prev: Number(sess.sessions_prev ?? 0),
      pageviews,
      pageviews_prev: Number(sess.pageviews_prev ?? 0),
      engaged_sessions: Number(sess.engaged_sessions_now ?? 0),
      avg_duration_seconds: Math.round(Number(sess.avg_duration_now ?? 0)),
      last_event_at: sess.last_at ?? null,
      daily_visitors: sparkRows.map((row) => ({
        date: row.d instanceof Date ? utcDayKey(row.d) : String(row.d).slice(0, 10),
        visitors: Number(row.v ?? 0),
      })),
    },
    revenue: {
      currency: 'USD',
      gross_cents: grossCents,
      refund_cents: refundCents,
      dispute_withdrawn_cents: disputeWithdrawnCents,
      dispute_reversed_cents: disputeReversedCents,
      net_cents: netCents,
      charge_count: Number(charges.charge_count ?? 0),
      mrr_committed_cents: Number(mrr.committed_cents ?? 0),
      mrr_past_due_cents: Number(mrr.past_due_cents ?? 0),
      mrr_trialing_cents: Number(mrr.trialing_cents ?? 0),
      active_recurring_count: Number(mrr.active_subs ?? 0),
      churn_rate: activeAtStart > 0 ? canceledInWindow / activeAtStart : 0,
      last_charge_at: lastCharge.last_charge_at ?? null,
    },
  };
}

export async function buildSearchHealth(
  tdb: TenantDB,
  siteId: number,
  days = 30,
  deps: Pick<OpsPulseDeps, 'db' | 'getBingSearchSnapshotFn' | 'getYandexSearchSnapshotFn'> = {},
) {
  await tdb.assertSiteInOrg(siteId);
  const bounds = utcWindowBounds(days);
  const range = parseDateRange({ days: String(days) });
  const prev = previousPeriod(range);
  const bingFn = deps.getBingSearchSnapshotFn ?? getBingSearchSnapshot;
  const yandexFn = deps.getYandexSearchSnapshotFn ?? getYandexSearchSnapshot;
  const yandexWindow = resolveYandexCalendarWindows({ days: String(days) });
  const dbHandle = deps.db ?? systemDb;

  const loadGeoCitationGaps = async () => {
    const gapWhere = and(
      eq(siteGeoCitationGaps.orgId, tdb.orgId),
      eq(siteGeoCitationGaps.siteId, siteId),
      eq(siteGeoCitationGaps.status, 'open'),
    );
    const [topGaps, countRows] = await Promise.all([
      dbHandle
        .select({
          id: siteGeoCitationGaps.id,
          citedUrl: siteGeoCitationGaps.citedUrl,
          sourceDomain: siteGeoCitationGaps.sourceDomain,
          urlClass: siteGeoCitationGaps.urlClass,
          actionHint: siteGeoCitationGaps.actionHint,
          citations30d: siteGeoCitationGaps.citations30d,
          enginesCount: siteGeoCitationGaps.enginesCount,
          competitorsPresentJson: siteGeoCitationGaps.competitorsPresentJson,
          brandPresentInAnswer: siteGeoCitationGaps.brandPresentInAnswer,
          dsAuthority: siteGeoCitationGaps.dsAuthority,
          priorityScore: siteGeoCitationGaps.priorityScore,
          status: siteGeoCitationGaps.status,
        })
        .from(siteGeoCitationGaps)
        .where(gapWhere)
        .orderBy(desc(siteGeoCitationGaps.priorityScore))
        .limit(15),
      dbHandle
        .select({ count: sql<number>`count(*)::int` })
        .from(siteGeoCitationGaps)
        .where(gapWhere),
    ]);
    const openCount = Number(countRows?.[0]?.count ?? topGaps.length);
    return {
      open_citation_gaps_count: openCount,
      citation_gaps: topGaps.map((g) => ({
        id: g.id,
        citedUrl: g.citedUrl,
        sourceDomain: g.sourceDomain,
        urlClass: g.urlClass,
        actionHint: g.actionHint,
        citations30d: g.citations30d,
        enginesCount: g.enginesCount,
        competitorsPresent: Array.isArray(g.competitorsPresentJson) ? g.competitorsPresentJson : [],
        brandPresentInAnswer: Boolean(g.brandPresentInAnswer),
        dsAuthority: g.dsAuthority ?? null,
        priorityScore: g.priorityScore,
        status: g.status,
      })),
    };
  };

  const [
    gscOverview,
    seoAuditSnapshot,
    organicOpportunities,
    bingSnapshot,
    yandexSnapshot,
    geoAiSearch,
  ] = await Promise.all([
    tdb.gscEvidenceOverview30d(siteId, bounds).catch(() => null),
    tdb
      .seoAudit(siteId)
      .get()
      .catch(() => null),
    tdb.listOrganicOpportunities(siteId, 'active').catch(() => []),
    bingFn(siteId, {
      current: { fromDt: range.fromDt, toDt: range.toDt },
      previous: prev,
    }).catch(() => null),
    yandexFn(siteId, tdb.orgId, yandexWindow, { cacheOnly: true }).catch(() => null),
    loadGeoCitationGaps().catch(() => null),
  ]);

  return {
    siteId,
    window_days: days,
    window: { from: bounds.from, toExclusive: bounds.toExclusive },
    google_search_console: gscOverview,
    bing: bingSnapshot,
    yandex: yandexSnapshot,
    geo_ai_search: geoAiSearch,
    seo_audit: seoAuditSnapshot
      ? {
          fetchedAt: seoAuditSnapshot.fetchedAt,
          rankedKeywordsTotal: seoAuditSnapshot.rankedKeywordsTotal,
          referringDomains: seoAuditSnapshot.referringDomains,
          backlinks: seoAuditSnapshot.backlinks,
          brokenBacklinks: seoAuditSnapshot.brokenBacklinks,
          domainRank: seoAuditSnapshot.domainRank,
          findings: seoAuditSnapshot.findings.slice(0, 20),
          aiCrawlers: seoAuditSnapshot.technical?.aiCrawlers ?? [],
        }
      : null,
    organic_opportunities: Array.isArray(organicOpportunities)
      ? organicOpportunities.slice(0, 20)
      : [],
  };
}

export async function buildGrowthAttribution(
  tdb: TenantDB,
  siteId: number,
  days = 30,
  deps: Pick<OpsPulseDeps, 'db' | 'computeFunnelFn'> = {},
) {
  await tdb.assertSiteInOrg(siteId);
  const dbHandle = deps.db ?? systemDb;
  const computeFunnelImpl = deps.computeFunnelFn ?? computeFunnel;
  const range = parseDateRange({ days: String(days) });

  const loadCampaigns = async () => {
    const campaignRows = await dbHandle
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.siteId, siteId), isNull(campaigns.archivedAt)))
      .orderBy(desc(campaigns.createdAt))
      .limit(20);

    if (campaignRows.length === 0) return [];

    const campaignIds = campaignRows.map((c) => c.id);
    const [sessionByCampaign, convAgg] = await Promise.all([
      dbHandle.execute(sql`
        SELECT
          c.id AS campaign_id,
          COUNT(DISTINCT s.visitor_id) AS visitors,
          COUNT(*) AS sessions
        FROM campaigns c
        INNER JOIN sessions s
          ON s.site_id = c.site_id
          AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
          AND s.utm_source = c.utm_source
          AND (NULLIF(BTRIM(COALESCE(c.utm_medium, '')), '') IS NULL OR s.utm_medium = BTRIM(c.utm_medium))
          AND (NULLIF(BTRIM(COALESCE(c.utm_campaign, '')), '') IS NULL OR s.utm_campaign = BTRIM(c.utm_campaign))
          AND (NULLIF(BTRIM(COALESCE(c.utm_term, '')), '') IS NULL OR s.utm_term = BTRIM(c.utm_term))
          AND (NULLIF(BTRIM(COALESCE(c.utm_content, '')), '') IS NULL OR s.utm_content = BTRIM(c.utm_content))
        WHERE c.site_id = ${siteId}
          AND c.id IN (${sql.join(
            campaignIds.map((id) => sql`${id}`),
            sql`, `,
          )})
        GROUP BY c.id
      `) as Promise<Array<Record<string, unknown>>>,
      dbHandle.execute(sql`
        SELECT
          COALESCE(sc.first_utm_source, '') AS utm_source,
          COALESCE(sc.first_utm_medium, '') AS utm_medium,
          COALESCE(sc.first_utm_campaign, '') AS utm_campaign,
          COUNT(*) AS conversions,
          COALESCE(SUM(ch.amount_cents), 0) AS revenue
        FROM stripe_charges ch
        INNER JOIN stripe_customers sc
          ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
        WHERE ch.site_id = ${siteId}
          AND ch.status = 'succeeded'
          AND sc.first_utm_source IS NOT NULL AND sc.first_utm_source != ''
          AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
        GROUP BY utm_source, utm_medium, utm_campaign
      `) as Promise<Array<Record<string, unknown>>>,
    ]);

    const sessionMap = new Map<number, { visitors: number; sessions: number }>();
    for (const row of sessionByCampaign) {
      sessionMap.set(Number(row.campaign_id), {
        visitors: Number(row.visitors ?? 0),
        sessions: Number(row.sessions ?? 0),
      });
    }

    return campaignRows.map((c) => {
      const stats = sessionMap.get(c.id) ?? { visitors: 0, sessions: 0 };
      const visitors = stats.visitors;
      const sessions = stats.sessions;
      let conversions = 0;
      let revenueCents = 0;
      for (const v of convAgg) {
        if (v.utm_source !== (c.utmSource ?? '')) continue;
        if (c.utmMedium && v.utm_medium !== c.utmMedium) continue;
        if (c.utmCampaign && v.utm_campaign !== c.utmCampaign) continue;
        conversions += Number(v.conversions ?? 0);
        revenueCents += Number(v.revenue ?? 0);
      }
      const flat = {
        destination: c.destination,
        utm_source: c.utmSource,
        utm_medium: c.utmMedium,
        utm_campaign: c.utmCampaign,
        utm_term: c.utmTerm,
        utm_content: c.utmContent,
      };
      return {
        id: c.id,
        label: c.label,
        destination: c.destination,
        url: buildCampaignUrl(flat as Parameters<typeof buildCampaignUrl>[0]),
        utm_source: c.utmSource,
        utm_medium: c.utmMedium,
        utm_campaign: c.utmCampaign,
        visitors,
        sessions,
        conversions,
        revenue_cents: revenueCents,
        conv_rate: sessions > 0 ? conversions / sessions : 0,
      };
    });
  };

  const loadFunnels = async () => {
    const rows = await dbHandle
      .select()
      .from(funnels)
      .where(and(eq(funnels.siteId, siteId), isNull(funnels.archivedAt)))
      .orderBy(desc(funnels.createdAt))
      .limit(10);

    const computeOne = async (f: (typeof rows)[number]) => {
      const normalized = normalizeSteps(f.steps ?? []);
      const { results, truncated } = normalized
        ? await computeFunnelImpl(siteId, normalized, range)
        : { results: [], truncated: false };
      const entry = results[0]?.visitors ?? 0;
      const finalCount = results[results.length - 1]?.visitors ?? 0;
      return {
        id: f.id,
        label: f.label,
        step_count: normalized?.length ?? 0,
        entry_visitors: entry,
        final_visitors: finalCount,
        overall_conv: entry > 0 ? finalCount / entry : 0,
        truncated,
        steps: results.map((step) => ({
          index: step.index,
          type: step.type,
          value: step.value,
          ...(step.label ? { label: step.label } : {}),
          visitors: step.visitors,
          conv_from_first: step.conv_from_first,
          conv_from_prev: step.conv_from_prev,
        })),
      };
    };

    const out: Awaited<ReturnType<typeof computeOne>>[] = [];
    const concurrency = 4;
    for (let i = 0; i < rows.length; i += concurrency) {
      const batch = await Promise.all(rows.slice(i, i + concurrency).map(computeOne));
      out.push(...batch);
    }
    return out;
  };

  const loadAttributionHealth = async () => {
    const [siteRow] = (await dbHandle.execute(
      sql`SELECT domain, allowed_origins FROM sites WHERE id = ${siteId} AND org_id = ${tdb.orgId} LIMIT 1`,
    )) as Array<{ domain: string | null; allowed_origins: string | null }>;
    const siteMeta = {
      domain: siteRow?.domain ?? null,
      allowedOrigins: parseAllowedOrigins(siteRow?.allowed_origins),
    };
    const customerPolluted = buildPollutedReferrerConditionSql(
      sql`first_referrer_domain`,
      siteMeta,
    );
    const sessionPolluted = buildPollutedReferrerConditionSql(sql`referrer_domain`, siteMeta);

    const rows = (await dbHandle.execute(sql`
      WITH c AS (
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE first_visitor_id IS NOT NULL) AS with_first_visitor,
          COUNT(*) FILTER (WHERE first_utm_source IS NOT NULL) AS with_first_utm,
          COUNT(*) FILTER (
            WHERE first_referrer_domain IS NOT NULL
              AND first_referrer_domain != ''
              AND NOT ${customerPolluted}
          ) AS with_clean_first_referrer
        FROM stripe_customers
        WHERE site_id = ${siteId}
      ),
      s AS (
        SELECT
          COUNT(*) FILTER (WHERE referrer_domain IS NOT NULL AND referrer_domain != '') AS sessions_with_referrer,
          COUNT(*) FILTER (
            WHERE referrer_domain IS NOT NULL
              AND referrer_domain != ''
              AND ${sessionPolluted}
          ) AS sessions_polluted_referrer
        FROM sessions
        WHERE site_id = ${siteId}
          AND started_at >= NOW() - make_interval(days => ${days})
      ),
      e AS (
        SELECT COUNT(*) AS total
        FROM visitor_emails
        WHERE site_id = ${siteId}
      ),
      m AS (
        SELECT COUNT(*) AS matchable
        FROM stripe_customers sc
        WHERE sc.site_id = ${siteId}
          AND sc.first_visitor_id IS NULL
          AND sc.email_hash IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM visitor_emails ve
            WHERE ve.site_id = ${siteId}
              AND ve.email_hash = sc.email_hash
          )
      )
      SELECT
        c.total::int AS customers_total,
        c.with_first_visitor::int AS with_first_visitor,
        c.with_first_utm::int AS with_first_utm,
        c.with_clean_first_referrer::int AS with_clean_first_referrer,
        s.sessions_with_referrer::int AS sessions_with_referrer,
        s.sessions_polluted_referrer::int AS sessions_polluted_referrer,
        e.total::int AS visitor_emails_total,
        m.matchable::int AS matchable_unattributed
      FROM c, s, e, m
    `)) as Array<{
      customers_total: number;
      with_first_visitor: number;
      with_first_utm: number;
      with_clean_first_referrer: number;
      sessions_with_referrer: number;
      sessions_polluted_referrer: number;
      visitor_emails_total: number;
      matchable_unattributed: number;
    }>;

    const row = rows[0];
    const roundPct = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : 0;

    return {
      customers_total: Number(row?.customers_total ?? 0),
      with_first_visitor: Number(row?.with_first_visitor ?? 0),
      with_first_utm: Number(row?.with_first_utm ?? 0),
      with_clean_first_referrer: Number(row?.with_clean_first_referrer ?? 0),
      polluted_self_referrer_pct: roundPct(
        Number(row?.sessions_polluted_referrer ?? 0),
        Number(row?.sessions_with_referrer ?? 0),
      ),
      visitor_emails_total: Number(row?.visitor_emails_total ?? 0),
      matchable_unattributed: Number(row?.matchable_unattributed ?? 0),
    };
  };

  const [campaignItems, funnelItems, attributionHealth] = await Promise.all([
    loadCampaigns().catch(() => []),
    loadFunnels().catch(() => []),
    loadAttributionHealth().catch(() => null),
  ]);

  return {
    siteId,
    window_days: days,
    window: { from: range.from, to: range.to },
    campaigns: campaignItems,
    funnels: funnelItems,
    attribution_health: attributionHealth,
  };
}

export type CreateSafeSocialDraftResult =
  | {
      ok: true;
      post: Awaited<ReturnType<TenantDB['createSiteSocialDraft']>>['post'];
    }
  | {
      ok: false;
      code: 'outbound_safety_blocked';
      message: string;
      safety: InboxOutboundSafetyResult;
    };

export async function createSafeSocialDraft(
  tdb: TenantDB,
  input: {
    siteId: number;
    platform?: 'x' | 'youtube';
    tweets: string[];
    campaignSlug?: string;
  },
  deps: Pick<OpsPulseDeps, 'db' | 'resolveSiteForbiddenTermsFn'> = {},
): Promise<CreateSafeSocialDraftResult> {
  await tdb.assertSiteInOrg(input.siteId);
  const site = (await tdb.siteWithSignals(input.siteId)) as {
    id: number;
    domain: string;
  } | null;
  if (!site) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const dbHandle = deps.db ?? systemDb;
  const resolveForbidden = deps.resolveSiteForbiddenTermsFn ?? resolveSiteForbiddenTerms;
  const forbiddenTerms = await resolveForbidden(dbHandle, input.siteId);

  const combinedFlags = new Set<string>();
  const combinedDetails: InboxOutboundSafetyResult['details'] = [];
  for (const item of input.tweets) {
    const safety = checkInboxOutboundSafety({
      body: item,
      visibility: 'public_group',
      siteDomain: site.domain,
      forbiddenTerms,
    });
    if (safety.blocked) {
      for (const flag of safety.safetyFlags) combinedFlags.add(flag);
      for (const detail of safety.details) combinedDetails.push(detail);
    }
  }

  if (combinedFlags.size > 0) {
    return {
      ok: false,
      code: 'outbound_safety_blocked',
      message: 'Social draft blocked by outbound safety guardrails.',
      safety: {
        ok: false,
        blocked: true,
        safetyFlags: [...combinedFlags],
        details: combinedDetails,
      },
    };
  }

  const { post } = await tdb.createSiteSocialDraft(input.siteId, {
    tweets: input.tweets,
    platform: input.platform ?? 'x',
    createdBy: 'user',
    ...(input.campaignSlug ? { campaignSlug: input.campaignSlug } : {}),
  });

  return { ok: true, post };
}

export async function buildSupportThreadResult(
  tdb: TenantDB,
  siteId: number,
  threadId: number,
  includeCustomerDossier: boolean,
  deps: Pick<OpsPulseDeps, 'db' | 'getThreadFn' | 'queryCustomerDossierFn'> = {},
) {
  await tdb.assertSiteInOrg(siteId);
  const getThreadFn = deps.getThreadFn ?? getThread;
  const result = await getThreadFn(siteId, threadId);
  if (!result) return null;

  if (!includeCustomerDossier) {
    const { customer_dossier: _omit, ...rest } = result;
    return rest;
  }

  let customerDossier = result.customer_dossier ?? null;
  if (!customerDossier) {
    const inbound = result.messages.find((m) => m.direction === 'inbound');
    const tgUserIdRaw = (result.thread as { tg_user_id?: number | string | null }).tg_user_id;
    const tgUserId = tgUserIdRaw != null ? Number(tgUserIdRaw) : null;
    if (inbound?.from_email || (tgUserId != null && Number.isSafeInteger(tgUserId))) {
      try {
        const queryDossierFn = deps.queryCustomerDossierFn ?? queryCustomerDossier;
        customerDossier = await queryDossierFn(deps.db ?? systemDb, {
          siteId,
          senderEmail: inbound?.from_email ?? null,
          tgUserId: tgUserId != null && Number.isSafeInteger(tgUserId) ? tgUserId : null,
          currentThreadId: threadId,
        });
      } catch {
        customerDossier = null;
      }
    }
  }

  return {
    ...result,
    customer_dossier: customerDossier,
  };
}

export type CreateSafeDraftResult =
  | {
      ok: true;
      draft: {
        id: number;
        siteId: number;
        threadId: number;
        approvalStatus: string;
        source: string;
        safetyFlags: string[];
        createdAt: string;
      };
    }
  | {
      ok: false;
      code: 'thread_not_found' | 'outbound_safety_blocked';
      message: string;
      safety?: InboxOutboundSafetyResult;
    };

export async function createSafeSupportDraft(
  tdb: TenantDB,
  input: {
    siteId: number;
    threadId: number;
    bodyText: string;
    investigationSummary?: string;
    authorLegacyUserId: number | null;
  },
  deps: Pick<
    OpsPulseDeps,
    'db' | 'resolveTelegramThreadSafetyContextFn' | 'resolveSiteForbiddenTermsFn'
  > = {},
): Promise<CreateSafeDraftResult> {
  await tdb.assertSiteInOrg(input.siteId);
  const dbHandle = deps.db ?? systemDb;

  const [siteRow] = await dbHandle
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, tdb.orgId)))
    .limit(1);
  if (!siteRow) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const [threadRow] = await dbHandle
    .select({
      id: inboxThreads.id,
      channel: inboxThreads.channel,
      visibility: inboxThreads.visibility,
      tgBotId: inboxThreads.tgBotId,
      tgUsername: inboxThreads.tgUsername,
    })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
    .limit(1);
  if (!threadRow) {
    return {
      ok: false,
      code: 'thread_not_found',
      message: 'Support thread not found for this product.',
    };
  }

  const resolveTg = deps.resolveTelegramThreadSafetyContextFn ?? resolveTelegramThreadSafetyContext;
  const tgSafetyCtx =
    threadRow.channel === 'telegram'
      ? await resolveTg(dbHandle, {
          siteId: input.siteId,
          threadId: input.threadId,
          tgBotId: threadRow.tgBotId ?? null,
          tgUsername: threadRow.tgUsername ?? null,
        })
      : null;
  const resolveForbidden = deps.resolveSiteForbiddenTermsFn ?? resolveSiteForbiddenTerms;
  const forbiddenTerms = await resolveForbidden(
    dbHandle,
    input.siteId,
    tgSafetyCtx?.forbiddenTerms,
  );

  // Scan the customer-visible reply text BEFORE adding the internal investigation marker.
  const safety = checkInboxOutboundSafety({
    body: input.bodyText,
    channel: (threadRow.channel as InboxChannel) ?? 'email',
    visibility: (threadRow.visibility as InboxVisibility) ?? 'private',
    siteDomain: siteRow.domain,
    tgUsername: threadRow.tgUsername,
    allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
    forbiddenTerms,
  });

  if (safety.blocked) {
    return {
      ok: false,
      code: 'outbound_safety_blocked',
      message: 'Draft blocked by outbound safety guardrails.',
      safety,
    };
  }

  const storedBody = input.investigationSummary?.trim()
    ? formatMikaDraftEnvelope(input.investigationSummary, input.bodyText)
    : input.bodyText.trim();

  // inbox_drafts_source_ck only allows ('human', 'agent_daemon', 'cli').
  const [created] = await dbHandle
    .insert(inboxDrafts)
    .values({
      siteId: input.siteId,
      threadId: input.threadId,
      authorUserId: input.authorLegacyUserId,
      bodyText: storedBody,
      source: 'cli',
      approvalStatus: 'pending_approval',
      safetyFlagsJson: [],
    })
    .returning();

  return {
    ok: true,
    draft: {
      id: created!.id,
      siteId: created!.siteId,
      threadId: created!.threadId,
      approvalStatus: created!.approvalStatus,
      source: created!.source,
      safetyFlags: [],
      createdAt: created!.createdAt.toISOString(),
    },
  };
}

export type ManagePendingDraftResult =
  | {
      ok: true;
      draftId: number;
      approvalStatus: string;
      updatedBody: boolean;
    }
  | {
      ok: false;
      code:
        | 'draft_not_found'
        | 'draft_already_sent'
        | 'draft_conflict'
        | 'body_text_required'
        | 'outbound_safety_blocked';
      message: string;
      safety?: InboxOutboundSafetyResult;
    };

/**
 * App-only pending draft manager. Allows editing or discarding pending drafts
 * with optimistic concurrency protection; never approves or sends outbound
 * messages over OAuth.
 */
export async function managePendingSupportDraft(
  tdb: TenantDB,
  input: {
    siteId: number;
    threadId: number;
    draftId: number;
    action: 'edit' | 'reject';
    bodyText?: string;
    expectedBodySha256?: string;
    actorEmail?: string | null;
  },
  deps: Pick<
    OpsPulseDeps,
    'db' | 'resolveTelegramThreadSafetyContextFn' | 'resolveSiteForbiddenTermsFn'
  > = {},
): Promise<ManagePendingDraftResult> {
  await tdb.assertSiteInOrg(input.siteId);
  const dbHandle = deps.db ?? systemDb;

  const [siteRow] = await dbHandle
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, tdb.orgId)))
    .limit(1);
  if (!siteRow) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const [threadRow] = await dbHandle
    .select({
      id: inboxThreads.id,
      channel: inboxThreads.channel,
      visibility: inboxThreads.visibility,
      tgBotId: inboxThreads.tgBotId,
      tgUsername: inboxThreads.tgUsername,
    })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
    .limit(1);
  if (!threadRow) {
    return { ok: false, code: 'draft_not_found', message: 'Draft thread not found.' };
  }

  const [draftRow] = await dbHandle
    .select()
    .from(inboxDrafts)
    .where(
      and(
        eq(inboxDrafts.id, input.draftId),
        eq(inboxDrafts.threadId, input.threadId),
        eq(inboxDrafts.siteId, input.siteId),
        eq(inboxDrafts.approvalStatus, 'pending_approval'),
        isNull(inboxDrafts.sentAt),
      ),
    )
    .limit(1);
  if (!draftRow) {
    return { ok: false, code: 'draft_not_found', message: 'Pending draft not found.' };
  }

  const parsedExisting = parseMikaDraftBody(draftRow.bodyText);
  if (input.expectedBodySha256) {
    const rawHash = sha256Hex(draftRow.bodyText);
    const bodyHash = sha256Hex(parsedExisting.bodyText);
    if (input.expectedBodySha256 !== rawHash && input.expectedBodySha256 !== bodyHash) {
      return {
        ok: false,
        code: 'draft_conflict',
        message: 'Draft was updated by another operator. Refresh before applying changes.',
      };
    }
  }

  if (input.action === 'reject') {
    const updatedRows = await dbHandle
      .update(inboxDrafts)
      .set({ approvalStatus: 'rejected' })
      .where(
        and(
          eq(inboxDrafts.id, draftRow.id),
          eq(inboxDrafts.threadId, input.threadId),
          eq(inboxDrafts.siteId, input.siteId),
          eq(inboxDrafts.approvalStatus, 'pending_approval'),
          eq(inboxDrafts.bodyText, draftRow.bodyText),
          isNull(inboxDrafts.sentAt),
        ),
      )
      .returning({ id: inboxDrafts.id });
    if (updatedRows.length === 0) {
      return {
        ok: false,
        code: 'draft_conflict',
        message: 'Draft state changed before rejection completed. Refresh and try again.',
      };
    }
    return {
      ok: true,
      draftId: draftRow.id,
      approvalStatus: 'rejected',
      updatedBody: false,
    };
  }

  const candidateBody = input.bodyText?.trim() ?? '';
  if (!candidateBody) {
    return {
      ok: false,
      code: 'body_text_required',
      message: 'Draft reply text is required.',
    };
  }

  const resolveTg = deps.resolveTelegramThreadSafetyContextFn ?? resolveTelegramThreadSafetyContext;
  const tgSafetyCtx =
    threadRow.channel === 'telegram'
      ? await resolveTg(dbHandle, {
          siteId: input.siteId,
          threadId: input.threadId,
          tgBotId: threadRow.tgBotId ?? null,
          tgUsername: threadRow.tgUsername ?? null,
        })
      : null;
  const resolveForbidden = deps.resolveSiteForbiddenTermsFn ?? resolveSiteForbiddenTerms;
  const forbiddenTerms = await resolveForbidden(
    dbHandle,
    input.siteId,
    tgSafetyCtx?.forbiddenTerms,
  );

  const safety = checkInboxOutboundSafety({
    body: candidateBody,
    channel: (threadRow.channel as InboxChannel) ?? 'email',
    visibility: (threadRow.visibility as InboxVisibility) ?? 'private',
    siteDomain: siteRow.domain,
    tgUsername: threadRow.tgUsername,
    allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
    forbiddenTerms,
  });

  if (safety.blocked) {
    return {
      ok: false,
      code: 'outbound_safety_blocked',
      message: 'Draft blocked by outbound safety guardrails.',
      safety,
    };
  }

  const storedBody = parsedExisting.investigationSummary
    ? formatMikaDraftEnvelope(parsedExisting.investigationSummary, candidateBody)
    : candidateBody;
  const updatedRows = await dbHandle
    .update(inboxDrafts)
    .set({ bodyText: storedBody, bodyHtml: null, safetyFlagsJson: [] })
    .where(
      and(
        eq(inboxDrafts.id, draftRow.id),
        eq(inboxDrafts.threadId, input.threadId),
        eq(inboxDrafts.siteId, input.siteId),
        eq(inboxDrafts.approvalStatus, 'pending_approval'),
        eq(inboxDrafts.bodyText, draftRow.bodyText),
        isNull(inboxDrafts.sentAt),
      ),
    )
    .returning({ id: inboxDrafts.id });
  if (updatedRows.length === 0) {
    return {
      ok: false,
      code: 'draft_conflict',
      message: 'Draft state changed before edit completed. Refresh and try again.',
    };
  }
  return {
    ok: true,
    draftId: draftRow.id,
    approvalStatus: 'pending_approval',
    updatedBody: true,
  };
}
