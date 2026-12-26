import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import { decryptSlot, encrypt, resetCryptoForTests } from './crypto';
import { CIPHERTEXT_SLOTS } from './crypto-slots';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const ORIGINAL_ENV = {
  DATABASE_URL: process.env.DATABASE_URL,
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  ENCRYPTION_KEY_ID: process.env.ENCRYPTION_KEY_ID,
  ENCRYPTION_KEYRING_JSON: process.env.ENCRYPTION_KEYRING_JSON,
};
const KEY_OLD = '11'.repeat(32);
const KEY_NEW = '22'.repeat(32);
const TEST_SCHEMA = 'crypto_rotation_test';

function tableRef(table: string): string {
  return `"${TEST_SCHEMA}"."${table}"`;
}

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetCryptoForTests();
}

describePg('ciphertext rotation worker - real registry and CAS', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 2, prepare: false });
    await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${TEST_SCHEMA}"`);
    const createStatements = [
      `CREATE TABLE IF NOT EXISTS ${tableRef('app_settings')} (
        key text PRIMARY KEY, value text, ciphertext_key_id text, credential_version integer NOT NULL,
        authorization_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('sites')} (
        id integer PRIMARY KEY, stripe_secret_key text, stripe_secret_key_ciphertext_key_id text,
        stripe_secret_key_credential_version integer NOT NULL,
        stripe_webhook_secret text, stripe_webhook_secret_ciphertext_key_id text,
        stripe_webhook_secret_credential_version integer NOT NULL,
        lark_webhook_url text, lark_webhook_url_ciphertext_key_id text,
        lark_webhook_url_credential_version integer NOT NULL,
        cf_email_token_encrypted text, cf_email_token_ciphertext_key_id text,
        cf_email_token_credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('gsc_workspace_connections')} (
        id integer PRIMARY KEY, encrypted_refresh_token text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('gsc_connections')} (
        id integer PRIMARY KEY, refresh_token text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('gsc_site_connections')} (
        site_id integer PRIMARY KEY, refresh_token text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('email_provider_connections')} (
        id integer PRIMARY KEY, encrypted_credentials text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('email_oauth_sessions')} (
        state_hash text PRIMARY KEY, encrypted_code_verifier text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('bing_provider_connections')} (
        id integer PRIMARY KEY, encrypted_credentials text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('bing_oauth_sessions')} (
        state_hash text PRIMARY KEY, encrypted_code_verifier text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('yandex_provider_connections')} (
        id integer PRIMARY KEY, encrypted_credentials text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('indexnow_site_credentials')} (
        id integer PRIMARY KEY, encrypted_key text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('site_integrations')} (
        id integer PRIMARY KEY, encrypted_config text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('stripe_provider_connections')} (
        id integer PRIMARY KEY, encrypted_api_token text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('stripe_site_bindings')} (
        id integer PRIMARY KEY, encrypted_webhook_secret text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${tableRef('notification_endpoints')} (
        id integer PRIMARY KEY, encrypted_config text, ciphertext_key_id text, credential_version integer NOT NULL
      )`,
    ];
    for (const statement of createStatements) await sql.unsafe(statement);
    await sql.unsafe(
      `TRUNCATE TABLE ${[
        'app_settings',
        'sites',
        'gsc_workspace_connections',
        'gsc_connections',
        'gsc_site_connections',
        'email_provider_connections',
        'email_oauth_sessions',
        'bing_provider_connections',
        'bing_oauth_sessions',
        'yandex_provider_connections',
        'indexnow_site_credentials',
        'site_integrations',
        'stripe_provider_connections',
        'stripe_site_bindings',
        'notification_endpoints',
      ]
        .map(tableRef)
        .join(', ')} CASCADE`,
    );

    process.env.DATABASE_URL = PG_URL;
    process.env.ENCRYPTION_KEY = KEY_OLD;
    process.env.ENCRYPTION_KEY_ID = 'old';
    delete process.env.ENCRYPTION_KEYRING_JSON;
    resetCryptoForTests();
    const old = (label: string) => encrypt(label)!;
    await sql.unsafe(
      `
      INSERT INTO ${tableRef('app_settings')} (key, value, ciphertext_key_id, credential_version, authorization_version)
      VALUES ($1, $2, 'old', 1, 7), ($3, $4, 'old', 1, 7), ($5, $6, 'old', 1, 7), ($7, $8, 'old', 1, 7)
    `,
      [
        'gsc_client_id',
        old('gsc-client-id'),
        'gsc_client_secret',
        old('gsc-client-secret'),
        'bing_client_id',
        old('bing-client-id'),
        'bing_client_secret',
        old('bing-client-secret'),
      ],
    );
    await sql.unsafe(
      `
      INSERT INTO ${tableRef('sites')} (id, stripe_secret_key, stripe_secret_key_ciphertext_key_id, stripe_secret_key_credential_version,
        stripe_webhook_secret, stripe_webhook_secret_ciphertext_key_id, stripe_webhook_secret_credential_version,
        lark_webhook_url, lark_webhook_url_ciphertext_key_id, lark_webhook_url_credential_version,
        cf_email_token_encrypted, cf_email_token_ciphertext_key_id, cf_email_token_credential_version)
      VALUES (1, $1, 'old', 1, $2, 'old', 1, $3, 'old', 1, $4, 'old', 1)
    `,
      [old('stripe-secret'), old('stripe-webhook'), old('lark-url'), old('cf-token')],
    );
    const inserts = [
      [
        `INSERT INTO ${tableRef('gsc_workspace_connections')} VALUES (1, $1, 'old', 1)`,
        old('gsc-refresh'),
      ],
      [
        `INSERT INTO ${tableRef('gsc_connections')} VALUES (1, $1, 'old', 1)`,
        old('legacy-refresh'),
      ],
      [
        `INSERT INTO ${tableRef('gsc_site_connections')} VALUES (1, $1, 'old', 1)`,
        old('site-refresh'),
      ],
      [
        `INSERT INTO ${tableRef('email_provider_connections')} VALUES (1, $1, 'old', 1)`,
        old('email-creds'),
      ],
      [
        `INSERT INTO ${tableRef('email_oauth_sessions')} VALUES ('email-state', $1, 'old', 1)`,
        old('email-verifier'),
      ],
      [
        `INSERT INTO ${tableRef('bing_provider_connections')} VALUES (1, $1, 'old', 1)`,
        old('bing-creds'),
      ],
      [
        `INSERT INTO ${tableRef('bing_oauth_sessions')} VALUES ('bing-state', $1, 'old', 1)`,
        old('bing-verifier'),
      ],
      [
        `INSERT INTO ${tableRef('yandex_provider_connections')} VALUES (1, $1, 'old', 1)`,
        old('yandex-creds'),
      ],
      [
        `INSERT INTO ${tableRef('indexnow_site_credentials')} VALUES (1, $1, 'old', 1)`,
        old('indexnow-key'),
      ],
      [`INSERT INTO ${tableRef('site_integrations')} VALUES (1, $1, 'old', 1)`, old('site-config')],
      [
        `INSERT INTO ${tableRef('stripe_provider_connections')} VALUES (1, $1, 'old', 1)`,
        old('stripe-token'),
      ],
      [
        `INSERT INTO ${tableRef('stripe_site_bindings')} VALUES (1, $1, 'old', 1)`,
        old('stripe-webhook-v2'),
      ],
      [
        `INSERT INTO ${tableRef('notification_endpoints')} VALUES (1, $1, 'old', 1)`,
        old('endpoint-config'),
      ],
    ] as const;
    for (const [statement, value] of inserts) await sql.unsafe(statement, [value]);

    process.env.ENCRYPTION_KEY = KEY_NEW;
    process.env.ENCRYPTION_KEY_ID = 'new';
    process.env.ENCRYPTION_KEYRING_JSON = JSON.stringify({ old: KEY_OLD });
    resetCryptoForTests();
  });

  afterAll(async () => {
    if (sql) {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
      await sql.end();
    }
    restoreEnv();
  });

  test('rotates every registry descriptor and keeps multi-slot rows independent', async () => {
    const slots = CIPHERTEXT_SLOTS.map((slot) => ({ ...slot, schemaName: TEST_SCHEMA }));
    const { runCiphertextRotationBatch } = await import('./crypto-rotation');
    const database = drizzle(sql) as any;
    const result = await runCiphertextRotationBatch({ batchSize: 25, slots, database });
    expect(result.scanned).toBe(21);
    expect(result.rewritten).toBe(21);
    expect(result.failed).toBe(0);
    expect(result.conflicts).toBe(0);

    const [site] = await sql<
      {
        stripe_secret_key_ciphertext_key_id: string;
        stripe_webhook_secret_ciphertext_key_id: string;
        lark_webhook_url_ciphertext_key_id: string;
        cf_email_token_ciphertext_key_id: string;
      }[]
    >`
      SELECT stripe_secret_key_ciphertext_key_id, stripe_webhook_secret_ciphertext_key_id, lark_webhook_url_ciphertext_key_id, cf_email_token_ciphertext_key_id
      FROM ${sql.unsafe(tableRef('sites'))} WHERE id = 1
    `;
    expect(site).toMatchObject({
      stripe_secret_key_ciphertext_key_id: 'new',
      stripe_webhook_secret_ciphertext_key_id: 'new',
      lark_webhook_url_ciphertext_key_id: 'new',
      cf_email_token_ciphertext_key_id: 'new',
    });
    const [appSetting] = await sql<{ authorization_version: number }[]>`
      SELECT authorization_version FROM ${sql.unsafe(tableRef('app_settings'))} WHERE key = 'gsc_client_id'
    `;
    expect(appSetting.authorization_version).toBe(7);
  });

  test('real worker CAS rejects a stale snapshot for every registry shape', async () => {
    const { runCiphertextRotationBatch } = await import('./crypto-rotation');
    const database = drizzle(sql) as any;
    for (const [index, originalSlot] of CIPHERTEXT_SLOTS.entries()) {
      const slot = { ...originalSlot, schemaName: TEST_SCHEMA };
      process.env.ENCRYPTION_KEY = KEY_OLD;
      process.env.ENCRYPTION_KEY_ID = 'old';
      process.env.ENCRYPTION_KEYRING_JSON = JSON.stringify({ new: KEY_NEW });
      resetCryptoForTests();
      const staleCiphertext = encrypt(`race-${index}`)!;
      process.env.ENCRYPTION_KEY = KEY_NEW;
      process.env.ENCRYPTION_KEY_ID = 'new';
      process.env.ENCRYPTION_KEYRING_JSON = JSON.stringify({ old: KEY_OLD });
      resetCryptoForTests();

      const quote = (value: string) => `"${value}"`;
      const predicate = slot.whereSql ? ` AND ${slot.whereSql}` : '';
      const table = tableRef(slot.tableName);
      const selected = await sql.unsafe<
        Array<{
          primaryKey: string | number;
          ciphertext: string;
          keyId: string | null;
          version: number;
        }>
      >(
        `SELECT ${quote(slot.primaryKeyColumn)} AS "primaryKey", ${quote(slot.ciphertextColumn)} AS ciphertext, ${quote(slot.keyIdColumn)} AS "keyId", ${quote(slot.versionColumn)} AS version FROM ${table} WHERE ${quote(slot.ciphertextColumn)} IS NOT NULL${predicate} ORDER BY ${quote(slot.primaryKeyColumn)} LIMIT 1`,
      );
      expect(selected).toHaveLength(1);
      const current = selected[0];
      const staleVersion = Number(current.version) + 10;
      await sql.unsafe(
        `UPDATE ${table} SET ${quote(slot.ciphertextColumn)} = $1, ${quote(slot.keyIdColumn)} = 'old', ${quote(slot.versionColumn)} = $2 WHERE ${quote(slot.primaryKeyColumn)} = $3${predicate}`,
        [staleCiphertext, staleVersion, current.primaryKey],
      );
      let raced = false;
      const result = await runCiphertextRotationBatch({
        batchSize: 1,
        slots: [slot],
        database,
        onBeforeRewrite: async () => {
          if (raced) return;
          raced = true;
          await sql.unsafe(
            `UPDATE ${table} SET ${quote(slot.versionColumn)} = ${quote(slot.versionColumn)} + 1 WHERE ${quote(slot.primaryKeyColumn)} = $1${predicate}`,
            [current.primaryKey],
          );
        },
      });
      expect(result.conflicts).toBe(1);
      expect(result.rewritten).toBe(0);
      const [row] = await sql.unsafe<Array<{ ciphertext: string; keyId: string; version: number }>>(
        `SELECT ${quote(slot.ciphertextColumn)} AS ciphertext, ${quote(slot.keyIdColumn)} AS "keyId", ${quote(slot.versionColumn)} AS version FROM ${table} WHERE ${quote(slot.primaryKeyColumn)} = $1${predicate}`,
        [current.primaryKey],
      );
      expect(row).toMatchObject({ keyId: 'old', version: staleVersion + 1 });
      expect(decryptSlot(row.ciphertext, row.keyId)).toEqual({
        ok: true,
        value: `race-${index}`,
        keyId: 'old',
      });
    }
  });
});
