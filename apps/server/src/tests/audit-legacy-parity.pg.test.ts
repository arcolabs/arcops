import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const ORG_A = 'org_audit_legacy_a';
const ORG_B = 'org_audit_legacy_b';
const TOKEN = 'ts_audit-legacy-parity-token';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describePg('legacy audit compatibility parity (real Postgres)', () => {
  let sql: postgres.Sql;
  let db: typeof import('@/db/client').db;
  let appClient: postgres.Sql | undefined;
  let siteAId: number;
  let siteBId: number;
  let legacyRows: Array<Record<string, any>>;
  let invoke: (siteId: number) => Promise<{ status: number; body: any }>;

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
      INSERT INTO organization (id, name, slug, created_at) VALUES
        (${ORG_A}, 'Audit Legacy A', 'audit-legacy-a', now()),
        (${ORG_B}, 'Audit Legacy B', 'audit-legacy-b', now())
    `;
    const [legacyUser] = await sql`
      INSERT INTO users (email, name) VALUES ('operator@example.test', 'Operator') RETURNING id
    `;
    const [siteA] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('audit-legacy-a.test', 'Audit Legacy A', ${ORG_A}, ${legacyUser.id}) RETURNING id
    `;
    const [siteB] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('audit-legacy-b.test', 'Audit Legacy B', ${ORG_B}, ${legacyUser.id}) RETURNING id
    `;
    siteAId = siteA.id;
    siteBId = siteB.id;

    await sql`
      INSERT INTO legacy_token_org (token_user_id, org_id, migration_run)
      VALUES (${legacyUser.id}, ${ORG_A}, 'audit-legacy-parity')
    `;
    await sql`
      INSERT INTO api_tokens (user_id, name, token_hash, scope)
      VALUES (${legacyUser.id}, 'audit-legacy-parity', ${sha256(TOKEN)}, 'read')
    `;

    const key1 = 'key_audit_synthetic';
    const key2 = 'key_audit_only';
    legacyRows = [
      {
        id: 101,
        userId: null,
        userEmail: 'operator@example.test',
        action: 'inbox.thread.close',
        targetType: 'inbox_thread',
        targetId: 'thread_101',
        metadata: { source: 'email' },
        orgId: ORG_A,
        apiKeyId: null,
        scope: null,
        siteId: siteAId,
        createdAt: new Date('2026-05-01T09:00:00.000Z'),
      },
      {
        id: 102,
        userId: null,
        userEmail: `api-key:${key1}`,
        action: 'integration.grant.create',
        targetType: 'integration_grant',
        targetId: 'grant_102',
        metadata: { source: 'synthetic-key' },
        orgId: ORG_A,
        apiKeyId: key1,
        scope: 'write',
        siteId: siteAId,
        createdAt: new Date('2026-05-02T09:00:00.000Z'),
      },
      {
        id: 103,
        userId: null,
        userEmail: `api-key:${key2}`,
        action: 'site.settings.update',
        targetType: 'site',
        targetId: String(siteAId),
        metadata: { source: 'key-only' },
        orgId: ORG_A,
        apiKeyId: key2,
        scope: 'send',
        siteId: siteAId,
        createdAt: new Date('2026-05-03T09:00:00.000Z'),
      },
    ];
    for (const row of legacyRows) {
      await sql`
        INSERT INTO audit_logs (
          id, user_id, user_email, action, target_type, target_id, metadata,
          org_id, api_key_id, scope, site_id, created_at
        ) VALUES (
          ${row.id}, ${row.userId}, ${row.userEmail}, ${row.action}, ${row.targetType},
          ${row.targetId}, ${JSON.stringify(row.metadata)}::jsonb, ${row.orgId},
          ${row.apiKeyId}, ${row.scope}, ${row.siteId}, ${row.createdAt}
        )
      `;
    }

    const { mapLegacyRow, backfilledPayload } = await import('@/lib/audit-backfill');
    const { writeAuditEvent } = await import('@/lib/db/audit-events');
    const client = await import('@/db/client');
    db = client.db;
    appClient = (db as any).$client;
    await (appClient as postgres.Sql)`SELECT 1`;
    for (const row of legacyRows) {
      const mapped = mapLegacyRow(row as any).ledger!;
      await writeAuditEvent(db, {
        ...mapped,
        payloadJson: backfilledPayload(mapped, row.id),
      });
    }

    const { siteAuditHandler } = await import('@/routes/api/sites/$id/audit');
    const { withAuthOrToken } = await import('@/lib/withAuthOrToken');
    const { runNextHandler } = await import('@/server/next-shim');
    const wrapped = withAuthOrToken(siteAuditHandler, { requiredScope: { GET: 'read' } });
    invoke = async (siteId) => {
      const response = await runNextHandler(
        wrapped,
        new Request(`http://localhost/api/sites/${siteId}/audit`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
        { id: String(siteId) },
      );
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('the compatibility view reproduces every CLI-rendered archive field', async () => {
    const { toAuditLegacyEntry } = await import('@/lib/audit-legacy-view');
    const rows = await sql`
      SELECT id, actor, action, subject_type, subject_id, payload_json, occurred_at, created_at
      FROM audit_events WHERE org_id = ${ORG_A} AND site_id = ${siteAId} ORDER BY id
    `;
    expect(rows).toHaveLength(3);
    const actual = rows.map((row) => toAuditLegacyEntry(row as any));
    const expected = legacyRows.map((row) => ({
      id: row.id,
      created_at: row.createdAt,
      action: row.action,
      scope: row.scope,
      api_key_id: row.apiKeyId,
      user_email: row.userEmail,
      target_type: row.targetType,
      target_id: row.targetId,
    }));
    expect(
      actual.map(
        ({ id, created_at, action, scope, api_key_id, user_email, target_type, target_id }) => ({
          id,
          created_at,
          action,
          scope,
          api_key_id,
          user_email,
          target_type,
          target_id,
        }),
      ),
    ).toEqual(expected);
  });

  test('the legacy route reads the site ledger and preserves org 404 isolation', async () => {
    const response = await invoke(siteAId);
    expect(response.status).toBe(200);
    expect(response.body.entries).toHaveLength(3);
    expect(response.body.entries.map((entry: any) => entry.action)).toEqual([
      'site.settings.update',
      'integration.grant.create',
      'inbox.thread.close',
    ]);

    const crossOrg = await invoke(siteBId);
    expect(crossOrg.status).toBe(404);
    expect(crossOrg.body.error.code).toBe('site_not_found');
  });
});
