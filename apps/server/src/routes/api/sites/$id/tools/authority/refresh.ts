import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { badRequest, jsonError, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { authorityReservedUsd } from '@/lib/dataforseo/authority-spend';
import { DataForSeoError } from '@/lib/dataforseo/client';
import { withTenant } from '@/lib/db/tenant';
import {
  EmployeeRuntimeStoreError,
  refreshSiteAuthoritySnapshot,
} from '@/lib/site-authority-refresh';
import { mapAuthoritySnapshotRow } from '@/lib/tool-gateway/authority-snapshot-dto';
import {
  executeManagedTool,
  resolveDataForSeoProviderTag,
  shouldProxyToolToCloud,
} from '@/lib/tool-gateway/service';
import { utcDayKey } from '@/lib/utc-day';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const refreshBodySchema = z
  .object({
    bypass_cache: z.boolean().optional(),
  })
  .strict();

export const siteToolsAuthorityRefreshHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  if (req.shareLink) {
    return jsonError(res, {
      code: 'share_link_read_only',
      message: 'Shared report links are strictly read-only.',
      httpStatus: 403,
    });
  }

  const siteId = Number(req.query?.id ?? req.params?.id);
  if (!Number.isSafeInteger(siteId) || siteId <= 0) {
    return jsonError(res, {
      code: 'invalid_site_id',
      message: 'Invalid site id.',
      httpStatus: 400,
    });
  }

  const parsed = refreshBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return badRequest(res, {
      code: 'invalid_refresh_payload',
      message: parsed.error.issues[0]?.message ?? 'Invalid authority refresh request.',
    });
  }

  return withTenant(req, res, async (tdb) => {
    const site = (await tdb.siteWithSignals(siteId)) as {
      id: number;
      name: string;
      domain: string;
    } | null;
    if (!site) {
      return jsonError(res, {
        code: 'site_not_found',
        message: 'Site not found.',
        httpStatus: 404,
      });
    }

    const actorType = req.apiKey ? 'api_token' : 'human';
    const provider = shouldProxyToolToCloud() ? 'arcops_cloud' : resolveDataForSeoProviderTag();
    const bypassCache = Boolean(parsed.data.bypass_cache);
    const refreshNow = new Date();
    const cacheKey = `authority.refresh:${siteId}:${utcDayKey(refreshNow)}`;

    try {
      const cacheProbe = bypassCache
        ? { cached: false }
        : await refreshSiteAuthoritySnapshot(tdb.orgId, siteId, refreshNow, {
            skipCapabilityCheck: true,
            cacheOnly: true,
          });

      const result = await executeManagedTool<{ cached: boolean }>({
        orgId: tdb.orgId,
        siteId,
        actorType,
        toolName: 'authority.refresh',
        provider,
        cacheKey,
        cacheTtlSeconds: 3600,
        estimatedRawCostUsd: cacheProbe.cached ? 0 : authorityReservedUsd('summary', 25),
        bypassCache,
        requestMeta: { domain: site.domain, bypass_cache: bypassCache },
        run: async () => {
          if (cacheProbe.cached) {
            return { data: { cached: true }, actualRawCostUsd: 0 };
          }
          const out = await refreshSiteAuthoritySnapshot(tdb.orgId, siteId, refreshNow, {
            skipCapabilityCheck: true,
            bypassCache: true,
          });
          const actualRawCostUsd =
            typeof out.costUsd === 'number' && Number.isFinite(out.costUsd)
              ? out.costUsd
              : undefined;
          return {
            data: { cached: Boolean(out.cached) },
            actualRawCostUsd,
          };
        },
      });

      const rows = await tdb.authoritySnapshot(siteId).list(1);
      const latest = rows[0] ? mapAuthoritySnapshotRow(rows[0]) : null;

      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'tools.authority_refreshed',
        targetType: 'site',
        targetId: String(siteId),
        metadata: {
          usage_uid: result.usage.usage_uid,
          billing_mode: result.usage.billing_mode,
          cache_hit: result.usage.cache_hit,
          billed_cents: result.usage.billed_cents,
        },
      });

      return res.status(200).json({
        site: { id: site.id, name: site.name, domain: site.domain },
        cached: result.usage.cache_hit || result.data.cached,
        snapshot: latest,
        usage: result.usage,
      });
    } catch (error) {
      if (error instanceof EmployeeRuntimeStoreError) {
        const httpStatus =
          error.code === 'runtime_autonomous_spend_blocked'
            ? 402
            : error.code === 'runtime_site_not_found'
              ? 404
              : 422;
        return jsonError(res, { code: error.code, message: error.message, httpStatus });
      }
      if (error instanceof DataForSeoError) {
        const httpStatus =
          error.code === 'dataforseo_disabled' || error.code === 'dataforseo_unconfigured'
            ? 503
            : 502;
        return jsonError(res, {
          code: error.code,
          message: 'Authority provider request failed.',
          httpStatus,
        });
      }
      throw error;
    }
  });
});

export const routeHandler = withAuthOrToken(siteToolsAuthorityRefreshHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/tools/authority/refresh')({
  server: { handlers: allMethods(routeHandler) },
});
