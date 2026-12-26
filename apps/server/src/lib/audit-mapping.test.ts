import { describe, expect, it } from 'bun:test';
import { mapLegacyAuditInput } from './audit-mapping';

const at = new Date('2026-09-13T13:00:00.000Z');

function mapped(input: Parameters<typeof mapLegacyAuditInput>[0]) {
  const result = mapLegacyAuditInput({ req: { org: { orgId: 'org_test' } }, ...input }, at);
  expect(result.ledger).not.toBeNull();
  return result.ledger!;
}

describe('legacy audit mapping', () => {
  it('uses actor precedence user id, email, api key, then server module', () => {
    expect(
      mapped({
        action: 'billing.invoice.created',
        user: { userId: 7, email: 'owner@example.test' },
        req: { org: { orgId: 'org_test' }, apiKey: { id: 'key-1', scope: 'write' } },
      }).actor,
    ).toBe('user:7');
    expect(
      mapped({
        action: 'billing.invoice.created',
        user: { email: 'owner@example.test' },
        req: { org: { orgId: 'org_test' }, apiKey: { id: 'key-1' } },
      }).actor,
    ).toBe('user:owner@example.test');
    expect(
      mapped({
        action: 'billing.invoice.created',
        req: { org: { orgId: 'org_test' }, apiKey: { id: 'key-1' } },
      }).actor,
    ).toBe('api_key:key-1');
    expect(mapped({ action: 'billing.invoice.created' }).actor).toBe('server:billing');
    expect(mapped({ action: '' }).actor).toBe('server:audit');
  });

  it('reads the legacy synthetic api-key email as a key, never as a person', () => {
    // The legacy writer put `api-key:<id>` in the email column; 329 of the 861
    // rows ported on 2026-09-16 carry it. Filing those under `user:` would make
    // the ledger describe an API key's action as a person's.
    expect(
      mapped({ action: 'inbox.delivery.sent', user: { email: 'api-key:8b1b39f8-4f55' } }).actor,
    ).toBe('api_key:8b1b39f8-4f55');
    // The request's own key id wins over the marker when both are present.
    expect(
      mapped({
        action: 'inbox.delivery.sent',
        user: { email: 'api-key:8b1b39f8-4f55' },
        req: { org: { orgId: 'org_test' }, apiKey: { id: 'key-1' } },
      }).actor,
    ).toBe('api_key:key-1');
    // A real address is never re-read as a key, even when it starts the same way.
    expect(
      mapped({ action: 'inbox.delivery.sent', user: { email: 'api-key:ops@example.test' } }).actor,
    ).toBe('user:api-key:ops@example.test');
    // A real user id still outranks both.
    expect(
      mapped({ action: 'inbox.delivery.sent', user: { userId: 7, email: 'api-key:8b1b39f8' } })
        .actor,
    ).toBe('user:7');
  });

  it('degrades actions to a valid legacy namespace without throwing', () => {
    const result = mapped({ action: 'Inbox.Close / bad' });
    expect(result.action).toBe('legacy.inbox_close_bad');
    expect(result.actionDegraded).toBe(true);
    expect(mapped({ action: 'inbox.thread.close' }).actionDegraded).toBe(false);
    expect(mapped({ action: '!!!' }).action).toBe('legacy.unknown');
  });

  it('uses target, site, then workspace subject fallbacks', () => {
    expect(
      mapped({ action: 'site.updated', targetType: 'site', targetId: 12, siteId: 99 }),
    ).toMatchObject({ subjectType: 'site', subjectId: '12' });
    expect(mapped({ action: 'site.updated', siteId: 99 })).toMatchObject({
      subjectType: 'site',
      subjectId: '99',
    });
    expect(mapped({ action: 'workspace.updated' })).toMatchObject({
      subjectType: 'workspace',
      subjectId: 'org_test',
    });
    expect(mapped({ action: 'workspace.updated', targetType: 'site', targetId: '' })).toMatchObject(
      {
        subjectType: 'workspace',
        subjectId: 'org_test',
      },
    );
  });

  it('maps payload objects, scalars, nulls, and request attribution', () => {
    expect(
      mapped({
        action: 'site.updated',
        metadata: { changed: true },
        req: { org: { orgId: 'org_test' }, apiKey: { id: 'key-1', scope: 'write' } },
      }).payloadJson,
    ).toEqual({ changed: true, apiKeyId: 'key-1', scope: 'write' });
    expect(mapped({ action: 'site.updated', metadata: 'done' }).payloadJson).toEqual({
      metadata: 'done',
    });
    expect(mapped({ action: 'site.updated', metadata: 0 }).payloadJson).toEqual({ metadata: 0 });
    expect(mapped({ action: 'site.updated', metadata: null }).payloadJson).toBeUndefined();
  });

  it('does not map platform events into the org-scoped ledger', () => {
    const result = mapLegacyAuditInput({ action: 'platform.login' }, at);
    expect(result.orgId).toBeNull();
    expect(result.ledger).toBeNull();
  });
});
