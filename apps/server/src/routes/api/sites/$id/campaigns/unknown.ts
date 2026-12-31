import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { parseDateRange } from '@/lib/analytics';
import { campaigns } from '@/db/schema';
import { eq, and, isNull, sql } from 'drizzle-orm';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const siteId = Number(req.query.id);
  if (isNaN(siteId)) return res.status(400).json({ error: 'Invalid site id' });

  if (!(await siteInRequestOrg(req, siteId))) {
    return res.status(404).json({ error: 'Site not found' });
  }

  const range = parseDateRange(req.query);

  const seen = await db.execute(sql`
    SELECT
      COALESCE(utm_source, '') AS utm_source,
      COALESCE(utm_medium, '') AS utm_medium,
      COALESCE(utm_campaign, '') AS utm_campaign,
      COUNT(DISTINCT visitor_id) AS visitors,
      COUNT(*) AS sessions
    FROM sessions
    WHERE site_id = ${siteId}
      AND utm_source IS NOT NULL AND utm_source != ''
      AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
    GROUP BY utm_source, utm_medium, utm_campaign
    HAVING COUNT(*) > 0
    ORDER BY sessions DESC
  `);

  const known = await db
    .select({
      utmSource: campaigns.utmSource,
      utmMedium: campaigns.utmMedium,
      utmCampaign: campaigns.utmCampaign,
    })
    .from(campaigns)
    .where(and(eq(campaigns.siteId, siteId), isNull(campaigns.archivedAt)));

  // A seen tuple is "known" if any campaign covers it. Campaigns with NULL
  // medium/campaign capture all sub-tuples with their source.
  function isKnown(s: any) {
    return known.some(
      (c) =>
        s.utm_source === c.utmSource &&
        (!c.utmMedium || s.utm_medium === c.utmMedium) &&
        (!c.utmCampaign || s.utm_campaign === c.utmCampaign),
    );
  }

  const unknown = seen.filter((s) => !isKnown(s));

  return res.status(200).json({ unknown });
});

export const Route = createFileRoute('/api/sites/$id/campaigns/unknown')({
  server: { handlers: allMethods(routeHandler) },
});
