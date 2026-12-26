import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  agentRuntimes,
  emailProviderConnections,
  emailSiteChannels,
  gscSiteConnections,
  gscSiteLinks,
  gscWorkspaceConnections,
  opsIssues,
  siteAgentPolicies,
  siteContextNodes,
  siteIntegrations,
  siteProfiles,
  sites,
  telegramBots,
} from '@/db/schema';
import { AGENT_RUNTIME_STALE_MS, isAutoDraftEnabledByPolicy } from '@/lib/agent-jobs';
import { isFactStale } from '@/lib/facts';
import { featureAllowedForOrgId } from '@/lib/features/request-gate';
import { parseMikaDraftBody } from '@/lib/mika-draft-body';
import { sortPortfolioProductsByMode } from '@/lib/portfolio-scale';
import { stripeOwnershipScopeCondition } from '@/lib/stripe-ownership-scope';
import { utcDayKey } from '@/lib/utc-day';
import type { TenantScope } from './internal';

export type PortfolioOverviewSummary = {
  total_products: number;
  net_revenue_30d_cents: number;
  gross_revenue_30d_cents: number;
  mrr_cents: number;
  charge_count_30d: number;
  unread_threads: number;
  open_threads: number;
  pending_approvals_count: number;
  open_issues_count: number;
  critical_issues_count: number;
  in_progress_issues_count: number;
  verifying_issues_count: number;
  online_runtimes: number;
  total_runtimes: number;
};

export type PortfolioProductHealth = {
  id: number;
  name: string;
  domain: string;
  logo_url: string | null;
  net_revenue_30d_cents: number;
  gross_revenue_30d_cents: number;
  mrr_cents: number;
  charge_count_30d: number;
  has_payments: boolean;
  visitors_7d: number;
  pageviews_7d: number;
  gsc_clicks_30d: number;
  gsc_impressions_30d: number;
  has_tracker: boolean;
  has_gsc: boolean;
  open_threads: number;
  unread_threads: number;
  pending_approvals: number;
  open_issues_count: number;
  critical_issues_count: number;
  warning_issues_count: number;
  oauth_health: 'ok' | 'error' | 'unconfigured';
  email_health: 'ok' | 'error' | 'unconfigured';
  telegram_health: 'ok' | 'error' | 'paused' | 'unconfigured';
  daemon_health: 'online' | 'offline' | 'unconfigured';
  fact_sheet_health: 'ok' | 'stale' | 'empty';
  setup_completed: number;
  setup_total: 4;
  auto_draft_enabled: boolean;
};

export type PortfolioPendingApprovalItem = {
  draft_id: number;
  thread_id: number;
  site_id: number;
  site_name: string;
  site_domain: string;
  site_logo_url: string | null;
  channel: 'email' | 'telegram';
  visibility: 'private' | 'public_group';
  subject: string | null;
  customer_label: string;
  customer_email: string | null;
  draft_preview: string;
  draft_body: string;
  investigation_summary: string | null;
  latest_inbound_text: string | null;
  draft_source: string;
  safety_flags: string[];
  created_at: string;
};

