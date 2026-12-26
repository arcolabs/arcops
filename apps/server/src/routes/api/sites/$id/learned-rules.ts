import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

export const routeHandler = defineSiteRoute({
  GET: {
    scope: 'read',
    handler: async ({ res, siteId, tdb }) => {
      await tdb.assertSiteInOrg(siteId);
      return res.status(200).json({ rules: await tdb.listSiteLearnedRules(siteId) });
    },
  },
  POST: {
    scope: 'write',
    body: z.object({ text: z.string().trim().max(300).optional() }).strict(),
    invalidBodyCode: 'rule_text_invalid',
    handler: async ({ req, res, siteId, tdb, body }) => {
      await tdb.assertSiteInOrg(siteId);
      const adminActor = req.apiKey ? null : await requireCurrentOrgAdminActor(req);
      if (!req.apiKey && !adminActor) {
        return workspaceAdminRequired(res);
      }
      const text = body.text?.trim() ?? '';
      if (!text) {
        return jsonError(res, {
          code: 'rule_text_invalid',
          message: 'Rule text is required.',
          httpStatus: 422,
        });
      }
      const actorLabel =
        adminActor?.actor ??
        req.user?.email ??
        (req.apiKey?.id ? `api-key:${req.apiKey.id}` : 'authenticated-actor');
      const rule = await tdb.createSiteLearnedRule(siteId, text, actorLabel);
      await logAudit({
        req,
        user: req.user,
        siteId,
        action: 'site.learned_rule_created',
        targetType: 'site_learned_rule',
        targetId: rule.uid,
        metadata: { source: req.apiKey ? 'api_key' : 'manual' },
      });
      return res.status(201).json({ rule });
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/learned-rules')({
  server: { handlers: allMethods(routeHandler) },
});
