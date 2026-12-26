import { describe, expect, it } from 'bun:test';

import { toApiError } from './api-error';
import {
  assertNewThreadRecipientCount,
  computeNewThreadAvailableAt,
  DEFAULT_NEW_THREAD_DAILY_LIMIT,
  DEFAULT_NEW_THREAD_PACING_SEC,
  MAX_NEW_THREAD_RECIPIENTS,
  newThreadDailyLimit,
  newThreadPacingSec,
} from './inbox-new-thread-policy';

describe('inbox-new-thread-policy', () => {
  it('parses and clamps INBOX_NEW_THREAD_DAILY_LIMIT', () => {
    expect(newThreadDailyLimit({})).toBe(DEFAULT_NEW_THREAD_DAILY_LIMIT);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: '' })).toBe(100);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: 'not-a-number' })).toBe(100);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: '25' })).toBe(25);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: '25.9' })).toBe(25);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: '0' })).toBe(1);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: '-5' })).toBe(1);
    expect(newThreadDailyLimit({ INBOX_NEW_THREAD_DAILY_LIMIT: '999999' })).toBe(10_000);
  });

  it('parses and clamps INBOX_NEW_THREAD_PACING_SEC', () => {
    expect(newThreadPacingSec({})).toBe(DEFAULT_NEW_THREAD_PACING_SEC);
    expect(newThreadPacingSec({ INBOX_NEW_THREAD_PACING_SEC: '' })).toBe(20);
    expect(newThreadPacingSec({ INBOX_NEW_THREAD_PACING_SEC: 'invalid' })).toBe(20);
    expect(newThreadPacingSec({ INBOX_NEW_THREAD_PACING_SEC: '0' })).toBe(0);
    expect(newThreadPacingSec({ INBOX_NEW_THREAD_PACING_SEC: '45.7' })).toBe(45);
    expect(newThreadPacingSec({ INBOX_NEW_THREAD_PACING_SEC: '-10' })).toBe(0);
    expect(newThreadPacingSec({ INBOX_NEW_THREAD_PACING_SEC: '999' })).toBe(300);
  });

  it('staggers availableAt by pacingSec after recent or future schedules', () => {
    const now = new Date('2026-12-23T10:00:00.000Z');
    expect(computeNewThreadAvailableAt(now, null, 20).toISOString()).toBe(now.toISOString());
    expect(
      computeNewThreadAvailableAt(now, new Date('2026-12-23T09:59:30.000Z'), 20).toISOString(),
    ).toBe(now.toISOString());
    expect(
      computeNewThreadAvailableAt(now, new Date('2026-12-23T09:59:55.000Z'), 20).toISOString(),
    ).toBe('2026-12-23T10:00:15.000Z');
    expect(
      computeNewThreadAvailableAt(now, new Date('2026-12-23T10:01:00.000Z'), 20).toISOString(),
    ).toBe('2026-12-23T10:01:20.000Z');
    expect(
      computeNewThreadAvailableAt(now, new Date('2026-12-23T10:01:00.000Z'), 0).toISOString(),
    ).toBe(now.toISOString());
  });

  it('enforces MAX_NEW_THREAD_RECIPIENTS and maps too_many_recipients to HTTP 400', () => {
    expect(MAX_NEW_THREAD_RECIPIENTS).toBe(10);
    expect(() => assertNewThreadRecipientCount(10, 0)).not.toThrow();
    expect(() => assertNewThreadRecipientCount(6, 4)).not.toThrow();
    expect(() => assertNewThreadRecipientCount(7, 4)).toThrow('too_many_recipients');

    const apiErr = toApiError(new Error('too_many_recipients'));
    expect(apiErr.httpStatus).toBe(400);
    expect(apiErr.code).toBe('too_many_recipients');
  });
});
