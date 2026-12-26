import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('Product domain scope — real Postgres invariants', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let handleInboundWebhook: typeof import('@/lib/inbox').handleInboundWebhook;
  let userId: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    sql = postgres(PG_URL!, { max: 2 });

    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const migrationDirectory = path.join(import.meta.dir, '../db/migrations');
    const migrationFiles = readdirSync(migrationDirectory)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of migrationFiles) {
      const migration = readFileSync(path.join(migrationDirectory, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        ('org-domain-a', 'Domain A', 'domain-a', now()),
        ('org-domain-b', 'Domain B', 'domain-b', now())
    `;
    const [user] = await sql`
      INSERT INTO users (email, name)
      VALUES ('domain-scope@test.dev', 'Domain Scope')
      RETURNING id
    `;
    userId = user.id;

    const inbox = await import('@/lib/inbox');
    const { db } = await import('@/db/client');
    appClient = (db as any).$client;
    handleInboundWebhook = inbox.handleInboundWebhook;
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('allows the same public domain across Workspaces but rejects it within one Workspace', async () => {
    await sql`
      INSERT INTO sites (domain, name, org_id, user_id) VALUES
        ('shared-product.dev', 'Shared Product A', 'org-domain-a', ${userId}),
        ('shared-product.dev', 'Shared Product B', 'org-domain-b', ${userId})
    `;

    const duplicates = await sql`
      SELECT org_id, domain
      FROM sites
      WHERE domain = 'shared-product.dev'
      ORDER BY org_id
    `;
    expect(duplicates.map(({ org_id, domain }) => ({ org_id, domain }))).toEqual([
      { org_id: 'org-domain-a', domain: 'shared-product.dev' },
      { org_id: 'org-domain-b', domain: 'shared-product.dev' },
    ]);

    let rejected: unknown;
    try {
      await sql`
        INSERT INTO sites (domain, name, org_id, user_id)
        VALUES ('shared-product.dev', 'Duplicate A', 'org-domain-a', ${userId})
      `;
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeDefined();
    expect((rejected as { code?: string }).code).toBe('23505');
    expect((rejected as { constraint_name?: string }).constraint_name).toBe('sites_org_domain_uq');
  });

  test('legacy inbound routing fails closed when a domain belongs to multiple Workspaces', async () => {
    const result = await handleInboundWebhook({
      messageId: '<ambiguous-domain@test.dev>',
      envelopeTo: 'support@shared-product.dev',
      from: { email: 'customer@test.dev', name: 'Customer' },
      to: ['support@shared-product.dev'],
      cc: [],
      subject: 'Must not cross a Workspace boundary',
      text: 'hello',
      html: null,
      attachments: [],
      receivedAt: new Date().toISOString(),
    });

    expect(result).toEqual({ skipped: true, reason: 'ambiguous_domain' });
    const [{ message_count: messageCount }] = await sql`
      SELECT count(*)::int AS message_count
      FROM inbox_messages
      WHERE external_id = '<ambiguous-domain@test.dev>'
    `;
    expect(messageCount).toBe(0);
  });
});
