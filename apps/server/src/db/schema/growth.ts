import { sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  unique,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sites } from './sites';

export type GrowthTraits = Record<string, unknown>;

export const productUsers = pgTable(
  'product_users',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    email: text('email'),
    emailHash: text('email_hash'),
    traits: jsonb('traits').$type<GrowthTraits>(),
    firstVisitorId: text('first_visitor_id'),
    firstSessionId: text('first_session_id'),
    // When the product's own server says this account was created. Only the
    // trusted API writes it; its presence makes the site server-authoritative
    // for signup announcements and user numbering (issue #515).
    signedUpAt: timestamp('signed_up_at', { withTimezone: true, mode: 'date' }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('product_users_site_external_uq').on(t.siteId, t.externalId),
    index('product_users_site_signed_up').on(t.siteId, t.signedUpAt, t.id),
    unique('product_users_site_id_uq').on(t.siteId, t.id),
    index('product_users_site_email_hash').on(t.siteId, t.emailHash),
    index('product_users_site_last_seen').on(t.siteId, t.lastSeenAt),
  ],
);

export const productAccounts = pgTable(
  'product_accounts',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    name: text('name'),
    plan: text('plan'),
    traits: jsonb('traits').$type<GrowthTraits>(),
    firstVisitorId: text('first_visitor_id'),
    firstSessionId: text('first_session_id'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('product_accounts_site_external_uq').on(t.siteId, t.externalId),
    unique('product_accounts_site_id_uq').on(t.siteId, t.id),
    index('product_accounts_site_plan').on(t.siteId, t.plan),
    index('product_accounts_site_last_seen').on(t.siteId, t.lastSeenAt),
  ],
);

export const productAccountMembers = pgTable(
  'product_account_members',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    accountId: integer('account_id').notNull(),
    userId: integer('user_id').notNull(),
    role: text('role'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('product_account_members_site_account_user_uq').on(t.siteId, t.accountId, t.userId),
    index('product_account_members_site_user').on(t.siteId, t.userId),
    foreignKey({
      columns: [t.siteId, t.accountId],
      foreignColumns: [productAccounts.siteId, productAccounts.id],
      name: 'product_account_members_site_account_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.siteId, t.userId],
      foreignColumns: [productUsers.siteId, productUsers.id],
      name: 'product_account_members_site_user_fk',
    }).onDelete('cascade'),
  ],
);

export const productUserVisitors = pgTable(
  'product_user_visitors',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    productUserId: integer('product_user_id').notNull(),
    visitorId: text('visitor_id').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('product_user_visitors_site_user_visitor_uq').on(
      t.siteId,
      t.productUserId,
      t.visitorId,
    ),
    index('product_user_visitors_site_visitor').on(t.siteId, t.visitorId, t.lastSeenAt),
    foreignKey({
      columns: [t.siteId, t.productUserId],
      foreignColumns: [productUsers.siteId, productUsers.id],
      name: 'product_user_visitors_site_user_fk',
    }).onDelete('cascade'),
  ],
);

export type LifecycleConfigJson = {
  schemaVersion: 1;
  scope: 'user' | 'account';
  signup?: { event: string; minCount?: number; withinDays?: number };
  activation: { event: string; minCount?: number; withinDays?: number };
  retention: { event: string; minCount: number; windowDays: number };
  atRisk: { event?: string; inactivityDays: number };
  expansion?: { event: string; minCount: number; windowDays: number };
  conversionWindowDays: number;
  acquisitionSignal: {
    minimumVisitors: number;
    maximumActivationRate: number;
    windowDays: number;
  };
};

