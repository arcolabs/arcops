import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

import { organization } from './auth';

// Workspace-scoped feature entitlement. This is the ONLY production source of
// "which workspaces may see and use a gated feature" (e.g. the email-inbox
// employee rollout). It is deliberately separate from
// `platform_product_access_grants`: that table is a BILLING exception (a
// site gets paid-v1 access without a Stripe subscription); this table is an
// ENTITLEMENT (a workspace gets a feature regardless of billing state).
// A feature rollout must never be expressed through billing truth, and a
// billing exception must never silently unlock an unreleased feature.
//
// Operator discipline mirrors manage-platform-access.ts: grants are inserted
// only by the operator script with a database-fingerprint confirmation, carry
// a reason and an actor, and are time-bounded (`expires_at` is NOT NULL while
// the platform is in allowlist-only rollout; revisit when a feature goes GA
// with a default-on policy -- GA does NOT mean deleting this table).
export const workspaceFeatureGrants = pgTable(
  'workspace_feature_grants',
  {
    grantUid: text('grant_uid').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    // Stable feature key owned by src/lib/features/contracts.ts. Known values
    // today: 'inbox_employee'. Unknown keys are inert (no resolver reads them),
    // so this column is intentionally NOT a CHECK enum -- adding a gated feature
    // must not require a migration.
    featureKey: text('feature_key').notNull(),
    reason: text('reason').notNull(),
    // Grant lifecycle. A grant is active iff revoked_at IS NULL AND
    // starts_at <= now() < expires_at. starts_at lets an operator stage a
    // future enablement; the common case is starts_at = now().
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    revokedBy: text('revoked_by'),
    revokeReason: text('revoke_reason'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('workspace_feature_grant_uid_uq').on(t.grantUid),
    // At most one OPEN grant per (org, feature). Revoked/expired history rows
    // stay for audit; partial unique keeps them coexisting.
    uniqueIndex('workspace_feature_grants_open_uq')
      .on(t.orgId, t.featureKey)
      .where(sql`${t.revokedAt} IS NULL`),
    index('idx_workspace_feature_grants_lookup').on(t.orgId, t.featureKey, t.revokedAt),
    check('workspace_feature_grants_reason_ck', sql`char_length(${t.reason}) BETWEEN 1 AND 500`),
    check(
      'workspace_feature_grants_feature_key_ck',
      sql`char_length(${t.featureKey}) BETWEEN 1 AND 100`,
    ),
    check('workspace_feature_grants_actor_ck', sql`char_length(${t.createdBy}) BETWEEN 1 AND 200`),
    check('workspace_feature_grants_period_ck', sql`${t.expiresAt} > ${t.startsAt}`),
    check(
      'workspace_feature_grants_revoke_ck',
      sql`(
      ${t.revokedAt} IS NULL
      AND ${t.revokedBy} IS NULL
      AND ${t.revokeReason} IS NULL
    ) OR (
      ${t.revokedAt} IS NOT NULL
      AND ${t.revokedAt} >= ${t.createdAt}
      AND ${t.revokedBy} IS NOT NULL
      AND ${t.revokeReason} IS NOT NULL
      AND char_length(${t.revokedBy}) BETWEEN 1 AND 200
      AND char_length(${t.revokeReason}) BETWEEN 1 AND 500
    )`,
    ),
  ],
);
