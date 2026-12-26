// The audit boundary owns the actor shape.
//
// `audit_events` accepts actor namespaces (user/employee/system/server/api_key),
// and `writeAuditEvent` refuses anything else with `invalid_audit_actor`. Product
// routes build transport-qualified actors (`browser:ba-user:<id>`), so the
// boundary normalizes them to the identity it stores. That mapping is the
// difference between a recorded operator action and a 422 that rolls the action
// back, so the cases are pinned here rather than discovered in production.
import { describe, expect, test } from 'bun:test';

import { isAuditActorShape, normalizeAuditActor } from '@/lib/db/audit-events';

describe('normalizeAuditActor', () => {
  test('drops the transport and keeps the identity of a real browser session', () => {
    expect(normalizeAuditActor('browser:ba-user:9f8e7d6c')).toBe('user:9f8e7d6c');
    expect(normalizeAuditActor('browser:user:7')).toBe('user:7');
    expect(normalizeAuditActor('ts-token:user:7')).toBe('user:7');
  });

  test('leaves an already-namespaced actor exactly as it was', () => {
    expect(normalizeAuditActor('user:7')).toBe('user:7');
    expect(normalizeAuditActor('employee:runtime')).toBe('employee:runtime');
    expect(normalizeAuditActor('server:organic-observation')).toBe('server:organic-observation');
  });

  test('does not guess an identity it cannot recognize', () => {
    // A version string that once travelled as an actor: guessing `user:` here
    // would misattribute a server action to a human, so it must stay invalid
    // and be refused loudly by the caller.
    expect(normalizeAuditActor('organic-observation-v1')).toBe('organic-observation-v1');
    expect(normalizeAuditActor('browser:employee:runtime')).toBe('browser:employee:runtime');
  });
});

describe('isAuditActorShape', () => {
  test('requires an identity after the namespace', () => {
    expect(isAuditActorShape('user:7')).toBe(true);
    expect(isAuditActorShape('user:human@example.test')).toBe(true);
    expect(isAuditActorShape('api_key:key_1')).toBe(true);
    expect(isAuditActorShape('employee:runtime')).toBe(true);
    // A namespace alone names nobody: `api_key` would stand for every token that
    // ever wrote, and the database CHECK refuses it too (migration 0089). The pg
    // suite proves the database half; this pins the caller-visible half.
    expect(isAuditActorShape('api_key')).toBe(false);
    expect(isAuditActorShape('user')).toBe(false);
    expect(isAuditActorShape('user:')).toBe(false);
    expect(isAuditActorShape('nobody:1')).toBe(false);
    expect(isAuditActorShape('User:1')).toBe(false);
  });
});
