import { describe, expect, it } from 'bun:test';

import { QueryRequestError } from '@/ui/query-request';
import {
  releaseContractEditorAvailable,
  releaseContractEmptyState,
  releaseContractErrorMessage,
  releaseContractSubmitEnabled,
} from './release-contract-state';

const source = { release_contract: null } as never;
const contract = {
  schema_version: 1 as const,
  mode: 'github_merge' as const,
  production_url: 'https://example.com',
  commit_header: 'x-arcops-commit',
};

describe('release contract editor decisions', () => {
  it('is available only after a source mapping exists', () => {
    expect(releaseContractEditorAvailable(null)).toBe(false);
    expect(releaseContractEditorAvailable(source)).toBe(true);
  });

  it('requires both fields and an actual change before enabling submit', () => {
    expect(
      releaseContractSubmitEnabled({
        source,
        current: null,
        draft: { productionUrl: '', commitHeader: '' },
        pending: false,
      }),
    ).toBe(false);
    expect(
      releaseContractSubmitEnabled({
        source,
        current: contract,
        draft: { productionUrl: contract.production_url, commitHeader: contract.commit_header },
        pending: false,
      }),
    ).toBe(false);
    expect(
      releaseContractSubmitEnabled({
        source,
        current: contract,
        draft: { productionUrl: contract.production_url, commitHeader: 'x-deployed-commit' },
        pending: false,
      }),
    ).toBe(true);
  });

  it('renders an explicit absent-contract state', () => {
    expect(releaseContractEmptyState(null)).toBe('Production readback is not configured');
    expect(releaseContractEmptyState(contract)).toBeNull();
  });
});

describe('releaseContractErrorMessage', () => {
  it('maps typed failures and includes invalid field details', () => {
    const error = new QueryRequestError(422, 'Production URL must use https.', {
      error: { code: 'invalid_release_contract', detail: { field: 'production_url' } },
    });
    expect(releaseContractErrorMessage(error)).toBe(
      'Invalid production readback contract (production_url): Production URL must use https.',
    );
    expect(
      releaseContractErrorMessage(
        new QueryRequestError(404, 'missing', { error: { code: 'source_mapping_required' } }),
      ),
    ).toBe('Configure the source mapping before production readback.');
    expect(
      releaseContractErrorMessage(
        new QueryRequestError(403, 'forbidden', { error: { code: 'workspace_admin_required' } }),
      ),
    ).toBe('Only workspace owners and admins can configure production readback.');
  });
});
