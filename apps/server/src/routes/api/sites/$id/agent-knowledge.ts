import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { eq } from 'drizzle-orm';

import { sites } from '@/db/schema';
import { db } from '@/lib/db';
import { loadKnowledgeForSite } from '@/lib/agent-ops/knowledge';
import { methodNotAllowed, parseId } from '@/lib/agent-ops/api';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const siteId = parseId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });

    const [site] = await db
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(eq(sites.id, siteId));
    if (!site) return res.status(404).json({ error: 'Site not found' });

    const files = await loadKnowledgeForSite(site.domain);
    return res.status(200).json({ files });
  },
  { requiredScope: 'read' },
);

export const Route = createFileRoute('/api/sites/$id/agent-knowledge')({
  server: { handlers: allMethods(routeHandler) },
});
