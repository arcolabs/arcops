import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { organization, user } from './auth';
import { sites } from './sites';
import { codingHandoffs, growthWorkCards } from './organic-growth';

export type GithubPermissionSnapshot = Record<string, 'read' | 'write'>;

// The GitHub App installation is a Workspace authorization. It deliberately
// stores no access token: installation tokens are minted just in time and
// expire at the provider boundary.
export const githubWorkspaceConnections = pgTable(
  'github_workspace_connections',
  {
    id: serial('id').primaryKey(),
    connectionUid: text('connection_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    installationId: text('installation_id').notNull(),
    accountLogin: text('account_login').notNull(),
    accountId: text('account_id').notNull(),
    accountType: text('account_type').notNull(),
    repositorySelection: text('repository_selection').notNull(),
    permissions: jsonb('permissions').notNull().$type<GithubPermissionSnapshot>(),
    events: jsonb('events').notNull().$type<string[]>(),
    status: text('status').default('active').notNull(),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    suspendedAt: timestamp('suspended_at', { withTimezone: true, mode: 'date' }),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true, mode: 'date' }),
    connectedAt: timestamp('connected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('github_workspace_connections_uid_uq').on(t.connectionUid),
    // One provider installation may never be claimed by two Arcops tenants.
    uniqueIndex('github_workspace_connections_installation_uq').on(t.installationId),
    uniqueIndex('github_workspace_connections_org_id_uq').on(t.orgId, t.id),
    index('github_workspace_connections_org_status_idx').on(t.orgId, t.status),
    check(
      'github_workspace_connections_installation_len_ck',
      sql`length(${t.installationId}) BETWEEN 1 AND 32`,
    ),
    check(
      'github_workspace_connections_account_login_len_ck',
      sql`length(${t.accountLogin}) BETWEEN 1 AND 100`,
    ),
    check(
      'github_workspace_connections_account_id_len_ck',
      sql`length(${t.accountId}) BETWEEN 1 AND 32`,
    ),
    check(
      'github_workspace_connections_account_type_ck',
      sql`${t.accountType} IN ('Organization', 'User')`,
    ),
    check(
      'github_workspace_connections_repository_selection_ck',
      sql`${t.repositorySelection} IN ('all', 'selected')`,
    ),
    check(
      'github_workspace_connections_permissions_object_ck',
      sql`jsonb_typeof(${t.permissions}) = 'object'`,
    ),
    check('github_workspace_connections_events_array_ck', sql`jsonb_typeof(${t.events}) = 'array'`),
    check(
      'github_workspace_connections_status_ck',
      sql`${t.status} IN ('active', 'suspended', 'reconnect_required', 'error', 'disconnected')`,
    ),
    check(
      'github_workspace_connections_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
  ],
);

// One-time GitHub install transaction. State is hashed at rest and bound to
// the initiating human, Workspace, and optional Site.
export const githubInstallSessions = pgTable(
  'github_install_sessions',
  {
    stateHash: text('state_hash').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    siteId: integer('site_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'github_install_sessions_org_site_fk',
    }).onDelete('cascade'),
    index('github_install_sessions_expiry_idx').on(t.expiresAt),
    index('github_install_sessions_org_user_idx').on(t.orgId, t.userId),
  ],
);

