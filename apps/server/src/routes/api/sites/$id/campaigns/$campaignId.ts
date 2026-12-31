import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { buildCampaignUrl } from '@/lib/campaigns';
import { campaigns } from '@/db/schema';
import { eq, and } from 'drizzle-orm';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    const campaignId = Number(req.query.campaignId);
    if (isNaN(siteId) || isNaN(campaignId)) return res.status(400).json({ error: 'Invalid id' });
    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    const [campaign] = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.siteId, siteId)));
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });

    if (req.method === 'GET') {
      const flat = {
        id: campaign.id,
        site_id: campaign.siteId,
        label: campaign.label,
        destination: campaign.destination,
        utm_source: campaign.utmSource,
        utm_medium: campaign.utmMedium,
        utm_campaign: campaign.utmCampaign,
        utm_term: campaign.utmTerm,
        utm_content: campaign.utmContent,
        notes: campaign.notes,
        created_at: campaign.createdAt,
        archived_at: campaign.archivedAt,
      };
      return res.status(200).json({ campaign: { ...flat, url: buildCampaignUrl(flat as any) } });
    }

    if (req.method === 'PUT') {
      // Only label and notes are mutable; UTM fields are immutable so the
      // historical attribution stays consistent with the link the user
      // already shared externally.
      const label = typeof req.body?.label === 'string' ? req.body.label.trim() : null;
      const notes =
        req.body?.notes === undefined
          ? undefined
          : req.body.notes === null || req.body.notes === ''
            ? null
            : String(req.body.notes).trim();

      const patch: Partial<typeof campaigns.$inferInsert> = {};
      if (label !== null && label !== '') patch.label = label;
      if (notes !== undefined) patch.notes = notes;

      let updated = campaign;
      if (Object.keys(patch).length > 0) {
        const [result] = await db
          .update(campaigns)
          .set(patch)
          .where(and(eq(campaigns.id, campaignId), eq(campaigns.siteId, siteId)))
          .returning();
        updated = result;
      }

      const flat = {
        id: updated.id,
        site_id: updated.siteId,
        label: updated.label,
        destination: updated.destination,
        utm_source: updated.utmSource,
        utm_medium: updated.utmMedium,
        utm_campaign: updated.utmCampaign,
        utm_term: updated.utmTerm,
        utm_content: updated.utmContent,
        notes: updated.notes,
        created_at: updated.createdAt,
        archived_at: updated.archivedAt,
      };
      return res.status(200).json({ campaign: { ...flat, url: buildCampaignUrl(flat as any) } });
    }

    if (req.method === 'DELETE') {
      await db
        .delete(campaigns)
        .where(and(eq(campaigns.id, campaignId), eq(campaigns.siteId, siteId)));
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/campaigns/$campaignId')({
  server: { handlers: allMethods(routeHandler) },
});
