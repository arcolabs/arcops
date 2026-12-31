import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  bingPropertyUid,
  bingSiteMatchesDomain,
  getBingManagementConnection,
  listBingSites,
} from '@/lib/bing';
import { parsePositiveSiteId, bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(404).json({ error: 'Site not found' });
  if (!(await siteInRequestOrg(req, siteId)))
    return res.status(404).json({ error: 'Site not found' });
  try {
    const connectionUid =
      typeof req.query.connection_uid === 'string' ? req.query.connection_uid.trim() : undefined;
    const managed = await getBingManagementConnection(siteId, connectionUid);
    if (!managed) return res.status(409).json({ error: 'Connect a Bing Webmaster grant first.' });
    const properties = (await listBingSites(siteId, connectionUid))
      .filter((entry) => bingSiteMatchesDomain(entry.siteUrl, managed.site.domain))
      // The local site domain is already known by the caller and the provider
      // property URL is intentionally never echoed. The opaque UID is enough
      // to submit the selected property back to the server.
      .map((entry) => ({
        property_uid: bingPropertyUid(entry.siteUrl),
        label: 'Verified Bing property',
      }));
    return res.status(200).json({ properties });
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/bing/properties')({
  server: { handlers: allMethods(routeHandler) },
});
