import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { and, eq } from 'drizzle-orm';

import { sites } from '@/db/schema';
import { isSelfHostedMode } from '@/lib/auth-policy';
import { db } from '@/lib/db';
import { loadKnowledgeForSite } from '@/lib/agent-ops/knowledge';
import { methodNotAllowed, parseId } from '@/lib/agent-ops/api';
import { requirePlatformAdminActor } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const siteId = parseId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });

    const orgId = req.org?.orgId;
    if (!orgId) return res.status(401).json({ error: 'Workspace is not resolved' });

    const [site] = await db
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
    if (!site) return res.status(404).json({ error: 'Site not found' });

    // Local filesystem operator knowledge is only exposed on self-hosted
    // instances or to platform administrators so multi-tenant SaaS workspaces
    // cannot enumerate operator playbooks via unverified domain collisions.
    if (!isSelfHostedMode() && !(await requirePlatformAdminActor(req))) {
      return res.status(200).json({ files: [] });
    }

    const files = await loadKnowledgeForSite(site.domain);
    return res.status(200).json({ files });
  },
  { requiredScope: 'read' },
);

export const Route = createFileRoute('/api/sites/$id/agent-knowledge')({
  server: { handlers: allMethods(routeHandler) },
});
