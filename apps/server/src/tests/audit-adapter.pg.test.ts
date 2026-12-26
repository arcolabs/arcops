import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;
const ORG_ID = 'org_audit_adapter';

describePg('audit adapter (real Postgres)', () => {
  let sql: postgres.Sql;
  let db: typeof import('@/db/client').db;
  let logAudit: typeof import('@/lib/audit').logAudit;
  let logAuditRequired: typeof import('@/lib/audit').logAuditRequired;
  let insertTransactionalCredentialAudit: typeof import('@/lib/transactional-audit').insertTransactionalCredentialAudit;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    sql = postgres(PG_URL!, { max: 2, connect_timeout: 15 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG_ID}, 'Audit Adapter', 'audit-adapter', now())
    `;
    await sql`
      INSERT INTO sites (domain, name, org_id)
      VALUES ('audit-adapter.test', 'Audit Adapter', ${ORG_ID})
    `;
    await sql`
      INSERT INTO users (id, email, name)
      VALUES (7, 'owner@example.test', 'Audit Adapter Owner')
    `;
    const client = await import('@/db/client');
    db = client.db;
    await db.$client`SELECT 1`;
    const audit = await import('@/lib/audit');
    const transactional = await import('@/lib/transactional-audit');
    logAudit = audit.logAudit;
    logAuditRequired = audit.logAuditRequired;
    insertTransactionalCredentialAudit = transactional.insertTransactionalCredentialAudit;
  });

  afterAll(async () => {
    await db?.$client?.end().catch(() => {});
    await sql.end();
  });

  test('writes one mapped ledger row and no archive row', async () => {
    await logAudit({
      action: 'integration.grant.create',
      user: { userId: 7, email: 'owner@example.test' },
      targetType: 'integration_grant',
      targetId: 42,
      metadata: { provider: 'gsc' },
      req: {
        org: { orgId: ORG_ID },
        apiKey: { id: 'key-1', scope: 'write' },
      },
    });

    const ledger = await sql`
      SELECT * FROM audit_events WHERE org_id = ${ORG_ID} AND action = 'integration.grant.create'
    `;
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      actor: 'user:7',
      action: 'integration.grant.create',
      subject_type: 'integration_grant',
      subject_id: '42',
      payload_json: { provider: 'gsc', apiKeyId: 'key-1', scope: 'write' },
    });
    expect(String(ledger[0].idempotency_key)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('runtime action shape accepts every native action literal', async () => {
    const { AUDIT_EVENT_ACTIONS } = await import('@/db/schema');
    const { isAuditActionShape } = await import('@/lib/db/audit-events');
    for (const action of AUDIT_EVENT_ACTIONS) expect(isAuditActionShape(action)).toBe(true);
  });

  test('keeps test-only audit actions out of the product vocabulary', async () => {
    const { AUDIT_EVENT_ACTIONS, AUDIT_EVENT_TEST_ACTIONS } = await import('@/db/schema');
    const { isAuditActionShape } = await import('@/lib/db/audit-events');
    const productActions = new Set<string>(AUDIT_EVENT_ACTIONS);
    expect([...AUDIT_EVENT_TEST_ACTIONS] as string[]).toContain('cross_tenant.audit_probe');
    for (const action of AUDIT_EVENT_TEST_ACTIONS) {
      expect(isAuditActionShape(action)).toBe(true);
      expect(productActions.has(action)).toBe(false);
    }
  });

  test('native writes keep the closed vocabulary while ported writes use the shape', async () => {
    const { writeAuditEvent } = await import('@/lib/db/audit-events');
    let error: unknown;
    try {
      await writeAuditEvent(db, {
        orgId: ORG_ID,
        actor: 'server:test',
        action: 'integration.unreviewed',
        subjectType: 'workspace',
        subjectId: ORG_ID,
        idempotencyKey: 'native-unreviewed',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'invalid_audit_action' });
    const ported = await writeAuditEvent(db, {
      orgId: ORG_ID,
      actor: 'server:test',
      action: 'integration.unreviewed',
      vocabulary: 'ported',
      subjectType: 'workspace',
      subjectId: ORG_ID,
      idempotencyKey: 'ported-unreviewed',
    });
    expect(ported.created).toBe(true);
  });

  test('does not write no-org events to the org-scoped ledger', async () => {
    await logAudit({ action: 'platform.login', user: { email: 'admin@example.test' } });
    const ledger = await sql`
      SELECT * FROM audit_events WHERE action = 'platform.login'
    `;
    expect(ledger).toHaveLength(0);
  });

  test('rolls back both writes in a caller transaction', async () => {
    await expect(
      db.transaction(async (tx) => {
        await insertTransactionalCredentialAudit(tx, {
          auditScope: 'tenant',
          orgId: ORG_ID,
          actor: { email: 'owner@example.test' },
          action: 'integration.binding.update',
          targetType: 'integration_binding',
          targetId: 'rollback-me',
        });
        throw new Error('force_audit_adapter_rollback');
      }),
    ).rejects.toThrow('force_audit_adapter_rollback');

    expect(await sql`SELECT 1 FROM audit_events WHERE subject_id = 'rollback-me'`).toHaveLength(0);
  });

  test('degrades an unmappable action and reports it without throwing', async () => {
    await expect(
      logAudit({ action: 'Bad action!!!', req: { org: { orgId: ORG_ID } } }),
    ).resolves.toBeUndefined();
    const rows = await sql`
      SELECT action FROM audit_events WHERE org_id = ${ORG_ID} AND action = 'legacy.bad_action'
    `;
    expect(rows).toHaveLength(1);
    const health = (await import('@/server/operational-health')).operationalHealth.snapshot();
    expect(health.components.find((component) => component.name === 'audit-log')).toMatchObject({
      lastFailureCode: 'ledger_action_degraded',
    });
  });

  test('best-effort logging returns normally when the ledger insert fails', async () => {
    await sql.unsafe(`
      CREATE FUNCTION audit_adapter_fail_ledger() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced_ledger_failure'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER audit_adapter_fail_ledger
      BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION audit_adapter_fail_ledger();
    `);
    try {
      await expect(
        logAudit({ action: 'integration.ledger.failure', req: { org: { orgId: ORG_ID } } }),
      ).resolves.toBeUndefined();
    } finally {
      await sql.unsafe(
        'DROP TRIGGER audit_adapter_fail_ledger ON audit_events; DROP FUNCTION audit_adapter_fail_ledger();',
      );
    }
    expect(
      await sql`SELECT 1 FROM audit_events WHERE org_id = ${ORG_ID} AND action = 'integration.ledger.failure'`,
    ).toHaveLength(0);
    const health = (await import('@/server/operational-health')).operationalHealth.snapshot();
    expect(health.components.find((component) => component.name === 'audit-log')).toMatchObject({
      lastFailureCode: 'ledger_write_failed',
    });
  });
});
