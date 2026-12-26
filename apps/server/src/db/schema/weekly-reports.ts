import { sql } from 'drizzle-orm';
import {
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
import { sites } from './sites';
import { user } from './auth';

export type WeeklyReportSnapshot = {
  siteName: string;
  siteUrl: string;
  shipped: string[];
  awaitingReview: string[];
  matured: string[];
  indexHealth: string[];
  upNext: string[];
  needsYou: string[];
  delivered: number;
  approvedAsIs: number;
};

export const weeklyReports = pgTable(
  'weekly_reports',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    orgId: text('org_id').notNull(),
    weekStart: text('week_start').notNull(),
    timezone: text('timezone').notNull(),
    snapshotJson: jsonb('snapshot_json').notNull().$type<WeeklyReportSnapshot>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('weekly_reports_site_week_uq').on(t.siteId, t.weekStart),
    index('weekly_reports_org_week_idx').on(t.orgId, t.weekStart),
  ],
);

export const weeklyReportDeliveries = pgTable(
  'weekly_report_deliveries',
  {
    id: serial('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    weekStart: text('week_start').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('weekly_report_deliveries_user_week_uq').on(t.userId, t.weekStart)],
);

export const userAlerts = pgTable(
  'user_alerts',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('user_alerts_site_kind_created_idx').on(t.siteId, t.kind, t.createdAt),
    check(
      'user_alerts_kind_ck',
      sql`${t.kind} IN ('github_access', 'gsc_access', 'work_needs_user')`,
    ),
  ],
);
