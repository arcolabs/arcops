import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import type { AuthorityPlacementUpsertInput } from '@/lib/db/site-authority';
import { shareLinkAllowsSection } from '@/lib/db/site-share-links';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

const placementKindSchema = z.enum(['registry', 'article', 'directory']);
const placementStatusSchema = z.enum([
  'planned',
  'submitted',
  'needs_verification',
  'live',
  'lost',
  'rejected',
]);
const placementLinkRelSchema = z.enum(['dofollow', 'nofollow', 'unknown']);

const placementItemSchema = z
  .object({
    placementKey: z.string().trim().max(300).optional(),
    placement_key: z.string().trim().max(300).optional(),
    kind: placementKindSchema.optional(),
    sourceDomain: z.string().trim().max(255).optional(),
    source_domain: z.string().trim().max(255).optional(),
    title: z.string().trim().max(300).optional(),
    listingUrl: z.string().trim().max(1000).nullable().optional(),
    listing_url: z.string().trim().max(1000).nullable().optional(),
    targetUrls: z.array(z.string().trim().max(1000)).max(100).optional(),
    target_urls: z.array(z.string().trim().max(1000)).max(100).optional(),
    status: placementStatusSchema.optional(),
    linkRel: placementLinkRelSchema.optional(),
    link_rel: placementLinkRelSchema.optional(),
    directoryId: z.number().int().positive().nullable().optional(),
    directory_id: z.number().int().positive().nullable().optional(),
    utmCampaignId: z.number().int().positive().nullable().optional(),
    utm_campaign_id: z.number().int().positive().nullable().optional(),
    costCents: z.number().int().min(0).nullable().optional(),
    cost_cents: z.number().int().min(0).nullable().optional(),
    badgeRequired: z.boolean().optional(),
    badge_required: z.boolean().optional(),
    followUpAt: z.string().trim().max(64).nullable().optional(),
    follow_up_at: z.string().trim().max(64).nullable().optional(),
    ownerChannel: z.string().trim().max(120).nullable().optional(),
    owner_channel: z.string().trim().max(120).nullable().optional(),
    inboxThreadId: z.number().int().positive().nullable().optional(),
    inbox_thread_id: z.number().int().positive().nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    submittedAt: z.string().trim().max(64).nullable().optional(),
    submitted_at: z.string().trim().max(64).nullable().optional(),
    verifiedAt: z.string().trim().max(64).nullable().optional(),
    verified_at: z.string().trim().max(64).nullable().optional(),
  })
  .strict();

const requestBodySchema = z
  .object({
    action: z.enum(['upsert', 'verify_live']).optional(),
    placements: z.array(placementItemSchema).max(200).optional(),
    retirePlacementKeys: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
    retire_placement_keys: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
    placementIds: z.array(z.number().int().positive()).max(200).optional(),
    verifyLive: z.boolean().optional(),
    placementKey: z.string().trim().max(300).optional(),
    placement_key: z.string().trim().max(300).optional(),
    kind: placementKindSchema.optional(),
    sourceDomain: z.string().trim().max(255).optional(),
    source_domain: z.string().trim().max(255).optional(),
    title: z.string().trim().max(300).optional(),
    listingUrl: z.string().trim().max(1000).nullable().optional(),
    listing_url: z.string().trim().max(1000).nullable().optional(),
    targetUrls: z.array(z.string().trim().max(1000)).max(100).optional(),
    target_urls: z.array(z.string().trim().max(1000)).max(100).optional(),
    status: placementStatusSchema.optional(),
    linkRel: placementLinkRelSchema.optional(),
    link_rel: placementLinkRelSchema.optional(),
    directoryId: z.number().int().positive().nullable().optional(),
    directory_id: z.number().int().positive().nullable().optional(),
    utmCampaignId: z.number().int().positive().nullable().optional(),
    utm_campaign_id: z.number().int().positive().nullable().optional(),
    costCents: z.number().int().min(0).nullable().optional(),
    cost_cents: z.number().int().min(0).nullable().optional(),
    badgeRequired: z.boolean().optional(),
    badge_required: z.boolean().optional(),
    followUpAt: z.string().trim().max(64).nullable().optional(),
    follow_up_at: z.string().trim().max(64).nullable().optional(),
    ownerChannel: z.string().trim().max(120).nullable().optional(),
    owner_channel: z.string().trim().max(120).nullable().optional(),
    inboxThreadId: z.number().int().positive().nullable().optional(),
    inbox_thread_id: z.number().int().positive().nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    submittedAt: z.string().trim().max(64).nullable().optional(),
    submitted_at: z.string().trim().max(64).nullable().optional(),
    verifiedAt: z.string().trim().max(64).nullable().optional(),
    verified_at: z.string().trim().max(64).nullable().optional(),
  })
  .strict();

