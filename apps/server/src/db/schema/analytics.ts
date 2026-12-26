import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  boolean,
  real,
  jsonb,
  index,
  uniqueIndex,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sites } from './sites';
import { productAccounts, productUsers } from './growth';

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    visitorId: text('visitor_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastActivity: timestamp('last_activity', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    entryPage: text('entry_page'),
    exitPage: text('exit_page'),
    referrer: text('referrer'),
    referrerDomain: text('referrer_domain'),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmTerm: text('utm_term'),
    utmContent: text('utm_content'),
    country: text('country'),
    city: text('city'),
    continent: text('continent'),
    browser: text('browser'),
    browserVersion: text('browser_version'),
    os: text('os'),
    osVersion: text('os_version'),
    deviceType: text('device_type'),
    screenWidth: integer('screen_width'),
    screenHeight: integer('screen_height'),
    pageCount: integer('page_count').default(1),
    isBounce: boolean('is_bounce').default(true),
    duration: integer('duration').default(0),
  },
  (t) => [
    index('idx_sessions_site_started').on(t.siteId, t.startedAt),
    index('idx_sessions_visitor').on(t.visitorId),
    // Serves (site_id, visitor_id [, started_at]) lookups: collect's per-day
    // visitor dedup, and stripe-router's "latest session for this visitor"
    // (the trailing started_at lets that ORDER BY ... DESC LIMIT 1 skip a sort).
    index('idx_sessions_site_visitor_started').on(t.siteId, t.visitorId, t.startedAt),
    index('idx_sessions_referrer').on(t.siteId, t.referrerDomain),
    index('idx_sessions_utm').on(t.siteId, t.utmSource, t.utmMedium, t.utmCampaign),
    index('idx_sessions_country').on(t.siteId, t.country),
    index('idx_sessions_browser').on(t.siteId, t.browser),
    index('idx_sessions_os').on(t.siteId, t.os),
    index('idx_sessions_site_last_activity').on(t.siteId, t.lastActivity),
  ],
);

export const pageViews = pgTable(
  'page_views',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    visitorId: text('visitor_id').notNull(),
    pathname: text('pathname').notNull(),
    hostname: text('hostname'),
    querystring: text('querystring'),
    referrer: text('referrer'),
    timestamp: timestamp('timestamp', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_page_views_site_time').on(t.siteId, t.timestamp),
    index('idx_page_views_session').on(t.sessionId),
    index('idx_page_views_pathname').on(t.siteId, t.pathname),
  ],
);

export const events = pgTable(
  'events',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    visitorId: text('visitor_id').notNull(),
    productUserId: integer('product_user_id'),
    productAccountId: integer('product_account_id'),
    name: text('name').notNull(),
    props: jsonb('props'),
    pathname: text('pathname'),
    timestamp: timestamp('timestamp', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_events_site_timestamp').on(t.siteId, t.timestamp),
    index('idx_events_site_visitor').on(t.siteId, t.visitorId, t.timestamp),
    index('idx_events_site_name').on(t.siteId, t.name),
    index('idx_events_site_product_user').on(t.siteId, t.productUserId, t.timestamp),
    index('idx_events_site_product_account').on(t.siteId, t.productAccountId, t.timestamp),
    foreignKey({
      columns: [t.siteId, t.productUserId],
      foreignColumns: [productUsers.siteId, productUsers.id],
      name: 'events_site_product_user_fk',
    }),
    foreignKey({
      columns: [t.siteId, t.productAccountId],
      foreignColumns: [productAccounts.siteId, productAccounts.id],
      name: 'events_site_product_account_fk',
    }),
  ],
);

export const dailyStats = pgTable(
  'daily_stats',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    visitors: integer('visitors').default(0),
    sessions: integer('sessions').default(0),
    pageViews: integer('page_views').default(0),
    bounces: integer('bounces').default(0),
    avgDuration: real('avg_duration').default(0),
  },
  (t) => [
    uniqueIndex('daily_stats_site_date_uq').on(t.siteId, t.date),
    index('idx_daily_stats_site_date').on(t.siteId, t.date),
  ],
);
