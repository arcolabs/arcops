import { pgTable, serial, integer, text, timestamp, index } from 'drizzle-orm/pg-core';
import { sites } from './sites';

export const campaigns = pgTable(
  'campaigns',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    destination: text('destination').notNull(),
    utmSource: text('utm_source').notNull(),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmTerm: text('utm_term'),
    utmContent: text('utm_content'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('idx_campaigns_site').on(t.siteId),
    index('idx_campaigns_utm').on(t.siteId, t.utmSource, t.utmMedium, t.utmCampaign),
  ],
);