function normalizePlacementItem(
  raw: z.infer<typeof placementItemSchema>,
): AuthorityPlacementUpsertInput | null {
  const kind = raw.kind;
  const sourceDomain = (raw.sourceDomain ?? raw.source_domain ?? '').trim();
  const title = (raw.title ?? sourceDomain).trim();
  if (!kind || !sourceDomain || !title) return null;

  const hasListingUrl = raw.listingUrl !== undefined || raw.listing_url !== undefined;
  const listingUrl = raw.listingUrl ?? raw.listing_url ?? null;
  const hasTargetUrls = raw.targetUrls !== undefined || raw.target_urls !== undefined;
  const targetUrls = raw.targetUrls ?? raw.target_urls;
  const hasLinkRel = raw.linkRel !== undefined || raw.link_rel !== undefined;
  const linkRel = raw.linkRel ?? raw.link_rel;
  const hasUtmCampaignId = raw.utmCampaignId !== undefined || raw.utm_campaign_id !== undefined;
  const utmCampaignId = raw.utmCampaignId ?? raw.utm_campaign_id;
  const hasCostCents = raw.costCents !== undefined || raw.cost_cents !== undefined;
  const costCents = raw.costCents ?? raw.cost_cents ?? null;
  const hasBadgeRequired = raw.badgeRequired !== undefined || raw.badge_required !== undefined;
  const badgeRequired = raw.badgeRequired ?? raw.badge_required;
  const hasFollowUpAt = raw.followUpAt !== undefined || raw.follow_up_at !== undefined;
  const followUpAt = raw.followUpAt ?? raw.follow_up_at ?? null;
  const hasOwnerChannel = raw.ownerChannel !== undefined || raw.owner_channel !== undefined;
  const ownerChannel = raw.ownerChannel ?? raw.owner_channel ?? null;
  const hasInboxThreadId = raw.inboxThreadId !== undefined || raw.inbox_thread_id !== undefined;
  const inboxThreadId = raw.inboxThreadId ?? raw.inbox_thread_id ?? null;
  const hasSubmittedAt = raw.submittedAt !== undefined || raw.submitted_at !== undefined;
  const submittedAt = raw.submittedAt ?? raw.submitted_at ?? null;
  const hasVerifiedAt = raw.verifiedAt !== undefined || raw.verified_at !== undefined;
  const verifiedAt = raw.verifiedAt ?? raw.verified_at ?? null;

  return {
    placementKey: raw.placementKey ?? raw.placement_key,
    kind,
    sourceDomain,
    title,
    ...(hasListingUrl ? { listingUrl } : {}),
    ...(hasTargetUrls ? { targetUrls } : {}),
    status: raw.status ?? 'submitted',
    ...(hasLinkRel ? { linkRel } : {}),
    directoryId: raw.directoryId ?? raw.directory_id,
    ...(hasUtmCampaignId ? { utmCampaignId } : {}),
    ...(hasCostCents ? { costCents } : {}),
    ...(hasBadgeRequired ? { badgeRequired } : {}),
    ...(hasFollowUpAt ? { followUpAt } : {}),
    ...(hasOwnerChannel ? { ownerChannel } : {}),
    ...(hasInboxThreadId ? { inboxThreadId } : {}),
    ...(raw.notes !== undefined ? { notes: raw.notes } : {}),
    ...(hasSubmittedAt ? { submittedAt } : {}),
    ...(hasVerifiedAt ? { verifiedAt } : {}),
  };
}

