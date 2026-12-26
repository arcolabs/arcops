import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { sites } from '@/db/schema';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { runPromptProbesForSite } from '@/lib/geo/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const runSchema = z.object({
  prompt_ids: z.array(z.number().int().positive()).min(1).max(25).optional(),
  engines: z
    .array(z.enum(['chatgpt_search', 'perplexity_sonar', 'deepseek_search']))
    .min(1)
    .max(3)
    .optional(),
  bypass_cache: z.boolean().optional(),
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
    const parsed = runSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_geo_run_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid run payload.',
      });
    }

    return withTenant(req, res, async (tdb) => {
      const [site] = await systemDb
        .select({ id: sites.id, name: sites.name, domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
        .limit(1);
      if (!site || !site.domain) return res.status(404).json({ error: 'Site not found' });

      const actorType = req.apiKey ? 'api_token' : 'human';
      const out = await runPromptProbesForSite({
        orgId: tdb.orgId,
        siteId: site.id,
        siteDomain: site.domain,
        siteName: site.name,
        actorType,
        promptIds: parsed.data.prompt_ids,
        enginesOverride: parsed.data.engines,
        bypassCache: parsed.data.bypass_cache,
      });

      return res.status(200).json({
        site_id: site.id,
        runs_created: out.runsCreated,
        gaps_updated: out.gapsUpdated,
        usage_receipts: out.usageReceipts,
        errors: out.errors,
      });
    });
  },
  { requiredScope: { POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/prompts/run')({
  server: { handlers: allMethods(routeHandler) },
});
