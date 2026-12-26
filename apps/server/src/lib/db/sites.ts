// src/lib/db/sites.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).
// Method bodies moved verbatim; `ctx` carries what they used to read via
// `this`: orgId, the raw db handle, and the org-scoped exec/lock/assert
// helpers (implementations remain in tenant.ts, the sole raw-db module).

import { TenantError, translateSchemaDrift } from './internal';
import type { TenantScope } from './internal';
import { mcpToolCalls, siteProfiles, sites } from '@/db/schema';
import { intArray } from '@/lib/db';
import { ensureSiteContext } from '@/lib/site-context';
import { clampInspectedText, type InspectedSiteProfile } from '@/lib/site-inspector';
import { stripeOwnershipScopeCondition } from '@/lib/stripe-ownership-scope';
import { and, eq, sql } from 'drizzle-orm';

// ── sites (direct org_id filter, §6.2.1) ──────────────────────────────────

export async function listSitesWithSignals(ctx: TenantScope, opts: { includeArchived: boolean }) {
  return ctx.exec(sql`
    SELECT
      s.id,
      s.user_id AS created_by,
      s.domain,
      s.name,
      sp.logo_url,
      s.created_at,
      s.archived_at,
      (s.allowed_origins IS NOT NULL AND TRIM(s.allowed_origins) != '') AS has_allowlist,
      (
        s.stripe_secret_key IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM site_integrations si
          WHERE si.site_id = s.id AND si.provider_type = 'payments' AND si.status = 'active'
        )
        OR EXISTS (
          SELECT 1 FROM stripe_charges sc
          WHERE sc.site_id = s.id AND sc.status = 'succeeded'
        )
      ) AS has_stripe,
      ((SELECT gsl.site_id FROM gsc_site_links gsl WHERE gsl.site_id = s.id LIMIT 1) IS NOT NULL) AS has_gsc
    FROM sites s
    LEFT JOIN site_profiles sp ON sp.site_id = s.id
    WHERE s.org_id = ${ctx.orgId}
    ${opts.includeArchived ? sql`` : sql`AND s.archived_at IS NULL`}
    ORDER BY s.archived_at ASC, s.created_at DESC
  `);
}

export async function siteWithSignals(ctx: TenantScope, siteId: number) {
  const rows = await ctx.exec(sql`
    SELECT
      s.id,
      s.user_id AS created_by,
      s.domain,
      s.name,
      sp.logo_url,
      s.created_at,
      s.archived_at,
      (s.allowed_origins IS NOT NULL AND TRIM(s.allowed_origins) != '') AS has_allowlist,
      (
        s.stripe_secret_key IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM site_integrations si
          WHERE si.site_id = s.id AND si.provider_type = 'payments' AND si.status = 'active'
        )
        OR EXISTS (
          SELECT 1 FROM stripe_charges sc
          WHERE sc.site_id = s.id AND sc.status = 'succeeded'
        )
      ) AS has_stripe,
      ((SELECT gsl.site_id FROM gsc_site_links gsl WHERE gsl.site_id = s.id LIMIT 1) IS NOT NULL) AS has_gsc
    FROM sites s
    LEFT JOIN site_profiles sp ON sp.site_id = s.id
    WHERE s.org_id = ${ctx.orgId}
      AND s.id = ${siteId}
    LIMIT 1
  `);
  return rows[0] ?? null;
}

export async function overviewSites(ctx: TenantScope) {
  return ctx.exec(sql`
    SELECT s.id, s.name, s.domain, s.stripe_backfill_status, s.stripe_backfill_progress,
           s.stripe_last_reconciled_at,
           (
             s.stripe_secret_key IS NOT NULL
             OR EXISTS (
               SELECT 1 FROM site_integrations si
               WHERE si.site_id = s.id AND si.provider_type = 'payments' AND si.status = 'active'
             )
             OR EXISTS (
               SELECT 1 FROM stripe_charges sc
               WHERE sc.site_id = s.id AND sc.status = 'succeeded'
             )
           ) AS has_stripe
    FROM sites s
    WHERE s.org_id = ${ctx.orgId}
      AND s.archived_at IS NULL
    ORDER BY s.name
  `);
}