// The Site binding selects one repository from a Workspace installation.
// Source paths and verification commands remain in site_git_sources because
// they are an execution boundary, not provider authorization state.
export const githubSiteBindings = pgTable(
  'github_site_bindings',
  {
    siteId: integer('site_id').primaryKey(),
    orgId: text('org_id').notNull(),
    connectionId: integer('connection_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    repositoryFullName: text('repository_full_name').notNull(),
    repositoryHtmlUrl: text('repository_html_url').notNull(),
    defaultBranch: text('default_branch').notNull(),
    status: text('status').default('active').notNull(),
    bindingVersion: integer('binding_version').default(1).notNull(),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    linkedAt: timestamp('linked_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'github_site_bindings_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.connectionId],
      foreignColumns: [githubWorkspaceConnections.orgId, githubWorkspaceConnections.id],
      name: 'github_site_bindings_org_connection_fk',
    }).onDelete('cascade'),
    index('github_site_bindings_org_connection_idx').on(t.orgId, t.connectionId),
    check(
      'github_site_bindings_repository_id_len_ck',
      sql`length(${t.repositoryId}) BETWEEN 1 AND 32`,
    ),
    check(
      'github_site_bindings_repository_name_len_ck',
      sql`length(${t.repositoryFullName}) BETWEEN 3 AND 201`,
    ),
    check(
      'github_site_bindings_repository_url_len_ck',
      sql`length(${t.repositoryHtmlUrl}) BETWEEN 1 AND 500`,
    ),
    check(
      'github_site_bindings_default_branch_len_ck',
      sql`length(${t.defaultBranch}) BETWEEN 1 AND 200`,
    ),
    check('github_site_bindings_status_ck', sql`${t.status} IN ('active', 'error', 'disabled')`),
    check('github_site_bindings_version_ck', sql`${t.bindingVersion} >= 1`),
  ],
);

// Delivery receipts are payload-free. The unique provider delivery ID makes
// installation lifecycle updates idempotent without retaining repository data.
export const githubWebhookDeliveries = pgTable(
  'github_webhook_deliveries',
  {
    deliveryId: text('delivery_id').primaryKey(),
    eventName: text('event_name').notNull(),
    action: text('action'),
    installationId: text('installation_id'),
    status: text('status').notNull(),
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('github_webhook_deliveries_installation_idx').on(t.installationId, t.createdAt),
    check('github_webhook_deliveries_id_len_ck', sql`length(${t.deliveryId}) BETWEEN 1 AND 100`),
    check('github_webhook_deliveries_event_len_ck', sql`length(${t.eventName}) BETWEEN 1 AND 100`),
    check('github_webhook_deliveries_status_ck', sql`${t.status} IN ('processed', 'ignored')`),
  ],
);

// Durable publish receipt. It freezes the exact verified Employee handoff and
// provider destination so retries can reconcile one branch/PR without trusting
// browser-supplied repository, ref, patch, or commit fields.
export const githubPullRequestReceipts = pgTable(
  'github_pull_request_receipts',
  {
    id: serial('id').primaryKey(),
    requestUid: text('request_uid').notNull(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id').notNull(),
    workCardId: integer('work_card_id').notNull(),
    handoffId: integer('handoff_id').notNull(),
    bindingVersion: integer('binding_version').notNull(),
    repositoryId: text('repository_id').notNull(),
    repositoryFullName: text('repository_full_name').notNull(),
    baseBranch: text('base_branch').notNull(),
    headBranch: text('head_branch').notNull(),
    patchSha256: text('patch_sha256').notNull(),
    status: text('status').default('creating').notNull(),
    attempt: integer('attempt').default(1).notNull(),
    commitSha: text('commit_sha'),
    pullRequestNumber: integer('pull_request_number'),
    pullRequestUrl: text('pull_request_url'),
    lastError: text('last_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('github_pull_request_receipts_uid_uq').on(t.requestUid),
    uniqueIndex('github_pull_request_receipts_handoff_uq').on(t.handoffId),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'github_pull_request_receipts_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.siteId, t.workCardId],
      foreignColumns: [growthWorkCards.siteId, growthWorkCards.id],
      name: 'github_pull_request_receipts_site_card_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.siteId, t.handoffId],
      foreignColumns: [codingHandoffs.siteId, codingHandoffs.id],
      name: 'github_pull_request_receipts_site_handoff_fk',
    }).onDelete('cascade'),
    index('github_pull_request_receipts_site_status_idx').on(t.siteId, t.status, t.updatedAt),
    check(
      'github_pull_request_receipts_request_uid_len_ck',
      sql`length(${t.requestUid}) BETWEEN 3 AND 120`,
    ),
    check('github_pull_request_receipts_binding_version_ck', sql`${t.bindingVersion} >= 1`),
    check(
      'github_pull_request_receipts_repository_id_len_ck',
      sql`length(${t.repositoryId}) BETWEEN 1 AND 32`,
    ),
    check(
      'github_pull_request_receipts_repository_name_len_ck',
      sql`length(${t.repositoryFullName}) BETWEEN 3 AND 201`,
    ),
    check(
      'github_pull_request_receipts_base_branch_len_ck',
      sql`length(${t.baseBranch}) BETWEEN 1 AND 200`,
    ),
    check(
      'github_pull_request_receipts_head_branch_len_ck',
      sql`length(${t.headBranch}) BETWEEN 3 AND 200`,
    ),
    check('github_pull_request_receipts_patch_sha_ck', sql`${t.patchSha256} ~ '^[a-f0-9]{64}$'`),
    check(
      'github_pull_request_receipts_status_ck',
      sql`${t.status} IN ('creating', 'open', 'closed', 'merged', 'failed')`,
    ),
    check('github_pull_request_receipts_attempt_ck', sql`${t.attempt} > 0`),
    check(
      'github_pull_request_receipts_commit_sha_ck',
      sql`${t.commitSha} IS NULL OR ${t.commitSha} ~ '^[a-f0-9]{40}$'`,
    ),
    check(
      'github_pull_request_receipts_pr_number_ck',
      sql`${t.pullRequestNumber} IS NULL OR ${t.pullRequestNumber} > 0`,
    ),
    check(
      'github_pull_request_receipts_terminal_fields_ck',
      sql`
    ${t.status} IN ('creating', 'failed') OR (
      ${t.commitSha} IS NOT NULL
      AND ${t.pullRequestNumber} IS NOT NULL
      AND ${t.pullRequestUrl} IS NOT NULL
    )
  `,
    ),
  ],
);

