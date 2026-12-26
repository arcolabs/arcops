import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const portfolioOverviewHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

  return withTenant(req, res, async (tdb) => {
    const startedAt = performance.now();
    const overview = await tdb.getWorkspacePortfolioOverview();
    res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
    return res.status(200).json(overview);
  });
});

export const routeHandler = withAuthOrToken(portfolioOverviewHandler, {
  requiredScope: 'read',
});

export const Route = createFileRoute('/api/workspace/portfolio-overview')({
  server: { handlers: allMethods(routeHandler) },
});