// Write-side stamping: org_id comes from the request context, never from
// caller input (§6.2.2). userId keeps the legacy owner column filled until
// M9 retires it.
export async function createSite(
  ctx: TenantScope,
  input: {
    domain: string;
    name: string;
    userId: number | null;
    maxProducts?: number;
    limitErrorMessage?: string;
  },
) {
  // Routed through the same schema-drift translation as exec(): a pre-0020
  // deployment (sites.org_id absent) raises 42703 here, which must surface
  // as the structured 503, not escape to the shim's bare 500.
  try {
    if (typeof input.maxProducts === 'number') {
      return await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(hashtext(${`arcops-create-site:${ctx.orgId}`}))
        `);
        const [countRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(sites)
          .where(and(eq(sites.orgId, ctx.orgId), sql`${sites.archivedAt} IS NULL`));
        if ((countRow?.count ?? 0) >= input.maxProducts!) {
          throw new TenantError(
            402,
            'product_limit_reached',
            input.limitErrorMessage ??
              'Your current plan product limit has been reached. Upgrade to Pro ($99/mo) to operate up to 5 products.',
          );
        }
        const [created] = await tx
          .insert(sites)
          .values({
            userId: input.userId,
            orgId: ctx.orgId,
            domain: input.domain,
            name: input.name,
          })
          .returning();
        return created;
      });
    }
    const [site] = await ctx.db
      .insert(sites)
      .values({
        userId: input.userId,
        orgId: ctx.orgId,
        domain: input.domain,
        name: input.name,
      })
      .returning();
    return site;
  } catch (err: any) {
    translateSchemaDrift(err);
  }
}

export async function upsertInspectedSiteProfile(
  ctx: TenantScope,
  siteId: number,
  productName: string,
  inspection: InspectedSiteProfile,
): Promise<void> {
  await ctx.assertSiteInOrg(siteId);
  const finalName = clampInspectedText(productName || inspection.detected_name, 120);
  const keyFeaturesJson =
    inspection.key_features.length > 0 ? JSON.stringify(inspection.key_features) : null;

  await ctx.db
    .insert(siteProfiles)
    .values({
      siteId,
      productName: finalName,
      tagline: inspection.tagline,
      oneLiner: inspection.one_liner,
      descriptionShort: inspection.description_short,
      primaryUrl: inspection.primary_url,
      logoUrl: inspection.logo_url,
      pricingModel: inspection.pricing_model,
      keyFeatures: inspection.key_features.length > 0 ? inspection.key_features : null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: siteProfiles.siteId,
      set: {
        productName: sql`COALESCE(${siteProfiles.productName}, ${finalName})`,
        tagline: sql`COALESCE(${siteProfiles.tagline}, ${inspection.tagline})`,
        oneLiner: sql`COALESCE(${siteProfiles.oneLiner}, ${inspection.one_liner})`,
        descriptionShort: sql`COALESCE(${siteProfiles.descriptionShort}, ${inspection.description_short})`,
        primaryUrl: sql`COALESCE(${siteProfiles.primaryUrl}, ${inspection.primary_url})`,
        logoUrl: sql`COALESCE(${siteProfiles.logoUrl}, ${inspection.logo_url})`,
        pricingModel: sql`COALESCE(${siteProfiles.pricingModel}, ${inspection.pricing_model})`,
        keyFeatures: keyFeaturesJson
          ? sql`COALESCE(${siteProfiles.keyFeatures}, ${keyFeaturesJson}::jsonb)`
          : siteProfiles.keyFeatures,
        updatedAt: new Date(),
      },
    });

  try {
    await ensureSiteContext(siteId);
  } catch {
    // Best-effort knowledge base seed
  }
}

// ── mcp_tool_calls (KEH-163 verb telemetry) ──────────────────────────────
// One row per /api/mcp tools/call. org_id is stamped from the request
// context (§6.2.2), never from caller input. Callers MUST treat this as
// best-effort and swallow failures (the /api/mcp route catches + logs) — a
// telemetry glitch or a pre-migration deploy window (42P01 here ->
// translateSchemaDrift) must never break the tool call itself.
export async function recordMcpToolCall(
  ctx: TenantScope,
  input: {
    apiKeyId: string | null;
    actor: string | null;
    tool: string;
    siteId: number | null;
  },
): Promise<void> {
  try {
    await ctx.db.insert(mcpToolCalls).values({
      orgId: ctx.orgId,
      apiKeyId: input.apiKeyId,
      actor: input.actor,
      tool: input.tool,
      siteId: input.siteId,
    });
  } catch (err: any) {
    translateSchemaDrift(err);
  }
}

// ── org-level aggregates (§6.2.1: INNER JOIN sites with org constraint) ───
// Each statement is self-sufficiently org-scoped — the JOIN carries the
// tenant boundary, so a caller-supplied site-id list can never widen it.

export async function sessionAggregates14d(ctx: TenantScope, siteIds: number[]) {
  return ctx.exec(sql`
    SELECT s.id AS site_id,
      COUNT(DISTINCT CASE WHEN se.started_at >= now() - interval '7 days' THEN se.visitor_id END) AS visitors_now,
      COUNT(DISTINCT CASE WHEN se.started_at >= now() - interval '14 days' AND se.started_at < now() - interval '7 days' THEN se.visitor_id END) AS visitors_prev,
      COUNT(CASE WHEN se.started_at >= now() - interval '7 days' THEN 1 END) AS sessions_now,
      COUNT(CASE WHEN se.started_at >= now() - interval '14 days' AND se.started_at < now() - interval '7 days' THEN 1 END) AS sessions_prev,
      COUNT(CASE WHEN se.started_at >= now() - interval '7 days' AND se.is_bounce = false THEN 1 END) AS engaged_sessions_now,
      COUNT(CASE WHEN se.started_at >= now() - interval '14 days' AND se.started_at < now() - interval '7 days' AND se.is_bounce = false THEN 1 END) AS engaged_sessions_prev,
      COALESCE(AVG(CASE WHEN se.started_at >= now() - interval '7 days' THEN se.duration END), 0) AS avg_duration_now,
      COALESCE(AVG(CASE WHEN se.started_at >= now() - interval '14 days' AND se.started_at < now() - interval '7 days' THEN se.duration END), 0) AS avg_duration_prev,
      COALESCE(
        MAX(se.last_activity),
        (SELECT MAX(se2.last_activity) FROM sessions se2 WHERE se2.site_id = s.id)
      ) AS last_at
    FROM sites s
    LEFT JOIN sessions se ON se.site_id = s.id AND se.started_at >= now() - interval '14 days'
    WHERE s.org_id = ${ctx.orgId}
      AND s.id = ANY(${intArray(siteIds)})
    GROUP BY s.id
  `);
}

// Range-bounded counterpart of sessionAggregates14d. Same additive columns,
// but the now/prev windows are explicit UTC calendar-day bounds (Date params
// bound as timestamptz by the driver, so the window is independent of the
// session TimeZone). Used by the evidence/overview product_usage block so the
// totals share the exact window the per-day trend renders — guaranteeing
// Σ trend.sessions == totals.sessions and Σ trend.pageviews == totals.pageviews.
// `sessionAggregates14d` keeps its rolling-168h semantics for summary.ts and
// sites/index.ts, which expose only distinct-count visitors and never paired
// an additive total with this calendar trend.
export async function sessionAggregatesByRange(
  ctx: TenantScope,
  siteIds: number[],
  range: { from: string; toExclusive: string; previousFrom: string; previousToExclusive: string },
) {
  // Pageviews are counted from page_views rows in each window, not summed from
  // sessions.page_count: that column also rises on custom events (see
  // lib/metrics/definitions.ts, `pageviews`). A pageview can fall inside the
  // window while its session started before it, so the site keys come from the
  // union of both aggregates; a plain join from sessions would silently drop
  // that row and break Σ trend.pageviews == totals.pageviews.
  return ctx.exec(sql`
    WITH session_counts AS (
      SELECT se.site_id,
        COUNT(DISTINCT CASE WHEN se.started_at >= ${range.from}::timestamptz AND se.started_at < ${range.toExclusive}::timestamptz THEN se.visitor_id END) AS visitors_now,
        COUNT(DISTINCT CASE WHEN se.started_at >= ${range.previousFrom}::timestamptz AND se.started_at < ${range.previousToExclusive}::timestamptz THEN se.visitor_id END) AS visitors_prev,
        COUNT(CASE WHEN se.started_at >= ${range.from}::timestamptz AND se.started_at < ${range.toExclusive}::timestamptz THEN 1 END) AS sessions_now,
        COUNT(CASE WHEN se.started_at >= ${range.previousFrom}::timestamptz AND se.started_at < ${range.previousToExclusive}::timestamptz THEN 1 END) AS sessions_prev,
        COUNT(CASE WHEN se.started_at >= ${range.from}::timestamptz AND se.started_at < ${range.toExclusive}::timestamptz AND se.is_bounce = false THEN 1 END) AS engaged_sessions_now,
        COUNT(CASE WHEN se.started_at >= ${range.previousFrom}::timestamptz AND se.started_at < ${range.previousToExclusive}::timestamptz AND se.is_bounce = false THEN 1 END) AS engaged_sessions_prev,
        COALESCE(AVG(CASE WHEN se.started_at >= ${range.from}::timestamptz AND se.started_at < ${range.toExclusive}::timestamptz THEN se.duration END), 0) AS avg_duration_now,
        COALESCE(AVG(CASE WHEN se.started_at >= ${range.previousFrom}::timestamptz AND se.started_at < ${range.previousToExclusive}::timestamptz THEN se.duration END), 0) AS avg_duration_prev,
        MAX(se.last_activity) AS last_at
      FROM sessions se
      INNER JOIN sites s ON s.id = se.site_id AND s.org_id = ${ctx.orgId}
      WHERE se.site_id = ANY(${intArray(siteIds)})
        AND se.started_at >= ${range.previousFrom}::timestamptz
        AND se.started_at < ${range.toExclusive}::timestamptz
      GROUP BY se.site_id
    ),
    page_counts AS (
      SELECT pv.site_id,
        COUNT(*) FILTER (WHERE pv.timestamp >= ${range.from}::timestamptz AND pv.timestamp < ${range.toExclusive}::timestamptz) AS pageviews_now,
        COUNT(*) FILTER (WHERE pv.timestamp >= ${range.previousFrom}::timestamptz AND pv.timestamp < ${range.previousToExclusive}::timestamptz) AS pageviews_prev
      FROM page_views pv
      INNER JOIN sites s ON s.id = pv.site_id AND s.org_id = ${ctx.orgId}
      WHERE pv.site_id = ANY(${intArray(siteIds)})
        AND pv.timestamp >= ${range.previousFrom}::timestamptz
        AND pv.timestamp < ${range.toExclusive}::timestamptz
      GROUP BY pv.site_id
    ),
    site_keys AS (
      SELECT site_id FROM session_counts
      UNION
      SELECT site_id FROM page_counts
    )
    SELECT k.site_id,
      COALESCE(sc.visitors_now, 0) AS visitors_now,
      COALESCE(sc.visitors_prev, 0) AS visitors_prev,
      COALESCE(sc.sessions_now, 0) AS sessions_now,
      COALESCE(sc.sessions_prev, 0) AS sessions_prev,
      COALESCE(pc.pageviews_now, 0) AS pageviews_now,
      COALESCE(pc.pageviews_prev, 0) AS pageviews_prev,
      COALESCE(sc.engaged_sessions_now, 0) AS engaged_sessions_now,
      COALESCE(sc.engaged_sessions_prev, 0) AS engaged_sessions_prev,
      COALESCE(sc.avg_duration_now, 0) AS avg_duration_now,
      COALESCE(sc.avg_duration_prev, 0) AS avg_duration_prev,
      sc.last_at
    FROM site_keys k
    LEFT JOIN session_counts sc ON sc.site_id = k.site_id
    LEFT JOIN page_counts pc ON pc.site_id = k.site_id
  `);
}

/**
 * Visitors seen in the last `hours`, one row per visitor folded to their most
 * recent session. This is the tier behind the live list: the live list covers
 * five minutes, this covers the day, and both open the same journey.
 *
 * Pageviews count page_views rows rather than SUM(session.page_count), which
 * also rises on custom events (see lib/metrics/definitions.ts, `pageviews`).
 */
export async function recentVisitorsByWindow(ctx: TenantScope, siteId: number, hours: number) {
  return ctx.exec(sql`
    WITH scoped AS (
      SELECT se.visitor_id, se.country, se.city, se.browser, se.os, se.device_type,
             se.entry_page, se.exit_page, se.last_activity, se.duration,
             COALESCE(se.utm_source, se.referrer_domain, 'Direct') AS source,
             ROW_NUMBER() OVER (
               PARTITION BY se.visitor_id
               ORDER BY se.last_activity DESC, se.id DESC
             ) AS rn,
             (COUNT(*) OVER (PARTITION BY se.visitor_id))::int AS session_count,
             (SUM(COALESCE(se.duration, 0)) OVER (PARTITION BY se.visitor_id))::int AS total_duration
      FROM sessions se
      INNER JOIN sites s ON s.id = se.site_id AND s.org_id = ${ctx.orgId}
      WHERE se.site_id = ${siteId}
        AND se.last_activity > now() - make_interval(hours => ${hours})
    ),
    pageview_totals AS (
      SELECT pv.visitor_id, count(*)::int AS page_views,
             (ARRAY_AGG(pv.pathname ORDER BY pv.timestamp ASC))[1:12] AS journey_pages
      FROM page_views pv
      INNER JOIN sites s ON s.id = pv.site_id AND s.org_id = ${ctx.orgId}
      WHERE pv.site_id = ${siteId}
        AND pv.timestamp > now() - make_interval(hours => ${hours})
      GROUP BY pv.visitor_id
    ),
    event_totals AS (
      SELECT ev.visitor_id, count(*)::int AS event_count,
             (ARRAY_AGG(ev.name ORDER BY ev.timestamp DESC))[1] AS latest_event
      FROM events ev
      INNER JOIN sites s ON s.id = ev.site_id AND s.org_id = ${ctx.orgId}
      WHERE ev.site_id = ${siteId}
        AND ev.timestamp > now() - make_interval(hours => ${hours})
      GROUP BY ev.visitor_id
    )
    SELECT sc.visitor_id, sc.country, sc.city, sc.browser, sc.os, sc.device_type,
           sc.entry_page, sc.exit_page AS current_page, sc.last_activity,
           sc.total_duration AS duration, sc.source,
           sc.session_count,
           COALESCE(pt.page_views, 0) AS page_views,
           COALESCE(pt.journey_pages, ARRAY[]::text[]) AS journey_pages,
           COALESCE(et.event_count, 0) AS event_count,
           et.latest_event
    FROM scoped sc
    LEFT JOIN pageview_totals pt ON pt.visitor_id = sc.visitor_id
    LEFT JOIN event_totals et ON et.visitor_id = sc.visitor_id
    WHERE sc.rn = 1
    ORDER BY sc.last_activity DESC
    LIMIT 100
  `);
}

export async function pageviews7dBySite(ctx: TenantScope, siteIds: number[]) {
  return ctx.exec(sql`
    SELECT pv.site_id, COUNT(*) AS v
    FROM page_views pv
    INNER JOIN sites s ON s.id = pv.site_id AND s.org_id = ${ctx.orgId}
    WHERE pv.site_id = ANY(${intArray(siteIds)})
      AND pv.timestamp >= now() - interval '7 days'
    GROUP BY pv.site_id
  `);
}

export async function conversionAggregates14d(ctx: TenantScope, siteIds: number[]) {
  return ctx.exec(sql`
    SELECT c.site_id,
      COUNT(CASE WHEN c.captured_at >= now() - interval '7 days' THEN 1 END) AS count_now,
      COUNT(CASE WHEN c.captured_at >= now() - interval '14 days' AND c.captured_at < now() - interval '7 days' THEN 1 END) AS count_prev,
      COALESCE(SUM(CASE WHEN c.captured_at >= now() - interval '7 days' THEN c.amount_cents ELSE 0 END), 0) AS revenue_now,
      COALESCE(SUM(CASE WHEN c.captured_at >= now() - interval '14 days' AND c.captured_at < now() - interval '7 days' THEN c.amount_cents ELSE 0 END), 0) AS revenue_prev
    FROM stripe_charges c
    INNER JOIN sites s ON s.id = c.site_id AND s.org_id = ${ctx.orgId}
    WHERE c.site_id = ANY(${intArray(siteIds)})
      AND c.status = 'succeeded'
      AND c.captured_at >= now() - interval '14 days'
    GROUP BY c.site_id
  `);
}

// One rule for both sparkline helpers. Sessions and visitors are counted per
// day the session started; pageviews are counted from page_views rows per day
// they happened (lib/metrics/definitions.ts, `pageviews`), because
// sessions.page_count also rises on custom events. The two day grids are fully
// outer-joined so a day holding pageviews but no session that started in it
// keeps its pageviews instead of dropping them.
function sparklineByDay(
  ctx: TenantScope,
  siteIds: number[],
  windowSql: (ref: ReturnType<typeof sql>) => ReturnType<typeof sql>,
) {
  return ctx.exec(sql`
    WITH session_days AS (
      SELECT
        se.site_id,
        se.started_at::date AS d,
        COUNT(DISTINCT se.visitor_id) AS v,
        COUNT(*) AS sessions,
        COUNT(CASE WHEN se.is_bounce = false THEN 1 END) AS engaged_sessions
      FROM sessions se
      INNER JOIN sites s ON s.id = se.site_id AND s.org_id = ${ctx.orgId}
      WHERE se.site_id = ANY(${intArray(siteIds)})
        AND ${windowSql(sql.raw('se.started_at'))}
      GROUP BY se.site_id, d
    ),
    page_days AS (
      SELECT pv.site_id, pv.timestamp::date AS d, COUNT(*) AS pageviews
      FROM page_views pv
      INNER JOIN sites s ON s.id = pv.site_id AND s.org_id = ${ctx.orgId}
      WHERE pv.site_id = ANY(${intArray(siteIds)})
        AND ${windowSql(sql.raw('pv.timestamp'))}
      GROUP BY pv.site_id, d
    )
    SELECT
      COALESCE(sd.site_id, pd.site_id) AS site_id,
      COALESCE(sd.d, pd.d) AS d,
      COALESCE(sd.v, 0) AS v,
      COALESCE(sd.sessions, 0) AS sessions,
      COALESCE(pd.pageviews, 0) AS pageviews,
      COALESCE(sd.engaged_sessions, 0) AS engaged_sessions
    FROM session_days sd
    FULL OUTER JOIN page_days pd ON pd.site_id = sd.site_id AND pd.d = sd.d
    ORDER BY d
  `);
}

export async function visitorSparkline7d(ctx: TenantScope, siteIds: number[]) {
  return sparklineByDay(ctx, siteIds, (ref) => sql`${ref} >= now() - interval '7 days'`);
}

// Range-bounded counterpart of visitorSparkline7d: buckets are restricted to
// [range.from, range.toExclusive) so every returned date aligns 1:1 with a
// `utcCalendarWindow` label and no orphan D-(N) bucket is returned (the
// rolling-168h helper returns up to N+1 buckets and drops the oldest via the
// label join). Pairs with sessionAggregatesByRange over the same window so the
// route-level additive invariant (Σ trend == totals) holds by construction.
export async function visitorSparklineByRange(
  ctx: TenantScope,
  siteIds: number[],
  range: { from: string; toExclusive: string },
) {
  return sparklineByDay(
    ctx,
    siteIds,
    (ref) =>
      sql`${ref} >= ${range.from}::timestamptz AND ${ref} < ${range.toExclusive}::timestamptz`,
  );
}

export async function gscEvidenceOverview30d(
  ctx: TenantScope,
  siteId: number,
  range: {
    from: string;
    toExclusive: string;
    previousFrom: string;
    previousToExclusive: string;
  },
) {
  await ctx.assertSiteInOrg(siteId);
  const rows = await ctx.exec(sql`
    WITH totals AS (
      SELECT
        COALESCE(SUM(CASE WHEN daily.date >= ${range.from} AND daily.date < ${range.toExclusive} THEN daily.clicks ELSE 0 END), 0) AS clicks,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.previousFrom} AND daily.date < ${range.previousToExclusive} THEN daily.clicks ELSE 0 END), 0) AS clicks_prev,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.from} AND daily.date < ${range.toExclusive} THEN daily.impressions ELSE 0 END), 0) AS impressions,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.previousFrom} AND daily.date < ${range.previousToExclusive} THEN daily.impressions ELSE 0 END), 0) AS impressions_prev,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.from} AND daily.date < ${range.toExclusive} THEN daily.position * daily.impressions ELSE 0 END), 0) AS position_numerator,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.from} AND daily.date < ${range.toExclusive} THEN daily.impressions ELSE 0 END), 0) AS position_denominator,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.previousFrom} AND daily.date < ${range.previousToExclusive} THEN daily.position * daily.impressions ELSE 0 END), 0) AS position_numerator_prev,
        COALESCE(SUM(CASE WHEN daily.date >= ${range.previousFrom} AND daily.date < ${range.previousToExclusive} THEN daily.impressions ELSE 0 END), 0) AS position_denominator_prev,
        MAX(daily.date) AS data_through
      FROM gsc_daily_totals daily
      WHERE daily.site_id = ${siteId}
    ), trend AS (
      SELECT daily.date, daily.clicks
      FROM gsc_daily_totals daily
      WHERE daily.site_id = ${siteId}
        AND daily.date >= ${range.from}
        AND daily.date < ${range.toExclusive}
      ORDER BY daily.date
    )
    SELECT
      link.gsc_property,
      link.status AS link_status,
      link.last_sync_at,
      link.last_error,
      totals.*,
      COALESCE(
        (SELECT json_agg(json_build_object('date', trend.date, 'clicks', trend.clicks) ORDER BY trend.date) FROM trend),
        '[]'::json
      ) AS trend
    FROM sites site
    CROSS JOIN totals
    LEFT JOIN LATERAL (
      SELECT gsc_property, status, last_sync_at, last_error
      FROM gsc_site_links
      WHERE site_id = site.id
      LIMIT 1
    ) link ON true
    WHERE site.id = ${siteId}
      AND site.org_id = ${ctx.orgId}
    LIMIT 1
  `);
  return rows[0] ?? null;
}

export async function mrrBySite(ctx: TenantScope, siteIds: number[]) {
  const scopeSub = stripeOwnershipScopeCondition(sql.raw('sub.site_id'), 'sub');
  return ctx.exec(sql`
    SELECT sub.site_id,
      COALESCE(SUM(CASE WHEN sub.status = 'active'   THEN sub.mrr_cents ELSE 0 END), 0) AS committed_cents,
      COALESCE(SUM(CASE WHEN sub.status = 'past_due' THEN sub.mrr_cents ELSE 0 END), 0) AS past_due_cents,
      COALESCE(SUM(CASE WHEN sub.status = 'trialing' THEN sub.mrr_cents ELSE 0 END), 0) AS trialing_cents,
      SUM(CASE WHEN sub.status = 'active' THEN 1 ELSE 0 END) AS active_subs
    FROM stripe_subscriptions sub
    INNER JOIN sites s ON s.id = sub.site_id AND s.org_id = ${ctx.orgId}
    WHERE sub.site_id = ANY(${intArray(siteIds)})
      AND sub.status IS DISTINCT FROM 'detached'${scopeSub}
    GROUP BY sub.site_id
  `);
}

export async function mtdChargesBySite(
  ctx: TenantScope,
  siteIds: number[],
  from: string,
  to: string,
) {
  const scopeC = stripeOwnershipScopeCondition(sql.raw('c.site_id'), 'c', { table: 'charges' });
  return ctx.exec(sql`
    SELECT c.site_id,
      COALESCE(SUM(c.amount_cents), 0) AS gross_cents,
      COUNT(*) AS charge_count
    FROM stripe_charges c
    INNER JOIN sites s ON s.id = c.site_id AND s.org_id = ${ctx.orgId}
    WHERE c.site_id = ANY(${intArray(siteIds)})
      AND c.status = 'succeeded'
      AND c.captured_at BETWEEN ${from} AND ${to}${scopeC}
    GROUP BY c.site_id
  `);
}

export async function mtdRefundsBySite(
  ctx: TenantScope,
  siteIds: number[],
  from: string,
  to: string,
) {
  const scopeR = stripeOwnershipScopeCondition(sql.raw('r.site_id'), 'r', { table: 'refunds' });
  return ctx.exec(sql`
    SELECT r.site_id,
      COALESCE(SUM(CASE WHEN r.kind = 'refund' AND (r.status = 'succeeded' OR r.status IS NULL) THEN r.amount_cents ELSE 0 END), 0) AS refund_cents,
      COALESCE(SUM(CASE WHEN r.kind = 'dispute_withdrawn'  THEN r.amount_cents ELSE 0 END), 0) AS dispute_withdrawn_cents,
      COALESCE(SUM(CASE WHEN r.kind = 'dispute_reversed'   THEN r.amount_cents ELSE 0 END), 0) AS dispute_reversed_cents
    FROM stripe_refunds r
    INNER JOIN sites s ON s.id = r.site_id AND s.org_id = ${ctx.orgId}
    WHERE r.site_id = ANY(${intArray(siteIds)})
      AND r.created_at BETWEEN ${from} AND ${to}${scopeR}
    GROUP BY r.site_id
  `);
}

export async function churnBySite(ctx: TenantScope, siteIds: number[], from: string, to: string) {
  const scopeSub = stripeOwnershipScopeCondition(sql.raw('sub.site_id'), 'sub');
  return ctx.exec(sql`
    SELECT sub.site_id,
      COUNT(DISTINCT CASE
        WHEN sub.started_at IS NOT NULL
             AND sub.started_at < ${from}
             AND (sub.canceled_at IS NULL OR sub.canceled_at >= ${from})
        THEN sub.stripe_customer_id END) AS active_at_start,
      COUNT(DISTINCT CASE
        WHEN sub.canceled_at IS NOT NULL
             AND sub.canceled_at BETWEEN ${from} AND ${to}
        THEN sub.stripe_customer_id END) AS canceled_this_month
    FROM stripe_subscriptions sub
    INNER JOIN sites s ON s.id = sub.site_id AND s.org_id = ${ctx.orgId}
    WHERE sub.site_id = ANY(${intArray(siteIds)})
      AND sub.status IS DISTINCT FROM 'detached'${scopeSub}
    GROUP BY sub.site_id
  `);
}

export async function unclassifiedChargesBySite(ctx: TenantScope, siteIds: number[]) {
  return ctx.exec(sql`
    SELECT c.site_id, COUNT(*) AS n
    FROM stripe_charges c
    INNER JOIN sites s ON s.id = c.site_id AND s.org_id = ${ctx.orgId}
    WHERE c.site_id = ANY(${intArray(siteIds)})
      AND (c.product_type IS NULL OR c.product_type = 'unclassified')
    GROUP BY c.site_id
  `);
}

export async function activeCustomerKeys(ctx: TenantScope, siteIds: number[]) {
  return ctx.exec(sql`
    SELECT DISTINCT sc.site_id, sc.email_hash, sc.stripe_customer_id
    FROM stripe_customers sc
    INNER JOIN sites s ON s.id = sc.site_id AND s.org_id = ${ctx.orgId}
    WHERE sc.site_id = ANY(${intArray(siteIds)})
      AND EXISTS (
        SELECT 1 FROM stripe_subscriptions ss
        WHERE ss.site_id = sc.site_id
          AND ss.stripe_customer_id = sc.stripe_customer_id
          AND ss.status = 'active'
      )
  `);
}

export async function lastChargeBySite(ctx: TenantScope, siteIds: number[]) {
  return ctx.exec(sql`
    SELECT c.site_id, MAX(c.captured_at) AS last_charge_at
    FROM stripe_charges c
    INNER JOIN sites s ON s.id = c.site_id AND s.org_id = ${ctx.orgId}
    WHERE c.site_id = ANY(${intArray(siteIds)})
      AND c.status = 'succeeded'
    GROUP BY c.site_id
  `);
}
