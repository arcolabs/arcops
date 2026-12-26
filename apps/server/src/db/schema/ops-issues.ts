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
import { sql } from 'drizzle-orm';
import { organization } from './auth';
import { sites } from './sites';

export const OPS_ISSUE_KINDS = [
  'revenue_anomaly',
  'gsc_drop',
  'url_probe',
  'fact_sheet_stale',
  'integration_health',
  'support_pattern',
  'authority_broken_backlink',
  'authority_placement_regression',
  'yandex_site_problem',
  'manual',
] as const;
export type OpsIssueKind = (typeof OPS_ISSUE_KINDS)[number];

export const OPS_ISSUE_SEVERITIES = ['critical', 'warning', 'info'] as const;
export type OpsIssueSeverity = (typeof OPS_ISSUE_SEVERITIES)[number];

export const OPS_ISSUE_STATUSES = [
  'open',
  'in_progress',
  'verifying',
  'resolved',
  'dismissed',
] as const;
export type OpsIssueStatus = (typeof OPS_ISSUE_STATUSES)[number];

export const OPS_ISSUE_VERIFICATION_MODES = [
  'instant_probe',
  'metric_window_7d',
  'manual',
] as const;
export type OpsIssueVerificationMode = (typeof OPS_ISSUE_VERIFICATION_MODES)[number];

export const OPS_ISSUE_CLAIMED_BY_TYPES = ['human', 'agent_cli', 'agent_runtime'] as const;
export type OpsIssueClaimedByType = (typeof OPS_ISSUE_CLAIMED_BY_TYPES)[number];

export const opsIssues = pgTable(
  'ops_issues',
  {
    id: serial('id').primaryKey(),
    issueUid: text('issue_uid').notNull().unique(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<OpsIssueKind>().notNull(),
    severity: text('severity').$type<OpsIssueSeverity>().notNull(),
    status: text('status').$type<OpsIssueStatus>().notNull().default('open'),
    fingerprint: text('fingerprint').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    evidenceJson: jsonb('evidence_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    verificationMode: text('verification_mode')
      .$type<OpsIssueVerificationMode>()
      .notNull()
      .default('manual'),
    verificationResultJson: jsonb('verification_result_json').$type<Record<
      string,
      unknown
    > | null>(),
    claimedByType: text('claimed_by_type').$type<OpsIssueClaimedByType | null>(),
    claimedByLabel: text('claimed_by_label'),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    prUrl: text('pr_url'),
    resolutionNote: text('resolution_note'),
    verifyingSince: timestamp('verifying_since', { withTimezone: true, mode: 'date' }),
    verifyAfter: timestamp('verify_after', { withTimezone: true, mode: 'date' }),
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true, mode: 'date' }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'ops_issues_org_site_fk',
    }).onDelete('cascade'),
    uniqueIndex('uq_ops_issues_active_site_fp')
      .on(t.siteId, t.fingerprint)
      .where(sql`${t.status} IN ('open', 'in_progress', 'verifying')`),
    index('idx_ops_issues_org_status_seen').on(t.orgId, t.status, t.lastSeenAt.desc()),
    check(
      'ops_issues_kind_ck',
      sql`${t.kind} IN ('revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'authority_broken_backlink', 'authority_placement_regression', 'yandex_site_problem', 'manual')`,
    ),
    check('ops_issues_severity_ck', sql`${t.severity} IN ('critical', 'warning', 'info')`),
    check(
      'ops_issues_status_ck',
      sql`${t.status} IN ('open', 'in_progress', 'verifying', 'resolved', 'dismissed')`,
    ),
    check(
      'ops_issues_verification_mode_ck',
      sql`${t.verificationMode} IN ('instant_probe', 'metric_window_7d', 'manual')`,
    ),
    check(
      'ops_issues_claimed_by_type_ck',
      sql`${t.claimedByType} IS NULL OR ${t.claimedByType} IN ('human', 'agent_cli', 'agent_runtime')`,
    ),
  ],
);
