import { createHash } from 'node:crypto';
import { createFileRoute } from '@tanstack/react-router';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { sites } from '@/db/schema';
import { badRequest, jsonError, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { authorityReservedUsd } from '@/lib/dataforseo/authority-spend';
import { DataForSeoError, inspectSerps, researchKeywordDemand } from '@/lib/dataforseo/client';
import { systemDb, withTenant } from '@/lib/db/tenant';
import {
  EmployeeRuntimeStoreError,
  fetchAuthoritySummaryBundle,
} from '@/lib/site-authority-refresh';
import {
  normalizeAndValidatePublicHostname,
  resolveSeoLocationAndLanguage,
} from '@/lib/tool-gateway/seo-locale';
import { executeManagedTool, resolveDataForSeoProviderTag } from '@/lib/tool-gateway/service';
import { utcDayKey } from '@/lib/utc-day';
import {
  buildGeoProbeCacheKey,
  ENGINE_ESTIMATED_RAW_COST_USD,
  GeoProviderError,
  runGroundedGeoProbe,
} from '@/lib/geo/providers';
import { refreshCitationGapsForSite } from '@/lib/geo/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const executeBodySchema = z
  .object({
    tool_name: z.enum([
      'seo.keywords',
      'seo.serp',
      'authority.summary',
      'geo.prompt_probe',
      'geo.citation_gap_audit',
    ]),
    domain: z.string().trim().min(1).max(253),
    params: z.record(z.string(), z.unknown()).optional(),
    bypass_cache: z.boolean().optional(),
  })
  .strict();

const geoPromptProbeParamsSchema = z.object({
  prompt: z.string().trim().min(3).max(400),
  engine: z.enum(['chatgpt_search', 'perplexity_sonar', 'deepseek_search']),
  country: z.string().trim().min(2).max(8).optional(),
  language: z.string().trim().min(2).max(12).optional(),
});

const keywordsParamsSchema = z.object({
  seeds: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
  country: z.string().trim().min(1).max(64).optional(),
  language: z.string().trim().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const serpParamsSchema = z.object({
  queries: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
  country: z.string().trim().min(1).max(64).optional(),
  language: z.string().trim().min(1).max(64).optional(),
});

export const managedToolsExecuteHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  if (req.shareLink) {
    return jsonError(res, {
      code: 'share_link_read_only',
      message: 'Shared report links cannot execute managed tools.',
      httpStatus: 403,
    });
  }

  const parsed = executeBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return badRequest(res, {
      code: 'invalid_managed_tool_payload',
      message: parsed.error.issues[0]?.message ?? 'Invalid managed tool execute payload.',
    });
  }

  const domain = normalizeAndValidatePublicHostname(parsed.data.domain);
  if (!domain) {
    return badRequest(res, {
      code: 'invalid_domain',
      message: 'domain must be a valid public lowercase hostname.',
    });
  }

  return withTenant(req, res, async (tdb) => {
    const [matchedSite] = await systemDb
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.orgId, tdb.orgId), sql`lower(${sites.domain}) = ${domain}`))
      .limit(1);
    const siteId = matchedSite?.id ?? null;
    const actorType = req.apiKey ? 'api_token' : 'human';
    const provider = resolveDataForSeoProviderTag();
    const bypassCache = Boolean(parsed.data.bypass_cache);
    const params = parsed.data.params ?? {};

    try {
      if (parsed.data.tool_name === 'authority.summary') {
        const cacheKey = `managed:authority.summary:${domain}:${utcDayKey(new Date())}`;
        const out = await executeManagedTool({
          orgId: tdb.orgId,
          siteId,
          actorType,
          toolName: 'authority.summary',
          provider,
          cacheKey,
          cacheTtlSeconds: 3600,
          estimatedRawCostUsd: authorityReservedUsd('summary', 25),
          bypassCache,
          requestMeta: { domain, via: 'managed-tools/execute' },
          run: async () => {
            const bundle = await fetchAuthoritySummaryBundle(domain);
            return { data: bundle, actualRawCostUsd: bundle.costUsd };
          },
        });
        return res.status(200).json({
          tool_name: 'authority.summary',
          domain,
          data: out.data,
          usage: out.usage,
        });
      }

      if (parsed.data.tool_name === 'seo.keywords') {
        const kwParsed = keywordsParamsSchema.safeParse(params);
        if (!kwParsed.success) {
          return badRequest(res, {
            code: 'invalid_keywords_params',
            message: kwParsed.error.issues[0]?.message ?? 'Invalid seo.keywords params.',
          });
        }
        const seeds = Array.from(new Set(kwParsed.data.seeds.map((s) => s.trim()).filter(Boolean)));
        const { locationName, languageName } = resolveSeoLocationAndLanguage(
          kwParsed.data.country,
          kwParsed.data.language,
        );
        const limit = kwParsed.data.limit ?? 50;
        const digest = createHash('sha256')
          .update(
            JSON.stringify({
              domain,
              locationName,
              languageName,
              limit,
              seeds: [...seeds].map((s) => s.toLowerCase()).sort(),
            }),
          )
          .digest('hex')
          .slice(0, 24);
        const out = await executeManagedTool({
          orgId: tdb.orgId,
          siteId,
          actorType,
          toolName: 'seo.keywords',
          provider,
          cacheKey: `managed:seo.keywords:${digest}`,
          cacheTtlSeconds: 24 * 3600,
          estimatedRawCostUsd: 0.05,
          bypassCache,
          requestMeta: { domain, seeds_count: seeds.length, via: 'managed-tools/execute' },
          run: async () => {
            const evidence = await researchKeywordDemand({
              seeds,
              locationName,
              languageName,
              limit,
            });
            return { data: evidence, actualRawCostUsd: evidence.costUsd };
          },
        });
        return res.status(200).json({
          tool_name: 'seo.keywords',
          domain,
          data: out.data,
          usage: out.usage,
        });
      }

      if (parsed.data.tool_name === 'geo.prompt_probe') {
        const gpParsed = geoPromptProbeParamsSchema.safeParse(params);
        if (!gpParsed.success) {
          return badRequest(res, {
            code: 'invalid_geo_prompt_params',
            message: gpParsed.error.issues[0]?.message ?? 'Invalid geo.prompt_probe params.',
          });
        }
        const day = utcDayKey(new Date());
        const cacheKey = buildGeoProbeCacheKey({
          engine: gpParsed.data.engine,
          country: gpParsed.data.country,
          language: gpParsed.data.language,
          promptText: gpParsed.data.prompt,
          day,
        });
        const out = await executeManagedTool({
          orgId: tdb.orgId,
          siteId,
          actorType,
          toolName: 'geo.prompt_probe',
          provider: gpParsed.data.engine,
          cacheKey,
          cacheTtlSeconds: 12 * 3600,
          estimatedRawCostUsd: ENGINE_ESTIMATED_RAW_COST_USD[gpParsed.data.engine],
          bypassCache,
          requestMeta: { domain, engine: gpParsed.data.engine, via: 'managed-tools/execute' },
          run: async () => {
            const obs = await runGroundedGeoProbe({
              engine: gpParsed.data.engine,
              prompt: gpParsed.data.prompt,
              country: gpParsed.data.country,
              language: gpParsed.data.language,
            });
            return {
              data: obs,
              actualRawCostUsd:
                typeof obs.rawCostMicros === 'number' ? obs.rawCostMicros / 1_000_000 : undefined,
            };
          },
        });
        return res.status(200).json({
          tool_name: 'geo.prompt_probe',
          domain,
          data: out.data,
          usage: out.usage,
        });
      }

      if (parsed.data.tool_name === 'geo.citation_gap_audit') {
        if (!siteId) {
          return badRequest(res, {
            code: 'site_not_found',
            message: 'domain must match a site in your workspace for geo.citation_gap_audit.',
          });
        }
        const gapOut = await refreshCitationGapsForSite(tdb.orgId, siteId, domain);
        return res.status(200).json({
          tool_name: 'geo.citation_gap_audit',
          domain,
          data: gapOut,
        });
      }

      // seo.serp
      const serpParsed = serpParamsSchema.safeParse(params);
      if (!serpParsed.success) {
        return badRequest(res, {
          code: 'invalid_serp_params',
          message: serpParsed.error.issues[0]?.message ?? 'Invalid seo.serp params.',
        });
      }
      const queries = Array.from(
        new Set(serpParsed.data.queries.map((q) => q.trim()).filter(Boolean)),
      );
      const { locationName, languageName } = resolveSeoLocationAndLanguage(
        serpParsed.data.country,
        serpParsed.data.language,
      );
      const digest = createHash('sha256')
        .update(
          JSON.stringify({
            domain,
            locationName,
            languageName,
            queries: [...queries].map((q) => q.toLowerCase()).sort(),
          }),
        )
        .digest('hex')
        .slice(0, 24);
      const out = await executeManagedTool({
        orgId: tdb.orgId,
        siteId,
        actorType,
        toolName: 'seo.serp',
        provider,
        cacheKey: `managed:seo.serp:${digest}`,
        cacheTtlSeconds: 12 * 3600,
        estimatedRawCostUsd: 0.02 * queries.length,
        bypassCache,
        requestMeta: { domain, queries_count: queries.length, via: 'managed-tools/execute' },
        run: async () => {
          const evidence = await inspectSerps({
            keywords: queries,
            locationName,
            languageName,
          });
          return { data: evidence, actualRawCostUsd: evidence.costUsd };
        },
      });
      return res.status(200).json({
        tool_name: 'seo.serp',
        domain,
        data: out.data,
        usage: out.usage,
      });
    } catch (error) {
      if (error instanceof EmployeeRuntimeStoreError) {
        const httpStatus = error.code === 'runtime_autonomous_spend_blocked' ? 402 : 422;
        return jsonError(res, { code: error.code, message: error.message, httpStatus });
      }
      if (error instanceof GeoProviderError) {
        const httpStatus = error.code.endsWith('_unconfigured') ? 503 : 502;
        return jsonError(res, {
          code: error.code,
          message: 'GEO provider request failed.',
          httpStatus,
        });
      }
      if (error instanceof DataForSeoError) {
        const httpStatus =
          error.code === 'dataforseo_disabled' || error.code === 'dataforseo_unconfigured'
            ? 503
            : 502;
        return jsonError(res, {
          code: error.code,
          message: 'Managed tool provider request failed.',
          httpStatus,
        });
      }
      throw error;
    }
  });
});

export const routeHandler = withAuthOrToken(managedToolsExecuteHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/managed-tools/execute')({
  server: { handlers: allMethods(routeHandler) },
});
