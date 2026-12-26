import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

if (PG_URL) {
  process.env.DATABASE_URL = PG_URL;
  process.env.ENCRYPTION_KEY ||= 'c'.repeat(64);
}

const MIGRATIONS_DIR = path.join(import.meta.dir, '../../db/migrations');

// Real upgrade test: seed receive channels with channel-level statuses the
// address table does not support (pending_dns), then run migration 0051 and
// prove the backfill maps them to a valid address status instead of failing.
describePg('email receive addresses migration 0051 - real pre-upgrade data', () => {
  let sql: postgres.Sql;
  let tempMigrations: string;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 4 });
    // Build a migration set ending at 0050, so the channel rows are seeded
    // against the real pre-upgrade schema before 0051+ are applied.
    tempMigrations = fs.mkdtempSync(path.join(os.tmpdir(), 'arcops-migrate-up-to-0050-'));
    fs.cpSync(MIGRATIONS_DIR, tempMigrations, { recursive: true });
    const isPost0050 = (name: string) => {
      const match = /^(\d{4})_/.exec(name);
      return match ? Number(match[1]) >= 51 : false;
    };
    for (const file of fs.readdirSync(tempMigrations)) {
      if (isPost0050(file)) fs.rmSync(path.join(tempMigrations, file));
    }
    const journalPath = path.join(tempMigrations, 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    journal.entries = journal.entries.filter((entry: { tag: string }) => !isPost0050(entry.tag));
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    for (const file of fs.readdirSync(path.join(tempMigrations, 'meta'))) {
      if (isPost0050(file)) fs.rmSync(path.join(tempMigrations, 'meta', file));
    }

    const migrationSql = postgres(PG_URL!, { max: 2 });
    await migrationSql.unsafe(
      'DROP SCHEMA public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;',
    );
    await migrate(drizzle(migrationSql), { migrationsFolder: tempMigrations });
    await migrationSql.end({ timeout: 5 });

    // Seed the pre-upgrade world: org, user, site, connection, and two receive
    // channels - one active, one pending_dns (a channel-level state that does
    // not exist on the address table).
    const orgId = 'org-migration-upgrade-pg';
    const baUserId = 'user-migration-upgrade-pg';
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Migration Upgrade', 'migration-upgrade-pg', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${baUserId}, 'Migration Upgrade', 'migration-upgrade@test.dev', true, now(), now())
    `;
    const [legacyUser] = await sql`
      INSERT INTO users (email, name)
      VALUES ('migration-upgrade-legacy@test.dev', 'Migration Upgrade')
      RETURNING id
    `;
    const [activeSite] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('migration-upgrade.test', 'Migration Upgrade', ${orgId}, ${legacyUser.id})
      RETURNING id
    `;
    const [pendingSite] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('pending.migration-upgrade.test', 'Migration Upgrade Pending', ${orgId}, ${legacyUser.id})
      RETURNING id
    `;
    const [connection] = await sql`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        scopes_json, authorization_version, credential_version, status
      ) VALUES (
        'epc_migration_upgrade_pg', ${orgId}, 'cloudflare_email', 'oauth',
        'ciphertext', '["x"]'::jsonb, 1, 1, 'active'
      )
      RETURNING id
    `;
    const supportAddress = 'support@migration-upgrade.test';
    const founderAddress = 'founder@pending.migration-upgrade.test';
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, binding_version, status
      ) VALUES
        ('esc_upgrade_active', ${orgId}, ${activeSite.id}, 'receive', ${connection.id},
          ${supportAddress}, 'migration-upgrade.test', 1, 'active'),
        ('esc_upgrade_pending_dns', ${orgId}, ${pendingSite.id}, 'receive', ${connection.id},
          ${founderAddress}, 'pending.migration-upgrade.test', 1, 'pending_dns')
    `;
    // Apply 0051 and every dependent follow-up from the real folder.
    const upgradeSql = postgres(PG_URL!, { max: 2 });
    await migrate(drizzle(upgradeSql), { migrationsFolder: MIGRATIONS_DIR });
    await upgradeSql.end({ timeout: 5 });
  }, 300_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    if (tempMigrations) fs.rmSync(tempMigrations, { recursive: true, force: true });
  });

  test('0051 backfills existing receive channels and maps pending_dns to pending_provider', async () => {
    const addresses = await sql`
      SELECT a.address, a.local_part, a.is_primary, a.desired_enabled, a.status
      FROM email_receive_addresses a
      JOIN email_site_channels c ON c.id = a.channel_id
      WHERE a.org_id = 'org-migration-upgrade-pg'
      ORDER BY a.address
    `;
    expect(addresses).toHaveLength(2);
    const active = addresses.find(
      (address) => address.address === 'support@migration-upgrade.test',
    );
    const pending = addresses.find(
      (address) => address.address === 'founder@pending.migration-upgrade.test',
    );
    expect(active).toMatchObject({
      local_part: 'support',
      is_primary: true,
      desired_enabled: true,
      status: 'active',
    });
    // pending_dns is channel-level and does not exist on addresses; it must be
    // mapped to pending_provider, not copied verbatim (which would violate the
    // address status CHECK and fail the whole migration).
    expect(pending).toMatchObject({
      local_part: 'founder',
      is_primary: true,
      desired_enabled: true,
      status: 'pending_provider',
    });
  });

  test('the address site must equal the channel site through the composite FK', async () => {
    // Insert a second site in the same workspace and try to pair channel of
    // site A with the address site of site B - the three-column FK must reject.
    const orgId = 'org-migration-upgrade-pg';
    const [otherSite] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      SELECT 'other-migration-upgrade.test', 'Other', org_id, user_id
      FROM sites WHERE domain = 'migration-upgrade.test'
      RETURNING id
    `;
    const [channel] = await sql`
      SELECT id, org_id, site_id FROM email_site_channels
      WHERE channel_uid = 'esc_upgrade_active'
    `;
    let rejected: string | null = null;
    try {
      await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES (
        'ear_foreign_site_pg', ${orgId}, ${otherSite.id}, ${channel.id},
        'bogus@migration-upgrade.test', 'bogus', false, true, 'draft'
      )
    `;
    } catch (error) {
      rejected = (error as { message?: string }).message ?? null;
    }
    expect(rejected).toMatch(/foreign key|not present/);
  });

  test('only one desired-enabled row can own an address within a workspace', async () => {
    const [channel] = await sql`
      SELECT id, org_id, site_id FROM email_site_channels
      WHERE channel_uid = 'esc_upgrade_active'
    `;
    await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES
        ('ear_reuse_old_pg', ${channel.org_id}, ${channel.site_id}, ${channel.id},
          'reuse@migration-upgrade.test', 'reuse', false, false, 'disabled'),
        ('ear_reuse_new_pg', ${channel.org_id}, ${channel.site_id}, ${channel.id},
          'reuse@migration-upgrade.test', 'reuse', false, false, 'disabled')
    `;
    await sql`
      UPDATE email_receive_addresses
      SET desired_enabled = true
      WHERE address_uid = 'ear_reuse_old_pg'
    `;

    let rejected: string | null = null;
    try {
      await sql`
        UPDATE email_receive_addresses
        SET desired_enabled = true
        WHERE address_uid = 'ear_reuse_new_pg'
      `;
    } catch (error) {
      rejected = (error as { message?: string }).message ?? null;
    }
    expect(rejected).toMatch(/unique|duplicate key/);
  });
});
