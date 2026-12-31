import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { disableIndexNowCredential, saveIndexNowCredential } from '@/lib/indexnow';
import { parsePositiveSiteId, bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'DELETE')
    return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  if (!(await siteInRequestOrg(req, siteId))) {
    return res.status(404).json({ error: 'Site not found' });
  }
  try {
    if (req.method === 'DELETE') {
      const disabled = await disableIndexNowCredential({
        siteId,
        orgId: actor.orgId,
        actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
      });
      return disabled
        ? res.status(200).json({ ok: true })
        : res.status(404).json({ error: 'IndexNow credential not found' });
    }
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const keyLocation =
      typeof req.body?.key_location === 'string' ? req.body.key_location.trim() : undefined;
    await saveIndexNowCredential({
      siteId,
      orgId: actor.orgId,
      key,
      keyLocation,
      createdByUserId: actor.baUserId,
      actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/indexnow/credentials')({
  server: { handlers: allMethods(routeHandler) },
});
