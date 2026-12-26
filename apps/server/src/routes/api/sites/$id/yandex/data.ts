import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { getYandexSearchSnapshot, resolveYandexCalendarWindows } from '@/lib/yandex';
import { parsePositiveSiteId, yandexIntegrationErrorResponse } from '@/lib/yandex-http';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  try {
    const orgId = req.org?.orgId;
    if (!orgId) return res.status(401).json({ error: 'Unauthorized' });
    const window = resolveYandexCalendarWindows(req.query);
    const isShare = Boolean((req as any).shareLink);
    const forceRefresh = !isShare && (req.query.refresh === '1' || req.query.refresh === 'true');
    const { diagnosticsSync: _diagnosticsSync, ...snapshot } = await getYandexSearchSnapshot(
      siteId,
      orgId,
      window,
      { forceRefresh, cacheOnly: isShare },
    );
    return res.status(200).json(snapshot);
  } catch (error) {
    return yandexIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/yandex/data')({
  server: { handlers: allMethods(routeHandler) },
});
