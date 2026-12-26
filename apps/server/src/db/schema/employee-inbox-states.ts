import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { organization, user } from './auth';
import { sites } from './sites';

// Per-reader cursor for a derived Inbox object. The object itself is computed
// from Work, alerts, and reports; this row only remembers read and archive.
export const employeeInboxStates = pgTable(
  'employee_inbox_states',
  {
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    subjectKey: text('subject_key').notNull(),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'date' }),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.orgId, t.userId, t.subjectKey],
      name: 'employee_inbox_states_pk',
    }),
    index('employee_inbox_states_user_idx').on(t.orgId, t.userId, t.updatedAt),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'employee_inbox_states_org_site_fk',
    }).onDelete('cascade'),
    check(
      'employee_inbox_states_subject_key_ck',
      sql`${t.subjectKey} ~ '^(work|alert|report):.+$'`,
    ),
    check(
      'employee_inbox_states_subject_key_len_ck',
      sql`length(${t.subjectKey}) BETWEEN 8 AND 200`,
    ),
  ],
);