export const lifecycleDefinitions = pgTable(
  'lifecycle_definitions',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    status: text('status').notNull().default('active'),
    idempotencyKey: text('idempotency_key'),
    idempotencyFingerprint: text('idempotency_fingerprint'),
    configJson: jsonb('config_json').notNull().$type<LifecycleConfigJson>(),
    activatedAt: timestamp('activated_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('lifecycle_definitions_site_version_uq').on(t.siteId, t.version),
    unique('lifecycle_definitions_site_id_uq').on(t.siteId, t.id),
    uniqueIndex('lifecycle_definitions_one_active_uq')
      .on(t.siteId)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('lifecycle_definitions_site_idempotency_uq')
      .on(t.siteId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    check(
      'lifecycle_definitions_idempotency_pair_ck',
      sql`(${t.idempotencyKey} IS NULL) = (${t.idempotencyFingerprint} IS NULL)`,
    ),
    check('lifecycle_definitions_status_ck', sql`${t.status} IN ('active', 'retired')`),
    check('lifecycle_definitions_version_ck', sql`${t.version} > 0`),
  ],
);

export type ExperimentGuardrail = {
  metric: string;
  operator: 'gte' | 'lte';
  value: number;
};

export const growthExperiments = pgTable(
  'growth_experiments',
  {
    id: serial('id').primaryKey(),
    experimentUid: text('experiment_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    lifecycleDefinitionId: integer('lifecycle_definition_id').notNull(),
    idempotencyKey: text('idempotency_key'),
    idempotencyFingerprint: text('idempotency_fingerprint'),
    name: text('name').notNull(),
    hypothesis: text('hypothesis').notNull(),
    target: text('target').notNull(),
    method: text('method').notNull(),
    primaryMetric: text('primary_metric').notNull(),
    guardrailsJson: jsonb('guardrails_json').notNull().$type<ExperimentGuardrail[]>().default([]),
    baselineFrom: timestamp('baseline_from', { withTimezone: true, mode: 'date' }).notNull(),
    baselineTo: timestamp('baseline_to', { withTimezone: true, mode: 'date' }).notNull(),
    observationFrom: timestamp('observation_from', { withTimezone: true, mode: 'date' }).notNull(),
    observationTo: timestamp('observation_to', { withTimezone: true, mode: 'date' }).notNull(),
    status: text('status').notNull().default('draft'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_experiments_uid_uq').on(t.experimentUid),
    unique('growth_experiments_site_id_uq').on(t.siteId, t.id),
    index('growth_experiments_site_status').on(t.siteId, t.status, t.createdAt),
    uniqueIndex('growth_experiments_site_idempotency_uq')
      .on(t.siteId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    check(
      'growth_experiments_idempotency_pair_ck',
      sql`(${t.idempotencyKey} IS NULL) = (${t.idempotencyFingerprint} IS NULL)`,
    ),
    foreignKey({
      columns: [t.siteId, t.lifecycleDefinitionId],
      foreignColumns: [lifecycleDefinitions.siteId, lifecycleDefinitions.id],
      name: 'growth_experiments_site_lifecycle_fk',
    }).onDelete('cascade'),
    check(
      'growth_experiments_method_ck',
      sql`${t.method} IN ('before_after', 'cohort', 'staged_rollout', 'ab')`,
    ),
    check(
      'growth_experiments_metric_ck',
      sql`${t.primaryMetric} IN (
      'activation_rate',
      'paid_conversion_rate',
      'retention_rate',
      'activated_subjects',
      'paid_subjects',
      'retained_revenue_cents'
    )`,
    ),
    check(
      'growth_experiments_status_ck',
      sql`${t.status} IN ('draft', 'running', 'observing', 'completed', 'canceled')`,
    ),
    check('growth_experiments_baseline_window_ck', sql`${t.baselineFrom} < ${t.baselineTo}`),
    check(
      'growth_experiments_observation_window_ck',
      sql`${t.observationFrom} < ${t.observationTo}`,
    ),
  ],
);

export const growthReleases = pgTable(
  'growth_releases',
  {
    id: serial('id').primaryKey(),
    releaseUid: text('release_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    experimentId: integer('experiment_id'),
    idempotencyKey: text('idempotency_key'),
    idempotencyFingerprint: text('idempotency_fingerprint'),
    label: text('label').notNull(),
    version: text('version'),
    changeUrl: text('change_url'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    deployedAt: timestamp('deployed_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_releases_uid_uq').on(t.releaseUid),
    index('growth_releases_site_deployed').on(t.siteId, t.deployedAt),
    index('growth_releases_experiment').on(t.experimentId),
    uniqueIndex('growth_releases_site_idempotency_uq')
      .on(t.siteId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    check(
      'growth_releases_idempotency_pair_ck',
      sql`(${t.idempotencyKey} IS NULL) = (${t.idempotencyFingerprint} IS NULL)`,
    ),
    foreignKey({
      columns: [t.siteId, t.experimentId],
      foreignColumns: [growthExperiments.siteId, growthExperiments.id],
      name: 'growth_releases_site_experiment_fk',
    }).onDelete('cascade'),
  ],
);

export type GrowthMeasurementSnapshot = Record<string, unknown>;

export const growthReadbacks = pgTable(
  'growth_readbacks',
  {
    id: serial('id').primaryKey(),
    readbackUid: text('readback_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    experimentId: integer('experiment_id').notNull(),
    lifecycleDefinitionId: integer('lifecycle_definition_id').notNull(),
    idempotencyKey: text('idempotency_key'),
    idempotencyFingerprint: text('idempotency_fingerprint'),
    measuredFrom: timestamp('measured_from', { withTimezone: true, mode: 'date' }).notNull(),
    measuredTo: timestamp('measured_to', { withTimezone: true, mode: 'date' }).notNull(),
    snapshotJson: jsonb('snapshot_json').notNull().$type<GrowthMeasurementSnapshot>(),
    decision: text('decision').notNull(),
    notes: text('notes'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_readbacks_uid_uq').on(t.readbackUid),
    index('growth_readbacks_experiment_created').on(t.experimentId, t.createdAt),
    uniqueIndex('growth_readbacks_site_idempotency_uq')
      .on(t.siteId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    check(
      'growth_readbacks_idempotency_pair_ck',
      sql`(${t.idempotencyKey} IS NULL) = (${t.idempotencyFingerprint} IS NULL)`,
    ),
    foreignKey({
      columns: [t.siteId, t.experimentId],
      foreignColumns: [growthExperiments.siteId, growthExperiments.id],
      name: 'growth_readbacks_site_experiment_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.siteId, t.lifecycleDefinitionId],
      foreignColumns: [lifecycleDefinitions.siteId, lifecycleDefinitions.id],
      name: 'growth_readbacks_site_lifecycle_fk',
    }).onDelete('cascade'),
    check(
      'growth_readbacks_decision_ck',
      sql`${t.decision} IN ('keep', 'iterate', 'revert', 'inconclusive')`,
    ),
    check('growth_readbacks_window_ck', sql`${t.measuredFrom} < ${t.measuredTo}`),
  ],
);

export const growthSignals = pgTable(
  'growth_signals',
  {
    id: serial('id').primaryKey(),
    signalUid: text('signal_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectKey: text('subject_key').notNull(),
    severity: text('severity').notNull(),
    evidenceJson: jsonb('evidence_json').notNull().$type<Record<string, unknown>>(),
    status: text('status').notNull().default('open'),
    detectedAt: timestamp('detected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true, mode: 'date' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    resolutionNote: text('resolution_note'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_signals_uid_uq').on(t.signalUid),
    uniqueIndex('growth_signals_active_subject_uq')
      .on(t.siteId, t.type, t.subjectType, t.subjectKey)
      .where(sql`${t.status} IN ('open', 'acknowledged')`),
    index('growth_signals_site_status_seen').on(t.siteId, t.status, t.lastSeenAt),
    check(
      'growth_signals_type_ck',
      sql`${t.type} IN (
      'activated_not_paid',
      'usage_drop',
      'expansion_ready',
      'high_traffic_low_activation'
    )`,
    ),
    check('growth_signals_subject_type_ck', sql`${t.subjectType} IN ('site', 'user', 'account')`),
    check('growth_signals_severity_ck', sql`${t.severity} IN ('info', 'warning', 'critical')`),
    check('growth_signals_status_ck', sql`${t.status} IN ('open', 'acknowledged', 'resolved')`),
  ],
);

export const growthSignalRefreshes = pgTable(
  'growth_signal_refreshes',
  {
    siteId: integer('site_id')
      .primaryKey()
      .references(() => sites.id, { onDelete: 'cascade' }),
    runToken: text('run_token').notNull(),
    status: text('status').notNull(),
    candidateCount: integer('candidate_count').notNull().default(0),
    openedCount: integer('opened_count').notNull().default(0),
    resolvedCount: integer('resolved_count').notNull().default(0),
    lastStartedAt: timestamp('last_started_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastCompletedAt: timestamp('last_completed_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    check(
      'growth_signal_refreshes_status_ck',
      sql`${t.status} IN ('running', 'completed', 'failed')`,
    ),
  ],
);
