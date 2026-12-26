import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { sites } from '@/db/schema';
import { and, eq } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  getBingOAuthCredentials,
  createBingOAuthSession,
  buildBingOAuthAuthorizeUrl,
  BingIntegrationError,
} from '@/lib/bing';
import { bingOAuthRedirectUri, buildBingOAuthCookie } from '@/lib/bing-oauth-state';
import { bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    const rawSiteId = req.body?.site_id;
    const siteId = rawSiteId == null || rawSiteId === '' ? null : Number(rawSiteId);
    if (siteId != null && (!Number.isSafeInteger(siteId) || siteId <= 0))
      return res.status(400).json({ error: 'Invalid site id' });
    if (siteId != null) {
      const [site] = await systemDb
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, actor.orgId)));
      if (!site) return res.status(404).json({ error: 'Site not found' });
    }
    const { clientId, clientSecret } = await getBingOAuthCredentials();
    if (!clientId || !clientSecret) {
      throw new BingIntegrationError(
        'oauth_client_not_configured',
        'Bing Webmaster OAuth is not available in this Arcops environment.',
        503,
      );
    }
    const redirectUri = bingOAuthRedirectUri(req);
    const session = await createBingOAuthSession({
      orgId: actor.orgId,
      userId: actor.baUserId,
      siteId,
      redirectUri,
    });
    res.setHeader('Set-Cookie', buildBingOAuthCookie(session.state, req));
    return res.status(200).json({
      url: buildBingOAuthAuthorizeUrl({
        clientId,
        redirectUri,
        state: session.state,
        codeChallenge: session.codeChallenge,
      }),
    });
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/bing/connections/connect')({
  server: { handlers: allMethods(routeHandler) },
});
