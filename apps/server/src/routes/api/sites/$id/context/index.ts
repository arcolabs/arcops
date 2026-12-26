import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { renderContextMarkdown, ensureSiteContext, getNodes, buildTree } from '@/lib/site-context';

// Per-site Context Tree entry point. GET returns the whole tree rendered as
// markdown (what the agent reads before acting); `?format=tree` returns the
// structured node tree for the Context tab UI. Reads are open to all team
// members (read scope); node mutations live under ./nodes.

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId)) return res.status(400).json({ error: 'Invalid site id' });

    const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
    if (!site) return res.status(404).json({ error: 'Site not found' });

    if (req.method === 'GET') {
      if (req.query.format === 'tree') {
        await ensureSiteContext(siteId);
        const nodes = await getNodes(siteId);
        return res.status(200).json({ tree: buildTree(nodes), nodes });
      }
      const markdown = await renderContextMarkdown(siteId);
      return res.status(200).json({ markdown });
    }

    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/context/')({
  server: { handlers: allMethods(routeHandler) },
});
