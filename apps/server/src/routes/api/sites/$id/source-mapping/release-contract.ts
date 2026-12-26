import { createFileRoute } from '@tanstack/react-router';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { getGithubSiteState } from '@/lib/github-app';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { releaseContractInputSchema } from '@/lib/source-mapping';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

export async function releaseContractHandler(req: any, res: any) {
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);

    const parsed = releaseContractInputSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return jsonError(res, {
        code: 'invalid_release_contract',
        message: issue?.message ?? 'Invalid production release contract.',
        detail: { field: issue?.path.join('.') || null },
        httpStatus: 422,
      });
    }

    const source = await tdb.getSiteGitSource(siteId);
    if (!source) {
      return jsonError(res, {
        code: 'source_mapping_required',
        message: 'Configure a Site source mapping before configuring release readback.',
        httpStatus: 404,
      });
    }
    const binding = await getGithubSiteState(tdb.orgId, siteId);
    if (
      !binding ||
      binding.bindingStatus !== 'active' ||
      binding.installationStatus !== 'active' ||
      `${binding.repositoryHtmlUrl}.git` !== source.repository_url
    ) {
      return jsonError(res, {
        code: 'github_binding_mismatch',
        message: 'The source repository must match this Site’s active GitHub binding.',
        httpStatus: 409,
      });
    }

    const updated = await tdb.setSiteGitReleaseContract(siteId, parsed.data);
    void logAudit({
      user: req.user,
      req,
      siteId,
      action: 'site.git_release_contract_updated',
      targetType: 'site',
      targetId: siteId,
      metadata: {
        release_verification_configured: true,
        production_url: parsed.data.production_url,
        schema_version: parsed.data.schema_version,
        mode: parsed.data.mode,
        commit_header: parsed.data.commit_header,
        actor: actor.actor,
        changed_at: new Date().toISOString(),
      },
    });
    return res.status(200).json({ source: updated });
  });
}

const routeHandler = withAuthOrToken(releaseContractHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/source-mapping/release-contract')({
  server: { handlers: allMethods(routeHandler) },
});