// Merge and production readback are a separate authority step from creating a
// reviewable PR. The frozen commit-header contract prevents a provider merge
// from being mislabeled as a production release.
export const githubReleaseReceipts = pgTable(
  'github_release_receipts',
  {
    id: serial('id').primaryKey(),
    releaseUid: text('release_uid').notNull(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id').notNull(),
    workCardId: integer('work_card_id').notNull(),
    pullRequestReceiptId: integer('pull_request_receipt_id').notNull(),
    bindingVersion: integer('binding_version').notNull(),
    repositoryId: text('repository_id').notNull(),
    repositoryFullName: text('repository_full_name').notNull(),
    baseBranch: text('base_branch').notNull(),
    preMergeBaseSha: text('pre_merge_base_sha'),
    changeCommitSha: text('change_commit_sha').notNull(),
    mergeCommitSha: text('merge_commit_sha'),
    productionCommitSha: text('production_commit_sha'),
    rollbackCommitSha: text('rollback_commit_sha'),
    productionUrl: text('production_url').notNull(),
    // Null when the Site has no commit-header readback: then the release is
    // verified by content readback alone (see readbackMode).
    commitHeader: text('commit_header'),
    // How production is proven (2026-10, #302 finding 1). NULL = legacy rows,
    // read as 'commit_header'. 'commit_header_and_content' = the frozen header
    // must match AND every content assertion appears on the target page.
    // 'content' = content assertions only, for Sites that expose no header.
    readbackMode: text('readback_mode'),
    // The target page URL whose live HTML is read back (the Work's page_url).
    readbackPageUrl: text('readback_page_url'),
    // Frozen at Publish from the verified patch: visible strings the change
    // adds. Release verified = all present; rollback verified = all absent.
    contentAssertions: jsonb('content_assertions').$type<string[]>(),
    // sha256 of the target page HTML captured at Publish, before the merge.
    // Used when the change adds no extractable visible string.
    preMergePageSha256: text('pre_merge_page_sha256'),
    status: text('status').default('preparing').notNull(),
    mergeAttempt: integer('merge_attempt').default(1).notNull(),
    verificationAttempt: integer('verification_attempt').default(0).notNull(),
    lastHttpStatus: integer('last_http_status'),
    lastError: text('last_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    mergedAt: timestamp('merged_at', { withTimezone: true, mode: 'date' }),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    rolledBackAt: timestamp('rolled_back_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('github_release_receipts_uid_uq').on(t.releaseUid),
    uniqueIndex('github_release_receipts_pr_uq').on(t.pullRequestReceiptId),
    uniqueIndex('github_release_receipts_site_id_uq').on(t.siteId, t.id),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'github_release_receipts_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.siteId, t.workCardId],
      foreignColumns: [growthWorkCards.siteId, growthWorkCards.id],
      name: 'github_release_receipts_site_card_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.pullRequestReceiptId],
      foreignColumns: [githubPullRequestReceipts.id],
      name: 'github_release_receipts_pr_fk',
    }).onDelete('cascade'),
    index('github_release_receipts_site_status_idx').on(t.siteId, t.status, t.updatedAt),
    check('github_release_receipts_uid_len_ck', sql`length(${t.releaseUid}) BETWEEN 3 AND 120`),
    check('github_release_receipts_binding_version_ck', sql`${t.bindingVersion} >= 1`),
    check(
      'github_release_receipts_repository_id_len_ck',
      sql`length(${t.repositoryId}) BETWEEN 1 AND 32`,
    ),
    check(
      'github_release_receipts_repository_name_len_ck',
      sql`length(${t.repositoryFullName}) BETWEEN 3 AND 201`,
    ),
    check(
      'github_release_receipts_base_branch_len_ck',
      sql`length(${t.baseBranch}) BETWEEN 1 AND 200`,
    ),
    check('github_release_receipts_change_sha_ck', sql`${t.changeCommitSha} ~ '^[a-f0-9]{40}$'`),
    check(
      'github_release_receipts_pre_merge_sha_ck',
      sql`${t.preMergeBaseSha} IS NULL OR ${t.preMergeBaseSha} ~ '^[a-f0-9]{40}$'`,
    ),
    check(
      'github_release_receipts_merge_sha_ck',
      sql`${t.mergeCommitSha} IS NULL OR ${t.mergeCommitSha} ~ '^[a-f0-9]{40}$'`,
    ),
    check(
      'github_release_receipts_production_sha_ck',
      sql`${t.productionCommitSha} IS NULL OR ${t.productionCommitSha} ~ '^[a-f0-9]{40}$'`,
    ),
    check(
      'github_release_receipts_rollback_sha_ck',
      sql`${t.rollbackCommitSha} IS NULL OR ${t.rollbackCommitSha} ~ '^[a-f0-9]{40}$'`,
    ),
    check('github_release_receipts_url_len_ck', sql`length(${t.productionUrl}) BETWEEN 9 AND 2000`),
    check(
      'github_release_receipts_header_ck',
      sql`${t.commitHeader} ~ '^[a-z0-9][a-z0-9-]{0,99}$'`,
    ),
    check(
      'github_release_receipts_status_ck',
      sql`${t.status} IN ('preparing', 'merged', 'verified', 'rolling_back', 'rolled_back', 'failed', 'rollback_failed')`,
    ),
    check(
      'github_release_receipts_attempts_ck',
      sql`${t.mergeAttempt} > 0 AND ${t.verificationAttempt} >= 0`,
    ),
    check(
      'github_release_receipts_http_status_ck',
      sql`${t.lastHttpStatus} IS NULL OR (${t.lastHttpStatus} >= 100 AND ${t.lastHttpStatus} <= 599)`,
    ),
    check(
      'github_release_receipts_state_fields_ck',
      sql`
    (${t.status} = 'preparing' OR (${t.preMergeBaseSha} IS NOT NULL AND ${t.mergeCommitSha} IS NOT NULL))
    AND (${t.status} <> 'verified' OR (${t.productionCommitSha} = ${t.mergeCommitSha} AND ${t.verifiedAt} IS NOT NULL))
    AND (${t.status} <> 'rolled_back' OR (${t.rollbackCommitSha} IS NOT NULL AND ${t.productionCommitSha} = ${t.rollbackCommitSha} AND ${t.rolledBackAt} IS NOT NULL))
  `,
    ),
  ],
);
