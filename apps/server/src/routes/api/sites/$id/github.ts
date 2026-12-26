import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import { withTenant } from '@/lib/db/tenant';
import {
  bindGithubRepository,
  getGithubSiteState,
  GithubIntegrationError,
  githubAppAvailable,
  presentGithubSiteState,
  removeGithubSiteBinding,
} from '@/lib/github-app';
import { autoProvisionSiteGitSource } from '@/lib/github-source-provision';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const bindingInput = z
  .object({
    connection_uid: z.string().regex(/^ghc_[a-f0-9]{32}$/),
    repository_id: z.string().regex(/^\d{1,32}$/),
  })
  .strict();

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
    }
    return withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      if (req.method === 'GET') {
        return res.status(200).json({
          app_available: githubAppAvailable(),
          binding: presentGithubSiteState(await getGithubSiteState(tdb.orgId, siteId)),
        });
      }
      if (req.method === 'PUT' || req.method === 'DELETE') {
        const actor = await requireCurrentOrgAdminActor(req);
        if (!actor) return workspaceAdminRequired(res);
        if (credentialWritesFrozen()) {
          return jsonError(res, {
            code: 'credential_writes_frozen',
            message: 'Credential writes are temporarily frozen.',
            httpStatus: 503,
          });
        }
        try {
          if (req.method === 'DELETE') {
            await removeGithubSiteBinding(tdb.orgId, siteId);
            void logAudit({
              user: req.user,
              req,
              siteId,
              action: 'github.site_binding_removed',
              targetType: 'site',
              targetId: siteId,
            });
            return res.status(200).json({ binding: null });
          }
          const parsed = bindingInput.safeParse(req.body);
          if (!parsed.success) {
            return jsonError(res, {
              code: 'github_binding_invalid',
              message: 'Choose a valid GitHub installation and repository.',
              httpStatus: 422,
            });
          }
          const binding = await bindGithubRepository({
            orgId: tdb.orgId,
            siteId,
            connectionUid: parsed.data.connection_uid,
            repositoryId: parsed.data.repository_id,
          });
          void logAudit({
            user: req.user,
            req,
            siteId,
            action: 'github.site_repository_bound',
            targetType: 'site',
            targetId: siteId,
            metadata: {
              connection_uid: parsed.data.connection_uid,
              repository_id: parsed.data.repository_id,
            },
          });
          // Stage A auto-provision: derive the executable source boundary
          // (verification commands, homepage mapping, readback contract) from
          // the freshly bound repository without asking the user to confirm
          // anything else. Probing is best-effort — a detection miss leaves
          // the binding intact and the manual setup surfaces available.
          let sourceProvisioned = false;
          try {
            const provision = await autoProvisionSiteGitSource({
              orgId: tdb.orgId,
              siteId,
              tdb,
              req,
            });
            sourceProvisioned = provision.provisioned;
          } catch {
            sourceProvisioned = false;
          }
          return res.status(200).json({
            binding: presentGithubSiteState(binding),
            source_provisioned: sourceProvisioned,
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
      }
      res.setHeader('Allow', 'GET, PUT, DELETE');
      return jsonError(res, {
        code: 'method_not_allowed',
        message: 'Method not allowed.',
        httpStatus: 405,
      });
    });
  },
  { requiredScope: { GET: 'read', PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/github')({
  server: { handlers: allMethods(routeHandler) },
});
