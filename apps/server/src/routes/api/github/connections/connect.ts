import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';

import { githubWorkspaceConnections, sites } from '@/db/schema';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import { systemDb } from '@/lib/db/tenant';
import { createGithubInstallSession, GithubIntegrationError } from '@/lib/github-app';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuth } from '@/lib/withAuth';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  if (credentialWritesFrozen()) {
    return res.status(503).json({ error: 'Credential writes are temporarily frozen.' });
  }

  const rawSiteId = req.body?.site_id;
  const siteId = rawSiteId == null || rawSiteId === '' ? null : Number(rawSiteId);
  if (siteId != null && (!Number.isInteger(siteId) || siteId <= 0)) {
    return res.status(400).json({ error: 'Invalid site id' });
  }
  if (siteId != null) {
    const [site] = await systemDb
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, actor.orgId)))
      .limit(1);
    if (!site) return res.status(404).json({ error: 'Site not found' });
  }

  // Optional target pre-selection. resume_connection_uid resolves the stored
  // account of an existing connection (reconnects reinstall onto the same
  // target); an explicit target_account_id covers first installs onto a
  // known account (GitHub accepts target_id only for accounts the installing
  // user administers, so a wrong value degrades to GitHub's own error page,
  // never to a wrong installation).
  const resumeConnectionUid =
    typeof req.body?.resume_connection_uid === 'string' ? req.body.resume_connection_uid : null;
  const rawTargetAccountId = req.body?.target_account_id;
  let targetAccountId: string | null =
    typeof rawTargetAccountId === 'string' && /^\d{1,20}$/.test(rawTargetAccountId.trim())
      ? rawTargetAccountId.trim()
      : null;
  if (resumeConnectionUid) {
    const [resume] = await systemDb
      .select({ accountId: githubWorkspaceConnections.accountId })
      .from(githubWorkspaceConnections)
      .where(
        and(
          eq(githubWorkspaceConnections.orgId, actor.orgId),
          eq(githubWorkspaceConnections.connectionUid, resumeConnectionUid),
        ),
      )
      .limit(1);
    if (!resume) return res.status(404).json({ error: 'Connection not found' });
    targetAccountId = resume.accountId;
  } else if (rawTargetAccountId != null && !targetAccountId) {
    return res.status(400).json({ error: 'Invalid target account id' });
  }

  try {
    const install = await createGithubInstallSession({
      orgId: actor.orgId,
      userId: actor.baUserId,
      siteId,
      targetAccountId,
    });
    return res.status(200).json({ url: install.url });
  } catch (error) {
    if (error instanceof GithubIntegrationError) {
      return res.status(error.httpStatus).json({ error: error.message, code: error.code });
    }
    throw error;
  }
});

export const Route = createFileRoute('/api/github/connections/connect')({
  server: { handlers: allMethods(routeHandler) },
});
