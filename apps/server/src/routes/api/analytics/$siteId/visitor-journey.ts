import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import {
  maskCustomerEmail,
  shareLinkAllowsSection,
  shouldMaskShareEmails,
} from '@/lib/db/site-share-links';
import { sql } from 'drizzle-orm';
import { withAuth } from '@/lib/withAuth';

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not found' });
  }

  const { siteId, visitorId, conversionId } = req.query;
  if (!visitorId) {
    return res.status(400).json({ error: 'visitorId is required' });
  }

  // Org membership for this site is enforced fail-closed by the withAuth
  // wrapper (extractSiteIdFromRequest + siteInRequestOrg). The legacy
  // per-user verifySiteAccess gate was retired with sites.user_id.

  const isShared = Boolean(req.shareLink);
  const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');
  const maskEmails = shouldMaskShareEmails(req.shareLink);

  // Resolve the charge and shape it to the legacy conversion contract the drawer expects:
  // {id, amount, created_at, stripe_customer_email, visitor_id}.
  let conversion: any = null;
  if (includeRevenue && conversionId) {
    // Failed/pending retries are not conversions — the revenue APIs already
    // filter them out, so the drawer must agree.
    const convRows = await db.execute(sql`
      SELECT
        ch.id,
        ch.amount_cents AS amount,
        ch.currency,
        ch.product_type,
        ch.captured_at AS created_at,
        sc.email AS stripe_customer_email,
        sc.first_visitor_id AS visitor_id
      FROM stripe_charges ch
      LEFT JOIN stripe_customers sc
        ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
      WHERE ch.id = ${conversionId} AND ch.site_id = ${siteId}
        AND ch.status = 'succeeded'
    `);
    conversion = (convRows as any[])[0] ?? null;
    // If the stored charge has a linked visitor_id, the incoming visitorId
    // must match — otherwise someone could pair an unrelated charge with an
    // arbitrary visitor's timeline by tampering with the URL.
    const storedVid = conversion?.visitor_id ?? null;
    const reqVid =
      visitorId && String(visitorId) !== 'null' && String(visitorId) !== 'undefined'
        ? String(visitorId)
        : null;
    if (conversion && storedVid !== null && storedVid !== reqVid) {
      conversion = null;
    }
  } else if (includeRevenue) {
    const convRows = await db.execute(sql`
      SELECT
        ch.id,
        ch.amount_cents AS amount,
        ch.currency,
        ch.product_type,
        ch.captured_at AS created_at,
        sc.email AS stripe_customer_email,
        sc.first_visitor_id AS visitor_id
      FROM stripe_charges ch
      LEFT JOIN stripe_customers sc
        ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
      WHERE ch.site_id = ${siteId} AND sc.first_visitor_id = ${visitorId}
        AND ch.status = 'succeeded'
      ORDER BY ch.captured_at DESC LIMIT 1
    `);
    conversion = (convRows as any[])[0] ?? null;
  }

  if (conversion && maskEmails) {
    conversion = {
      ...conversion,
      stripe_customer_email: maskCustomerEmail(conversion.stripe_customer_email),
    };
  }

  // Get ALL sessions for this visitor ordered chronologically
  const sessionRows = (await db.execute(sql`
    SELECT id, started_at, last_activity, entry_page, exit_page,
           country, city, browser, os, device_type,
           referrer, referrer_domain, utm_source, utm_medium, utm_campaign,
           page_count, duration, is_bounce
    FROM sessions
    WHERE site_id = ${siteId} AND visitor_id = ${visitorId}
    ORDER BY started_at ASC
    LIMIT 50
  `)) as any[];

  // Get ALL page views for this visitor ordered chronologically
  const pageViewRows = (await db.execute(sql`
    SELECT id, session_id, pathname, hostname, querystring, timestamp
    FROM page_views
    WHERE site_id = ${siteId} AND visitor_id = ${visitorId}
    ORDER BY timestamp ASC
    LIMIT 500
  `)) as any[];

  // Get ALL custom events for this visitor ordered chronologically
  const eventRows = (await db.execute(sql`
    SELECT id, session_id, name, props, pathname, timestamp
    FROM events
    WHERE site_id = ${siteId} AND visitor_id = ${visitorId}
    ORDER BY timestamp ASC
    LIMIT 500
  `)) as any[];

  // Group page views and custom events by session
  const pageViewsBySession: Record<string, any[]> = {};
  for (const pv of pageViewRows) {
    if (!pageViewsBySession[pv.session_id]) {
      pageViewsBySession[pv.session_id] = [];
    }
    pageViewsBySession[pv.session_id].push(isShared ? { ...pv, querystring: null } : pv);
  }

  const eventsBySession: Record<string, any[]> = {};
  for (const ev of eventRows) {
    if (!eventsBySession[ev.session_id]) {
      eventsBySession[ev.session_id] = [];
    }
    eventsBySession[ev.session_id].push(isShared ? { ...ev, props: null } : ev);
  }

  // Assemble sessions with their page views and custom events
  const sessionsWithPages = sessionRows.map((session) => ({
    ...session,
    referrer: isShared ? null : session.referrer,
    pageViews: pageViewsBySession[session.id] || [],
    events: eventsBySession[session.id] || [],
  }));

  // Compute time-to-complete
  let timeToComplete: number | null = null;
  if (conversion && sessionRows.length > 0) {
    const firstVisit = new Date(sessionRows[0].started_at);
    const conversionTime = new Date(conversion.created_at);
    timeToComplete = Math.round((conversionTime.getTime() - firstVisit.getTime()) / 1000);
  }

  res.status(200).json({
    visitor: {
      id: visitorId,
      totalSessions: sessionRows.length,
      totalPageViews: pageViewRows.length,
      totalEvents: eventRows.length,
      firstVisit: sessionRows[0]?.started_at || null,
      lastVisit: sessionRows[sessionRows.length - 1]?.last_activity || null,
    },
    conversion: conversion || null,
    timeToComplete,
    sessions: sessionsWithPages,
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/visitor-journey')({
  server: { handlers: allMethods(routeHandler) },
});
