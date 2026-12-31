import {
  pgTable,
  serial,
  integer,
  text,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organization } from './auth';
import { sites } from './sites';

export interface WebWidgetTheme {
  accentColor?: string;
  appearance?: 'auto' | 'light' | 'dark';
  position?: 'bottom-right' | 'bottom-left';
  title?: string;
  greeting?: string;
  hideBranding?: boolean;
}

export const siteWebWidgets = pgTable(
  'site_web_widgets',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    encryptedSigningSecret: text('encrypted_signing_secret').notNull(),
    signingSecretCiphertextKeyId: text('signing_secret_ciphertext_key_id'),
    signingSecretCredentialVersion: integer('signing_secret_credential_version')
      .notNull()
      .default(1),
    encryptedPrevSigningSecret: text('encrypted_prev_signing_secret'),
    prevSigningSecretCiphertextKeyId: text('prev_signing_secret_ciphertext_key_id'),
    prevSigningSecretExpiresAt: timestamp('prev_signing_secret_expires_at', {
      withTimezone: true,
      mode: 'date',
    }),
    allowedOriginsJson: jsonb('allowed_origins_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    themeJson: jsonb('theme_json')
      .$type<WebWidgetTheme>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    requireVerifiedIdentity: boolean('require_verified_identity').notNull().default(true),
    maxAttachmentBytes: integer('max_attachment_bytes').notNull().default(10_485_760),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('site_web_widgets_site_id_uq').on(t.siteId),
    uniqueIndex('site_web_widgets_public_key_uq').on(t.publicKey),
    index('idx_site_web_widgets_org_site').on(t.orgId, t.siteId),
    check('site_web_widgets_secret_version_ck', sql`${t.signingSecretCredentialVersion} >= 1`),
    check(
      'site_web_widgets_max_attachment_bytes_ck',
      sql`${t.maxAttachmentBytes} BETWEEN 1048576 AND 20971520`,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'site_web_widgets_org_site_fk',
    }).onDelete('cascade'),
  ],
);
