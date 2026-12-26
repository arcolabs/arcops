import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { inboxMessages, inboxThreads } from './inbox';
import { sites } from './sites';

export const inboxThreadDecisions = pgTable(
  'inbox_thread_decisions',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id')
      .notNull()
      .references(() => inboxThreads.id, { onDelete: 'cascade' }),
    messageId: integer('message_id')
      .notNull()
      .references(() => inboxMessages.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    profile: text('profile').notNull(),
    rubricVersion: text('rubric_version').notNull().default('v1'),
    model: text('model').notNull().default('gemini-decision-2'),
    intent: text('intent'),
    intentConfidence: real('intent_confidence'),
    qualityScore: real('quality_score'),
    severityScore: real('severity_score'),
    scoreConfidence: real('score_confidence'),
    suppressProbability: real('suppress_probability'),
    signalsJson: jsonb('signals_json').$type<Record<string, unknown> | null>(),
    actionTaken: text('action_taken'),
    inputTokens: integer('input_tokens'),
    latencyMs: integer('latency_ms'),
    lastError: text('last_error'),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('inbox_thread_decisions_thread_uq').on(t.threadId),
    index('inbox_thread_decisions_claim_idx').on(t.status, t.availableAt),
    index('inbox_thread_decisions_site_idx').on(t.siteId, t.evaluatedAt),
    check(
      'inbox_thread_decisions_status_ck',
      sql`${t.status} IN ('pending', 'completed', 'failed', 'skipped')`,
    ),
    check('inbox_thread_decisions_attempt_count_ck', sql`${t.attemptCount} >= 0`),
    check('inbox_thread_decisions_profile_ck', sql`${t.profile} IN ('lead_gen', 'saas_support')`),
    check(
      'inbox_thread_decisions_action_ck',
      sql`${t.actionTaken} IS NULL OR ${t.actionTaken} IN ('none', 'scored_only', 'suppressed_noise', 'flagged_urgent')`,
    ),
  ],
);
