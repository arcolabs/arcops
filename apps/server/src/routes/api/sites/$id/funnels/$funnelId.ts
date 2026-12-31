import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { parseDateRange } from '@/lib/analytics';
import { normalizeSteps, computeFunnel } from '@/lib/funnels';
import { funnels } from '@/db/schema';
import { eq, and } from 'drizzle-orm';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    const funnelId = Number(req.query.funnelId);
    if (isNaN(siteId) || isNaN(funnelId)) return res.status(400).json({ error: 'Invalid id' });
    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    const [funnel] = await db
      .select()
      .from(funnels)
      .where(and(eq(funnels.id, funnelId), eq(funnels.siteId, siteId)));
    if (!funnel) return res.status(404).json({ error: 'Funnel not found' });

    const storedSteps = (funnel.steps as any) || [];

    if (req.method === 'GET') {
      const range = parseDateRange(req.query);
      const normalized = normalizeSteps(storedSteps);
      const { results, truncated } = normalized
        ? await computeFunnel(siteId, normalized, range)
        : { results: [], truncated: false };
      return res.status(200).json({
        funnel: {
          id: funnel.id,
          label: funnel.label,
          notes: funnel.notes,
          steps: normalized || [],
          created_at: funnel.createdAt,
        },
        results,
        truncated,
        period: req.query.period || '30d',
      });
    }

    if (req.method === 'PUT') {
      const patch: Partial<typeof funnels.$inferInsert> = {};

      if (typeof req.body?.label === 'string') {
        const label = req.body.label.trim();
        if (!label) return res.status(400).json({ error: 'label cannot be empty' });
        patch.label = label;
      }

      if (req.body?.notes !== undefined) {
        patch.notes =
          req.body.notes === null || req.body.notes === '' ? null : String(req.body.notes).trim();
      }

      if (req.body?.steps !== undefined) {
        const steps = normalizeSteps(req.body.steps);
        if (!steps)
          return res.status(400).json({ error: 'steps must be an array of 2+ valid steps' });
        patch.steps = steps;
      }

      let updated = funnel;
      if (Object.keys(patch).length > 0) {
        const [result] = await db
          .update(funnels)
          .set(patch)
          .where(and(eq(funnels.id, funnelId), eq(funnels.siteId, siteId)))
          .returning();
        updated = result;
      }

      const steps = (updated.steps as any) || [];
      return res.status(200).json({ funnel: { ...updated, steps } });
    }

    if (req.method === 'DELETE') {
      await db.delete(funnels).where(and(eq(funnels.id, funnelId), eq(funnels.siteId, siteId)));
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/funnels/$funnelId')({
  server: { handlers: allMethods(routeHandler) },
});
