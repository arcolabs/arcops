import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { getYandexRecrawlQuota } from '@/lib/yandex';
import { parsePositiveSiteId, yandexIntegrationErrorResponse } from '@/lib/yandex-http';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  try {
    const orgId = req.org?.orgId;
    if (!orgId) return res.status(401).json({ error: 'Unauthorized' });
    return res.status(200).json(await getYandexRecrawlQuota(siteId, orgId));
  } catch (error) {
    return yandexIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/yandex/quota')({
  server: { handlers: allMethods(routeHandler) },
});
