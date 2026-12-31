import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { bindBingSite, resolveBingPropertyUid } from '@/lib/bing';
import { parsePositiveSiteId, bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(404).json({ error: 'Site not found' });
  if (!(await siteInRequestOrg(req, siteId)))
    return res.status(404).json({ error: 'Site not found' });
  try {
    const connectionUid =
      typeof req.body?.connection_uid === 'string' ? req.body.connection_uid.trim() : '';
    const propertyUid =
      typeof req.body?.property_uid === 'string' ? req.body.property_uid.trim() : '';
    const bingSiteUrl = await resolveBingPropertyUid(siteId, connectionUid, propertyUid);
    if (!bingSiteUrl)
      return res
        .status(400)
        .json({ error: 'The selected provider site does not match this Arcops site.' });
    await bindBingSite({
      siteId,
      orgId: actor.orgId,
      connectionUid,
      bingSiteUrl,
      actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/bing/link')({
  server: { handlers: allMethods(routeHandler) },
});
