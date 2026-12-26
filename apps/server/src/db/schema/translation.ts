import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { organization } from './auth';
import { sites } from './sites';

export const translationJobs = pgTable(
  'translation_jobs',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    runUid: text('run_uid').notNull(),
    requestKey: text('request_key').notNull(),
    requestHash: text('request_hash').notNull(),
    sourceHash: text('source_hash').notNull(),
    adapterVersion: text('adapter_version').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    targetLocales: jsonb('target_locales').$type<string[]>().notNull(),
    status: text('status').notNull().default('queued'),
    attempt: integer('attempt').notNull().default(0),
    leaseToken: text('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
    blockedReason: text('blocked_reason'),
    usageTokens: integer('usage_tokens').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'translation_jobs_org_site_fk',
    }).onDelete('cascade'),
    uniqueIndex('translation_jobs_request_uq').on(t.orgId, t.siteId, t.requestKey),
    uniqueIndex('translation_jobs_identity_uq').on(t.orgId, t.siteId, t.requestHash),
    index('translation_jobs_claim_idx').on(t.status, t.createdAt),
    check(
      'translation_jobs_status_ck',
      sql`${t.status} IN ('queued','running','blocked','completed','partial','failed','canceled')`,
    ),
    check('translation_jobs_usage_ck', sql`${t.usageTokens} >= 0 AND ${t.attempt} >= 0`),
  ],
);

export const translationResults = pgTable(
  'translation_results',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id')
      .notNull()
      .references(() => translationJobs.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    status: text('status').notNull().default('queued'),
    attempt: integer('attempt').notNull().default(0),
    leaseToken: text('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
    fields: jsonb('fields').$type<Record<string, string>>(),
    diagnostics: jsonb('diagnostics'),
    errorCode: text('error_code'),
    model: text('model'),
    providerRequestId: text('provider_request_id'),
    usageTokens: integer('usage_tokens').notNull().default(0),
    usageUnknown: boolean('usage_unknown').notNull().default(false),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('translation_results_job_locale_uq').on(t.jobId, t.locale),
    check(
      'translation_results_status_ck',
      sql`${t.status} IN ('queued','running','blocked','succeeded','failed','canceled')`,
    ),
    check('translation_results_usage_ck', sql`${t.usageTokens} >= 0 AND ${t.attempt} >= 0`),
  ],
);

export const translationExecutorNonces = pgTable('translation_executor_nonces', {
  nonce: text('nonce').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export const translationExecutorPresence = pgTable(
  'translation_executor_presence',
  {
    id: integer('id').primaryKey().default(1),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    state: text('state').notNull(),
    reason: text('reason'),
  },
  (t) => [
    check('translation_executor_presence_singleton_ck', sql`${t.id} = 1`),
    check(
      'translation_executor_presence_state_ck',
      sql`(${t.state} = 'ready' AND ${t.reason} IS NULL) OR (${t.state} = 'blocked' AND ${t.reason} IS NOT NULL AND ${t.reason} IN ('quota_exhausted','quota_unavailable','provider_auth','provider_unavailable','executor_unavailable'))`,
    ),
  ],
);
