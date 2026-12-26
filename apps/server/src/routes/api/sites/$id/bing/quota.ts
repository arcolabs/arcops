import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { getBingSubmissionQuota } from '@/lib/bing';
import { parsePositiveSiteId, bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  try {
    return res.status(200).json(await getBingSubmissionQuota(siteId));
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/bing/quota')({
  server: { handlers: allMethods(routeHandler) },
});
