import { describe, expect, test } from 'bun:test';

import { isExpectedMissingRelation } from './cron-errors';

describe('isExpectedMissingRelation', () => {
  test('recognizes the explicitly allowed relation through a wrapped driver error', () => {
    const err = new Error('Failed query', {
      cause: Object.assign(new Error('relation "inbox_outbound_deliveries" does not exist'), {
        code: '42P01',
      }),
    });

    expect(isExpectedMissingRelation(err, 'inbox_outbound_deliveries')).toBe(true);
  });

  test('rejects message-only matches and unrelated missing relations', () => {
    expect(
      isExpectedMissingRelation(
        new Error('relation "inbox_outbound_deliveries" does not exist'),
        'inbox_outbound_deliveries',
      ),
    ).toBe(false);
    expect(
      isExpectedMissingRelation(
        Object.assign(new Error('relation "sites" does not exist'), { code: '42P01' }),
        'inbox_outbound_deliveries',
      ),
    ).toBe(false);
  });

  test('does not suppress missing columns or arbitrary database failures', () => {
    expect(
      isExpectedMissingRelation(
        Object.assign(new Error('column "org_id" does not exist'), { code: '42703' }),
        'inbox_outbound_deliveries',
      ),
    ).toBe(false);
    expect(
      isExpectedMissingRelation(
        Object.assign(new Error('permission denied'), { code: '42501' }),
        'inbox_outbound_deliveries',
      ),
    ).toBe(false);
  });
});
