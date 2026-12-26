import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import {
  exchangeCodeForTokens,
  consumeGscOAuthSession,
  fetchUserEmail,
  listGscProperties,
  saveWorkspaceConnection,
  getRedirectUri,
} from '@/lib/gsc';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { buildGscOAuthStateCookie, parseWorkspaceGscOAuthState } from '@/lib/gsc-oauth-state';
import { GscIntegrationError } from '@/lib/gsc-reauthorization';
import { workspacePath } from '@/lib/workspace-path';
import { resolveWorkspaceState } from '@/lib/workspace-onboarding';

const routeHandler = withAuth(async function handler(req, res) {
  const { code, state, error } = req.query;
  const cookie = (req.headers.cookie || '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('gsc_state='));
  const cookieState = cookie ? cookie.slice('gsc_state='.length) : null;

  const workspaceState = parseWorkspaceGscOAuthState(state, cookieState);
  if (workspaceState) {
    const { orgId, siteId } = workspaceState;
    if (credentialWritesFrozen()) {
      return redirectWorkspaceErr(res, 'Credential writes are temporarily frozen', siteId);
    }
    if (req.org?.orgId !== orgId)
      return redirectWorkspaceErr(res, 'Workspace context changed during OAuth', siteId);
    if (siteId != null && !(await siteInRequestOrg(req, siteId))) {
      return redirectWorkspaceErr(res, 'Site not found', siteId);
    }
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);
    const consumed = await consumeGscOAuthSession({
      state: String(state),
      orgId,
      userId: actor.baUserId,
      siteId,
      redirectUri: getRedirectUri(req),
    });
    if (!consumed) return redirectWorkspaceErr(res, 'Invalid or expired OAuth state', siteId);
    if (error) return redirectWorkspaceErr(res, 'Google authorization failed', siteId);
    if (!code) return redirectWorkspaceErr(res, 'Missing authorization code', siteId);

    let returnPath: string;
    try {
      returnPath = await canonicalWorkspacePath(
        actor.baUserId,
        orgId,
        siteId != null
          ? `/sites/${siteId}/integrations/google-search-console`
          : '/settings/integrations/google-search-console',
      );
    } catch {
      return redirectWorkspaceErr(res, 'Google connection failed', siteId);
    }

    try {
      const tokens = await exchangeCodeForTokens({ code, redirectUri: getRedirectUri(req) });
      if (!tokens.refresh_token) {
        // Google revocation retires the user's entire project grant, not only
        // this callback's access token. A rejected candidate is therefore
        // discarded in memory and never used as revocation compensation.
        return redirectWorkspaceErr(res, 'No refresh token returned. Retry authorization.', siteId);
      }
      const [email, properties] = await Promise.all([
        fetchUserEmail(tokens.access_token),
        listGscProperties(tokens.access_token),
      ]);
      res.setHeader('Set-Cookie', buildGscOAuthStateCookie(null, req));
      await saveWorkspaceConnection({
        orgId,
        refreshToken: tokens.refresh_token,
        googleEmail: email,
        visibleProperties: properties.map((property) => String(property.siteUrl)),
        createdByUserId: actor.baUserId,
        siteId,
        targetConnectionUid: consumed.targetConnectionUid,
        auditActorEmail: req.user?.email || actor.baUserId,
        expectedAuthorizationVersion: consumed.authorizationVersion,
      });
      return res.redirect(`${returnPath}?gsc_connected=1`);
    } catch (callbackError) {
      // Candidate credentials that fail validation or generation fencing are
      // discarded locally. Revoking them would also revoke a concurrently
      // saved Google grant for the same user and OAuth project.
      return redirectWorkspaceErr(
        res,
        callbackError instanceof GscIntegrationError
          ? callbackError.message
          : 'Google connection failed',
        siteId,
      );
    }
  }

  // Legacy singleton and site cookies are deliberately not accepted here.
  // Both old connect routes are retired; refusing before code exchange prevents
  // an old state from minting an unmanaged provider grant.
  return redirectErr(res, 'Legacy Google connection flow is retired');
});

function redirectErr(res: any, msg: string, siteId: number | null = null) {
  const path =
    siteId != null ? `/sites/${siteId}/integrations/google-search-console` : '/settings/general';
  res.redirect(`${path}?error=${encodeURIComponent(msg)}`);
}

function redirectWorkspaceErr(res: any, msg: string, siteId: number | null = null) {
  const path =
    siteId != null
      ? `/sites/${siteId}/integrations/google-search-console`
      : '/settings/integrations/google-search-console';
  res.redirect(`${path}?gsc_error=${encodeURIComponent(msg)}`);
}

async function canonicalWorkspacePath(
  baUserId: string,
  orgId: string,
  path: string,
): Promise<string> {
  const workspace = await resolveWorkspaceState(baUserId, orgId);
  return workspace.status === 'ready' ? workspacePath(workspace.workspace.slug, path) : path;
}

export const Route = createFileRoute('/api/auth/google/callback')({
  server: { handlers: allMethods(routeHandler) },
});
