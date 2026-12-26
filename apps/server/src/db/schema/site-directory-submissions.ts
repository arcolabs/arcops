import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  uniqueIndex,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';
import { directories } from './directories';
import { campaigns } from './campaigns';

// Sparse per-site row: exists only once the user has actually touched
// this directory for this site. Status transitions planned → submitted
// → live (or rejected). utm_campaign_id is populated on the submitted
// transition; the campaign is auto-created with directory.slug as
// utm_source and the literal 'directory' as utm_medium (utm_campaign is
// intentionally NULL — see ensureDirectoryCampaign in src/lib/directories.ts).

export const siteDirectorySubmissions = pgTable(
  'site_directory_submissions',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    directoryId: integer('directory_id')
      .notNull()
      .references(() => directories.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('planned'),
    submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'date' }),
    listingUrl: text('listing_url'),
    utmCampaignId: integer('utm_campaign_id').references(() => campaigns.id, {
      onDelete: 'set null',
    }),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('sds_site_dir_uq').on(t.siteId, t.directoryId),
    index('idx_sds_site').on(t.siteId),
    index('idx_sds_directory').on(t.directoryId),
    check('sds_status_chk', sql`${t.status} IN ('planned','submitted','live','rejected')`),
  ],
);
