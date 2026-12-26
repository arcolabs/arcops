import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  archiveNode,
  ContextVersionConflictError,
  getNode,
  getNodeVersions,
  restoreNodeVersion,
  updateNode,
  type ContextNodeStatus,
  type UpdateNodePatch,
} from '@/lib/site-context';

// Single context node: GET (node + version history), PUT (versioned edit),
// DELETE archives a leaf while preserving history. Browser writes require a
// Workspace owner/admin; scoped API keys still use the wrapper's write scope.

const STATUSES = new Set<ContextNodeStatus>(['active', 'stale', 'unavailable']);

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    const nodeId = Number(req.query.nodeId);
    if (!Number.isFinite(siteId) || !Number.isFinite(nodeId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
    if (!site) return res.status(404).json({ error: 'Site not found' });

    const node = await getNode(siteId, nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });

    if (req.method === 'GET') {
      const versions = await getNodeVersions(nodeId);
      return res.status(200).json({ node, versions });
    }

    if (req.method === 'PUT') {
      if (!req.apiKey && !(await requireCurrentOrgAdminActor(req)))
        return workspaceAdminRequired(res);
      const b = req.body || {};
      const baseVersion = Number(b.baseVersion);
      if (!Number.isInteger(baseVersion) || baseVersion <= 0) {
        return res.status(422).json({ error: 'baseVersion is required' });
      }
      if (b.restoreVersion !== undefined) {
        const restoreVersion = Number(b.restoreVersion);
        if (!Number.isInteger(restoreVersion) || restoreVersion <= 0) {
          return res.status(422).json({ error: 'Invalid restoreVersion' });
        }
        if (restoreVersion >= baseVersion) {
          return res.status(422).json({ error: 'restoreVersion must be older than baseVersion' });
        }
        try {
          const restored = await restoreNodeVersion(
            siteId,
            nodeId,
            restoreVersion,
            { type: 'human', email: req.user.email },
            baseVersion,
          );
          void logAudit({
            user: req.user,
            req,
            siteId,
            action: 'site.context_node_restored',
            targetType: 'site',
            targetId: siteId,
            metadata: { nodeId, restoredFromVersion: restoreVersion, version: restored.version },
          });
          return res.status(200).json({ node: restored });
        } catch (error) {
          if (error instanceof ContextVersionConflictError) {
            return res
              .status(409)
              .json({ error: error.message, currentVersion: error.currentVersion });
          }
          if ((error as Error).message === 'context version not found') {
            return res.status(404).json({ error: 'Context version not found' });
          }
          if ((error as Error).message === 'archived context snapshots cannot be restored') {
            return res
              .status(409)
              .json({ error: 'Archived snapshots cannot be restored directly' });
          }
          throw error;
        }
      }
      if (b.status !== undefined && !STATUSES.has(String(b.status) as ContextNodeStatus)) {
        return res.status(422).json({ error: 'Invalid status' });
      }
      if (node.status === 'archived') {
        return res.status(409).json({ error: 'Restore an archived document before editing it' });
      }
      const patch: UpdateNodePatch = {};
      if (b.title !== undefined) {
        const title = String(b.title).trim();
        if (!title) return res.status(422).json({ error: 'Title required' });
        if (title.length > 500) return res.status(422).json({ error: 'Title is too long' });
        patch.title = title;
      }
      if (b.bodyMd !== undefined) patch.bodyMd = b.bodyMd === null ? null : String(b.bodyMd);
      if (typeof patch.bodyMd === 'string' && patch.bodyMd.length > 100_000) {
        return res.status(422).json({ error: 'Markdown is too long' });
      }
      if (b.frontmatter !== undefined) patch.frontmatter = b.frontmatter;
      if (b.owners !== undefined) patch.owners = Array.isArray(b.owners) ? b.owners : null;
      if (b.domains !== undefined) patch.domains = Array.isArray(b.domains) ? b.domains : null;
      if (b.relatedNodeIds !== undefined)
        patch.relatedNodeIds = Array.isArray(b.relatedNodeIds) ? b.relatedNodeIds : null;
      if (b.status !== undefined) patch.status = String(b.status) as ContextNodeStatus;
      if (Object.keys(patch).length === 0) {
        return res.status(422).json({ error: 'At least one Context field is required' });
      }

      let updated: Awaited<ReturnType<typeof updateNode>>;
      try {
        updated = await updateNode(
          siteId,
          nodeId,
          patch,
          { type: 'human', email: req.user.email },
          { expectedVersion: baseVersion },
        );
      } catch (error) {
        if (error instanceof ContextVersionConflictError) {
          return res
            .status(409)
            .json({ error: error.message, currentVersion: error.currentVersion });
        }
        if ((error as Error).message === 'related nodes not found for site') {
          return res.status(404).json({ error: 'Related node not found for site' });
        }
        throw error;
      }
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'site.context_node_updated',
        targetType: 'site',
        targetId: siteId,
        metadata: { nodeId, version: updated.version },
      });
      return res.status(200).json({ node: updated });
    }

    if (req.method === 'DELETE') {
      if (!req.apiKey && !(await requireCurrentOrgAdminActor(req)))
        return workspaceAdminRequired(res);
      const baseVersion = Number(req.body?.baseVersion);
      if (!Number.isInteger(baseVersion) || baseVersion <= 0) {
        return res.status(422).json({ error: 'baseVersion is required' });
      }
      let archived: Awaited<ReturnType<typeof archiveNode>>;
      try {
        archived = await archiveNode(
          siteId,
          nodeId,
          { type: 'human', email: req.user.email },
          baseVersion,
        );
      } catch (error) {
        if (error instanceof ContextVersionConflictError) {
          return res
            .status(409)
            .json({ error: error.message, currentVersion: error.currentVersion });
        }
        if (
          [
            'cannot archive the root node',
            'cannot archive Growth Memory',
            'archive child documents first',
            'context node is already archived',
          ].includes((error as Error).message)
        ) {
          return res.status(409).json({ error: (error as Error).message });
        }
        throw error;
      }
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'site.context_node_archived',
        targetType: 'site',
        targetId: siteId,
        metadata: { nodeId, path: node.path, version: archived.version },
      });
      return res.status(200).json({ node: archived });
    }

    res.setHeader('Allow', 'GET, PUT, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/context/nodes/$nodeId')({
  server: { handlers: allMethods(routeHandler) },
});
