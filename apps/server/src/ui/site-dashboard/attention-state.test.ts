import { describe, expect, test } from 'bun:test';

import { QueryRequestError } from '@/ui/query-request';
import {
  attentionRecordAge,
  attentionRecordCanResolve,
  attentionRecordErrorMessage,
} from './attention-state';

const now = new Date('2026-09-11T20:00:00.000Z');

describe('attention record state', () => {
  test('allows resolution only for open records', () => {
    expect(attentionRecordCanResolve({ resolved_at: null })).toBe(true);
    expect(attentionRecordCanResolve({ resolved_at: '2026-09-11T19:00:00.000Z' })).toBe(false);
  });

  test('labels record age at useful operator granularity', () => {
    expect(attentionRecordAge('2026-09-11T19:59:30.000Z', now)).toBe('Just now');
    expect(attentionRecordAge('2026-09-11T19:12:00.000Z', now)).toBe('48m ago');
    expect(attentionRecordAge('2026-09-10T17:00:00.000Z', now)).toBe('1d ago');
    expect(attentionRecordAge('not-a-date', now)).toBe('Age unavailable');
  });

  test('maps typed resolution failures and preserves safe fallbacks', () => {
    const error = (status: number, code: string) =>
      new QueryRequestError(status, 'Backend message', { error: { code } });
    expect(attentionRecordErrorMessage(error(403, 'workspace_admin_required'))).toBe(
      'Only a workspace admin can resolve this decision.',
    );
    expect(attentionRecordErrorMessage(error(404, 'attention_record_not_found'))).toBe(
      'This decision is no longer available.',
    );
    expect(attentionRecordErrorMessage(error(422, 'invalid_attention_resolution'))).toBe(
      'Choose an approved resolution before saving.',
    );
    expect(attentionRecordErrorMessage(error(409, 'other_domain_error'))).toBe('Backend message');
    expect(attentionRecordErrorMessage(new Error('Unexpected failure'))).toBe('Unexpected failure');
  });
});
