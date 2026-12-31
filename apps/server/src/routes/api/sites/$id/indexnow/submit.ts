import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { submitIndexNow } from '@/lib/indexnow';
import { parsePositiveSiteId, bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  if (!(await siteInRequestOrg(req, siteId))) {
    return res.status(404).json({ error: 'Site not found' });
  }
  try {
    const urls = Array.isArray(req.body?.urls)
      ? req.body.urls.filter((value: unknown): value is string => typeof value === 'string')
      : [];
    return res.status(200).json(await submitIndexNow({ siteId, urls }));
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/indexnow/submit')({
  server: { handlers: allMethods(routeHandler) },
});