export type PortfolioOverviewPayload = {
  summary: PortfolioOverviewSummary;
  products: PortfolioProductHealth[];
  pending_approvals: PortfolioPendingApprovalItem[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function isUnhealthyStatus(status: string | null | undefined): boolean {
  return status === 'fail' || status === 'error';
}

export async function getWorkspacePortfolioOverview(
  ctx: TenantScope,
  now: Date = new Date(),
): Promise<PortfolioOverviewPayload> {
  const [siteRows, runtimeRows, inboxEnabled] = await Promise.all([
    ctx.db
      .select({
        id: sites.id,
        name: sites.name,
        domain: sites.domain,
        logoUrl: siteProfiles.logoUrl,
        hasLegacyStripe: sql<boolean>`(${sites.stripeSecretKey} IS NOT NULL)`,
        hasAllowlist: sql<boolean>`(${sites.allowedOrigins} IS NOT NULL AND TRIM(${sites.allowedOrigins}) <> '')`,
      })
      .from(sites)
      .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
      .where(and(eq(sites.orgId, ctx.orgId), isNull(sites.archivedAt))),
    ctx.db
      .select({
        id: agentRuntimes.id,
        status: agentRuntimes.status,
        lastHeartbeatAt: agentRuntimes.lastHeartbeatAt,
      })
      .from(agentRuntimes)
      .where(eq(agentRuntimes.orgId, ctx.orgId)),
    featureAllowedForOrgId('unified_inbox', ctx.orgId),
  ]);

  const onlineCutoffMs = now.getTime() - AGENT_RUNTIME_STALE_MS;
  const totalRuntimes = runtimeRows.length;
  const onlineRuntimes = runtimeRows.filter(
    (r) => r.status === 'online' && r.lastHeartbeatAt.getTime() >= onlineCutoffMs,
  ).length;
  const daemonHealth: 'online' | 'offline' | 'unconfigured' =
    totalRuntimes === 0 ? 'unconfigured' : onlineRuntimes > 0 ? 'online' : 'offline';

  if (siteRows.length === 0) {
    return {
      summary: {
        total_products: 0,
        net_revenue_30d_cents: 0,
        gross_revenue_30d_cents: 0,
        mrr_cents: 0,
        charge_count_30d: 0,
        unread_threads: 0,
        open_threads: 0,
        pending_approvals_count: 0,
        open_issues_count: 0,
        critical_issues_count: 0,
        in_progress_issues_count: 0,
        verifying_issues_count: 0,
        online_runtimes: onlineRuntimes,
        total_runtimes: totalRuntimes,
      },
      products: [],
      pending_approvals: [],
    };
  }

  const siteIds = siteRows.map((s) => s.id);
  const siteIdArraySql = sql`ARRAY[${sql.join(
    siteIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::int[]`;

  const thirtyDaysAgoIso = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const sevenDaysAgoIso = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const gscFromDay = utcDayKey(new Date(now.getTime() - 30 * DAY_MS));
  const nowIso = now.toISOString();

  const scopeCharge = stripeOwnershipScopeCondition(sql.raw('c.site_id'), 'c', {
    table: 'charges',
  });
  const scopeRefund = stripeOwnershipScopeCondition(sql.raw('r.site_id'), 'r', {
    table: 'refunds',
  });
  const scopeSub = stripeOwnershipScopeCondition(sql.raw('sub.site_id'), 'sub');
  const pendingApprovalWhereSql = sql`
    d.site_id = ANY(${siteIdArraySql})
      AND d.approval_status = 'pending_approval'
      AND d.sent_at IS NULL
      AND it.status NOT IN ('closed', 'spam')
      AND NOT EXISTS (
        SELECT 1
        FROM inbox_messages om
        LEFT JOIN inbox_outbound_deliveries od ON od.message_id = om.id
        WHERE om.thread_id = it.id
          AND om.direction = 'outbound'
          AND om.received_at >= d.created_at
          AND COALESCE(od.status, 'sent') <> 'failed'
          AND COALESCE(od.provider_event_status, '') NOT IN ('bounced', 'failed')
      )
  `;

  const [
    chargeAggRows,
    refundAggRows,
    mrrAggRows,
    paymentIntegrationRows,
    sessionAggRows,
    pageviewAggRows,
    gscAggRows,
    gscLinkRows,
    gscWsRows,
    gscLegacyRows,
    emailChannelRows,
    telegramBotRows,
    factRows,
    policyRows,
    inboxAggRows,
    pendingApprovalCountRows,
    pendingApprovalRows,
    issueAggRows,
  ] = await Promise.all([
    ctx.exec<{
      site_id: number;
      gross_cents_30d: number | string;
      charge_count_30d: number | string;
      has_any_charge: boolean;
    }>(sql`
      SELECT c.site_id,
        COALESCE(SUM(CASE WHEN c.captured_at >= ${thirtyDaysAgoIso}::timestamptz THEN c.amount_cents ELSE 0 END), 0) AS gross_cents_30d,
        COUNT(CASE WHEN c.captured_at >= ${thirtyDaysAgoIso}::timestamptz THEN 1 END)::int AS charge_count_30d,
        TRUE AS has_any_charge
      FROM stripe_charges c
      INNER JOIN sites s ON s.id = c.site_id AND s.org_id = ${ctx.orgId}
      WHERE c.site_id = ANY(${siteIdArraySql})
        AND c.status = 'succeeded'${scopeCharge}
      GROUP BY c.site_id
    `),
    ctx.exec<{
      site_id: number;
      refund_cents_30d: number | string;
      dispute_withdrawn_30d: number | string;
      dispute_reversed_30d: number | string;
    }>(sql`
      SELECT r.site_id,
        COALESCE(SUM(CASE WHEN r.kind = 'refund' AND (r.status = 'succeeded' OR r.status IS NULL) THEN r.amount_cents ELSE 0 END), 0) AS refund_cents_30d,
        COALESCE(SUM(CASE WHEN r.kind = 'dispute_withdrawn' THEN r.amount_cents ELSE 0 END), 0) AS dispute_withdrawn_30d,
        COALESCE(SUM(CASE WHEN r.kind = 'dispute_reversed' THEN r.amount_cents ELSE 0 END), 0) AS dispute_reversed_30d
      FROM stripe_refunds r
      INNER JOIN sites s ON s.id = r.site_id AND s.org_id = ${ctx.orgId}
      WHERE r.site_id = ANY(${siteIdArraySql})
        AND r.created_at >= ${thirtyDaysAgoIso}::timestamptz${scopeRefund}
      GROUP BY r.site_id
    `),
    ctx.exec<{
      site_id: number;
      mrr_cents: number | string;
    }>(sql`
      SELECT sub.site_id,
        COALESCE(SUM(CASE WHEN sub.status = 'active' THEN sub.mrr_cents ELSE 0 END), 0) AS mrr_cents
      FROM stripe_subscriptions sub
      INNER JOIN sites s ON s.id = sub.site_id AND s.org_id = ${ctx.orgId}
      WHERE sub.site_id = ANY(${siteIdArraySql})
        AND sub.status IS DISTINCT FROM 'detached'${scopeSub}
      GROUP BY sub.site_id
    `),
    ctx.db
      .select({ siteId: siteIntegrations.siteId })
      .from(siteIntegrations)
      .where(
        and(
          eq(siteIntegrations.orgId, ctx.orgId),
          inArray(siteIntegrations.siteId, siteIds),
          eq(siteIntegrations.providerType, 'payments'),
          eq(siteIntegrations.status, 'active'),
        ),
      ),
    ctx.exec<{
      site_id: number;
      visitors_7d: number | string;
      has_any_session: boolean;
    }>(sql`
      SELECT se.site_id,
        COUNT(DISTINCT CASE WHEN se.started_at >= ${sevenDaysAgoIso}::timestamptz THEN se.visitor_id END)::int AS visitors_7d,
        TRUE AS has_any_session
      FROM sessions se
      INNER JOIN sites s ON s.id = se.site_id AND s.org_id = ${ctx.orgId}
      WHERE se.site_id = ANY(${siteIdArraySql})
      GROUP BY se.site_id
    `),
    ctx.exec<{
      site_id: number;
      pageviews_7d: number | string;
    }>(sql`
      SELECT pv.site_id,
        COUNT(*)::int AS pageviews_7d
      FROM page_views pv
      INNER JOIN sites s ON s.id = pv.site_id AND s.org_id = ${ctx.orgId}
      WHERE pv.site_id = ANY(${siteIdArraySql})
        AND pv.timestamp >= ${sevenDaysAgoIso}::timestamptz
      GROUP BY pv.site_id
    `),
    ctx.exec<{
      site_id: number;
      clicks_30d: number | string;
      impressions_30d: number | string;
    }>(sql`
      SELECT gd.site_id,
        COALESCE(SUM(gd.clicks), 0)::int AS clicks_30d,
        COALESCE(SUM(gd.impressions), 0)::int AS impressions_30d
      FROM gsc_daily_totals gd
      INNER JOIN sites s ON s.id = gd.site_id AND s.org_id = ${ctx.orgId}
      WHERE gd.site_id = ANY(${siteIdArraySql})
        AND gd.date >= ${gscFromDay}
      GROUP BY gd.site_id
    `),
    ctx.db
      .select({
        siteId: gscSiteLinks.siteId,
        status: gscSiteLinks.status,
        workspaceConnectionId: gscSiteLinks.workspaceConnectionId,
      })
      .from(gscSiteLinks)
      .where(and(eq(gscSiteLinks.orgId, ctx.orgId), inArray(gscSiteLinks.siteId, siteIds))),
    ctx.db
      .select({
        id: gscWorkspaceConnections.id,
        status: gscWorkspaceConnections.status,
        lastHealthStatus: gscWorkspaceConnections.lastHealthStatus,
      })
      .from(gscWorkspaceConnections)
      .where(eq(gscWorkspaceConnections.orgId, ctx.orgId)),
    ctx.db
      .select({
        siteId: gscSiteConnections.siteId,
        status: gscSiteConnections.status,
        lastError: gscSiteConnections.lastError,
      })
      .from(gscSiteConnections)
      .where(inArray(gscSiteConnections.siteId, siteIds)),
    ctx.db
      .select({
        siteId: emailSiteChannels.siteId,
        channelStatus: emailSiteChannels.status,
        channelHealth: emailSiteChannels.lastHealthStatus,
        connStatus: emailProviderConnections.status,
        connHealth: emailProviderConnections.lastHealthStatus,
      })
      .from(emailSiteChannels)
      .innerJoin(
        emailProviderConnections,
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      )
      .where(
        and(
          eq(emailSiteChannels.orgId, ctx.orgId),
          inArray(emailSiteChannels.siteId, siteIds),
          ne(emailSiteChannels.status, 'disabled'),
        ),
      ),
    ctx.db
      .select({
        siteId: telegramBots.siteId,
        status: telegramBots.status,
      })
      .from(telegramBots)
      .where(and(eq(telegramBots.orgId, ctx.orgId), inArray(telegramBots.siteId, siteIds))),
    ctx.db
      .select({
        siteId: siteContextNodes.siteId,
        status: siteContextNodes.status,
        staleAfter: siteContextNodes.staleAfter,
      })
      .from(siteContextNodes)
      .where(
        and(
          inArray(siteContextNodes.siteId, siteIds),
          inArray(siteContextNodes.factKind, ['auto_derived', 'policy']),
          ne(siteContextNodes.status, 'archived'),
        ),
      ),
    ctx.db
      .select({
        siteId: siteAgentPolicies.siteId,
        enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson,
      })
      .from(siteAgentPolicies)
      .where(inArray(siteAgentPolicies.siteId, siteIds)),
    inboxEnabled
      ? ctx.exec<{
          site_id: number;
          open_threads: number | string;
          unread_threads: number | string;
        }>(sql`
          SELECT it.site_id,
            COALESCE(SUM(CASE WHEN it.status = 'open' THEN 1 ELSE 0 END), 0)::int AS open_threads,
            COALESCE(SUM(CASE WHEN it.unread_for_ops AND it.status <> 'closed' THEN 1 ELSE 0 END), 0)::int AS unread_threads
          FROM inbox_threads it
          INNER JOIN sites s ON s.id = it.site_id AND s.org_id = ${ctx.orgId}
          WHERE it.site_id = ANY(${siteIdArraySql})
          GROUP BY it.site_id
        `)
      : Promise.resolve([]),
    inboxEnabled
      ? ctx.exec<{
          site_id: number;
          pending_count: number | string;
        }>(sql`
          SELECT
            d.site_id,
            COUNT(*)::int AS pending_count
          FROM inbox_drafts d
          INNER JOIN inbox_threads it ON it.id = d.thread_id AND it.site_id = d.site_id
          INNER JOIN sites s ON s.id = d.site_id AND s.org_id = ${ctx.orgId} AND s.archived_at IS NULL
          WHERE ${pendingApprovalWhereSql}
          GROUP BY d.site_id
        `)
      : Promise.resolve([]),
    inboxEnabled
      ? ctx.exec<{
          draft_id: number;
          thread_id: number;
          site_id: number;
          site_name: string;
          site_domain: string;
          site_logo_url: string | null;
          channel: 'email' | 'telegram';
          visibility: 'private' | 'public_group';
          subject: string | null;
          tg_username: string | null;
          contact_email: string | null;
          contact_handle: string | null;
          contact_name: string | null;
          latest_inbound_text: string | null;
          body_text: string;
          draft_source: string | null;
          safety_flags_json: unknown;
          created_at: Date | string;
        }>(sql`
          SELECT
            d.id AS draft_id,
            d.thread_id,
            d.site_id,
            s.name AS site_name,
            s.domain AS site_domain,
            sp.logo_url AS site_logo_url,
            it.channel,
            it.visibility,
            it.subject,
            it.tg_username,
            (
              SELECT im.from_email FROM inbox_messages im
              WHERE im.thread_id = it.id AND im.direction = 'inbound'
              ORDER BY im.received_at DESC, im.id DESC
              LIMIT 1
            ) AS contact_email,
            (
              SELECT im.sender_handle FROM inbox_messages im
              WHERE im.thread_id = it.id AND im.direction = 'inbound'
              ORDER BY im.received_at DESC, im.id DESC
              LIMIT 1
            ) AS contact_handle,
            (
              SELECT im.from_name FROM inbox_messages im
              WHERE im.thread_id = it.id AND im.direction = 'inbound'
              ORDER BY im.received_at DESC, im.id DESC
              LIMIT 1
            ) AS contact_name,
            (
              SELECT COALESCE(NULLIF(TRIM(im.body_text), ''), im.snippet)
              FROM inbox_messages im
              WHERE im.thread_id = it.id AND im.direction = 'inbound'
              ORDER BY im.received_at DESC, im.id DESC
              LIMIT 1
            ) AS latest_inbound_text,
            d.body_text,
            d.source AS draft_source,
            d.safety_flags_json,
            d.created_at
          FROM inbox_drafts d
          INNER JOIN inbox_threads it ON it.id = d.thread_id AND it.site_id = d.site_id
          INNER JOIN sites s ON s.id = d.site_id AND s.org_id = ${ctx.orgId} AND s.archived_at IS NULL
          LEFT JOIN site_profiles sp ON sp.site_id = s.id
          WHERE ${pendingApprovalWhereSql}
          ORDER BY d.created_at DESC, d.id DESC
          LIMIT 100
        `)
      : Promise.resolve([]),
    ctx.exec<{
      site_id: number;
      open_count: number | string;
      critical_count: number | string;
      warning_count: number | string;
      in_progress_count: number | string;
      verifying_count: number | string;
    }>(sql`
      SELECT
        oi.site_id,
        COUNT(*) FILTER (
          WHERE oi.status = 'open'
            AND (oi.snoozed_until IS NULL OR oi.snoozed_until <= ${nowIso}::timestamptz)
        )::int AS open_count,
        COUNT(*) FILTER (
          WHERE oi.status = 'open'
            AND oi.severity = 'critical'
            AND (oi.snoozed_until IS NULL OR oi.snoozed_until <= ${nowIso}::timestamptz)
        )::int AS critical_count,
        COUNT(*) FILTER (
          WHERE oi.status = 'open'
            AND oi.severity = 'warning'
            AND (oi.snoozed_until IS NULL OR oi.snoozed_until <= ${nowIso}::timestamptz)
        )::int AS warning_count,
        COUNT(*) FILTER (WHERE oi.status = 'in_progress')::int AS in_progress_count,
        COUNT(*) FILTER (WHERE oi.status = 'verifying')::int AS verifying_count
      FROM ops_issues oi
      WHERE oi.org_id = ${ctx.orgId}
        AND oi.site_id = ANY(${siteIdArraySql})
        AND oi.status IN ('open', 'in_progress', 'verifying')
      GROUP BY oi.site_id
    `),
  ]);

  const chargesBySite = new Map(chargeAggRows.map((r) => [Number(r.site_id), r]));
  const refundsBySite = new Map(refundAggRows.map((r) => [Number(r.site_id), r]));
  const mrrBySite = new Map(mrrAggRows.map((r) => [Number(r.site_id), r]));
  const paymentsIntegrationSet = new Set(
    paymentIntegrationRows.map((r) => r.siteId).filter((id): id is number => id != null),
  );
  const sessionsBySite = new Map(sessionAggRows.map((r) => [Number(r.site_id), r]));
  const pageviewsBySite = new Map(pageviewAggRows.map((r) => [Number(r.site_id), r]));
  const gscBySite = new Map(gscAggRows.map((r) => [Number(r.site_id), r]));
  const gscLinkBySite = new Map(gscLinkRows.map((r) => [r.siteId, r]));
  const gscWsById = new Map(gscWsRows.map((c) => [c.id, c]));
  const gscLegacyBySite = new Map(gscLegacyRows.map((c) => [c.siteId, c]));

  const emailBySite = new Map<number, typeof emailChannelRows>();
  for (const row of emailChannelRows) {
    const list = emailBySite.get(row.siteId) ?? [];
    list.push(row);
    emailBySite.set(row.siteId, list);
  }

  const tgBySite = new Map<number, typeof telegramBotRows>();
  for (const row of telegramBotRows) {
    const list = tgBySite.get(row.siteId) ?? [];
    list.push(row);
    tgBySite.set(row.siteId, list);
  }

  const factsAggBySite = new Map<number, { total: number; stale: number }>();
  for (const row of factRows) {
    const agg = factsAggBySite.get(row.siteId) ?? { total: 0, stale: 0 };
    agg.total += 1;
    if (isFactStale(row.staleAfter ?? null, now) || row.status === 'stale') {
      agg.stale += 1;
    }
    factsAggBySite.set(row.siteId, agg);
  }

  const policyBySite = new Map(policyRows.map((p) => [p.siteId, p]));
  const inboxBySite = new Map(inboxAggRows.map((r) => [Number(r.site_id), r]));
  const issuesBySite = new Map(issueAggRows.map((r) => [Number(r.site_id), r]));

  const pendingApprovalsBySite = new Map<number, number>();
  let totalPendingApprovals = 0;
  for (const row of pendingApprovalCountRows) {
    const siteId = Number(row.site_id);
    const count = toNum(row.pending_count);
    pendingApprovalsBySite.set(siteId, count);
    totalPendingApprovals += count;
  }
  const pendingApprovals: PortfolioPendingApprovalItem[] = pendingApprovalRows.map((row) => {
    const siteId = Number(row.site_id);
    const safetyFlags = Array.isArray(row.safety_flags_json)
      ? row.safety_flags_json.filter((f): f is string => typeof f === 'string')
      : [];
    const customerEmail = row.contact_email?.trim() || null;
    const customerLabel =
      row.contact_handle?.trim() ||
      row.tg_username?.trim() ||
      row.contact_name?.trim() ||
      customerEmail ||
      'Customer';
    const parsed = parseMikaDraftBody(row.body_text ?? '');
    const draftBody = parsed.bodyText.trim();
    const preview = draftBody.replace(/\s+/g, ' ').trim().slice(0, 180);
    const latestInbound = row.latest_inbound_text?.trim()
      ? row.latest_inbound_text.trim().slice(0, 2000)
      : null;
    return {
      draft_id: Number(row.draft_id),
      thread_id: Number(row.thread_id),
      site_id: siteId,
      site_name: row.site_name,
      site_domain: row.site_domain,
      site_logo_url: row.site_logo_url ?? null,
      channel: row.channel,
      visibility: row.visibility,
      subject: row.subject ?? null,
      customer_label: customerLabel,
      customer_email: customerEmail,
      draft_preview: preview,
      draft_body: draftBody,
      investigation_summary: parsed.investigationSummary,
      latest_inbound_text: latestInbound,
      draft_source: row.draft_source?.trim() || 'human',
      safety_flags: safetyFlags,
      created_at:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(row.created_at).toISOString(),
    };
  });

  let totalNetRev30d = 0;
  let totalGrossRev30d = 0;
  let totalMrr = 0;
  let totalCharges30d = 0;
  let totalUnreadThreads = 0;
  let totalOpenThreads = 0;
  let totalOpenIssues = 0;
  let totalCriticalIssues = 0;
  let totalInProgressIssues = 0;
  let totalVerifyingIssues = 0;

  const products: PortfolioProductHealth[] = siteRows.map((site) => {
    const c = chargesBySite.get(site.id);
    const r = refundsBySite.get(site.id);
    const m = mrrBySite.get(site.id);
    const gross30d = toNum(c?.gross_cents_30d);
    const net30d =
      gross30d -
      toNum(r?.refund_cents_30d) -
      toNum(r?.dispute_withdrawn_30d) +
      toNum(r?.dispute_reversed_30d);
    const mrr = toNum(m?.mrr_cents);
    const chargeCount30d = toNum(c?.charge_count_30d);
    const hasPayments = Boolean(
      site.hasLegacyStripe || paymentsIntegrationSet.has(site.id) || c?.has_any_charge,
    );

    const sess = sessionsBySite.get(site.id);
    const pv = pageviewsBySite.get(site.id);
    const visitors7d = toNum(sess?.visitors_7d);
    const pageviews7d = toNum(pv?.pageviews_7d);
    const hasTracker = Boolean(site.hasAllowlist || sess?.has_any_session);

    const gsc = gscBySite.get(site.id);
    const gscLink = gscLinkBySite.get(site.id);
    const hasGsc = Boolean(gscLink && gscLink.status !== 'disabled');
    const gscClicks30d = toNum(gsc?.clicks_30d);
    const gscImpressions30d = toNum(gsc?.impressions_30d);

    let oauthHealth: 'ok' | 'error' | 'unconfigured' = 'unconfigured';
    if (hasGsc) {
      const wsConn =
        gscLink?.workspaceConnectionId != null
          ? gscWsById.get(gscLink.workspaceConnectionId)
          : undefined;
      const legacyConn =
        gscLink?.workspaceConnectionId == null ? gscLegacyBySite.get(site.id) : undefined;
      if (wsConn) {
        oauthHealth =
          wsConn.status === 'active' && !isUnhealthyStatus(wsConn.lastHealthStatus)
            ? 'ok'
            : 'error';
      } else if (legacyConn) {
        oauthHealth = legacyConn.status === 'active' && !legacyConn.lastError ? 'ok' : 'error';
      } else {
        oauthHealth = 'error';
      }
    }

    const siteEmails = emailBySite.get(site.id) ?? [];
    let emailHealth: 'ok' | 'error' | 'unconfigured' = 'unconfigured';
    if (siteEmails.length > 0) {
      const hasEmailErr = siteEmails.some(
        (e) =>
          e.channelStatus === 'error' ||
          isUnhealthyStatus(e.channelHealth) ||
          e.connStatus !== 'active' ||
          isUnhealthyStatus(e.connHealth),
      );
      emailHealth = hasEmailErr ? 'error' : 'ok';
    }

    const siteBots = tgBySite.get(site.id) ?? [];
    let telegramHealth: 'ok' | 'error' | 'paused' | 'unconfigured' = 'unconfigured';
    if (siteBots.length > 0) {
      if (siteBots.some((b) => b.status === 'error')) telegramHealth = 'error';
      else if (siteBots.some((b) => b.status === 'active')) telegramHealth = 'ok';
      else telegramHealth = 'paused';
    }

    const factAgg = factsAggBySite.get(site.id);
    const factSheetHealth: 'ok' | 'stale' | 'empty' =
      !factAgg || factAgg.total === 0 ? 'empty' : factAgg.stale > 0 ? 'stale' : 'ok';

    const autoDraftEnabled = isAutoDraftEnabledByPolicy(
      policyBySite.get(site.id)?.enabledWorkflowsJson,
    );

    const setupAnalyticsOrPayments = hasPayments || hasTracker || hasGsc;
    const setupSupportChannel =
      siteEmails.some((e) => e.channelStatus === 'active') ||
      siteBots.some((b) => b.status === 'active');
    const setupFactSheet = (factAgg?.total ?? 0) > 0;
    const setupAgentRuntime = totalRuntimes > 0;
    const setupCompleted =
      (setupAnalyticsOrPayments ? 1 : 0) +
      (setupSupportChannel ? 1 : 0) +
      (setupFactSheet ? 1 : 0) +
      (setupAgentRuntime ? 1 : 0);

    const inb = inboxBySite.get(site.id);
    const openThreads = toNum(inb?.open_threads);
    const unreadThreads = toNum(inb?.unread_threads);
    const sitePendingApprovals = pendingApprovalsBySite.get(site.id) ?? 0;

    const iss = issuesBySite.get(site.id);
    const openIssues = toNum(iss?.open_count);
    const criticalIssues = toNum(iss?.critical_count);
    const warningIssues = toNum(iss?.warning_count);
    const inProgressIssues = toNum(iss?.in_progress_count);
    const verifyingIssues = toNum(iss?.verifying_count);

    totalNetRev30d += net30d;
    totalGrossRev30d += gross30d;
    totalMrr += mrr;
    totalCharges30d += chargeCount30d;
    totalUnreadThreads += unreadThreads;
    totalOpenThreads += openThreads;
    totalOpenIssues += openIssues;
    totalCriticalIssues += criticalIssues;
    totalInProgressIssues += inProgressIssues;
    totalVerifyingIssues += verifyingIssues;

    return {
      id: site.id,
      name: site.name,
      domain: site.domain,
      logo_url: site.logoUrl ?? null,
      net_revenue_30d_cents: net30d,
      gross_revenue_30d_cents: gross30d,
      mrr_cents: mrr,
      charge_count_30d: chargeCount30d,
      has_payments: hasPayments,
      visitors_7d: visitors7d,
      pageviews_7d: pageviews7d,
      gsc_clicks_30d: gscClicks30d,
      gsc_impressions_30d: gscImpressions30d,
      has_tracker: hasTracker,
      has_gsc: hasGsc,
      open_threads: openThreads,
      unread_threads: unreadThreads,
      pending_approvals: sitePendingApprovals,
      open_issues_count: openIssues,
      critical_issues_count: criticalIssues,
      warning_issues_count: warningIssues,
      oauth_health: oauthHealth,
      email_health: emailHealth,
      telegram_health: telegramHealth,
      daemon_health: daemonHealth,
      fact_sheet_health: factSheetHealth,
      setup_completed: setupCompleted,
      setup_total: 4,
      auto_draft_enabled: autoDraftEnabled,
    };
  });

  const sortedProducts = sortPortfolioProductsByMode(products, 'scale');

  return {
    summary: {
      total_products: sortedProducts.length,
      net_revenue_30d_cents: totalNetRev30d,
      gross_revenue_30d_cents: totalGrossRev30d,
      mrr_cents: totalMrr,
      charge_count_30d: totalCharges30d,
      unread_threads: totalUnreadThreads,
      open_threads: totalOpenThreads,
      pending_approvals_count: totalPendingApprovals,
      open_issues_count: totalOpenIssues,
      critical_issues_count: totalCriticalIssues,
      in_progress_issues_count: totalInProgressIssues,
      verifying_issues_count: totalVerifyingIssues,
      online_runtimes: onlineRuntimes,
      total_runtimes: totalRuntimes,
    },
    products: sortedProducts,
    pending_approvals: pendingApprovals,
  };
}
