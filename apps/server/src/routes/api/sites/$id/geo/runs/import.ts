import { createFileRoute } from '@tanstack/react-router';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { siteGeoPromptRuns, siteGeoPrompts } from '@/db/schema';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { extractGeoObservation, hashNormalizedPrompt } from '@/lib/geo/extract';
import { refreshCitationGapsForSite } from '@/lib/geo/service';
import { utcDayKey } from '@/lib/utc-day';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

function isValidPastOrTodayUtcDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  if (utcDayKey(parsed) !== dateStr) return false;
  return dateStr <= utcDayKey(new Date());
}

const importedRunSchema = z.object({
  prompt_text: z.string().trim().min(3).max(400),
  engine: z.string().trim().min(2).max(60),
  run_date: z
    .string()
    .refine(isValidPastOrTodayUtcDate, 'run_date must be a valid UTC YYYY-MM-DD date <= today')
    .optional(),
  cluster_slug: z.string().trim().min(1).max(80).optional(),
  funnel_stage: z.enum(['tofu', 'mofu', 'bofu']).optional(),
  response_text: z.string().max(64_000).optional(),
  citations: z
    .array(
      z.object({
        url: z.string().url().max(1000),
        title: z.string().max(240).optional(),
        position: z.number().int().positive().optional(),
        authority: z.number().int().min(-1).max(4).optional(),
      }),
    )
    .max(50),
  fanout_queries: z.array(z.string().max(200)).max(20).optional(),
  competitor_domains: z.array(z.string().max(200)).max(20).optional(),
  brand_aliases: z.array(z.string().max(120)).max(20).optional(),
});

const importBodySchema = z.object({
  runs: z.array(importedRunSchema).min(1).max(100),
});

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    if (req.shareLink) {
      return res.status(403).json({ error: 'Shared report links are read-only.' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    const parsed = importBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_geo_import_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid import payload.',
      });
    }

    return withTenant(req, res, async (tdb) => {
      const today = utcDayKey(new Date());
      const txResult = await systemDb.transaction(async (tx) => {
        const siteRows = (await tx.execute(
          sql`SELECT id, name, domain FROM sites WHERE id = ${siteId} AND org_id = ${tdb.orgId} FOR SHARE`,
        )) as unknown as Array<{ id: number; name: string | null; domain: string | null }>;
        const site = siteRows[0];
        if (!site || !site.domain) {
          return { kind: 'not_found' as const };
        }

        let count = 0;
        for (const item of parsed.data.runs) {
          const hash = hashNormalizedPrompt(item.prompt_text);
          const [promptRow] = await tx
            .insert(siteGeoPrompts)
            .values({
              orgId: tdb.orgId,
              siteId,
              promptText: item.prompt_text,
              normalizedHash: hash,
              clusterSlug: item.cluster_slug ?? 'imported',
              funnelStage: item.funnel_stage ?? 'bofu',
              tier: 'cluster',
              cadence: 'manual',
              brandAliasesJson: item.brand_aliases ?? [],
              competitorDomainsJson: item.competitor_domains ?? [],
              isActive: true,
            })
            .onConflictDoUpdate({
              target: [siteGeoPrompts.siteId, siteGeoPrompts.normalizedHash],
              setWhere: eq(siteGeoPrompts.orgId, tdb.orgId),
              set: { updatedAt: new Date() },
            })
            .returning();
          if (!promptRow) {
            throw new Error('prompt_org_conflict');
          }

          const extracted = extractGeoObservation({
            siteDomain: site.domain,
            siteName: site.name,
            brandAliases: item.brand_aliases ?? promptRow.brandAliasesJson ?? [],
            competitorDomains: item.competitor_domains ?? promptRow.competitorDomainsJson ?? [],
            observation: {
              responseText: item.response_text ?? '',
              citations: item.citations,
              fanoutQueries: item.fanout_queries,
              rawCostMicros: 0,
            },
          });

          await tx.insert(siteGeoPromptRuns).values({
            orgId: tdb.orgId,
            siteId,
            promptId: promptRow.id,
            engine: item.engine,
            runDate: item.run_date ?? today,
            status: 'ok',
            brandMentioned: extracted.brandMentioned,
            brandPosition: extracted.brandPosition,
            ownDomainCited: extracted.ownDomainCited,
            competitorsMentionedJson: extracted.competitorsMentioned,
            citedUrlsJson: extracted.citedUrls,
            fanoutQueriesJson: extracted.fanoutQueries,
            responseExcerpt: extracted.responseExcerpt,
            rawCostMicros: 0,
            toolUsageUid: null,
          });
          count += 1;
        }
        const gaps = await refreshCitationGapsForSite(tdb.orgId, siteId, site.domain, {
          conn: tx,
        });
        return { kind: 'ok' as const, imported: count, gapsUpdated: gaps.upserted };
      });
      if (txResult.kind === 'not_found') {
        return res.status(404).json({ error: 'Site not found' });
      }
      return res
        .status(200)
        .json({ imported: txResult.imported, gaps_updated: txResult.gapsUpdated });
    });
  },
  { requiredScope: { POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/runs/import')({
  server: { handlers: allMethods(routeHandler) },
});
