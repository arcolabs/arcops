import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { jsonError } from '@/lib/api-error';
import { db, textArray } from '@/lib/db';
import { sql } from 'drizzle-orm';
import { withAuth } from '@/lib/withAuth';
import { parseDateRange, siteInOrg } from '@/lib/analytics';
import {
  detectPaymentProviderFromChargeId,
  formatPaymentProviderLabel,
} from '@/lib/payments/contracts';
import {
  maskCustomerEmail,
  shareLinkAllowsSection,
  shouldMaskShareEmails,
} from '@/lib/db/site-share-links';

// Paginated "recent payments" table for the Revenue page. Reads from the
// new stripe_charges + stripe_customers tables and stitches in session
// context (country, browser, device) from the customer's first-touch
// session — attribution inheritance lives on stripe_customers, so the
// charge-level view reflects the visit that originally brought the
// customer in, not the session that happened to be open at checkout.

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!shareLinkAllowsSection(req.shareLink, 'revenue')) {
    return jsonError(res, {
      code: 'share_link_section_forbidden',
      message: 'This section is not included in the shared report link.',
      httpStatus: 403,
    });
  }

  const { siteId, search, page = '1', limit = '25' } = req.query;
  const site = await siteInOrg(Number(siteId), req.org.orgId);
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const range = parseDateRange(req.query);
  const pageNum = Math.max(1, parseInt(String(page)));
  const pageSize = Math.min(100, Math.max(1, parseInt(String(limit))));
  const offset = (pageNum - 1) * pageSize;

  const maskEmails = shouldMaskShareEmails(req.shareLink);
  const searchSql = search
    ? maskEmails
      ? sql`AND (
          sc.first_visitor_id ILIKE ${'%' + search + '%'}
          OR sc.first_referrer_domain ILIKE ${'%' + search + '%'}
          OR sc.first_utm_source ILIKE ${'%' + search + '%'}
        )`
      : sql`AND (
          sc.email ILIKE ${'%' + search + '%'}
          OR sc.first_visitor_id ILIKE ${'%' + search + '%'}
          OR sc.first_referrer_domain ILIKE ${'%' + search + '%'}
          OR sc.first_utm_source ILIKE ${'%' + search + '%'}
        )`
    : sql``;

  const totalRows = await db.execute(sql`
    SELECT COUNT(*) AS total
    FROM stripe_charges ch
    LEFT JOIN stripe_customers sc
      ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
    WHERE ch.site_id = ${siteId}
      AND ch.status = 'succeeded'
      AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${searchSql}
  `);
  const totalRow: any = (totalRows as any[])[0] ?? {};

  // Pull the page. LEFT JOIN on customers because some charges (pre-tracker
  // or direct portal payments) won't have a row yet.
  const charges = (await db.execute(sql`
    SELECT
      ch.id,
      ch.stripe_charge_id,
      ch.stripe_customer_id,
      ch.amount_cents,
      ch.currency,
      ch.product_type,
      ch.captured_at,
      sc.email AS customer_email,
      sc.first_visitor_id,
      sc.first_session_id,
      sc.first_utm_source,
      sc.first_utm_medium,
      sc.first_utm_campaign,
      sc.first_referrer_domain,
      sc.first_landing_path
    FROM stripe_charges ch
    LEFT JOIN stripe_customers sc
      ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
    WHERE ch.site_id = ${siteId}
      AND ch.status = 'succeeded'
      AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${searchSql}
    ORDER BY ch.captured_at DESC
    LIMIT ${pageSize} OFFSET ${offset}
  `)) as any[];

  // Enrich each charge with session/journey data.
  // We avoid N+1 for session lookups by fetching all relevant session ids at once.
  const firstSessionIds = charges.map((c) => c.first_session_id).filter(Boolean);
  const firstVisitorIds = charges.map((c) => c.first_visitor_id).filter(Boolean);

  // Batch fetch sessions by id
  const sessionByIdMap: Record<string, any> = {};
  if (firstSessionIds.length > 0) {
    const sessionRows = (await db.execute(sql`
      SELECT id, country, city, browser, os, device_type, entry_page, exit_page,
             page_count, duration, started_at
      FROM sessions
      WHERE site_id = ${siteId} AND id = ANY(${textArray(firstSessionIds)})
    `)) as any[];
    for (const s of sessionRows) sessionByIdMap[s.id] = s;
  }

  // Batch fetch first sessions by visitor id (fallback when first_session_id is null)
  const visitorFirstSessionMap: Record<string, any> = {};
  if (firstVisitorIds.length > 0) {
    const visitorSessionRows = (await db.execute(sql`
      SELECT DISTINCT ON (visitor_id)
        id, visitor_id, country, city, browser, os, device_type, entry_page, exit_page,
        page_count, duration, started_at
      FROM sessions
      WHERE site_id = ${siteId} AND visitor_id = ANY(${textArray(firstVisitorIds)})
      ORDER BY visitor_id, started_at ASC
    `)) as any[];
    for (const s of visitorSessionRows) visitorFirstSessionMap[s.visitor_id] = s;
  }

  // Pageviews per session, counted from page_views rows. sessions.page_count is
  // the session's activity events (custom events included), so it overstates the
  // pages a paying visitor actually opened; see lib/metrics/definitions.ts,
  // `pageviews`. The visitor fallback path resolves a session too, so its id is
  // part of this set.
  const sessionPageviewsMap: Record<string, number> = {};
  const sessionIds = [
    ...Object.keys(sessionByIdMap),
    ...Object.values(visitorFirstSessionMap).map((s: any) => s.id),
  ].filter(Boolean) as string[];
  if (sessionIds.length > 0) {
    const pageviewRows = (await db.execute(sql`
      SELECT session_id, COUNT(*)::int AS pageviews
      FROM page_views
      WHERE site_id = ${siteId} AND session_id = ANY(${textArray(sessionIds)})
      GROUP BY session_id
    `)) as any[];
    for (const r of pageviewRows) sessionPageviewsMap[r.session_id] = Number(r.pageviews ?? 0);
  }

  // Batch fetch first session start times per visitor for time-to-complete
  const firstVisitMap: Record<string, Date> = {};
  if (firstVisitorIds.length > 0) {
    const firstVisitRows = (await db.execute(sql`
      SELECT DISTINCT ON (visitor_id) visitor_id, started_at
      FROM sessions
      WHERE site_id = ${siteId} AND visitor_id = ANY(${textArray(firstVisitorIds)})
      ORDER BY visitor_id, started_at ASC
    `)) as any[];
    for (const s of firstVisitRows) firstVisitMap[s.visitor_id] = s.started_at;
  }

  // Batch fetch journeys per visitor (last 20 pageviews each)
  const journeyMap: Record<string, any[]> = {};
  if (firstVisitorIds.length > 0) {
    const journeyRows = (await db.execute(sql`
      SELECT visitor_id, pathname, timestamp
      FROM (
        SELECT visitor_id, pathname, timestamp,
               ROW_NUMBER() OVER (PARTITION BY visitor_id ORDER BY timestamp ASC) AS rn
        FROM page_views
        WHERE site_id = ${siteId} AND visitor_id = ANY(${textArray(firstVisitorIds)})
      ) ranked
      WHERE rn <= 20
      ORDER BY visitor_id, timestamp ASC
    `)) as any[];
    for (const r of journeyRows) {
      (journeyMap[r.visitor_id] ||= []).push(r);
    }
  }

  const enriched = charges.map((ch) => {
    let sessionData: any = null;
    if (ch.first_session_id) {
      sessionData = sessionByIdMap[ch.first_session_id] ?? null;
    }
    if (!sessionData && ch.first_visitor_id) {
      sessionData = visitorFirstSessionMap[ch.first_visitor_id] ?? null;
    }

    let timeToComplete: number | null = null;
    let journey: any[] = [];
    if (ch.first_visitor_id) {
      const firstVisitAt = firstVisitMap[ch.first_visitor_id];
      if (firstVisitAt && ch.captured_at) {
        timeToComplete = Math.round(
          (new Date(ch.captured_at).getTime() - new Date(firstVisitAt).getTime()) / 1000,
        );
      }
      journey = journeyMap[ch.first_visitor_id] ?? [];
    }

    const provider = detectPaymentProviderFromChargeId(ch.stripe_charge_id);
    return {
      id: ch.id,
      charge_id: ch.stripe_charge_id,
      payment_provider: provider,
      payment_provider_label: formatPaymentProviderLabel(provider),
      visitor_id: ch.first_visitor_id,
      session_id: ch.first_session_id,
      stripe_customer_email: maskEmails ? maskCustomerEmail(ch.customer_email) : ch.customer_email,
      amount: ch.amount_cents,
      currency: ch.currency,
      status: 'completed',
      product_type: ch.product_type,
      utm_source: ch.first_utm_source,
      utm_medium: ch.first_utm_medium,
      utm_campaign: ch.first_utm_campaign,
      referrer_domain: ch.first_referrer_domain,
      created_at: ch.captured_at,
      country: sessionData?.country ?? null,
      city: sessionData?.city ?? null,
      browser: sessionData?.browser ?? null,
      os: sessionData?.os ?? null,
      device_type: sessionData?.device_type ?? null,
      entry_page: sessionData?.entry_page ?? null,
      exit_page: sessionData?.exit_page ?? null,
      page_count: sessionData?.page_count ?? null,
      pageviews: sessionData ? (sessionPageviewsMap[sessionData.id] ?? 0) : null,
      session_duration: sessionData?.duration ?? null,
      timeToComplete,
      journey,
    };
  });

  res.status(200).json({
    site: { id: site.id, name: site.name, domain: site.domain },
    conversions: enriched,
    pagination: {
      page: pageNum,
      limit: pageSize,
      total: Number(totalRow.total),
      totalPages: Math.ceil(Number(totalRow.total) / pageSize),
    },
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/revenue-journey')({
  server: { handlers: allMethods(routeHandler) },
});
