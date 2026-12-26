import {
  pgTable,
  serial,
  integer,
  text,
  boolean,
  timestamp,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Global catalog of directory sites we submit our SaaS products to.
// Initially seeded from curated.wiki's curated list of 63 free
// directories (source='curated'). Users can add custom rows
// (source='manual'); future curated re-imports must only touch
// source='curated' rows.

export const directories = pgTable(
  'directories',
  {
    id: serial('id').primaryKey(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    homepageUrl: text('homepage_url').notNull(),
    submissionUrl: text('submission_url'),
    category: text('category'),
    kind: text('kind'),
    defaultCostCents: integer('default_cost_cents'),
    badgeRequired: boolean('badge_required').notNull().default(false),
    expectedLinkRel: text('expected_link_rel'),
    drEstimate: integer('dr_estimate'),
    curatedSlug: text('curated_slug'),
    source: text('source').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_directories_active_source').on(t.isActive, t.source),
    check('directories_source_chk', sql`${t.source} IN ('curated','manual')`),
    check('directories_slug_fmt', sql`${t.slug} ~ '^[a-z0-9-]+$'`),
  ],
);
