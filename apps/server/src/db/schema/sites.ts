import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  unique,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';
import { organization } from './auth';

export const sites = pgTable(
  'sites',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    // Tenant owner (P1 design §1.4). M3 backfilled 'arco-labs' and M4 committed
    // the NOT NULL invariant. RESTRICT blocks deleting an org that still owns sites.
    // Legacy user_id owner gate is superseded by org membership and retires in M9.
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    domain: text('domain').notNull(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    stripeSecretKey: text('stripe_secret_key'),
    stripeSecretKeyCiphertextKeyId: text('stripe_secret_key_ciphertext_key_id'),
    stripeSecretKeyCredentialVersion: integer('stripe_secret_key_credential_version')
      .default(1)
      .notNull(),
    stripeWebhookSecret: text('stripe_webhook_secret'),
    stripeWebhookSecretCiphertextKeyId: text('stripe_webhook_secret_ciphertext_key_id'),
    stripeWebhookSecretCredentialVersion: integer('stripe_webhook_secret_credential_version')
      .default(1)
      .notNull(),
    larkWebhookUrl: text('lark_webhook_url'),
    larkWebhookUrlCiphertextKeyId: text('lark_webhook_url_ciphertext_key_id'),
    larkWebhookUrlCredentialVersion: integer('lark_webhook_url_credential_version')
      .default(1)
      .notNull(),
    allowedOrigins: text('allowed_origins'),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    stripeBackfillStatus: text('stripe_backfill_status'),
    stripeBackfillProgress: integer('stripe_backfill_progress').default(0),
    stripeBackfillCursor: jsonb('stripe_backfill_cursor'),
    stripeLastReconciledAt: timestamp('stripe_last_reconciled_at', {
      withTimezone: true,
      mode: 'date',
    }),
    // Per-site Cloudflare Email sending credentials (token encrypted at rest with
    // the same AES-GCM key as Stripe secrets). A site can send from its own
    // owner-bound CF account. NULL is unconfigured; there is deliberately no
    // global CF_EMAIL_* runtime fallback because it has no tenant owner.
    cfEmailAccountId: text('cf_email_account_id'),
    cfEmailTokenEncrypted: text('cf_email_token_encrypted'),
    cfEmailTokenCiphertextKeyId: text('cf_email_token_ciphertext_key_id'),
    cfEmailTokenCredentialVersion: integer('cf_email_token_credential_version')
      .default(1)
      .notNull(),
    // Configurable Stripe metadata.app aliases matching this site on shared Stripe accounts.
    stripeAppAliasesJson: jsonb('stripe_app_aliases_json').$type<string[] | null>(),
  },
  (t) => [
    // Composite tenant target for child tables that persist both org_id and
    // site_id. The primary key still owns normal site references.
    unique('sites_org_id_id_uq').on(t.orgId, t.id),
    // A Product belongs to a Workspace. Different Workspaces may inspect the
    // same public website; provider bindings and write adapters own exclusive
    // side-effect authority instead of a global Product-row constraint.
    unique('sites_org_domain_uq').on(t.orgId, t.domain),
    check('sites_stripe_secret_key_version_ck', sql`${t.stripeSecretKeyCredentialVersion} >= 1`),
    check(
      'sites_stripe_webhook_secret_version_ck',
      sql`${t.stripeWebhookSecretCredentialVersion} >= 1`,
    ),
    check('sites_lark_webhook_url_version_ck', sql`${t.larkWebhookUrlCredentialVersion} >= 1`),
    check('sites_cf_email_token_version_ck', sql`${t.cfEmailTokenCredentialVersion} >= 1`),
  ],
);
