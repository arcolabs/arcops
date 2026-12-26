import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { sites } from '@/db/schema';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { ingestAiCrawlerHits } from '@/lib/geo/crawlers';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const hitSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  user_agent: z.string().min(1).max(512),
  path: z.string().max(1024).optional(),
  status_code: z.number().int().min(100).max(599),
  bytes: z.number().int().min(0).optional(),
  ip: z.string().max(64).optional(),
  edge_verified: z.boolean().optional(),
  count: z.number().int().min(1).max(1_000_000).optional(),
});

const bodySchema = z.object({
  source: z.enum(['cf_graphql', 'edge_ingest']).optional(),
  hits: z.array(hitSchema).min(1).max(500),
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
    const parsed = bodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_crawler_ingest_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid crawler ingest payload.',
      });
    }

    return withTenant(req, res, async (tdb) => {
      const [site] = await systemDb
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
        .limit(1);
      if (!site) return res.status(404).json({ error: 'Site not found' });

      const result = await ingestAiCrawlerHits(
        tdb.orgId,
        siteId,
        parsed.data.hits.map((h) => ({
          date: h.date,
          userAgent: h.user_agent,
          path: h.path,
          statusCode: h.status_code,
          bytes: h.bytes,
          ip: h.ip,
          edgeVerified: h.edge_verified,
          count: h.count,
        })),
        parsed.data.source ?? 'edge_ingest',
      );
      return res.status(200).json(result);
    });
  },
  { requiredScope: { POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/crawler-ingest')({
  server: { handlers: allMethods(routeHandler) },
});
