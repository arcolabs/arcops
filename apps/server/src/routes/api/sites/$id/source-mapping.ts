import { createFileRoute } from '@tanstack/react-router';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant, type TenantDB } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  isRepositoryAuthorityAllowed,
  pageMappingProvenance,
  repositoryAuthority,
  siteGitSourceInputSchema,
} from '@/lib/source-mapping';
import { getGithubSiteState } from '@/lib/github-app';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

type SiteGitSourceRow = NonNullable<Awaited<ReturnType<TenantDB['getSiteGitSource']>>>;

// Runtime execution authority projection: the active site→repository binding
// and durable per-site runtime approval are both required. The binding term is
// applied here because the dispatch gate requires it as well, so this
// projection answers the same question the gate answers.
export function presentSource(row: SiteGitSourceRow | null, bindingActive: boolean) {
  if (!row) return null;
  const durableApproval = Boolean(row.runtime_approval_actor && row.runtime_approved_at);
  const authority = repositoryAuthority({
    durableApproval,
    bindingActive,
    archived: Boolean(row.archived_at),
  });
  const runtimeAllowed = isRepositoryAuthorityAllowed(authority);
  return {
    site_id: row.site_id,
    repository_url: row.repository_url,
    ref: row.default_ref,
    ref_type: row.ref_type,
    verification_commands: row.verification_commands,
    build_probe: row.build_probe,
    page_mappings: row.page_mappings.map((mapping) => ({
      page_url: mapping.pageUrl,
      source_paths: mapping.sourcePaths,
      // Rows without the marker predate the field; the shared reader normalizes
      // them to 'probe' so the editor can round-trip the value unchanged.
      provenance: pageMappingProvenance(mapping),
    })),
    release_contract: row.release_contract
      ? {
          schema_version: row.release_contract.schemaVersion,
          mode: row.release_contract.mode,
          production_url: row.release_contract.productionUrl,
          commit_header: row.release_contract.commitHeader,
        }
      : null,
    archived_at: row.archived_at ? iso(row.archived_at) : null,
    runtime_allowed: runtimeAllowed,
    // Why it is allowed, or which authority is missing. An operator cannot act
    // on a boolean, and inferring the cause in the UI named the allowlist even
    // when the real reason was a dead GitHub binding.
    runtime_authority: authority,
    runtime_approval: {
      approved: durableApproval,
      actor: row.runtime_approval_actor,
      approved_at: row.runtime_approved_at ? iso(row.runtime_approved_at) : null,
    },
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

async function bindingAllowsExecution(orgId: string, siteId: number, repositoryUrl: string) {
  const state = await getGithubSiteState(orgId, siteId);
  return Boolean(
    state &&
    state.bindingStatus === 'active' &&
    state.installationStatus === 'active' &&
    `${state.repositoryHtmlUrl}.git` === repositoryUrl,
  );
}

async function sourceMappingHandler(req: any, res: any) {
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
  }
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    if (req.method === 'GET') {
      const source = await tdb.getSiteGitSource(siteId);
      const bindingActive = source
        ? await bindingAllowsExecution(tdb.orgId, siteId, source.repository_url)
        : false;
      return res.status(200).json({ source: presentSource(source, bindingActive) });
    }
    if (req.method === 'POST') {
      const actor = await requireCurrentOrgAdminActor(req);
      if (!actor) return workspaceAdminRequired(res);
      return jsonError(res, {
        code: 'build_probe_unavailable',
        message: 'Automated build probes are disabled in this version.',
        httpStatus: 410,
      });
    }
    if (req.method === 'PUT') {
      const actor = await requireCurrentOrgAdminActor(req);
      if (!actor) return workspaceAdminRequired(res);
      const parsed = siteGitSourceInputSchema.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return jsonError(res, {
          code: 'invalid_site_source_mapping',
          message: issue?.message ?? 'Invalid Site source mapping.',
          detail: { field: issue?.path.join('.') || null },
          httpStatus: 422,
        });
      }
      const githubBinding = await getGithubSiteState(tdb.orgId, siteId);
      if (
        githubBinding &&
        parsed.data.repository_url !== `${githubBinding.repositoryHtmlUrl}.git`
      ) {
        return jsonError(res, {
          code: 'github_binding_mismatch',
          message: 'The source repository must match this Site’s GitHub binding.',
          httpStatus: 409,
        });
      }
      const source = await tdb.replaceSiteGitSource(siteId, parsed.data);
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'site.git_source_updated',
        targetType: 'site',
        targetId: siteId,
        metadata: {
          page_mapping_count: parsed.data.page_mappings.length,
          verification_command_count: parsed.data.verification_commands.length,
          release_verification_configured: parsed.data.release_contract !== null,
        },
      });
      const bindingActive = await bindingAllowsExecution(tdb.orgId, siteId, source.repository_url);
      return res.status(200).json({ source: presentSource(source, bindingActive) });
    }
    res.setHeader('Allow', 'GET, PUT, POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  });
}

const routeHandler = withAuthOrToken(sourceMappingHandler, {
  requiredScope: { GET: 'read', PUT: 'write', POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/source-mapping')({
  server: { handlers: allMethods(routeHandler) },
});
