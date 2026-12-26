import { describe, expect, test } from 'bun:test';

import { toAuditLegacyEntry, type AuditLegacyViewRow } from './audit-legacy-view';

const row = (over: Partial<AuditLegacyViewRow> = {}): AuditLegacyViewRow => ({
  id: 91,
  actor: 'user:17',
  action: 'inbox.thread.close',
  subject_type: 'inbox_thread',
  subject_id: 'thr_1',
  payload_json: {
    legacyAuditLogId: 41,
    apiKeyId: 'key_1',
    scope: 'write',
    domain: 'example.test',
  },
  occurred_at: new Date('2026-05-01T09:00:00.000Z'),
  created_at: new Date('2026-09-16T10:00:00.000Z'),
  site_id: 42,
  ...over,
});

describe('audit legacy view', () => {
  test('maps the ported user row and removes ledger-only payload keys', () => {
    expect(toAuditLegacyEntry(row())).toEqual({
      id: 41,
      user_id: 17,
      user_email: '17',
      action: 'inbox.thread.close',
      target_type: 'inbox_thread',
      target_id: 'thr_1',
      metadata: { domain: 'example.test' },
      api_key_id: 'key_1',
      scope: 'write',
      site_id: 42,
      created_at: new Date('2026-05-01T09:00:00.000Z'),
    });
  });

  test('uses the ledger id when no legacy id was ported', () => {
    expect(toAuditLegacyEntry(row({ payload_json: null })).id).toBe(91);
  });

  test('maps a digits-only user actor to a numeric user id only', () => {
    expect(toAuditLegacyEntry(row({ actor: 'user:operator@example.test' }))).toMatchObject({
      user_id: null,
      user_email: 'operator@example.test',
    });
    expect(toAuditLegacyEntry(row({ actor: 'user:007' })).user_id).toBe(7);
  });

  test('renders the synthetic api-key email and actor fallback id', () => {
    expect(
      toAuditLegacyEntry(
        row({
          actor: 'api_key:key_2',
          payload_json: { scope: 'read', note: 'native' },
        }),
      ),
    ).toMatchObject({
      user_id: null,
      user_email: 'api-key:key_2',
      api_key_id: 'key_2',
      scope: 'read',
      metadata: { note: 'native' },
    });
  });

  test('prefers payload api key id and handles native events without port markers', () => {
    expect(
      toAuditLegacyEntry(
        row({
          actor: 'server:worker',
          payload_json: { apiKeyId: 'key_native', scope: null, answer: 42 },
        }),
      ),
    ).toMatchObject({
      id: 91,
      user_id: null,
      user_email: null,
      api_key_id: 'key_native',
      scope: null,
      metadata: { answer: 42 },
    });
  });

  test('uses ledger subjects and occurred_at rather than port time', () => {
    const entry = toAuditLegacyEntry(
      row({
        subject_type: 'site',
        subject_id: '12',
        occurred_at: new Date('2026-01-02T03:04:05.000Z'),
      }),
    );
    expect(entry.target_type).toBe('site');
    expect(entry.target_id).toBe('12');
    expect(entry.created_at).toEqual(new Date('2026-01-02T03:04:05.000Z'));
  });
});