function isSiteConstrainedRequest(req: {
  org?: { siteConstraint?: number | null; siteConstraints?: readonly number[] | null };
}): boolean {
  return (
    req.org?.siteConstraint != null ||
    (Array.isArray(req.org?.siteConstraints) && req.org.siteConstraints.length > 0)
  );
}

export const routeHandler = defineSiteRoute({
  GET: {
    scope: 'read',
    handler: async ({ req, res, siteId, tdb }) => {
      await tdb.assertSiteInOrg(siteId);
      const isReadOnlyShare = Boolean(req.shareLink);
      const isSiteConstrained = isSiteConstrainedRequest(req);
      const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');
      const overview = await tdb.listSiteAuthorityPlacements(siteId, {
        readOnly: isReadOnlyShare,
        shareLink: isReadOnlyShare,
        includeSiblingChannels: !isReadOnlyShare && !isSiteConstrained,
        includeRevenue,
        includeInternalNotes: !isReadOnlyShare,
      });
      return res.status(200).json(overview);
    },
  },
  POST: {
    scope: 'write',
    body: requestBodySchema,
    invalidBodyCode: 'authority_placement_invalid',
    handler: async ({ req, res, siteId, tdb, body }) => {
      if (req.shareLink) {
        return res.status(403).json({ error: 'Shared report links are read-only.' });
      }
      await tdb.assertSiteInOrg(siteId);
      const isSiteConstrained = isSiteConstrainedRequest(req);

      const action = body.action ?? 'upsert';
      if (action === 'verify_live') {
        const verification = await tdb.verifySiteAuthorityPlacementsLive(siteId, {
          placementIds: body.placementIds,
        });
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.authority_placements_verified',
          targetType: 'site_authority_placements',
          targetId: String(siteId),
          metadata: verification,
        });
        const overview = await tdb.listSiteAuthorityPlacements(siteId, {
          includeSiblingChannels: !isSiteConstrained,
        });
        return res.status(200).json({ ...overview, verification });
      }

      const rawItems = Array.isArray(body.placements)
        ? body.placements
        : body.kind || body.sourceDomain || body.source_domain
          ? [body]
          : [];

      const items: AuthorityPlacementUpsertInput[] = [];
      for (const raw of rawItems) {
        const normalized = normalizePlacementItem(raw);
        if (!normalized) {
          return jsonError(res, {
            code: 'authority_placement_invalid',
            message: 'Each placement requires kind, sourceDomain, and title.',
            httpStatus: 422,
          });
        }
        items.push(normalized);
      }

      const retireKeys = body.retirePlacementKeys ?? body.retire_placement_keys ?? [];

      if (items.length === 0 && retireKeys.length === 0) {
        return jsonError(res, {
          code: 'authority_placement_invalid',
          message:
            'Provide at least one placement to upsert, retirePlacementKeys, or set action to verify_live.',
          httpStatus: 422,
        });
      }

      const result = await tdb.upsertSiteAuthorityPlacements(siteId, items, {
        retirePlacementKeys: retireKeys,
      });
      const verification = body.verifyLive
        ? await tdb.verifySiteAuthorityPlacementsLive(siteId, {
            placementIds: body.placementIds ?? result.placementIds,
          })
        : undefined;

      await logAudit({
        req,
        user: req.user,
        siteId,
        action: 'site.authority_placements_upserted',
        targetType: 'site_authority_placements',
        targetId: String(siteId),
        metadata: {
          retiredCount: result.retiredCount,
          upsertedCount: result.upsertedCount,
          verifiedCount: verification?.verifiedCount ?? 0,
        },
      });

      const overview = await tdb.listSiteAuthorityPlacements(siteId, {
        includeSiblingChannels: !isSiteConstrained,
      });
      return res.status(200).json({
        ...overview,
        ...(retireKeys.length > 0 ? { retiredCount: result.retiredCount } : {}),
        upsertedCount: result.upsertedCount,
        ...(verification ? { verification } : {}),
      });
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/authority/placements')({
  server: { handlers: allMethods(routeHandler) },
});
