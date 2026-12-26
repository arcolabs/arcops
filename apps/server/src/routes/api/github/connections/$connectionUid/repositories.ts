import { createFileRoute } from '@tanstack/react-router';

import { GithubIntegrationError, listGithubRepositories } from '@/lib/github-app';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuth } from '@/lib/withAuth';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const connectionUid = String(req.query.connectionUid || '');
  if (!/^ghc_[a-f0-9]{32}$/.test(connectionUid)) {
    return res.status(404).json({ error: 'GitHub connection not found.' });
  }
  try {
    const repositories = await listGithubRepositories({ orgId: actor.orgId, connectionUid });
    return res.status(200).json({ repositories });
  } catch (error) {
    if (error instanceof GithubIntegrationError) {
      return res.status(error.httpStatus).json({ error: error.message, code: error.code });
    }
    throw error;
  }
});

export const Route = createFileRoute('/api/github/connections/$connectionUid/repositories')({
  server: { handlers: allMethods(routeHandler) },
});
