import { createFileRoute } from '@tanstack/react-router';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

export const routeHandler = defineSiteRoute({
  DELETE: {
    scope: 'write',
    handler: async ({ req, res, siteId, tdb }) => {
      await tdb.assertSiteInOrg(siteId);
      if (!req.apiKey && !(await requireCurrentOrgAdminActor(req))) {
        return workspaceAdminRequired(res);
      }
      const uid = String(req.query.ruleUid ?? '');
      if (!/^slr_[0-9a-f-]{36}$/.test(uid))
        return res.status(404).json({ code: 'learned_rule_not_found' });
      await tdb.deleteSiteLearnedRule(siteId, uid);
      await logAudit({
        req,
        user: req.user,
        siteId,
        action: 'site.learned_rule_deleted',
        targetType: 'site_learned_rule',
        targetId: uid,
      });
      return res.status(200).json({ ok: true });
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/learned-rules/$ruleUid')({
  server: { handlers: allMethods(routeHandler) },
});
