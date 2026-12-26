import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor } from '@/lib/org-admin';
import {
  consumeBingOAuthSession,
  exchangeBingOAuthCode,
  saveBingOAuthConnection,
} from '@/lib/bing';
import {
  bingOAuthRedirectUri,
  buildBingOAuthCookie,
  readBingOAuthCookie,
} from '@/lib/bing-oauth-state';
import { bingIntegrationErrorResponse } from '@/lib/bing-http';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import { workspacePath } from '@/lib/workspace-path';
import { resolveWorkspaceState } from '@/lib/workspace-onboarding';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (credentialWritesFrozen())
    return res.redirect('/settings/integrations?bing=error&code=credential_writes_frozen');
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor)
    return res.status(403).json({ error: 'Workspace owner or admin access is required.' });
  try {
    const redirectUri = bingOAuthRedirectUri(req);
    const session = await consumeBingOAuthSession({
      rawState: req.query.state,
      cookieState: readBingOAuthCookie(req.headers.cookie),
      orgId: actor.orgId,
      userId: actor.baUserId,
      redirectUri,
    });
    res.setHeader('Set-Cookie', buildBingOAuthCookie(null, req));
    const workspace = await resolveWorkspaceState(actor.baUserId, actor.orgId);
    const returnPath = (path: string) =>
      workspace.status === 'ready' ? workspacePath(workspace.workspace.slug, path) : path;
    if (typeof req.query.error === 'string')
      return res.redirect(`${returnPath('/settings/integrations/bing-webmaster')}?bing=denied`);
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const bundle = await exchangeBingOAuthCode({
      code,
      redirectUri,
      codeVerifier: session.codeVerifier,
    });
    await saveBingOAuthConnection({
      orgId: actor.orgId,
      bundle,
      createdByUserId: actor.baUserId,
      actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
    });
    const path = session.siteId
      ? `/sites/${session.siteId}/integrations/bing-webmaster`
      : '/settings/integrations/bing-webmaster';
    return res.redirect(`${returnPath(path)}?bing=connected`);
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/bing/oauth/callback')({
  server: { handlers: allMethods(routeHandler) },
});
