import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { SHAREABLE_ANALYTICS_SECTIONS, SHARE_LINK_RANGES } from '@/lib/db/site-share-links';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

export const routeHandler = defineSiteRoute({
  GET: {
    scope: 'read',
    admin: true,
    handler: async ({ res, siteId, tdb }) => {
      await tdb.assertSiteInOrg(siteId);
      const state = await tdb.listSiteShareLinks(siteId);
      return res.status(200).json(state);
    },
  },
  POST: {
    scope: 'write',
    admin: true,
    body: z
      .object({
        action: z.enum(['create_link', 'update_link', 'revoke_link']).optional(),
        uid: z.string().trim().max(80).optional(),
        label: z.string().trim().max(80).optional(),
        sections: z.array(z.enum(SHAREABLE_ANALYTICS_SECTIONS)).max(10).optional(),
        siteIds: z.array(z.number().int().positive()).max(25).optional(),
        maskEmails: z.boolean().optional(),
        defaultRange: z.enum(SHARE_LINK_RANGES).optional(),
        expiresAt: z.string().trim().max(64).nullable().optional(),
      })
      .strict(),
    invalidBodyCode: 'share_link_request_invalid',
    handler: async ({ req, res, siteId, tdb, body }) => {
      await tdb.assertSiteInOrg(siteId);
      if (!body.action) {
        return jsonError(res, {
          code: 'share_link_request_invalid',
          message: 'Missing share link action.',
          httpStatus: 422,
        });
      }

      if (body.action === 'create_link') {
        const created = await tdb.createSiteShareLink(siteId, {
          label: body.label,
          sections: body.sections,
          siteIds: body.siteIds,
          maskEmails: body.maskEmails,
          defaultRange: body.defaultRange,
          expiresAt: body.expiresAt,
        });
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.share_link_created',
          targetType: 'site_share_link',
          targetId: created.link.uid,
          metadata: {
            label: created.link.label,
            sections: created.link.sections,
            siteIds: created.link.siteIds ?? [siteId],
            maskEmails: created.link.maskEmails,
            expiresAt: created.link.expiresAt ?? null,
          },
        });
        return res.status(200).json(created);
      }

      if (body.action === 'update_link') {
        if (!body.uid) {
          return jsonError(res, {
            code: 'share_link_request_invalid',
            message: 'Missing share link uid.',
            httpStatus: 422,
          });
        }
        const updated = await tdb.updateSiteShareLink(siteId, {
          uid: body.uid,
          label: body.label,
          sections: body.sections,
          siteIds: body.siteIds,
          maskEmails: body.maskEmails,
          defaultRange: body.defaultRange,
          expiresAt: body.expiresAt,
        });
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.share_link_updated',
          targetType: 'site_share_link',
          targetId: updated.link.uid,
          metadata: {
            label: updated.link.label,
            sections: updated.link.sections,
            siteIds: updated.link.siteIds ?? [siteId],
            maskEmails: updated.link.maskEmails,
            expiresAt: updated.link.expiresAt ?? null,
          },
        });
        return res.status(200).json(updated);
      }

      if (!body.uid) {
        return jsonError(res, {
          code: 'share_link_request_invalid',
          message: 'Missing share link uid.',
          httpStatus: 422,
        });
      }
      const revoked = await tdb.revokeSiteShareLink(siteId, body.uid);
      await logAudit({
        req,
        user: req.user,
        siteId,
        action: 'site.share_link_revoked',
        targetType: 'site_share_link',
        targetId: body.uid,
        metadata: {},
      });
      return res.status(200).json(revoked);
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/share-links')({
  server: { handlers: allMethods(routeHandler) },
});
