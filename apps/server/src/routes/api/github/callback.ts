import { createFileRoute } from '@tanstack/react-router';

import { logAudit } from '@/lib/audit';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import {
  authorizeGithubInstallation,
  consumeGithubInstallSession,
  GithubIntegrationError,
  saveGithubWorkspaceConnection,
} from '@/lib/github-app';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuth } from '@/lib/withAuth';
import { workspacePath } from '@/lib/workspace-path';
import { resolveWorkspaceState } from '@/lib/workspace-onboarding';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!state)
    return redirectError(
      res,
      actor.baUserId,
      actor.orgId,
      null,
      'GitHub install state is missing.',
    );
  const session = await consumeGithubInstallSession({
    state,
    orgId: actor.orgId,
    userId: actor.baUserId,
  });
  if (!session) {
    return redirectError(
      res,
      actor.baUserId,
      actor.orgId,
      null,
      'GitHub install state is invalid or expired.',
    );
  }
  if (credentialWritesFrozen()) {
    return redirectError(
      res,
      actor.baUserId,
      actor.orgId,
      session.siteId,
      'Credential writes are temporarily frozen.',
    );
  }
  if (req.query.error) {
    return redirectError(
      res,
      actor.baUserId,
      actor.orgId,
      session.siteId,
      'GitHub authorization was cancelled.',
    );
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const installationId =
    typeof req.query.installation_id === 'string' ? req.query.installation_id : '';
  if (!code || !installationId) {
    return redirectError(
      res,
      actor.baUserId,
      actor.orgId,
      session.siteId,
      'GitHub did not return a complete installation.',
    );
  }

  try {
    const installation = await authorizeGithubInstallation({ code, installationId });
    const connection = await saveGithubWorkspaceConnection({
      orgId: actor.orgId,
      userId: actor.baUserId,
      installation,
    });
    void logAudit({
      user: req.user,
      req,
      siteId: session.siteId ?? undefined,
      action: 'github.installation_connected',
      targetType: 'github_connection',
      targetId: connection.connectionUid,
      metadata: {
        account_login: connection.accountLogin,
        account_type: connection.accountType,
        repository_selection: connection.repositorySelection,
      },
    });
    const destination = await canonicalDestination(
      actor.baUserId,
      actor.orgId,
      session.siteId,
    ).catch(() =>
      session.siteId != null
        ? `/sites/${session.siteId}/integrations/github`
        : '/settings/integrations/github',
    );
    return res.redirect(`${destination}?github_connected=1`);
  } catch (error) {
    const message =
      error instanceof GithubIntegrationError
        ? error.message
        : 'GitHub connection failed. Try again.';
    return redirectError(res, actor.baUserId, actor.orgId, session.siteId, message);
  }
});

async function canonicalDestination(
  userId: string,
  orgId: string,
  siteId: number | null,
): Promise<string> {
  const workspace = await resolveWorkspaceState(userId, orgId);
  const path =
    siteId != null ? `/sites/${siteId}/integrations/github` : '/settings/integrations/github';
  return workspace.status === 'ready' ? workspacePath(workspace.workspace.slug, path) : path;
}

async function redirectError(
  res: any,
  userId: string,
  orgId: string,
  siteId: number | null,
  message: string,
) {
  const destination = await canonicalDestination(userId, orgId, siteId).catch(() =>
    siteId != null ? `/sites/${siteId}/integrations/github` : '/settings/integrations/github',
  );
  return res.redirect(`${destination}?github_error=${encodeURIComponent(message)}`);
}

export const Route = createFileRoute('/api/github/callback')({
  server: { handlers: allMethods(routeHandler) },
});
