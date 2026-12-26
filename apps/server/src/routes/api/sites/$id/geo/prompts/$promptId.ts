import { createFileRoute } from '@tanstack/react-router';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { siteGeoPrompts } from '@/db/schema';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { refreshCitationGapsForSite } from '@/lib/geo/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const patchSchema = z.object({
  cluster_slug: z.string().trim().min(1).max(80).optional(),
  funnel_stage: z.enum(['tofu', 'mofu', 'bofu']).optional(),
  tier: z.enum(['core', 'cluster']).optional(),
  cadence: z.enum(['3x_week', 'weekly', 'manual']).optional(),
  engines: z
    .array(z.enum(['chatgpt_search', 'perplexity_sonar', 'deepseek_search']))
    .min(1)
    .max(3)
    .optional(),
  brand_aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  competitor_domains: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  is_active: z.boolean().optional(),
});

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    const siteId = Number(req.query.id);
    const promptId = Number(req.query.promptId);
    if (!Number.isFinite(siteId) || siteId <= 0 || !Number.isFinite(promptId) || promptId <= 0) {
      return res.status(400).json({ error: 'Invalid site or prompt id' });
    }

    if (req.method === 'PATCH') {
      if (req.shareLink) {
        return res.status(403).json({ error: 'Shared report links are read-only.' });
      }
      const parsed = patchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return badRequest(res, {
          code: 'invalid_geo_prompt_patch',
          message: parsed.error.issues[0]?.message ?? 'Invalid prompt update payload.',
        });
      }
      return withTenant(req, res, async (tdb) => {
        const patch: Partial<typeof siteGeoPrompts.$inferInsert> = { updatedAt: new Date() };
        if (parsed.data.cluster_slug !== undefined) patch.clusterSlug = parsed.data.cluster_slug;
        if (parsed.data.funnel_stage !== undefined) patch.funnelStage = parsed.data.funnel_stage;
        if (parsed.data.tier !== undefined) patch.tier = parsed.data.tier;
        if (parsed.data.cadence !== undefined) patch.cadence = parsed.data.cadence;
        if (parsed.data.engines !== undefined) patch.enginesJson = parsed.data.engines;
        if (parsed.data.brand_aliases !== undefined)
          patch.brandAliasesJson = parsed.data.brand_aliases;
        if (parsed.data.competitor_domains !== undefined) {
          patch.competitorDomainsJson = parsed.data.competitor_domains;
        }
        if (parsed.data.is_active !== undefined) patch.isActive = parsed.data.is_active;

        const [updated] = await systemDb
          .update(siteGeoPrompts)
          .set(patch)
          .where(
            and(
              eq(siteGeoPrompts.id, promptId),
              eq(siteGeoPrompts.siteId, siteId),
              eq(siteGeoPrompts.orgId, tdb.orgId),
            ),
          )
          .returning();
        if (!updated) return res.status(404).json({ error: 'Prompt not found' });
        return res.status(200).json({ prompt: updated });
      });
    }

    if (req.method === 'DELETE') {
      if (req.shareLink) {
        return res.status(403).json({ error: 'Shared report links are read-only.' });
      }
      return withTenant(req, res, async (tdb) => {
        const deleted = await systemDb.transaction(async (tx) => {
          const siteRows = (await tx.execute(
            sql`SELECT id, domain FROM sites WHERE id = ${siteId} AND org_id = ${tdb.orgId} FOR SHARE`,
          )) as unknown as Array<{ id: number; domain: string | null }>;
          const site = siteRows[0];
          if (!site) return null;

          const [removed] = await tx
            .delete(siteGeoPrompts)
            .where(
              and(
                eq(siteGeoPrompts.id, promptId),
                eq(siteGeoPrompts.siteId, siteId),
                eq(siteGeoPrompts.orgId, tdb.orgId),
              ),
            )
            .returning({ id: siteGeoPrompts.id });
          if (!removed) return null;

          if (site.domain) {
            await refreshCitationGapsForSite(tdb.orgId, siteId, site.domain, { conn: tx });
          }
          return removed;
        });
        if (!deleted) return res.status(404).json({ error: 'Prompt not found' });
        return res.status(200).json({ deleted: true, id: deleted.id });
      });
    }

    return methodNotAllowed(res, ['PATCH', 'DELETE']);
  },
  { requiredScope: { PATCH: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/prompts/$promptId')({
  server: { handlers: allMethods(routeHandler) },
});
