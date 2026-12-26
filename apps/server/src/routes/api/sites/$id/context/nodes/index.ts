import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import {
  ensureSiteContext,
  getNodes,
  buildTree,
  createNode,
  type ContextNodeKind,
} from '@/lib/site-context';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

// GET the site's context node tree; POST creates a node. The root node is
// auto-seeded (from site_profiles on first access) — users create domain/
// subdomain/leaf nodes under it, never a second root.

const CREATABLE_KINDS = new Set<ContextNodeKind>(['domain', 'subdomain', 'leaf']);

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId)) return res.status(400).json({ error: 'Invalid site id' });

    const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
    if (!site) return res.status(404).json({ error: 'Site not found' });

    if (req.method === 'GET') {
      await ensureSiteContext(siteId);
      const nodes = await getNodes(siteId);
      return res.status(200).json({ tree: buildTree(nodes), nodes });
    }

    if (req.method === 'POST') {
      if (!req.apiKey && !(await requireCurrentOrgAdminActor(req)))
        return workspaceAdminRequired(res);
      await ensureSiteContext(siteId);
      const b = req.body || {};
      const kind = String(b.kind || '') as ContextNodeKind;
      const title = String(b.title || '').trim();
      const parentId = b.parentId != null ? Number(b.parentId) : null;

      if (!CREATABLE_KINDS.has(kind))
        return res.status(422).json({ error: 'Invalid kind (domain|subdomain|leaf)' });
      if (!title) return res.status(422).json({ error: 'Title required' });
      if (title.length > 500) return res.status(422).json({ error: 'Title is too long' });
      if (parentId == null || !Number.isFinite(parentId))
        return res.status(422).json({ error: 'parentId required' });
      if (typeof b.bodyMd === 'string' && b.bodyMd.length > 100_000) {
        return res.status(422).json({ error: 'Markdown is too long' });
      }

      try {
        const node = await createNode({
          siteId,
          parentId,
          kind,
          title,
          slug: typeof b.slug === 'string' ? b.slug : undefined,
          bodyMd: typeof b.bodyMd === 'string' ? b.bodyMd : null,
          frontmatter: b.frontmatter && typeof b.frontmatter === 'object' ? b.frontmatter : null,
          owners: Array.isArray(b.owners) ? b.owners : null,
          domains: Array.isArray(b.domains) ? b.domains : null,
          source: 'human',
          actor: { type: 'human', email: req.user.email },
        });
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: 'site.context_node_created',
          targetType: 'site',
          targetId: siteId,
          metadata: { nodeId: node.id, path: node.path },
        });
        return res.status(201).json({ node });
      } catch (e) {
        return res.status(400).json({ error: (e as Error).message });
      }
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/context/nodes/')({
  server: { handlers: allMethods(routeHandler) },
});
