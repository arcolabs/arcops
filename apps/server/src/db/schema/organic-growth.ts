import { sql } from 'drizzle-orm';
import type { CodingExecutionReceipt, CodingWorkCard } from '@/lib/employee-protocol-types';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { sites } from './sites';
import { agentConversations } from './agent-chat';

export type OrganicOpportunityEvidence = {
  schemaVersion: 1;
  source: {
    provider: 'google_search_console';
    coverage: 'query_page_sampled';
    freshness: 'fresh' | 'stale';
    lastSyncedAt: string | null;
  };
  window: {
    from: string;
    to: string;
    dataThrough: string | null;
    days: number;
  };
  query: string;
  page: string;
  current: {
    impressions: number;
    clicks: number;
    ctr: number;
    position: number;
  };
  benchmark: {
    positionBand: '1-3' | '4-7' | '8-10' | '11-20';
    ctr: number;
    impressions: number;
    estimatedClickGap: number;
  };
};

export type AgentDiscoveredOpportunityEvidence = {
  schemaVersion: 2;
  source: {
    provider: 'arcops_evidence_catalog';
    coverage: 'agent_queried';
    freshness: 'fresh';
    evidenceRefs: string[];
    discoveredByRunUid: string;
  };
  proposal: {
    actionFamily:
      | 'existing_page'
      | 'new_page'
      | 'technical_seo'
      | 'internal_link'
      | 'authority_asset';
    whyNow: string;
    expectedGain: string;
    measurementGrade: 'measurable' | 'directional' | 'evidence_building';
    eligibility?: {
      reason: string;
      currentExposure: number;
      previousExposure: number;
      rowCount: number;
    };
  };
  query: string;
  page: string;
};

export type CalendarPlanOpportunityEvidence = {
  schemaVersion: 3;
  source: {
    provider: 'seo_calendar_plan';
    coverage: 'frozen_planning_snapshot';
    freshness: 'snapshot';
    evidenceRefs: string[];
    generatedByRunUid: string;
    calendarPlanUid: string;
    calendarItemUid: string;
  };
  proposal: {
    actionFamily: 'existing_page' | 'new_page';
    whyNow: string;
    expectedGain: string;
    measurementGrade: 'directional';
  };
  query: string;
  page: string;
};

export type OrganicEvidence =
  | OrganicOpportunityEvidence
  | AgentDiscoveredOpportunityEvidence
  | CalendarPlanOpportunityEvidence;

export type OrganicMeasurementContract = {
  schemaVersion: 1;
  baselineDays: number;
  observationDays: number;
  dataLagDays: number;
  primaryMetric: 'search_ctr';
  guardrails: Array<{
    metric: 'average_position';
    operator: 'lte';
    value: number;
  }>;
};

export type AgentDiscoveredMeasurementContract = {
  schemaVersion: 2;
  baselineDays: number;
  observationDays: number;
  dataLagDays: number;
  grade: 'measurable' | 'directional' | 'evidence_building';
  primaryMetric:
    | 'search_ctr'
    | 'organic_clicks'
    | 'organic_sessions'
    | 'crawl_indexing'
    | 'qualified_conversion';
  evidenceRefs: string[];
  guardrails: [];
};

export type OrganicMeasurement = OrganicMeasurementContract | AgentDiscoveredMeasurementContract;

export type OrganicChangeConstraints = {
  schemaVersion: 1;
  allowed: string[];
  forbidden: string[];
  // New pages only (docs/design/value-loop.md section 4.4, P3): planned at
  // start from the repository tree and GSC, then frozen here so the coding
  // task and the readback use the same plan.
  discoverability?: DiscoverabilityPlan;
};

export type DiscoverabilityPlan = {
  schemaVersion: 1;
  // The indexed page that will link to the new page, or null when none.
  hubPageUrl: string | null;
  // How the site publishes its sitemap: an explicit file the agent may edit,
  // a generator file the agent may edit if it enumerates pages, or none found.
  sitemapMode: 'static_file' | 'generator' | 'none';
  sitemapSourcePath: string | null;
  // Exact files the coding task may modify besides creating the page.
  companionPaths: string[];
};

export type CodingTaskContract = CodingWorkCard;
export type CodingHandoffReceipt = CodingExecutionReceipt;

