import { createFileRoute } from '@tanstack/react-router';
import { methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { readBillingV2Enabled, resolveSelfHostedToolMode } from '@/lib/platform-billing/contracts';
import { readWorkspaceToolUsage } from '@/lib/tool-gateway/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

export const workspaceToolsUsageHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

  const rawDays = Array.isArray(req.query?.days) ? req.query.days[0] : req.query?.days;
  const parsedDays = rawDays !== undefined && rawDays !== '' ? Number(rawDays) : 30;
  const days = Number.isFinite(parsedDays) ? parsedDays : 30;

  return withTenant(req, res, async (tdb) => {
    const usage = await readWorkspaceToolUsage(systemDb, { orgId: tdb.orgId, days });
    if (readBillingV2Enabled()) {
      return res.status(200).json({
        ...usage,
        self_hosted_mode: resolveSelfHostedToolMode(),
      });
    }
    return res.status(200).json(usage);
  });
});

export const routeHandler = withAuthOrToken(workspaceToolsUsageHandler, {
  requiredScope: 'read',
});

export const Route = createFileRoute('/api/workspace/tools/usage')({
  server: { handlers: allMethods(routeHandler) },
});
