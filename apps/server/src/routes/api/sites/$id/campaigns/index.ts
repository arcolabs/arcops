import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { shareLinkAllowsSection } from '@/lib/db/site-share-links';
import { parseDateRange } from '@/lib/analytics';
import { buildCampaignUrl, normalizeCampaignInput } from '@/lib/campaigns';
import { campaigns } from '@/db/schema';
import { eq, and, isNull, sql } from 'drizzle-orm';

const handler = async function handler(req: any, res: any) {
  const siteId = Number(req.query.id);
  if (isNaN(siteId)) return res.status(400).json({ error: 'Invalid site id' });

  if (!(await siteInRequestOrg(req, siteId))) {
    return res.status(404).json({ error: 'Site not found' });
  }

  if (req.method === 'GET') {
    const range = parseDateRange(req.query);

    const campaignRows = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.siteId, siteId), isNull(campaigns.archivedAt)))
      .orderBy(sql`${campaigns.createdAt} DESC`);

    // Aggregate sessions and conversions by UTM tuple, then match each
    // campaign against the buckets in JS. One query per table beats one
    // query per campaign and stays clean.
    const sessionAgg = await db.execute(sql`
      SELECT
        COALESCE(utm_source, '') AS utm_source,
        COALESCE(utm_medium, '') AS utm_medium,
        COALESCE(utm_campaign, '') AS utm_campaign,
        COALESCE(utm_term, '') AS utm_term,
        COALESCE(utm_content, '') AS utm_content,
        COUNT(DISTINCT visitor_id) AS visitors,
        COUNT(*) AS sessions
      FROM sessions
      WHERE site_id = ${siteId}
        AND utm_source IS NOT NULL AND utm_source != ''
        AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      GROUP BY utm_source, utm_medium, utm_campaign, utm_term, utm_content
    `);

    const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');

    // Attribution uses the customer's first-touch UTM — the visit that
    // originally brought them in, not the session that happened to be open
    // when they checked out. Charges whose customer has no UTM on record
    // are excluded from the tuple aggregation (they still show up as
    // unattributed revenue on the Revenue page, just not bucketed here).
    const convAgg = await db.execute(sql`
      SELECT
        COALESCE(sc.first_utm_source, '') AS utm_source,
        COALESCE(sc.first_utm_medium, '') AS utm_medium,
        COALESCE(sc.first_utm_campaign, '') AS utm_campaign,
        COUNT(*) AS conversions,
        ${includeRevenue ? sql`COALESCE(SUM(ch.amount_cents), 0)` : sql`0`} AS revenue
      FROM stripe_charges ch
      INNER JOIN stripe_customers sc
        ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
      WHERE ch.site_id = ${siteId}
        AND ch.status = 'succeeded'
        AND sc.first_utm_source IS NOT NULL AND sc.first_utm_source != ''
        AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
      GROUP BY utm_source, utm_medium, utm_campaign
    `);

    function sessionMatch(row: any, c: any) {
      if (row.utm_source !== (c.utmSource ?? '')) return false;
      if (c.utmMedium && row.utm_medium !== c.utmMedium) return false;
      if (c.utmCampaign && row.utm_campaign !== c.utmCampaign) return false;
      if (c.utmTerm && row.utm_term !== c.utmTerm) return false;
      if (c.utmContent && row.utm_content !== c.utmContent) return false;
      return true;
    }
    function convMatch(row: any, c: any) {
      if (row.utm_source !== (c.utmSource ?? '')) return false;
      if (c.utmMedium && row.utm_medium !== c.utmMedium) return false;
      if (c.utmCampaign && row.utm_campaign !== c.utmCampaign) return false;
      return true;
    }

    // Map drizzle camelCase to snake_case for buildCampaignUrl + enrichment
    const enriched = campaignRows.map((c) => {
      let visitors = 0,
        sessions = 0,
        conversions = 0,
        revenue = 0;
      for (const s of sessionAgg) {
        if (sessionMatch(s, c)) {
          visitors += Number(s.visitors);
          sessions += Number(s.sessions);
        }
      }
      for (const v of convAgg) {
        if (convMatch(v, c)) {
          conversions += Number(v.conversions);
          if (includeRevenue) {
            revenue += Number(v.revenue);
          }
        }
      }
      const flat = {
        id: c.id,
        site_id: c.siteId,
        label: c.label,
        destination: c.destination,
        utm_source: c.utmSource,
        utm_medium: c.utmMedium,
        utm_campaign: c.utmCampaign,
        utm_term: c.utmTerm,
        utm_content: c.utmContent,
        notes: c.notes,
        created_at: c.createdAt,
        archived_at: c.archivedAt,
      };
      return {
        ...flat,
        url: buildCampaignUrl(flat as any),
        visitors,
        sessions,
        conversions,
        revenue,
        conv_rate: sessions > 0 ? conversions / sessions : 0,
      };
    });

    return res.status(200).json({ campaigns: enriched, period: req.query.period || '30d' });
  }

  if (req.method === 'POST') {
    const input = normalizeCampaignInput(req.body);
    if (!input) {
      return res.status(400).json({ error: 'label, destination, and utm_source are required' });
    }
    if (!buildCampaignUrl(input)) {
      return res.status(400).json({ error: 'destination must be a valid URL (include https://)' });
    }

    const [created] = await db
      .insert(campaigns)
      .values({
        siteId,
        label: input.label,
        destination: input.destination,
        utmSource: input.utm_source,
        utmMedium: input.utm_medium ?? null,
        utmCampaign: input.utm_campaign ?? null,
        utmTerm: input.utm_term ?? null,
        utmContent: input.utm_content ?? null,
        notes: input.notes ?? null,
      })
      .returning();

    const flat = {
      id: created.id,
      site_id: created.siteId,
      label: created.label,
      destination: created.destination,
      utm_source: created.utmSource,
      utm_medium: created.utmMedium,
      utm_campaign: created.utmCampaign,
      utm_term: created.utmTerm,
      utm_content: created.utmContent,
      notes: created.notes,
      created_at: created.createdAt,
      archived_at: created.archivedAt,
    };

    return res.status(201).json({
      campaign: { ...flat, url: buildCampaignUrl(flat as any) },
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};

const routeHandler = withAuthOrToken(handler, { requiredScope: { GET: 'read', POST: 'write' } });

export const Route = createFileRoute('/api/sites/$id/campaigns/')({
  server: { handlers: allMethods(routeHandler) },
});
