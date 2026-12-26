import { describe, expect, test } from 'bun:test';

import { QueryRequestError } from '@/ui/query-request';
import {
  auditActionLabel,
  auditActionOptions,
  auditActorLabel,
  auditSubjectLabel,
  auditFilterError,
  auditReadErrorMessage,
  mergeAuditEventPages,
} from './audit-log';

const event = (eventUid: string, id: number, occurredAt: string) => ({
  eventUid,
  id,
  siteId: null,
  actor: 'employee:runner-1',
  action: 'work_card.blocked',
  subjectType: 'work_card',
  subjectId: 'wc_1',
  occurredAt,
});

describe('audit log presentation', () => {
  test('maps namespaced actors and actions for operators', () => {
    expect(auditActorLabel('employee:runner-1')).toBe('Employee · runner-1');
    expect(auditActorLabel('user:user-1')).toBe('Human user · user-1');
    expect(auditActionLabel('work_card.blocked')).toBe('Work blocked');
  });

  test('merges pages, removes duplicate events, and keeps newest first', () => {
    const first = event('one', 2, '2026-09-11T12:00:00.000Z');
    const second = event('two', 1, '2026-09-11T11:00:00.000Z');
    expect(mergeAuditEventPages([[first], [first, second]])).toEqual([first, second]);
  });

  test('names the api_key namespace an operator will see on ported rows', () => {
    expect(auditActorLabel('api_key:key_1')).toBe('API key · key_1');
  });

  test('renders an action without a curated label verbatim', () => {
    expect(auditActionLabel('inbox.thread.close')).toBe('inbox.thread.close');
  });

  test('offers the actions the log holds, and keeps a selected one that is absent', () => {
    expect(auditActionOptions(['work_card.blocked', 'inbox.thread.close'])).toEqual([
      { value: '', label: 'All actions' },
      { value: 'work_card.blocked', label: 'Work blocked' },
      { value: 'inbox.thread.close', label: 'inbox.thread.close' },
    ]);
    // A stale link must not silently read as "All actions" while filtering.
    expect(
      auditActionOptions(['work_card.blocked'], 'gone.action').map((option) => option.value),
    ).toEqual(['', 'work_card.blocked', 'gone.action']);
  });

  test('names the product when the subject is a site, and survives its deletion', () => {
    const sites = [
      { id: 2, name: 'ClipForge Maker' },
      { id: 7, name: 'ExampleCo' },
    ];
    expect(auditSubjectLabel({ subjectType: 'site', subjectId: '2' }, sites)).toBe(
      'Product · ClipForge Maker',
    );
    // A deleted product's ledger rows keep their history with a null reference,
    // so the label must still be specific rather than empty.
    expect(auditSubjectLabel({ subjectType: 'site', subjectId: '99' }, sites)).toBe('Product · 99');
    expect(auditSubjectLabel({ subjectType: 'work_card', subjectId: 'wc_1' }, sites)).toBe(
      'work_card · wc_1',
    );
  });

  test('maps invalid time-range responses to filter feedback', () => {
    expect(
      auditFilterError(
        new QueryRequestError(422, 'bad range', { error: { code: 'invalid_time_range' } }),
      ),
    ).toBe('Enter valid start and end dates.');
  });

  test('keeps a selected-site 404 specific', () => {
    expect(auditReadErrorMessage(new QueryRequestError(404, 'missing', null), true)).toBe(
      'The selected site is no longer available.',
    );
  });
});
