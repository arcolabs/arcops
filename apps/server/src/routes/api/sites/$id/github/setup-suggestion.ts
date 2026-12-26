import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';

import { sites } from '@/db/schema';
import { jsonError } from '@/lib/api-error';
import { systemDb } from '@/lib/db/tenant';
import {
  GithubIntegrationError,
  readRepositorySetupSignals,
  readRepositorySignalsForConnection,
} from '@/lib/github-app';
import { buildRepoSetupSuggestion } from '@/lib/github-setup-suggestion';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const CONNECTION_UID = /^ghc_[a-f0-9]{32}$/;
const REPOSITORY_ID = /^\d{1,32}$/;

const routeHandler = withAuthOrToken(
  async function routeHandler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
    }
    // Pre-binding mode: the merged confirmation card probes a candidate
    // repository before any binding exists. Without these params the route
    // keeps its original binding-based behavior.
    const connectionUid =
      typeof req.query.connection_uid === 'string' ? req.query.connection_uid : '';
    const repositoryId = typeof req.query.repository_id === 'string' ? req.query.repository_id : '';
    const preBinding = Boolean(connectionUid || repositoryId);
    if (preBinding && (!CONNECTION_UID.test(connectionUid) || !REPOSITORY_ID.test(repositoryId))) {
      return jsonError(res, {
        code: 'github_setup_suggestion_invalid',
        message: 'Choose a valid GitHub installation and repository.',
        httpStatus: 422,
      });
    }
    return withTenant(req, res, async (tdb) => {
      const actor = await requireCurrentOrgAdminActor(req);
      if (!actor) return workspaceAdminRequired(res);
      await tdb.assertSiteInOrg(siteId);

      const [site] = await systemDb
        .select({ domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
        .limit(1);
      if (!site)
        return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });

      try {
        const signals = preBinding
          ? await readRepositorySignalsForConnection({
              orgId: tdb.orgId,
              connectionUid,
              repositoryId,
            })
          : await readRepositorySetupSignals({ orgId: tdb.orgId, siteId });
        const suggestion = await buildRepoSetupSuggestion({ domain: site.domain, signals });
        return res.status(200).json({
          repository_full_name: signals.repositoryFullName,
          default_branch: signals.defaultBranch,
          suggestion,
        });
      } catch (error) {
        if (error instanceof GithubIntegrationError) {
          return jsonError(res, {
            code: error.code,
            message: error.message,
            httpStatus: error.httpStatus,
          });
        }
        throw error;
      }
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/github/setup-suggestion')({
  server: { handlers: allMethods(routeHandler) },
});
