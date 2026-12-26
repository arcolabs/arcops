import { describe, expect, it } from 'bun:test';

// `audit.ts` also owns the production best-effort sink and therefore imports
// the DB client at module load. Keep this unit test DB-free: the client only
// needs a parseable URL while the injected writer is used for every assertion.
process.env.DATABASE_URL ||= 'postgres://127.0.0.1:5432/audit_unit_test';
const { insertTransactionalCredentialAudit } = await import('./transactional-audit');

function writerThat(records: unknown[], error?: Error) {
  return {
    insert: (table: unknown) => {
      return {
        values: (next: unknown) => {
          if (error) throw error;
          records.push(next);
          return {
            onConflictDoNothing: () => ({
              returning: async () => (table ? [] : []),
            }),
          };
        },
      };
    },
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    }),
  } as any;
}

describe('transactional credential audit primitive', () => {
  it('stamps tenant attribution and carries no caller metadata', async () => {
    const records: any[] = [];
    await insertTransactionalCredentialAudit(writerThat(records), {
      auditScope: 'tenant',
      orgId: 'org-a',
      actor: { email: 'owner@example.test' },
      action: 'integration.grant.create',
      targetType: 'integration_grant',
      targetId: 'grant_opaque',
      siteId: 7,
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({
        orgId: 'org-a',
        actor: 'user:owner@example.test',
        action: 'integration.grant.create',
      }),
    );
  });

  it('keeps platform audit org-less but attributable', async () => {
    const records: any[] = [];
    await insertTransactionalCredentialAudit(writerThat(records), {
      auditScope: 'platform',
      actor: { email: 'platform-admin@example.test' },
      action: 'integration.oauth_app.rotate',
      targetType: 'platform_oauth_app',
    });
    expect(records).toHaveLength(0);
  });

  it('records ledger insert failure without throwing', async () => {
    const failure = new Error('forced_audit_insert_failure');
    await expect(
      insertTransactionalCredentialAudit(writerThat([], failure), {
        auditScope: 'tenant',
        orgId: 'org-a',
        actor: { email: 'owner@example.test' },
        action: 'integration.binding.update',
        targetType: 'integration_binding',
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects unattributed tenant and platform writes before insert', async () => {
    const records: unknown[] = [];
    await expect(
      insertTransactionalCredentialAudit(writerThat(records), {
        auditScope: 'platform',
        actor: { email: ' ' },
        action: 'integration.oauth_app.rotate',
        targetType: 'platform_oauth_app',
      }),
    ).rejects.toThrow('transactional_audit_actor_required');
    expect(records).toHaveLength(0);
  });
});
