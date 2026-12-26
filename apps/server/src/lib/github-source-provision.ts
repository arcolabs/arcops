// Stage A auto-provision (repo work lifecycle): once a repository is bound,
// the server derives the executable source boundary itself — framework,
// verification commands, homepage mapping, release readback contract — and
// writes site_git_sources without asking the user to click "Apply setup".
// Detection failure never blocks the binding; the manual setup surfaces stay
// available as the fallback.

import { and, eq } from 'drizzle-orm';

import { sites } from '@/db/schema';
import { logAudit, type AuditRequest } from '@/lib/audit';
import { systemDb, type TenantDB } from '@/lib/db/tenant';
import {
  getGithubSiteState,
  readRepositorySetupSignals,
  type GithubSiteState,
} from '@/lib/github-app';
import { buildRepoSetupSuggestion } from '@/lib/github-setup-suggestion';
import type { RepoSetupSuggestion } from '@/lib/github-repo-detect';
import { siteGitSourceInputSchema, type SiteGitSourceInput } from '@/lib/source-mapping';

// Shared construction so confirm-setup (pre-bind atomic path) and the
// auto-provision path write byte-identical boundaries for the same signals.
export function buildSourceInputFromSuggestion(input: {
  repositoryUrl: string;
  defaultBranch: string;
  suggestion: RepoSetupSuggestion;
  existingMappings?: SiteGitSourceInput['page_mappings'];
}): SiteGitSourceInput {
  const homepage = input.suggestion.homepageMapping;
  const existing = input.existingMappings ?? [];
  const pageMappings = homepage
    ? [
        ...existing.filter((mapping) => mapping.page_url !== homepage.pageUrl),
        { page_url: homepage.pageUrl, source_paths: homepage.sourcePaths },
      ]
    : existing;
  return {
    repository_url: input.repositoryUrl,
    ref: input.defaultBranch,
    ref_type: 'branch',
    verification_commands: input.suggestion.verificationCommands,
    page_mappings: pageMappings,
    release_contract: input.suggestion.commitHeader
      ? {
          schema_version: 1,
          mode: 'github_merge',
          production_url: input.suggestion.productionUrl,
          commit_header: input.suggestion.commitHeader,
        }
      : null,
  };
}

export type SourceProvisionResult =
  | { provisioned: true; suggestion: RepoSetupSuggestion }
  | {
      provisioned: false;
      reason: 'no_active_binding' | 'no_verification_commands_detected' | 'already_configured';
    };

export async function autoProvisionSiteGitSource(input: {
  orgId: string;
  siteId: number;
  tdb: TenantDB;
  state?: GithubSiteState | null;
  actor?: string;
  req?: AuditRequest | null;
}): Promise<SourceProvisionResult> {
  const state = input.state ?? (await getGithubSiteState(input.orgId, input.siteId));
  if (!state || state.bindingStatus !== 'active' || state.installationStatus !== 'active') {
    return { provisioned: false, reason: 'no_active_binding' };
  }
  const [site] = await systemDb
    .select({ domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) return { provisioned: false, reason: 'no_active_binding' };

  const signals = await readRepositorySetupSignals({ orgId: input.orgId, siteId: input.siteId });
  const suggestion = await buildRepoSetupSuggestion({ domain: site.domain, signals });
  if (suggestion.verificationCommands.length === 0) {
    return { provisioned: false, reason: 'no_verification_commands_detected' };
  }

  const existing = await input.tdb.getSiteGitSource(input.siteId);
  // Never clobber an operator-configured boundary. A source that has
  // verification commands AND page mappings is considered configured; a
  // partial one (e.g. auto-provisioned before homepage detection improved)
  // gets its missing pieces filled, with existing mappings preserved.
  if (existing && existing.verification_commands.length > 0 && existing.page_mappings.length > 0) {
    return { provisioned: false, reason: 'already_configured' };
  }

  const sourceInput = siteGitSourceInputSchema.parse(
    buildSourceInputFromSuggestion({
      repositoryUrl: `${state.repositoryHtmlUrl}.git`,
      defaultBranch: state.defaultBranch,
      suggestion,
      existingMappings: existing?.page_mappings.map((mapping) => ({
        page_url: mapping.pageUrl,
        source_paths: mapping.sourcePaths,
        // Carry the persisted marker through the re-parse: a partial source
        // being topped up must not launder a 'derived' row to the 'probe'
        // default (the same write-through the human editor path relies on).
        ...(mapping.provenance ? { provenance: mapping.provenance } : {}),
      })),
    }),
  );
  await input.tdb.replaceSiteGitSource(input.siteId, sourceInput);
  // Bind-time calls can carry the authenticated route request; retroactive
  // server-side scripts have no request context and retain server attribution.
  void logAudit({
    req: input.req ?? null,
    siteId: input.siteId,
    action: 'github.source_auto_provisioned',
    targetType: 'site',
    targetId: input.siteId,
    metadata: {
      actor: input.actor ?? 'server:github-source-provision',
      framework: suggestion.framework,
      app_root: suggestion.appRoot,
      verification_command_count: suggestion.verificationCommands.length,
      homepage_mapped: suggestion.homepageMapping !== null,
      release_readback_configured: suggestion.commitHeader !== null,
    },
  });
  return { provisioned: true, suggestion };
}
