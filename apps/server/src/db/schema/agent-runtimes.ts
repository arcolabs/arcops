import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organization, user } from './auth';
import { inboxMessages, inboxThreads } from './inbox';
import { inboxDrafts } from './inbox-drafts';
import { opsIssues } from './ops-issues';
import { sites } from './sites';

export const AGENT_RUNTIME_DRIVERS = ['claude', 'codex', 'opencode', 'auto'] as const;
export type AgentRuntimeDriver = (typeof AGENT_RUNTIME_DRIVERS)[number];

export const AGENT_RUNTIME_OWNERSHIP_SCOPES = ['legacy', 'org', 'site'] as const;
export type AgentRuntimeOwnershipScope = (typeof AGENT_RUNTIME_OWNERSHIP_SCOPES)[number];

export const AGENT_RUNTIME_DISPATCH_POLICIES = [
  'private',
  'specific_members',
  'workspace',
] as const;
export type AgentRuntimeDispatchPolicy = (typeof AGENT_RUNTIME_DISPATCH_POLICIES)[number];

export const AGENT_JOB_KINDS = ['draft_reply', 'fix_issue'] as const;
export type AgentJobKind = (typeof AGENT_JOB_KINDS)[number];

export const agentRuntimes = pgTable(
  'agent_runtimes',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    siteIdsJson: jsonb('site_ids_json')
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    ownershipScope: text('ownership_scope')
      .$type<AgentRuntimeOwnershipScope>()
      .notNull()
      .default('legacy'),
    ownerUserId: text('owner_user_id').references(() => user.id, { onDelete: 'set null' }),
    dispatchPolicy: text('dispatch_policy')
      .$type<AgentRuntimeDispatchPolicy>()
      .notNull()
      .default('private'),
    allowedDispatcherUserIdsJson: jsonb('allowed_dispatcher_user_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    runtimeUid: text('runtime_uid').notNull(),
    machineName: text('machine_name').notNull(),
    capabilitiesJson: jsonb('capabilities_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    boundDomainsJson: jsonb('bound_domains_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    driver: text('driver').$type<AgentRuntimeDriver | null>(),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    status: text('status').notNull().default('online'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('agent_runtimes_runtime_uid_uq').on(t.runtimeUid),
    index('idx_agent_runtimes_org_status').on(t.orgId, t.status, t.lastHeartbeatAt),
    index('idx_agent_runtimes_org_owner').on(t.orgId, t.ownerUserId),
    check('agent_runtimes_status_ck', sql`${t.status} IN ('online','offline')`),
    check(
      'agent_runtimes_driver_ck',
      sql`${t.driver} IS NULL OR ${t.driver} IN ('claude','codex','opencode','auto')`,
    ),
    check('agent_runtimes_ownership_scope_ck', sql`${t.ownershipScope} IN ('legacy','org','site')`),
    check(
      'agent_runtimes_dispatch_policy_ck',
      sql`${t.dispatchPolicy} IN ('private','specific_members','workspace')`,
    ),
  ],
);

export const agentJobs = pgTable(
  'agent_jobs',
  {
    id: serial('id').primaryKey(),
    jobUid: text('job_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<AgentJobKind>().notNull().default('draft_reply'),
    threadId: integer('thread_id').references(() => inboxThreads.id, { onDelete: 'cascade' }),
    issueId: integer('issue_id').references(() => opsIssues.id, { onDelete: 'cascade' }),
    dispatchedByUserId: text('dispatched_by_user_id'),
    targetRuntimeId: integer('target_runtime_id').references(() => agentRuntimes.id, {
      onDelete: 'set null',
    }),
    status: text('status').notNull().default('queued'),
    claimedByRuntimeId: integer('claimed_by_runtime_id').references(() => agentRuntimes.id, {
      onDelete: 'set null',
    }),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    leaseMaxExpiresAt: timestamp('lease_max_expires_at', { withTimezone: true, mode: 'date' }),
    resultDraftId: integer('result_draft_id').references(() => inboxDrafts.id, {
      onDelete: 'set null',
    }),
    resultPrUrl: text('result_pr_url'),
    resultSummary: text('result_summary'),
    triggerMessageId: integer('trigger_message_id').references(() => inboxMessages.id, {
      onDelete: 'set null',
    }),
    coveredMessageId: integer('covered_message_id').references(() => inboxMessages.id, {
      onDelete: 'set null',
    }),
    manualOverride: boolean('manual_override').notNull().default(false),
    logTail: text('log_tail'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('agent_jobs_job_uid_uq').on(t.jobUid),
    index('idx_agent_jobs_org_status_created').on(t.orgId, t.status, t.createdAt),
    index('idx_agent_jobs_thread_created').on(t.siteId, t.threadId, t.createdAt),
    index('idx_agent_jobs_issue_created')
      .on(t.siteId, t.issueId, t.createdAt.desc())
      .where(sql`${t.issueId} IS NOT NULL`),
    index('idx_agent_jobs_runtime_status').on(t.claimedByRuntimeId, t.status),
    check('agent_jobs_kind_ck', sql`${t.kind} IN ('draft_reply', 'fix_issue')`),
    check(
      'agent_jobs_target_ck',
      sql`(${t.kind} = 'draft_reply' AND ${t.threadId} IS NOT NULL) OR (${t.kind} = 'fix_issue' AND ${t.issueId} IS NOT NULL AND ${t.dispatchedByUserId} IS NOT NULL)`,
    ),
    check(
      'agent_jobs_status_ck',
      sql`${t.status} IN ('queued','claimed','running','completed','failed','canceled')`,
    ),
  ],
);
