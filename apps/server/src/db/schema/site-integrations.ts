import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  index,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';
import { organization } from './auth';

// P1 design §1.4 / §3. One row per (site, provider_type) integration, or per
// (org, provider_type) for org-level notification integrations (site_id NULL).
// `encrypted_config` is a single AES-GCM ciphertext of the JSON config
// (src/lib/crypto.ts encrypt/decrypt); plaintext shape is zod-validated per
// provider at read time (§3.5, lands with S8 provider slices).
export const siteIntegrations = pgTable(
  'site_integrations',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    // site-level: site_id required; org-level (notification): site_id NULL —
    // locked by site_integrations_org_level_only_notification_chk below.
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    providerType: text('provider_type').notNull(),
    provider: text('provider').notNull(),
    encryptedConfig: text('encrypted_config'),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    status: text('status').notNull().default('active'), // active|disabled|error|pending_verification
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'), // ok|fail|unknown
    lastHealthError: text('last_health_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    // spec §10: one integration per (site, provider_type); partial unique
    // indexes handle the NULL site_id (org-level) case.
    uniqueIndex('site_integrations_site_type_uq')
      .on(t.siteId, t.providerType)
      .where(sql`site_id IS NOT NULL`),
    uniqueIndex('site_integrations_org_type_uq')
      .on(t.orgId, t.providerType)
      .where(sql`site_id IS NULL`),
    index('site_integrations_site').on(t.siteId),
    index('site_integrations_org').on(t.orgId),
    // Belt-and-suspenders mirrors of the zod caps (site_profiles precedent).
    check(
      'site_integrations_provider_type_chk',
      sql`provider_type IN ('email','payments','search_console','notification','traffic')`,
    ),
    check(
      'site_integrations_org_level_only_notification_chk',
      sql`site_id IS NOT NULL OR provider_type = 'notification'`,
    ),
    check('site_integrations_credential_version_ck', sql`${t.credentialVersion} >= 1`),
  ],
);
