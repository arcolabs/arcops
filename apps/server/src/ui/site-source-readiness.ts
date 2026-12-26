import type { SiteGitSource } from '@/ui/query-options';

export type RepositoryAuthority =
  | 'binding'
  | 'durable_approval'
  | 'binding_inactive'
  | 'denied'
  | 'archived';

export type SiteSourceReadiness = {
  ready: boolean;
  repositoryMatches: boolean;
  refReady: boolean;
  mappedPageCount: number;
  verificationCommandCount: number;
  releaseReadbackReady: boolean;
  runtimeAllowed: boolean;
  runtimeAuthority: RepositoryAuthority | null;
};

// What the operator should do about a repository the runtime will not execute.
// Each reason has exactly one remedy, and naming it is the difference between a
// disabled button and an instruction.
export function runtimeAuthorityGuidance(authority: RepositoryAuthority | null): string {
  switch (authority) {
    case 'binding_inactive':
      return 'The GitHub binding for this repository is not active. Reconnect it from the source settings; an operator approval cannot substitute for the customer connection.';
    case 'denied':
      return 'This repository is not approved for the Agent runtime here. Grant runtime approval for this Product.';
    case 'archived':
      return 'This website source is archived. Restore it before executing Work against it.';
    case 'binding':
    case 'durable_approval':
      return 'Execution is allowed for this repository.';
    default:
      return 'Execution is disabled for this repository, and the reason was not reported. Reload; if it persists, this is a bug.';
  }
}

// The same reason, in the four words a status badge has room for. "Runtime
// approval required" was shown even when no approval could help, because the
// GitHub connection was the thing that was missing.
export function runtimeAuthorityBadge(authority: RepositoryAuthority | null): string {
  switch (authority) {
    case 'binding_inactive':
      return 'GitHub connection required';
    case 'archived':
      return 'Source archived';
    case 'denied':
      return 'Runtime approval required';
    default:
      return 'Execution blocked';
  }
}

export function siteSourceReadiness(
  source: SiteGitSource | null,
  expectedRepositoryUrl?: string | null,
): SiteSourceReadiness {
  const repositoryMatches = Boolean(
    source?.repository_url &&
    (expectedRepositoryUrl === undefined ||
      (expectedRepositoryUrl !== null && source.repository_url === expectedRepositoryUrl)),
  );
  const refReady = Boolean(source?.ref.trim());
  const mappedPageCount =
    source?.page_mappings.filter((mapping) => mapping.source_paths.length > 0).length ?? 0;
  const verificationCommandCount = source?.verification_commands.length ?? 0;
  const releaseReadbackReady = Boolean(source?.release_contract);
  const runtimeAllowed = source?.runtime_allowed === true;
  const runtimeAuthority = source?.runtime_authority ?? null;

  return {
    // Production readback (release_contract / commit header) is deliberately
    // NOT part of `ready`: the 2026-09-05 lifecycle design replaced the
    // commit-header mechanism with content-level readback, so a site without
    // a detected header is fully ready. The field stays for detail display.
    ready:
      repositoryMatches &&
      refReady &&
      mappedPageCount > 0 &&
      verificationCommandCount > 0 &&
      runtimeAllowed,
    repositoryMatches,
    refReady,
    mappedPageCount,
    verificationCommandCount,
    releaseReadbackReady,
    runtimeAllowed,
    runtimeAuthority,
  };
}
