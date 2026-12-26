import { sql } from 'drizzle-orm';
import {
  check,
  date,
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

import { agentRuns } from './agent-ops';
import { growthWorkCards } from './organic-growth';
import { sites } from './sites';
import type { SeoOnboardingBusinessContext } from './seo-onboarding';

type SeoCalendarBusinessContextV1 = {
  schemaVersion: 1;
  productName: string;
  oneLiner: string;
  audience: string;
  businessModel: string;
  valuePropositions: string[];
  targetMarket: string;
  language: string;
  confidence: 'inferred';
};

type SeoCalendarBusinessContextV2 = {
  schemaVersion: 2;
  context: SeoOnboardingBusinessContext;
  targetMarket: string;
  language: string;
  confidence: 'confirmed';
};

export type SeoCalendarBusinessContext =
  | SeoCalendarBusinessContextV1
  | SeoCalendarBusinessContextV2;

// A plan is an immutable seven-day snapshot. Replanning supersedes the prior
// snapshot instead of rewriting it, so the user can always reconstruct what
// the Employee intended at the time. Work remains the execution aggregate;
// an approved item links to Work without rewriting its frozen evidence.
export const seoCalendarPlans = pgTable(
  'seo_calendar_plans',
  {
    id: serial('id').primaryKey(),
    planUid: text('plan_uid').notNull(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id').notNull(),
    generatedByRunId: integer('generated_by_run_id').notNull(),
    status: text('status').notNull().default('active'),
    summary: text('summary').notNull(),
    businessContextJson: jsonb('business_context_json')
      .notNull()
      .$type<SeoCalendarBusinessContext>(),
    generatedAt: timestamp('generated_at', { withTimezone: true, mode: 'date' }).notNull(),
    supersededAt: timestamp('superseded_at', { withTimezone: true, mode: 'date' }),
    // Standing-authority schedule (docs/design/calendar-to-work-scheduling.md).
    // The Product Employee owns the schedule; the creator's browser timezone is
    // only the initial default captured here. A future Settings change
    // recomputes `scheduled_at` only for unlinked future items. These columns
    // are nullable until a Settings surface writes them; a Product without a
    // persisted schedule starts nothing automatically.
    employeeTimezone: text('employee_timezone'),
    dailyStartTime: text('daily_start_time'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('seo_calendar_plans_uid_uq').on(t.planUid),
    unique('seo_calendar_plans_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    uniqueIndex('seo_calendar_plans_active_site_uq')
      .on(t.siteId)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('seo_calendar_plans_run_uq').on(t.generatedByRunId),
    index('idx_seo_calendar_plans_site_generated').on(t.siteId, t.generatedAt),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'seo_calendar_plans_org_site_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    foreignKey({
      columns: [t.orgId, t.siteId, t.generatedByRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.siteId, agentRuns.id],
      name: 'seo_calendar_plans_run_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    check('seo_calendar_plans_uid_ck', sql`${t.planUid} ~ '^scp_[a-f0-9]{32}$'`),
    check('seo_calendar_plans_status_ck', sql`${t.status} IN ('active', 'superseded')`),
    check(
      'seo_calendar_plans_daily_start_time_ck',
      sql`${t.dailyStartTime} IS NULL OR ${t.dailyStartTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
    check('seo_calendar_plans_summary_ck', sql`char_length(${t.summary}) BETWEEN 1 AND 10000`),
    check(
      'seo_calendar_plans_superseded_ck',
      sql`(
    ${t.status} = 'active' AND ${t.supersededAt} IS NULL
  ) OR (
    ${t.status} = 'superseded'
    AND ${t.supersededAt} IS NOT NULL
    AND ${t.supersededAt} >= ${t.generatedAt}
  )`,
    ),
  ],
);

export const seoCalendarItems = pgTable(
  'seo_calendar_items',
  {
    id: serial('id').primaryKey(),
    itemUid: text('item_uid').notNull(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id').notNull(),
    planId: integer('plan_id').notNull(),
    position: integer('position').notNull(),
    scheduledFor: date('scheduled_for', { mode: 'string' }).notNull(),
    // Materialized UTC instant for this item's local start (plan timezone +
    // daily start time on `scheduled_for`). Nullable on purpose: rows created
    // before a persisted schedule have no computable instant, so the sweeper
    // only starts items with a real due time and never re-derives it from
    // today's plan settings.
    scheduledAt: timestamp('scheduled_at', { withTimezone: true, mode: 'date' }),
    status: text('status').notNull().default('planned'),
    actionFamily: text('action_family').notNull(),
    title: text('title').notNull(),
    targetPageUrl: text('target_page_url').notNull(),
    primaryKeyword: text('primary_keyword').notNull(),
    whyNow: text('why_now').notNull(),
    expectedOutcome: text('expected_outcome').notNull(),
    evidenceRefsJson: jsonb('evidence_refs_json').notNull().$type<string[]>(),
    workCardId: integer('work_card_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('seo_calendar_items_uid_uq').on(t.itemUid),
    unique('seo_calendar_items_plan_position_uq').on(t.planId, t.position),
    unique('seo_calendar_items_plan_date_uq').on(t.planId, t.scheduledFor),
    index('idx_seo_calendar_items_site_date').on(t.siteId, t.scheduledFor),
    index('idx_seo_calendar_items_due')
      .on(t.scheduledAt)
      .where(sql`${t.workCardId} IS NULL`),
    foreignKey({
      columns: [t.orgId, t.siteId, t.planId],
      foreignColumns: [seoCalendarPlans.orgId, seoCalendarPlans.siteId, seoCalendarPlans.id],
      name: 'seo_calendar_items_plan_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    foreignKey({
      columns: [t.siteId, t.workCardId],
      foreignColumns: [growthWorkCards.siteId, growthWorkCards.id],
      name: 'seo_calendar_items_work_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    check('seo_calendar_items_uid_ck', sql`${t.itemUid} ~ '^sci_[a-f0-9]{32}$'`),
    check('seo_calendar_items_position_ck', sql`${t.position} BETWEEN 1 AND 7`),
    check('seo_calendar_items_status_ck', sql`${t.status} IN ('planned', 'skipped', 'started')`),
    check(
      'seo_calendar_items_action_family_ck',
      sql`${t.actionFamily} IN (
    'existing_page', 'new_page', 'technical_seo', 'internal_link'
  )`,
    ),
    check('seo_calendar_items_title_ck', sql`char_length(${t.title}) BETWEEN 1 AND 500`),
    check('seo_calendar_items_target_ck', sql`char_length(${t.targetPageUrl}) BETWEEN 1 AND 20000`),
    check(
      'seo_calendar_items_keyword_ck',
      sql`char_length(${t.primaryKeyword}) BETWEEN 1 AND 10000`,
    ),
    check('seo_calendar_items_why_ck', sql`char_length(${t.whyNow}) BETWEEN 1 AND 5000`),
    check(
      'seo_calendar_items_outcome_ck',
      sql`char_length(${t.expectedOutcome}) BETWEEN 1 AND 5000`,
    ),
    check(
      'seo_calendar_items_evidence_ck',
      sql`
    jsonb_typeof(${t.evidenceRefsJson}) = 'array'
    AND jsonb_array_length(${t.evidenceRefsJson}) BETWEEN 1 AND 20
  `,
    ),
  ],
);

// Pre-start checks of a Calendar item (docs/design/value-loop.md section 4.3,
// P2): search-intent fit and cannibalization, scored by Jev after the plan is
// persisted (outside the plan transaction, since they are network calls). A
// `risk` verdict blocks only an unattended (scheduled) start; a human Start now
// sees the risk and decides. One row per item and kind.
export const seoCalendarItemAssessments = pgTable(
  'seo_calendar_item_assessments',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    itemId: integer('item_id')
      .notNull()
      .references(() => seoCalendarItems.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    verdict: text('verdict').notNull(),
    score: real('score'),
    threshold: real('threshold'),
    detailJson: jsonb('detail_json').$type<Record<string, unknown>>(),
    model: text('model'),
    costUsd: real('cost_usd'),
    assessedAt: timestamp('assessed_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('seo_calendar_item_assessments_item_kind_uq').on(t.itemId, t.kind),
    index('seo_calendar_item_assessments_site').on(t.siteId),
    check(
      'seo_calendar_item_assessments_kind_ck',
      sql`${t.kind} IN ('intent_fit', 'cannibalization')`,
    ),
    check(
      'seo_calendar_item_assessments_verdict_ck',
      sql`${t.verdict} IN ('pass', 'risk', 'unavailable')`,
    ),
  ],
);