export const organicOpportunities = pgTable(
  'organic_opportunities',
  {
    id: serial('id').primaryKey(),
    opportunityUid: text('opportunity_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    query: text('query').notNull(),
    pageUrl: text('page_url').notNull(),
    score: real('score').notNull(),
    confidence: text('confidence').notNull(),
    evidenceJson: jsonb('evidence_json').notNull().$type<OrganicEvidence>(),
    status: text('status').notNull().default('open'),
    detectedAt: timestamp('detected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    selectedAt: timestamp('selected_at', { withTimezone: true, mode: 'date' }),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true, mode: 'date' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    // V1 opportunity loop (S3, 2026-10-12): the patrol maintains the pool.
    // Patrol rows carry the full planning input (the same shape a Calendar
    // item carried) plus the ranking inputs the starter reads. All nullable so
    // legacy search_ctr_gap/agent_discovered rows stay untouched.
    responsibility: text('responsibility'),
    actionFamily: text('action_family'),
    targetPageUrl: text('target_page_url'),
    primaryQuery: text('primary_query'),
    title: text('title'),
    whyNow: text('why_now'),
    expectedOutcome: text('expected_outcome'),
    userPriority: text('user_priority'),
    agentRank: integer('agent_rank'),
    evidenceRefsJson: jsonb('evidence_refs_json').$type<string[]>(),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('organic_opportunities_uid_uq').on(t.opportunityUid),
    unique('organic_opportunities_site_id_uq').on(t.siteId, t.id),
    uniqueIndex('organic_opportunities_active_dedupe_uq')
      .on(t.siteId, t.type, t.dedupeKey)
      .where(sql`${t.status} IN ('open', 'selected')`),
    index('organic_opportunities_site_status_score').on(t.siteId, t.status, t.score),
    index('organic_opportunities_site_status_rank').on(t.siteId, t.status, t.agentRank),
    check(
      'organic_opportunities_responsibility_ck',
      sql`${t.responsibility} IN ('index_health', 'page_improvement', 'coverage_expansion')`,
    ),
    check(
      'organic_opportunities_action_family_ck',
      sql`${t.actionFamily} IN ('new_page', 'existing_page')`,
    ),
    check(
      'organic_opportunities_user_priority_ck',
      sql`${t.userPriority} IN ('vetoed', 'boosted')`,
    ),
    check(
      'organic_opportunities_type_ck',
      sql`${t.type} IN ('search_ctr_gap', 'agent_discovered', 'patrol')`,
    ),
    check(
      'organic_opportunities_status_ck',
      sql`${t.status} IN ('open', 'selected', 'dismissed', 'resolved')`,
    ),
    check('organic_opportunities_confidence_ck', sql`${t.confidence} IN ('low', 'medium', 'high')`),
    check('organic_opportunities_score_ck', sql`${t.score} >= 0`),
  ],
);

export const growthWorkCards = pgTable(
  'growth_work_cards',
  {
    id: serial('id').primaryKey(),
    workCardUid: text('work_card_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id'),
    opportunityId: integer('opportunity_id').notNull(),
    title: text('title').notNull(),
    status: text('status').notNull().default('backlog'),
    changeKind: text('change_kind').notNull(),
    pageUrl: text('page_url').notNull(),
    primaryQuery: text('primary_query').notNull(),
    hypothesis: text('hypothesis').notNull(),
    primaryMetric: text('primary_metric').notNull(),
    baselineJson: jsonb('baseline_json').notNull().$type<OrganicEvidence>(),
    measurementJson: jsonb('measurement_json').notNull().$type<OrganicMeasurement>(),
    constraintsJson: jsonb('constraints_json').notNull().$type<OrganicChangeConstraints>(),
    decision: text('decision'),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
    observationStartedAt: timestamp('observation_started_at', { withTimezone: true, mode: 'date' }),
    observationEndsAt: timestamp('observation_ends_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_work_cards_uid_uq').on(t.workCardUid),
    uniqueIndex('growth_work_cards_thread_id_uq')
      .on(t.threadId)
      .where(sql`${t.threadId} IS NOT NULL`),
    unique('growth_work_cards_site_id_uq').on(t.siteId, t.id),
    uniqueIndex('growth_work_cards_active_opportunity_uq')
      .on(t.siteId, t.opportunityId)
      .where(sql`${t.status} NOT IN ('done', 'canceled')`),
    index('growth_work_cards_site_status_updated').on(t.siteId, t.status, t.updatedAt),
    foreignKey({
      columns: [t.siteId, t.threadId],
      foreignColumns: [agentConversations.siteId, agentConversations.id],
      name: 'growth_work_cards_site_thread_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    foreignKey({
      columns: [t.siteId, t.opportunityId],
      foreignColumns: [organicOpportunities.siteId, organicOpportunities.id],
      name: 'growth_work_cards_site_opportunity_fk',
    }).onDelete('restrict'),
    check(
      'growth_work_cards_status_ck',
      sql`${t.status} IN ('backlog', 'ready', 'in_progress', 'human_review', 'observing', 'done', 'blocked', 'canceled')`,
    ),
    check(
      'growth_work_cards_change_kind_ck',
      sql`${t.changeKind} IN ('snippet_metadata', 'existing_page', 'new_page', 'technical_seo', 'internal_link', 'authority_asset')`,
    ),
    check(
      'growth_work_cards_primary_metric_ck',
      sql`${t.primaryMetric} IN ('search_ctr', 'organic_clicks', 'organic_sessions', 'crawl_indexing', 'qualified_conversion')`,
    ),
    check(
      'growth_work_cards_decision_ck',
      sql`${t.decision} IS NULL OR ${t.decision} IN ('keep', 'iterate', 'revert', 'inconclusive')`,
    ),
    check(
      'growth_work_cards_observation_window_ck',
      sql`${t.observationEndsAt} IS NULL OR (${t.observationStartedAt} IS NOT NULL AND ${t.observationStartedAt} < ${t.observationEndsAt})`,
    ),
  ],
);

export const growthWorkCardEvents = pgTable(
  'growth_work_card_events',
  {
    id: serial('id').primaryKey(),
    eventUid: text('event_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    workCardId: integer('work_card_id').notNull(),
    type: text('type').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    actor: text('actor').notNull(),
    reason: text('reason'),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_work_card_events_uid_uq').on(t.eventUid),
    index('growth_work_card_events_card_created').on(t.workCardId, t.createdAt),
    foreignKey({
      columns: [t.siteId, t.workCardId],
      foreignColumns: [growthWorkCards.siteId, growthWorkCards.id],
      name: 'growth_work_card_events_site_card_fk',
    }).onDelete('cascade'),
    check(
      'growth_work_card_events_type_ck',
      sql`${t.type} IN ('created', 'transition', 'evidence_updated', 'handoff_created', 'receipt_verified', 'pull_request_created', 'release_verified', 'rollback_verified', 'decision_recorded', 'milestone_reached')`,
    ),
  ],
);

// Leading indicators between a verified release and the 28-day readback
// (docs/design/value-loop.md §4.5): one row per Work and milestone kind,
// holding the check schedule state and, once reached, when and on what
// evidence. Reaching a milestone also appends a `milestone_reached` event.
export const growthWorkCardMilestones = pgTable(
  'growth_work_card_milestones',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    workCardId: integer('work_card_id').notNull(),
    kind: text('kind').notNull(),
    reachedAt: timestamp('reached_at', { withTimezone: true, mode: 'date' }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true, mode: 'date' }),
    checkCount: integer('check_count').notNull().default(0),
    lastResultJson: jsonb('last_result_json').$type<Record<string, unknown>>(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('growth_work_card_milestones_card_kind_uq').on(t.workCardId, t.kind),
    index('growth_work_card_milestones_site').on(t.siteId),
    foreignKey({
      columns: [t.siteId, t.workCardId],
      foreignColumns: [growthWorkCards.siteId, growthWorkCards.id],
      name: 'growth_work_card_milestones_site_card_fk',
    }).onDelete('cascade'),
    check(
      'growth_work_card_milestones_kind_ck',
      sql`${t.kind} IN ('indexed', 'recrawled', 'first_impression', 'first_click', 'discoverable')`,
    ),
  ],
);

export const codingHandoffs = pgTable(
  'coding_handoffs',
  {
    id: serial('id').primaryKey(),
    handoffUid: text('handoff_uid').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    workCardId: integer('work_card_id').notNull(),
    bridgeType: text('bridge_type').notNull(),
    status: text('status').notNull().default('created'),
    attempt: integer('attempt').notNull().default(1),
    taskVersion: integer('task_version').notNull().default(1),
    taskJson: jsonb('task_json').notNull().$type<CodingTaskContract>(),
    receiptJson: jsonb('receipt_json').$type<CodingHandoffReceipt>(),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    dispatchAttempts: integer('dispatch_attempts').notNull().default(0),
    dispatchLeaseOwner: text('dispatch_lease_owner'),
    dispatchLeaseTokenHash: text('dispatch_lease_token_hash'),
    dispatchLeaseExpiresAt: timestamp('dispatch_lease_expires_at', {
      withTimezone: true,
      mode: 'date',
    }),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true, mode: 'date' }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('coding_handoffs_uid_uq').on(t.handoffUid),
    unique('coding_handoffs_site_id_uq').on(t.siteId, t.id),
    index('coding_handoffs_card_attempt').on(t.workCardId, t.attempt),
    index('coding_handoffs_site_status').on(t.siteId, t.status, t.updatedAt),
    index('coding_handoffs_dispatch_queue').on(t.status, t.dispatchLeaseExpiresAt, t.createdAt),
    foreignKey({
      columns: [t.siteId, t.workCardId],
      foreignColumns: [growthWorkCards.siteId, growthWorkCards.id],
      name: 'coding_handoffs_site_card_fk',
    }).onDelete('cascade'),
    check(
      'coding_handoffs_status_ck',
      sql`${t.status} IN ('created', 'dispatched', 'accepted', 'running', 'receipt_submitted', 'verified', 'failed', 'refused', 'timed_out', 'manual_handoff_required')`,
    ),
    check('coding_handoffs_attempt_ck', sql`${t.attempt} > 0`),
    check('coding_handoffs_task_version_ck', sql`${t.taskVersion} > 0`),
    check('coding_handoffs_dispatch_attempts_ck', sql`${t.dispatchAttempts} >= 0`),
    check(
      'coding_handoffs_dispatch_lease_ck',
      sql`
    (${t.dispatchLeaseOwner} IS NULL) = (${t.dispatchLeaseTokenHash} IS NULL)
    AND (${t.dispatchLeaseOwner} IS NULL) = (${t.dispatchLeaseExpiresAt} IS NULL)
  `,
    ),
  ],
);
