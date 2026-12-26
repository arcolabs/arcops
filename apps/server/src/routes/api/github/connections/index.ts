import { createFileRoute } from '@tanstack/react-router';

import { githubAppAvailable, listGithubWorkspaceConnections } from '@/lib/github-app';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const orgId = req.org?.orgId;
    if (!orgId) return res.status(401).json({ error: 'Workspace is not resolved.' });
    const rows = await listGithubWorkspaceConnections(orgId);
    return res.status(200).json({
      app_available: githubAppAvailable(),
      connections: rows.map((row) => ({
        connection_uid: row.connectionUid,
        provider: 'github' as const,
        account: {
          login: row.accountLogin,
          id: row.accountId,
          type: row.accountType,
        },
        repository_selection: row.repositorySelection,
        permissions: row.permissions,
        status: row.status,
        health: {
          status: row.lastHealthStatus ?? 'unknown',
          checked_at: iso(row.lastHealthCheckAt),
          error: row.lastHealthError,
        },
        connected_at: row.connectedAt.toISOString(),
        suspended_at: iso(row.suspendedAt),
        disconnected_at: iso(row.disconnectedAt),
      })),
    });
  },
  { requiredScope: 'read' },
);

export const Route = createFileRoute('/api/github/connections/')({
  server: { handlers: allMethods(routeHandler) },
});
