import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { organization } from './auth';
import { sites } from './sites';
import { growthWorkCards } from './organic-growth';

export const siteLearnedRules = pgTable(
  'site_learned_rules',
  {
    id: serial('id').primaryKey(),
    uid: text('uid').notNull().unique(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    source: text('source').notNull(),
    sourceWorkCardId: integer('source_work_card_id').references(() => growthWorkCards.id, {
      onDelete: 'set null',
    }),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('site_learned_rules_site_active_idx').on(t.siteId, t.deletedAt, t.createdAt),
    check('site_learned_rules_text_ck', sql`char_length(${t.text}) BETWEEN 1 AND 300`),
    check(
      'site_learned_rules_source_ck',
      sql`${t.source} IN ('review_comment', 'rejection', 'manual', 'employee')`,
    ),
  ],
);
