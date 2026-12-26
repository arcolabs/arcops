import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { disconnectSiteGsc, GscOAuthRevokeError } from '@/lib/gsc';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'DELETE') return res.status(405).end();
  const id = Number(req.query.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const [site] = await db
    .select({ id: sites.id, orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, id));
  if (!site) return res.status(404).json({ error: 'Site not found' });
  if (site.orgId !== actor.orgId) return res.status(404).json({ error: 'Site not found' });
  try {
    const result = await disconnectSiteGsc({
      siteId: id,
      orgId: actor.orgId,
      auditActorEmail: req.user?.email || actor.baUserId,
    });
    return res.status(200).json({ ok: true, provider_revoke: result.providerRevoke });
  } catch (error) {
    if (error instanceof GscOAuthRevokeError) {
      return res.status(503).json({
        error: 'Google OAuth revocation is pending. Retry disconnect.',
        code: 'oauth_revoke_pending',
      });
    }
    throw error;
  }
});

export const Route = createFileRoute('/api/sites/$id/gsc/disconnect')({
  server: { handlers: allMethods(routeHandler) },
});
