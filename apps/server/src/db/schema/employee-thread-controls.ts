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

import { agentConversations } from './agent-chat';
import { agentRuns } from './agent-ops';
import { organization, user as authUser } from './auth';
import { sites } from './sites';

export const employeeThreadControls = pgTable(
  'employee_thread_controls',
  {
    id: serial('id').primaryKey(),
    controlUid: text('control_uid')
      .notNull()
      .default(sql`'etc_' || replace(gen_random_uuid()::text, '-', '')`),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id').notNull(),
    type: text('type').notNull(),
    status: text('status').notNull().default('queued'),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>(),
    requestedByType: text('requested_by_type').notNull().default('user'),
    requestedByUserId: text('requested_by_user_id').references(() => authUser.id, {
      onDelete: 'set null',
    }),
    requestedByRef: text('requested_by_ref'),
    acknowledgedByRunId: integer('acknowledged_by_run_id'),
    rejectionCode: text('rejection_code'),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('employee_thread_controls_uid_uq').on(t.controlUid),
    index('idx_employee_thread_controls_queue').on(t.orgId, t.status, t.requestedAt),
    index('idx_employee_thread_controls_thread').on(t.threadId, t.requestedAt),
    foreignKey({
      columns: [t.orgId, t.siteId, t.threadId],
      foreignColumns: [agentConversations.orgId, agentConversations.siteId, agentConversations.id],
      name: 'employee_thread_controls_thread_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    foreignKey({
      columns: [t.orgId, t.siteId, t.threadId, t.acknowledgedByRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.siteId, agentRuns.threadId, agentRuns.id],
      name: 'employee_thread_controls_ack_run_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    check(
      'employee_thread_controls_type_ck',
      sql`${t.type} IN ('steer', 'pause', 'resume', 'cancel')`,
    ),
    check(
      'employee_thread_controls_status_ck',
      sql`${t.status} IN ('queued', 'accepted', 'rejected')`,
    ),
    check(
      'employee_thread_controls_requested_by_ck',
      sql`${t.requestedByType} IN ('user', 'runtime', 'system')`,
    ),
    check(
      'employee_thread_controls_ack_ck',
      sql`(${t.status} = 'queued' AND ${t.acknowledgedAt} IS NULL) OR (${t.status} IN ('accepted', 'rejected') AND ${t.acknowledgedAt} IS NOT NULL)`,
    ),
    check(
      'employee_thread_controls_rejection_ck',
      sql`(${t.status} = 'rejected') = (${t.rejectionCode} IS NOT NULL)`,
    ),
  ],
);
