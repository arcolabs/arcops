import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { badRequest, jsonError } from '@/lib/api-error';
import { authorityReservedUsd } from '@/lib/dataforseo/authority-spend';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import {
  EmployeeRuntimeStoreError,
  recheckSiteAuthorityBrokenTargets,
  refreshSiteAuthoritySnapshot,
} from '@/lib/site-authority-refresh';
import { isSelfHosted } from '@/lib/features/contracts';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import { mapAuthoritySnapshotRow } from '@/lib/tool-gateway/authority-snapshot-dto';
import {
  executeManagedTool,
  resolveDataForSeoProviderTag,
  shouldProxyToolToCloud,
  ToolGatewayError,
} from '@/lib/tool-gateway/service';
import { utcDayKey } from '@/lib/utc-day';
import { allMethods } from '@/server/next-shim';

const snapshotPostBodySchema = z
  .object({
    action: z.enum(['refresh', 'recheck_broken']).optional(),
    targetUrl: z.string().trim().min(1).max(20_000).optional(),
  })
  .strict();

const routeHandler = withAuthOrToken(
  async function authoritySnapshotsHandler(req: any, res: any) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    if (req.method === 'POST' && req.shareLink) {
      return res.status(403).json({ error: 'Shared report links are read-only.' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0)
      return res.status(400).json({ error: 'Invalid site id' });
    return withTenant(req, res, async (tdb) => {
      const site = (await tdb.siteWithSignals(siteId)) as {
        id: number;
        domain?: string;
      } | null;
      if (!site) return res.status(404).json({ error: 'Site not found' });
      if (req.method === 'GET' && !isSelfHosted()) {
        const capability = await assertWorkspaceCapability(tdb.orgId, 'dataforseo_research');
        if (!capability.allowed) {
          return res.status(200).json({
            snapshots: [],
            capability: { status: 'blocked', reason: capability.message },
          });
        }
      }
      let recheckResult: Awaited<ReturnType<typeof recheckSiteAuthorityBrokenTargets>> | undefined;
      if (req.method === 'POST') {
        const parsedBody = snapshotPostBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) {
          return badRequest(res, {
            code: 'invalid_authority_request',
            message: parsedBody.error.issues[0]?.message ?? 'Invalid authority snapshot request.',
          });
        }
        const refreshNow = new Date();
        try {
          if (parsedBody.data.action === 'recheck_broken') {
            recheckResult = await recheckSiteAuthorityBrokenTargets(tdb.orgId, siteId, {
              targetUrl: parsedBody.data.targetUrl,
              now: refreshNow,
            });
          } else {
            const cacheProbe = await refreshSiteAuthoritySnapshot(tdb.orgId, siteId, refreshNow, {
              skipCapabilityCheck: true,
              cacheOnly: true,
            });
            if (!cacheProbe.cached) {
              const actorType = req.apiKey ? 'api_token' : 'human';
              const provider = shouldProxyToolToCloud()
                ? 'arcops_cloud'
                : resolveDataForSeoProviderTag();
              await executeManagedTool({
                orgId: tdb.orgId,
                siteId,
                actorType,
                toolName: 'authority.refresh',
                provider,
                cacheKey: `authority.refresh:${siteId}:${utcDayKey(refreshNow)}`,
                cacheTtlSeconds: 3600,
                estimatedRawCostUsd: authorityReservedUsd('summary', 25),
                bypassCache: true,
                requestMeta: { domain: site.domain ?? null, via: 'authority/snapshots' },
                run: async () => {
                  const out = await refreshSiteAuthoritySnapshot(tdb.orgId, siteId, refreshNow, {
                    skipCapabilityCheck: true,
                    bypassCache: true,
                  });
                  const actualRawCostUsd =
                    typeof out.costUsd === 'number' && Number.isFinite(out.costUsd)
                      ? out.costUsd
                      : undefined;
                  return { data: { cached: Boolean(out.cached) }, actualRawCostUsd };
                },
              });
            }
          }
        } catch (error) {
          if (error instanceof ToolGatewayError && error.httpStatus === 402) {
            return res.status(200).json({
              snapshots: [],
              capability: { status: 'blocked', reason: error.message },
            });
          }
          if (error instanceof EmployeeRuntimeStoreError) {
            if (error.code === 'broken_target_not_found') {
              return jsonError(res, {
                code: error.code,
                message: error.message,
                httpStatus: 404,
              });
            }
            const status = error.code === 'runtime_spend_in_flight' ? 409 : 422;
            return res.status(status).json({ error: error.code });
          }
          throw error;
        }
      }
      const rows = await tdb.authoritySnapshot(siteId).list(16);
      return res.status(200).json({
        capability: { status: 'ready' },
        snapshots: rows.map(mapAuthoritySnapshotRow),
        ...(recheckResult ? { recheck: recheckResult } : {}),
      });
    });
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/authority/snapshots')({
  server: { handlers: allMethods(routeHandler) },
});
