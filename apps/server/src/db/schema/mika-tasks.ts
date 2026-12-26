import { sql } from 'drizzle-orm';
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

import { agentConversations } from './agent-chat';
import { organization } from './auth';
import { inboxThreads } from './inbox';
import { sites } from './sites';

export type MikaTaskKind = 'code' | 'seo' | 'mail' | 'social' | 'research' | 'ops';
export type MikaTaskStatus = 'todo' | 'in_progress' | 'needs_review' | 'done' | 'canceled';
export type MikaTaskPriority = 'urgent' | 'high' | 'normal' | 'low';

export type MikaTaskActionPayload = {
  sendMailThreadId?: number;
  sendMailDraftId?: number;
  publishXPostUid?: string;
  approveWorkCardUid?: string;
  githubPrUrl?: string;
};

export const mikaTasks = pgTable(
  'mika_tasks',
  {
    id: serial('id').primaryKey(),
    taskUid: text('task_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().default('ops').$type<MikaTaskKind>(),
    status: text('status').notNull().default('todo').$type<MikaTaskStatus>(),
    priority: text('priority').notNull().default('normal').$type<MikaTaskPriority>(),
    title: text('title').notNull(),
    description: text('description'),
    deliverableSummary: text('deliverable_summary'),
    mailThreadId: integer('mail_thread_id').references(() => inboxThreads.id, {
      onDelete: 'set null',
    }),
    customerEmail: text('customer_email'),
    socialPostUid: text('social_post_uid'),
    pageUrl: text('page_url'),
    githubPrUrl: text('github_pr_url'),
    branchName: text('branch_name'),
    workCardUid: text('work_card_uid'),
    conversationId: integer('conversation_id').references(() => agentConversations.id, {
      onDelete: 'set null',
    }),
    lastRunUid: text('last_run_uid'),
    routineUid: text('routine_uid'),
    actionPayloadJson: jsonb('action_payload_json').$type<MikaTaskActionPayload>(),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('mika_tasks_uid_uq').on(t.taskUid),
    index('mika_tasks_org_status_updated_idx').on(t.orgId, t.status, t.updatedAt),
    index('mika_tasks_site_status_updated_idx').on(t.siteId, t.status, t.updatedAt),
    index('mika_tasks_mail_thread_idx').on(t.mailThreadId),
    check(
      'mika_tasks_kind_ck',
      sql`${t.kind} IN ('code', 'seo', 'mail', 'social', 'research', 'ops')`,
    ),
    check(
      'mika_tasks_status_ck',
      sql`${t.status} IN ('todo', 'in_progress', 'needs_review', 'done', 'canceled')`,
    ),
    check('mika_tasks_priority_ck', sql`${t.priority} IN ('urgent', 'high', 'normal', 'low')`),
  ],
);

export type MikaRoutineKind = 'mail' | 'seo' | 'social' | 'code' | 'ops';
export type MikaRoutineCadence = 'daily' | 'weekly' | 'monthly' | 'manual';

export const mikaRoutines = pgTable(
  'mika_routines',
  {
    id: serial('id').primaryKey(),
    routineUid: text('routine_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    instructionsPrompt: text('instructions_prompt').notNull(),
    kind: text('kind').notNull().default('ops').$type<MikaRoutineKind>(),
    cadence: text('cadence').notNull().default('daily').$type<MikaRoutineCadence>(),
    timeHm: text('time_hm').notNull().default('09:00'),
    dayOfWeek: integer('day_of_week'),
    enabled: boolean('enabled').notNull().default(true),
    lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'date' }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true, mode: 'date' }),
    lastRunUid: text('last_run_uid'),
    lastRunStatus: text('last_run_status'),
    lastRunSummary: text('last_run_summary'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('mika_routines_uid_uq').on(t.routineUid),
    index('mika_routines_org_enabled_idx').on(t.orgId, t.enabled),
    index('mika_routines_next_run_idx').on(t.enabled, t.nextRunAt),
    check('mika_routines_kind_ck', sql`${t.kind} IN ('mail', 'seo', 'social', 'code', 'ops')`),
    check(
      'mika_routines_cadence_ck',
      sql`${t.cadence} IN ('daily', 'weekly', 'monthly', 'manual')`,
    ),
  ],
);
