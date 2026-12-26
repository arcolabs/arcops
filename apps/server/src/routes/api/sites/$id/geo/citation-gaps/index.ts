import { createFileRoute } from '@tanstack/react-router';
import { and, desc, eq } from 'drizzle-orm';
import { siteGeoCitationGaps, sites } from '@/db/schema';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    const statusFilter = String(req.query.status ?? 'open');
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);

    return withTenant(req, res, async (tdb) => {
      const [site] = await systemDb
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
        .limit(1);
      if (!site) return res.status(404).json({ error: 'Site not found' });

      const conds = [
        eq(siteGeoCitationGaps.orgId, tdb.orgId),
        eq(siteGeoCitationGaps.siteId, siteId),
      ];
      if (
        statusFilter === 'open' ||
        statusFilter === 'promoted' ||
        statusFilter === 'dismissed' ||
        statusFilter === 'resolved'
      ) {
        conds.push(eq(siteGeoCitationGaps.status, statusFilter));
      }

      const gaps = await systemDb
        .select()
        .from(siteGeoCitationGaps)
        .where(and(...conds))
        .orderBy(desc(siteGeoCitationGaps.priorityScore), desc(siteGeoCitationGaps.citations30d))
        .limit(limit);

      return res.status(200).json({
        site_id: siteId,
        status: statusFilter,
        gaps: gaps.map((g) => ({
          id: g.id,
          cited_url: g.citedUrl,
          source_domain: g.sourceDomain,
          url_class: g.urlClass,
          action_hint: g.actionHint,
          citations_30d: g.citations30d,
          engines_count: g.enginesCount,
          prompt_ids: g.promptIdsJson,
          competitors_present: g.competitorsPresentJson,
          brand_present_in_answer: g.brandPresentInAnswer,
          ds_authority: g.dsAuthority,
          priority_score: g.priorityScore,
          linked_placement_id: g.linkedPlacementId,
          status: g.status,
          last_seen_at: g.lastSeenAt.toISOString(),
        })),
      });
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/citation-gaps/')({
  server: { handlers: allMethods(routeHandler) },
});
