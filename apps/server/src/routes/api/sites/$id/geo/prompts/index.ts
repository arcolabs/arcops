import { createFileRoute } from '@tanstack/react-router';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { siteGeoPromptRuns, siteGeoPrompts, sites } from '@/db/schema';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { hashNormalizedPrompt } from '@/lib/geo/extract';
import { wilsonInterval95 } from '@/lib/geo/stats';
import { utcDayKey } from '@/lib/utc-day';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const createPromptSchema = z.object({
  prompt_text: z.string().trim().min(3).max(400),
  cluster_slug: z.string().trim().min(1).max(80).optional(),
  funnel_stage: z.enum(['tofu', 'mofu', 'bofu']).optional(),
  tier: z.enum(['core', 'cluster']).optional(),
  country: z.string().trim().min(2).max(8).optional(),
  language: z.string().trim().min(2).max(12).optional(),
  cadence: z.enum(['3x_week', 'weekly', 'manual']).optional(),
  engines: z
    .array(z.enum(['chatgpt_search', 'perplexity_sonar', 'deepseek_search']))
    .min(1)
    .max(3)
    .optional(),
  brand_aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  competitor_domains: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
});

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }

    if (req.method === 'GET') {
      return withTenant(req, res, async (tdb) => {
        const [site] = await systemDb
          .select({ id: sites.id })
          .from(sites)
          .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
          .limit(1);
        if (!site) return res.status(404).json({ error: 'Site not found' });

        const today = utcDayKey(new Date());
        const sinceDate = utcDayKey(new Date(Date.now() - 27 * 86_400_000));
        const [prompts, runs] = await Promise.all([
          systemDb
            .select()
            .from(siteGeoPrompts)
            .where(and(eq(siteGeoPrompts.orgId, tdb.orgId), eq(siteGeoPrompts.siteId, siteId)))
            .orderBy(desc(siteGeoPrompts.createdAt)),
          systemDb
            .select({
              promptId: siteGeoPromptRuns.promptId,
              engine: siteGeoPromptRuns.engine,
              brandMentioned: siteGeoPromptRuns.brandMentioned,
              ownDomainCited: siteGeoPromptRuns.ownDomainCited,
            })
            .from(siteGeoPromptRuns)
            .where(
              and(
                eq(siteGeoPromptRuns.orgId, tdb.orgId),
                eq(siteGeoPromptRuns.siteId, siteId),
                eq(siteGeoPromptRuns.status, 'ok'),
                gte(siteGeoPromptRuns.runDate, sinceDate),
                lte(siteGeoPromptRuns.runDate, today),
              ),
            ),
        ]);

        const enriched = prompts.map((p) => {
          const pRuns = runs.filter((r) => r.promptId === p.id);
          const byEngine: Record<
            string,
            {
              mention: ReturnType<typeof wilsonInterval95>;
              citation: ReturnType<typeof wilsonInterval95>;
            }
          > = {};
          for (const eng of new Set(pRuns.map((r) => r.engine))) {
            const sub = pRuns.filter((r) => r.engine === eng);
            byEngine[eng] = {
              mention: wilsonInterval95(sub.filter((r) => r.brandMentioned).length, sub.length),
              citation: wilsonInterval95(sub.filter((r) => r.ownDomainCited).length, sub.length),
            };
          }
          return {
            id: p.id,
            prompt_text: p.promptText,
            cluster_slug: p.clusterSlug,
            funnel_stage: p.funnelStage,
            tier: p.tier,
            country: p.country,
            language: p.language,
            cadence: p.cadence,
            engines: p.enginesJson,
            brand_aliases: p.brandAliasesJson,
            competitor_domains: p.competitorDomainsJson,
            is_active: p.isActive,
            last_run_at: p.lastRunAt?.toISOString() ?? null,
            stats_28d: {
              runs: pRuns.length,
              mention: wilsonInterval95(pRuns.filter((r) => r.brandMentioned).length, pRuns.length),
              citation: wilsonInterval95(
                pRuns.filter((r) => r.ownDomainCited).length,
                pRuns.length,
              ),
              by_engine: byEngine,
            },
          };
        });

        return res.status(200).json({ site_id: siteId, prompts: enriched });
      });
    }

    if (req.method === 'POST') {
      if (req.shareLink) {
        return res.status(403).json({ error: 'Shared report links are read-only.' });
      }
      const parsed = createPromptSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return badRequest(res, {
          code: 'invalid_geo_prompt',
          message: parsed.error.issues[0]?.message ?? 'Invalid GEO prompt payload.',
        });
      }
      return withTenant(req, res, async (tdb) => {
        const hash = hashNormalizedPrompt(parsed.data.prompt_text);
        const targetCountry = (parsed.data.country ?? 'US').toUpperCase();
        const targetLanguage = (parsed.data.language ?? 'en').toLowerCase();
        const now = new Date();

        const txResult = await systemDb.transaction(async (tx) => {
          const siteCheck = await tx.execute(
            sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${tdb.orgId} FOR SHARE`,
          );
          if ((siteCheck as unknown as Array<{ id: number }>).length === 0) {
            return { kind: 'not_found' as const };
          }

          const [row] = await tx
            .insert(siteGeoPrompts)
            .values({
              orgId: tdb.orgId,
              siteId,
              promptText: parsed.data.prompt_text,
              normalizedHash: hash,
              clusterSlug: parsed.data.cluster_slug ?? 'general',
              funnelStage: parsed.data.funnel_stage ?? 'bofu',
              tier: parsed.data.tier ?? 'core',
              country: targetCountry,
              language: targetLanguage,
              cadence: parsed.data.cadence ?? 'weekly',
              enginesJson: parsed.data.engines ?? [
                'chatgpt_search',
                'perplexity_sonar',
                'deepseek_search',
              ],
              brandAliasesJson: parsed.data.brand_aliases ?? [],
              competitorDomainsJson: parsed.data.competitor_domains ?? [],
              isActive: true,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [siteGeoPrompts.siteId, siteGeoPrompts.normalizedHash],
              setWhere: and(
                eq(siteGeoPrompts.orgId, tdb.orgId),
                eq(siteGeoPrompts.country, targetCountry),
                eq(siteGeoPrompts.language, targetLanguage),
              ),
              set: {
                clusterSlug: parsed.data.cluster_slug ?? 'general',
                funnelStage: parsed.data.funnel_stage ?? 'bofu',
                tier: parsed.data.tier ?? 'core',
                cadence: parsed.data.cadence ?? 'weekly',
                enginesJson: parsed.data.engines ?? [
                  'chatgpt_search',
                  'perplexity_sonar',
                  'deepseek_search',
                ],
                brandAliasesJson: parsed.data.brand_aliases ?? [],
                competitorDomainsJson: parsed.data.competitor_domains ?? [],
                isActive: true,
                updatedAt: now,
              },
            })
            .returning();

          if (!row) {
            return { kind: 'conflict' as const };
          }
          return { kind: 'ok' as const, row };
        });

        if (txResult.kind === 'not_found') {
          return res.status(404).json({ error: 'Site not found' });
        }
        if (txResult.kind === 'conflict') {
          return res.status(409).json({
            error:
              'Prompt already exists under a different organization or market (country/language).',
          });
        }

        const { row } = txResult;
        return res.status(201).json({
          id: row.id,
          prompt_text: row.promptText,
          cluster_slug: row.clusterSlug,
          funnel_stage: row.funnelStage,
          tier: row.tier,
          cadence: row.cadence,
          engines: row.enginesJson,
          is_active: row.isActive,
        });
      });
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/prompts/')({
  server: { handlers: allMethods(routeHandler) },
});
