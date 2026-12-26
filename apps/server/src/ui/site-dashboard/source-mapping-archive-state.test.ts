import { describe, expect, test } from 'bun:test';

import { QueryRequestError } from '@/ui/query-request';
import {
  sourceMappingArchiveAvailable,
  sourceMappingArchiveErrorMessage,
  sourceMappingArchiveSubmitEnabled,
} from './source-mapping-archive-state';

describe('source mapping archive state', () => {
  test('allows archive only for an existing, active source', () => {
    expect(sourceMappingArchiveAvailable(null)).toBe(false);
    expect(sourceMappingArchiveAvailable({ archived_at: null })).toBe(true);
    expect(sourceMappingArchiveAvailable({ archived_at: '2026-09-11T20:00:00.000Z' })).toBe(false);
  });

  test('requires a non-blank reason before submitting', () => {
    expect(sourceMappingArchiveSubmitEnabled({ archived_at: null }, '   ')).toBe(false);
    expect(sourceMappingArchiveSubmitEnabled({ archived_at: null }, 'Removed binding')).toBe(true);
    expect(
      sourceMappingArchiveSubmitEnabled({ archived_at: '2026-09-11T20:00:00.000Z' }, 'Reason'),
    ).toBe(false);
  });

  test('maps archive failures to operator-readable messages', () => {
    const error = (status: number, code: string) =>
      new QueryRequestError(status, 'Backend message', { error: { code } });
    expect(sourceMappingArchiveErrorMessage(error(409, 'site_git_source_not_orphaned'))).toBe(
      'This source still has a live binding or execution reference and cannot be archived.',
    );
    expect(sourceMappingArchiveErrorMessage(error(409, 'site_git_source_already_archived'))).toBe(
      'This source mapping is already archived.',
    );
    expect(sourceMappingArchiveErrorMessage(error(404, 'site_git_source_not_found'))).toBe(
      'The source mapping is no longer available.',
    );
    expect(sourceMappingArchiveErrorMessage(error(422, 'invalid_source_mapping_archive'))).toBe(
      'Enter a reason to archive this orphaned source.',
    );
  });
});
