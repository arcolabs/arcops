import {
  index,
  integer,
  jsonb,
  pgTable,
  date,
  boolean,
  text,
  timestamp,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organization } from './auth';
import { sites } from './sites';
import { directories } from './directories';
import { campaigns } from './campaigns';
import { inboxThreads } from './inbox';

export type AuthorityPlacementKind = 'registry' | 'article' | 'directory';
export type AuthorityPlacementStatus =
  | 'planned'
  | 'submitted'
  | 'needs_verification'
  | 'live'
  | 'lost'
  | 'rejected';
export type AuthorityPlacementLinkRel = 'dofollow' | 'nofollow' | 'unknown';
export type AuthorityPlacementVerifyStatus =
  | 'verified'
  | 'missing_link'
  | 'http_error'
  | 'cf_blocked'
  | 'js_rendered'
  | 'timeout';

// Snapshots carry an org stamp for tenant-scoped reads and writes.
export const siteAuthoritySnapshots = pgTable(
  'site_authority_snapshots',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    weekStart: date('week_start', { mode: 'date' }).notNull(),
    referringDomains: integer('referring_domains'),
    referringMainDomains: integer('referring_main_domains'),
    backlinks: integer('backlinks'),
    dofollowReferringDomains: integer('dofollow_referring_domains'),
    rank: integer('rank'),
    spamScore: integer('spam_score'),
    brokenBacklinks: integer('broken_backlinks'),
    newReferringDomains: integer('new_referring_domains'),
    lostReferringDomains: integer('lost_referring_domains'),
    topTargets: jsonb('top_targets'),
    linkedPages: jsonb('linked_pages'),
    linkedPagesComplete: boolean('linked_pages_complete').notNull().default(false),
    summary: jsonb('summary'),
    providerReceipts: jsonb('provider_receipts'),
    fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    uniqueIndex('site_authority_snapshots_site_week_uq').on(t.siteId, t.weekStart),
    index('site_authority_snapshots_org_site_week_idx').on(t.orgId, t.siteId, t.weekStart),
  ],
);

// Per-site outward authority placement ledger (registries, technical articles, and directories).
export const siteAuthorityPlacements = pgTable(
  'site_authority_placements',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    placementKey: text('placement_key').notNull(),
    kind: text('kind').$type<AuthorityPlacementKind>().notNull(),
    sourceDomain: text('source_domain').notNull(),
    title: text('title').notNull(),
    listingUrl: text('listing_url'),
    targetUrls: jsonb('target_urls')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text('status').$type<AuthorityPlacementStatus>().notNull().default('submitted'),
    linkRel: text('link_rel').$type<AuthorityPlacementLinkRel>().notNull().default('unknown'),
    directoryId: integer('directory_id').references(() => directories.id, {
      onDelete: 'set null',
    }),
    utmCampaignId: integer('utm_campaign_id').references(() => campaigns.id, {
      onDelete: 'set null',
    }),
    costCents: integer('cost_cents'),
    badgeRequired: boolean('badge_required').notNull().default(false),
    followUpAt: timestamp('follow_up_at', { withTimezone: true, mode: 'date' }),
    ownerChannel: text('owner_channel'),
    inboxThreadId: integer('inbox_thread_id').references(() => inboxThreads.id, {
      onDelete: 'set null',
    }),
    lastVerifyStatus: text('last_verify_status').$type<AuthorityPlacementVerifyStatus>(),
    lastVerifyHttpCode: integer('last_verify_http_code'),
    consecutiveVerifyMisses: integer('consecutive_verify_misses').notNull().default(0),
    notes: text('notes'),
    submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    liveAt: timestamp('live_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('site_authority_placements_site_key_uq').on(t.siteId, t.placementKey),
    index('site_authority_placements_org_site_idx').on(t.orgId, t.siteId),
    index('site_authority_placements_inbox_thread_idx').on(t.inboxThreadId),
    check(
      'site_authority_placements_kind_chk',
      sql`${t.kind} IN ('registry', 'article', 'directory')`,
    ),
    check(
      'site_authority_placements_status_chk',
      sql`${t.status} IN ('planned', 'submitted', 'needs_verification', 'live', 'lost', 'rejected')`,
    ),
    check(
      'site_authority_placements_link_rel_chk',
      sql`${t.linkRel} IN ('dofollow', 'nofollow', 'unknown')`,
    ),
  ],
);
