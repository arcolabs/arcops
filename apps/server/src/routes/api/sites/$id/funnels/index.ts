import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { parseDateRange } from '@/lib/analytics';
import { normalizeSteps, computeFunnel } from '@/lib/funnels';
import { funnels } from '@/db/schema';
import { eq, and, isNull, sql } from 'drizzle-orm';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    if (isNaN(siteId)) return res.status(400).json({ error: 'Invalid site id' });

    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    if (req.method === 'GET') {
      const range = parseDateRange(req.query);
      const rows = await db
        .select()
        .from(funnels)
        .where(and(eq(funnels.siteId, siteId), isNull(funnels.archivedAt)))
        .orderBy(sql`${funnels.createdAt} DESC`);

      // We expect <20 funnels per site, so running computeFunnel per row is
      // simpler than a batched cross-funnel aggregation. Headline metrics:
      // entry visitors (step 0), final visitors (last step), overall conv.
      // Bound concurrency to 4: each computeFunnel issues a heavy query, and the
      // shared pool is max 10 — firing all funnels at once would starve other
      // in-flight requests behind this one list load.
      const computeOne = async (f: (typeof rows)[number]) => {
        let steps = [];
        try {
          steps = (f.steps as any) || [];
        } catch {
          /* invalid, treat empty */
        }
        const normalized = normalizeSteps(steps);
        const { results, truncated } = normalized
          ? await computeFunnel(siteId, normalized, range)
          : { results: [], truncated: false };
        const entry = results[0]?.visitors || 0;
        const final = results[results.length - 1]?.visitors || 0;
        return {
          id: f.id,
          label: f.label,
          notes: f.notes,
          steps: normalized || [],
          created_at: f.createdAt,
          step_count: normalized?.length || 0,
          entry_visitors: entry,
          final_visitors: final,
          overall_conv: entry > 0 ? final / entry : 0,
          truncated,
        };
      };

      const funnelResults: Awaited<ReturnType<typeof computeOne>>[] = [];
      const CONCURRENCY = 4;
      for (let i = 0; i < rows.length; i += CONCURRENCY) {
        const batch = await Promise.all(rows.slice(i, i + CONCURRENCY).map(computeOne));
        funnelResults.push(...batch);
      }
      // Aggregate per-funnel truncation into one top-level flag so the dashboard
      // can warn the whole view is a partial sample. Mirrors the `flow`
      // endpoint's `truncated` contract for the same 500k row cap.
      const truncated = funnelResults.some((r) => r.truncated);

      return res
        .status(200)
        .json({ funnels: funnelResults, period: req.query.period || '30d', truncated });
    }

    if (req.method === 'POST') {
      const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
      if (!label) return res.status(400).json({ error: 'label is required' });

      const steps = normalizeSteps(req.body?.steps);
      if (!steps)
        return res.status(400).json({ error: 'steps must be an array of 2+ valid steps' });

      const notes =
        typeof req.body?.notes === 'string' && req.body.notes.trim() ? req.body.notes.trim() : null;

      const [created] = await db
        .insert(funnels)
        .values({ siteId, label, steps, notes })
        .returning();

      return res.status(201).json({
        funnel: { ...created, steps },
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/funnels/')({
  server: { handlers: allMethods(routeHandler) },
});
