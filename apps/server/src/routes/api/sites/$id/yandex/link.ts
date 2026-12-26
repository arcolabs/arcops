import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { bindYandexSite, resolveYandexPropertyUid } from '@/lib/yandex';
import { parsePositiveSiteId, yandexIntegrationErrorResponse } from '@/lib/yandex-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(404).json({ error: 'Site not found' });
  try {
    const connectionUid =
      typeof req.body?.connection_uid === 'string' ? req.body.connection_uid.trim() : '';
    const propertyUid =
      typeof req.body?.property_uid === 'string' ? req.body.property_uid.trim() : '';
    const host = await resolveYandexPropertyUid(siteId, actor.orgId, connectionUid, propertyUid);
    if (!host) {
      return res
        .status(400)
        .json({ error: 'The selected Yandex host does not match this Arcops site.' });
    }
    await bindYandexSite({
      siteId,
      orgId: actor.orgId,
      connectionUid,
      yandexHostId: host.hostId,
      yandexHostUrl: host.hostUrl,
      actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    return yandexIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/yandex/link')({
  server: { handlers: allMethods(routeHandler) },
});
