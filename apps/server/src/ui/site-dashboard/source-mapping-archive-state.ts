import type { SiteGitSource } from '@/ui/query-options';
import { QueryRequestError } from '@/ui/query-request';

export function sourceMappingArchiveAvailable(source: Pick<SiteGitSource, 'archived_at'> | null) {
  return source !== null && !source.archived_at;
}

export function sourceMappingArchiveSubmitEnabled(
  source: Pick<SiteGitSource, 'archived_at'> | null,
  reason: string,
) {
  return sourceMappingArchiveAvailable(source) && reason.trim().length > 0;
}

export function sourceMappingArchiveErrorMessage(error: unknown): string {
  if (!(error instanceof QueryRequestError)) {
    return error instanceof Error ? error.message : 'Arcops could not archive this source mapping.';
  }
  const code =
    error.body && typeof error.body === 'object' && 'error' in error.body
      ? ((error.body as { error?: { code?: unknown } }).error?.code ?? null)
      : null;
  if (code === 'site_git_source_not_orphaned') {
    return 'This source still has a live binding or execution reference and cannot be archived.';
  }
  if (code === 'site_git_source_already_archived') {
    return 'This source mapping is already archived.';
  }
  if (code === 'site_git_source_not_found') return 'The source mapping is no longer available.';
  if (error.status === 422 || code === 'invalid_source_mapping_archive') {
    return 'Enter a reason to archive this orphaned source.';
  }
  return error.message;
}
