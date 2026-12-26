import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { systemDb } from '@/lib/db/tenant';
import { sites } from '@/db/schema';
import { and, eq } from 'drizzle-orm';
import { buildAuthUrl, createGscOAuthSession, getGscCredentials, getRedirectUri } from '@/lib/gsc';
import { GscIntegrationError } from '@/lib/gsc-reauthorization';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { buildGscOAuthStateCookie, createWorkspaceGscOAuthState } from '@/lib/gsc-oauth-state';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);

  const rawSiteId = req.body?.site_id;
  const siteId = rawSiteId == null || rawSiteId === '' ? null : Number(rawSiteId);
  if (siteId != null && (!Number.isInteger(siteId) || siteId <= 0)) {
    return res.status(400).json({ error: 'Invalid site id' });
  }
  if (siteId != null) {
    const [site] = await systemDb
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, actor.orgId)));
    if (!site) return res.status(404).json({ error: 'Site not found' });
  }

  const { clientId, clientSecret } = await getGscCredentials();
  if (!clientId || !clientSecret) {
    return res
      .status(503)
      .json({ error: 'Google Search Console OAuth is not available in this Arcops environment.' });
  }

  const rawConnectionUid = req.body?.connection_uid;
  let connectionUid: string | undefined;
  if (rawConnectionUid !== undefined && rawConnectionUid !== null && rawConnectionUid !== '') {
    if (
      typeof rawConnectionUid !== 'string' ||
      rawConnectionUid.trim().length < 5 ||
      rawConnectionUid.trim().length > 100
    ) {
      return res
        .status(422)
        .json({ error: 'Invalid connection_uid', code: 'connection_uid_invalid' });
    }
    connectionUid = rawConnectionUid.trim();
  }

  const state = createWorkspaceGscOAuthState(actor.orgId, siteId ?? undefined);
  const redirectUri = getRedirectUri(req);
  try {
    await createGscOAuthSession({
      state,
      orgId: actor.orgId,
      userId: actor.baUserId,
      siteId,
      connectionUid,
      redirectUri,
    });
  } catch (error) {
    if (error instanceof GscIntegrationError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    throw error;
  }
  res.setHeader('Set-Cookie', buildGscOAuthStateCookie(state, req));
  const url = buildAuthUrl({ clientId, redirectUri, state });
  return res.status(200).json({ url });
});

export const Route = createFileRoute('/api/gsc/connections/connect')({
  server: { handlers: allMethods(routeHandler) },
});
