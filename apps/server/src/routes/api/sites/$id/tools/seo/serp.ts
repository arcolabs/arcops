import { createHash } from 'node:crypto';
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { badRequest, jsonError, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { DataForSeoError, inspectSerps, type SerpEvidence } from '@/lib/dataforseo/client';
import { withTenant } from '@/lib/db/tenant';
import { resolveSeoLocationAndLanguage } from '@/lib/tool-gateway/seo-locale';
import {
  executeManagedTool,
  proxyManagedToolToCloud,
  resolveDataForSeoProviderTag,
  shouldProxyToolToCloud,
} from '@/lib/tool-gateway/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const serpBodySchema = z
  .object({
    queries: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
    country: z.string().trim().min(1).max(64).optional(),
    language: z.string().trim().min(1).max(64).optional(),
    bypass_cache: z.boolean().optional(),
  })
  .strict();

export const siteToolsSeoSerpHandler = withApiErrorBoundary(async function handler(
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

  const parsed = serpBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return badRequest(res, {
      code: 'invalid_serp_payload',
      message: parsed.error.issues[0]?.message ?? 'Invalid SEO SERP request.',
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

    const queries = Array.from(new Set(parsed.data.queries.map((q) => q.trim()).filter(Boolean)));
    const { locationName, languageName } = resolveSeoLocationAndLanguage(
      parsed.data.country,
      parsed.data.language,
    );
    const bypassCache = Boolean(parsed.data.bypass_cache);
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          siteId,
          locationName,
          languageName,
          queries: [...queries].map((q) => q.toLowerCase()).sort(),
        }),
      )
      .digest('hex')
      .slice(0, 24);
    const cacheKey = `seo.serp:${siteId}:${digest}`;
    const actorType = req.apiKey ? 'api_token' : 'human';
    const useProxy = shouldProxyToolToCloud();
    const provider = useProxy ? 'arcops_cloud' : resolveDataForSeoProviderTag();

    try {
      const result = await executeManagedTool<SerpEvidence>({
        orgId: tdb.orgId,
        siteId,
        actorType,
        toolName: 'seo.serp',
        provider,
        cacheKey,
        cacheTtlSeconds: 12 * 3600,
        estimatedRawCostUsd: 0.02 * queries.length,
        bypassCache,
        requestMeta: {
          domain: site.domain,
          queries_count: queries.length,
          location_name: locationName,
          language_name: languageName,
        },
        run: async () => {
          if (useProxy) {
            const proxied = await proxyManagedToolToCloud<SerpEvidence>({
              toolName: 'seo.serp',
              domain: site.domain,
              params: {
                queries,
                country: parsed.data.country,
                language: parsed.data.language,
              },
              bypassCache,
            });
            return {
              data: proxied.data,
              actualRawCostUsd: proxied.actualRawCostUsd,
            };
          }
          const evidence = await inspectSerps({
            keywords: queries,
            locationName,
            languageName,
          });
          return {
            data: evidence,
            actualRawCostUsd: evidence.costUsd,
          };
        },
      });

      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'tools.seo_serp',
        targetType: 'site',
        targetId: String(siteId),
        metadata: {
          usage_uid: result.usage.usage_uid,
          billing_mode: result.usage.billing_mode,
          cache_hit: result.usage.cache_hit,
          billed_cents: result.usage.billed_cents,
          queries_count: queries.length,
        },
      });

      return res.status(200).json({
        site: { id: site.id, name: site.name, domain: site.domain },
        location_name: result.data.locationName,
        language_name: result.data.languageName,
        results: result.data.results,
        usage: result.usage,
      });
    } catch (error) {
      if (error instanceof DataForSeoError) {
        const httpStatus =
          error.code === 'dataforseo_disabled' || error.code === 'dataforseo_unconfigured'
            ? 503
            : 502;
        return jsonError(res, {
          code: error.code,
          message: 'SEO SERP provider request failed.',
          httpStatus,
        });
      }
      throw error;
    }
  });
});

export const routeHandler = withAuthOrToken(siteToolsSeoSerpHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/tools/seo/serp')({
  server: { handlers: allMethods(routeHandler) },
});
