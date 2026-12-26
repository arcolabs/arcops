import type { SiteGitSource } from '@/ui/query-options';
import { QueryRequestError } from '@/ui/query-request';

export type ReleaseContractDraft = {
  productionUrl: string;
  commitHeader: string;
};

type ReleaseContract = NonNullable<SiteGitSource['release_contract']>;

export function releaseContractEditorAvailable(source: SiteGitSource | null): boolean {
  return source !== null;
}

export function releaseContractDraft(contract: ReleaseContract | null): ReleaseContractDraft {
  return {
    productionUrl: contract?.production_url ?? '',
    commitHeader: contract?.commit_header ?? '',
  };
}

export function releaseContractSubmitEnabled({
  source,
  current,
  draft,
  pending,
}: {
  source: SiteGitSource | null;
  current: ReleaseContract | null;
  draft: ReleaseContractDraft;
  pending: boolean;
}): boolean {
  if (!releaseContractEditorAvailable(source) || pending) return false;
  const productionUrl = draft.productionUrl.trim();
  const commitHeader = draft.commitHeader.trim();
  if (!productionUrl || !commitHeader) return false;
  return (
    current === null ||
    current.production_url !== productionUrl ||
    current.commit_header !== commitHeader
  );
}

export function releaseContractEmptyState(contract: ReleaseContract | null): string | null {
  return contract ? null : 'Production readback is not configured';
}

function errorCode(error: QueryRequestError): string | null {
  const body = error.body;
  if (!body || typeof body !== 'object' || !('error' in body)) return null;
  const value = (body as { error?: { code?: unknown } }).error?.code;
  return typeof value === 'string' ? value : null;
}

function errorField(error: QueryRequestError): string | null {
  const body = error.body;
  if (!body || typeof body !== 'object' || !('error' in body)) return null;
  const detail = (body as { error?: { detail?: { field?: unknown } } }).error?.detail;
  return detail && typeof detail.field === 'string' ? detail.field : null;
}

export function releaseContractErrorMessage(error: unknown): string {
  if (!(error instanceof QueryRequestError)) {
    return error instanceof Error ? error.message : 'Arcops could not save production readback.';
  }
  const code = errorCode(error);
  if (code === 'source_mapping_required')
    return 'Configure the source mapping before production readback.';
  if (code === 'github_binding_mismatch')
    return 'The source repository must match this site’s active GitHub binding.';
  if (code === 'workspace_admin_required')
    return 'Only workspace owners and admins can configure production readback.';
  if (code === 'production_release_contract_required')
    return 'This change adds no visible copy Arcops can read back from the page. Configure a commit header for production readback to publish it.';
  if (code === 'production_release_contract_invalid')
    return 'Repair the production readback contract before publishing.';
  if (code === 'invalid_release_contract') {
    const field = errorField(error);
    return `Invalid production readback contract${field ? ` (${field})` : ''}: ${error.message}`;
  }
  return error.message;
}
