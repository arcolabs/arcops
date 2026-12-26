import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { getYandexManagementConnection, listYandexSites, yandexPropertyUid } from '@/lib/yandex';
import { parsePositiveSiteId, yandexIntegrationErrorResponse } from '@/lib/yandex-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(404).json({ error: 'Site not found' });
  try {
    const connectionUid =
      typeof req.query.connection_uid === 'string' ? req.query.connection_uid.trim() : undefined;
    const managed = await getYandexManagementConnection(siteId, actor.orgId, connectionUid);
    if (!managed) return res.status(409).json({ error: 'Connect a Yandex Webmaster token first.' });
    const { hosts, allVerifiedCount } = await listYandexSites(siteId, actor.orgId, connectionUid);
    const properties = hosts.map((entry) => ({
      property_uid: yandexPropertyUid(entry.hostId),
      label: 'Verified Yandex host',
      data_status: entry.dataStatus,
    }));
    return res.status(200).json({ properties, all_verified_count: allVerifiedCount });
  } catch (error) {
    return yandexIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/yandex/properties')({
  server: { handlers: allMethods(routeHandler) },
});
