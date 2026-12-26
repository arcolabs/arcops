import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { sites } from '@/db/schema';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import { systemDb, withTenant } from '@/lib/db/tenant';
import {
  bindGithubRepository,
  GithubIntegrationError,
  presentGithubSiteState,
  readRepositorySignalsForConnection,
  removeGithubSiteBinding,
} from '@/lib/github-app';
import { buildRepoSetupSuggestion } from '@/lib/github-setup-suggestion';
import { buildSourceInputFromSuggestion } from '@/lib/github-source-provision';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { siteGitSourceInputSchema } from '@/lib/source-mapping';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

// Atomic "Confirm and finish" for the merged confirmation card: detect the
// candidate repository's setup, bind it, and write the full source boundary
// (ref, verification commands, homepage mapping, release readback contract)
// as one action. If the source write fails after the bind, the binding is
// removed so the site never sits in a bound-but-unconfigured intermediate
// state. Runtime approval remains a separate durable site decision, not
// something this action grants.

const confirmInput = z
  .object({
    connection_uid: z.string().regex(/^ghc_[a-f0-9]{32}$/),
    repository_id: z.string().regex(/^\d{1,32}$/),
  })
  .strict();

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return jsonError(res, {
        code: 'method_not_allowed',
        message: 'Method not allowed.',
        httpStatus: 405,
      });
    }
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
    }
    return withTenant(req, res, async (tdb) => {
      const actor = await requireCurrentOrgAdminActor(req);
      if (!actor) return workspaceAdminRequired(res);
      await tdb.assertSiteInOrg(siteId);
      if (credentialWritesFrozen()) {
        return jsonError(res, {
          code: 'credential_writes_frozen',
          message: 'Credential writes are temporarily frozen.',
          httpStatus: 503,
        });
      }
      const parsed = confirmInput.safeParse(req.body);
      if (!parsed.success) {
        return jsonError(res, {
          code: 'github_binding_invalid',
          message: 'Choose a valid GitHub installation and repository.',
          httpStatus: 422,
        });
      }
      const [site] = await systemDb
        .select({ domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
        .limit(1);
      if (!site) {
        return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
      }

      try {
        // Detect before binding: the suggestion written here is exactly the
        // one the confirmation card displayed.
        const signals = await readRepositorySignalsForConnection({
          orgId: tdb.orgId,
          connectionUid: parsed.data.connection_uid,
          repositoryId: parsed.data.repository_id,
        });
        const suggestion = await buildRepoSetupSuggestion({ domain: site.domain, signals });
        if (suggestion.verificationCommands.length === 0) {
          return jsonError(res, {
            code: 'github_setup_detection_incomplete',
            message:
              'Arcops could not detect verification commands for this repository. Bind it and finish the setup manually.',
            httpStatus: 422,
          });
        }

        const binding = await bindGithubRepository({
          orgId: tdb.orgId,
          siteId,
          connectionUid: parsed.data.connection_uid,
          repositoryId: parsed.data.repository_id,
        });
        const repositoryUrl = `${binding.repositoryHtmlUrl}.git`;
        try {
          // Validate the constructed boundary through the same schema the
          // source-mapping route enforces, before any write.
          const sourceInput = siteGitSourceInputSchema.parse(
            buildSourceInputFromSuggestion({
              repositoryUrl,
              defaultBranch: signals.defaultBranch,
              suggestion,
            }),
          );
          await tdb.replaceSiteGitSource(siteId, sourceInput);
        } catch (error) {
          // Compensate the bind so a failed confirm never leaves a
          // bound-but-unconfigured site behind.
          await removeGithubSiteBinding(tdb.orgId, siteId).catch(() => false);
          throw error;
        }

        void logAudit({
          user: req.user,
          req,
          siteId,
          action: 'github.setup_confirmed',
          targetType: 'site',
          targetId: siteId,
          metadata: {
            connection_uid: parsed.data.connection_uid,
            repository_id: parsed.data.repository_id,
            framework: suggestion.framework,
            verification_command_count: suggestion.verificationCommands.length,
            homepage_mapped: suggestion.homepageMapping !== null,
            release_readback_configured: suggestion.commitHeader !== null,
          },
        });
        return res.status(200).json({
          binding: presentGithubSiteState(binding),
          suggestion_applied: suggestion,
          runtime_allowed: false,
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
  { requiredScope: { POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/github/confirm-setup')({
  server: { handlers: allMethods(routeHandler) },
});
