import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { organization } from './auth';
import { siteAuthorityPlacements } from './site-authority';
import { sites } from './sites';

export type GeoReadinessSummaryStatus = 'ok' | 'warning' | 'critical';
export type GeoBotPurpose = 'ai_search' | 'user_fetch' | 'training' | 'other_ai';
export type GeoBotVerification = 'ua_only' | 'official_ip' | 'edge_verified';
export type GeoCrawlerSource = 'cf_graphql' | 'edge_ingest';
export type GeoFunnelStage = 'tofu' | 'mofu' | 'bofu';
export type GeoPromptTier = 'core' | 'cluster';
export type GeoPromptCadence = '3x_week' | 'weekly' | 'manual';
export type GeoPromptRunStatus = 'ok' | 'error' | 'timeout' | 'skipped';
export type GeoCitationGapStatus = 'open' | 'promoted' | 'dismissed' | 'resolved';
export type GeoUrlClass =
  | 'directory'
  | 'community'
  | 'developer_registry'
  | 'video'
  | 'comparison_editorial'
  | 'other';

export interface GeoCrawlerProbeItem {
  name: string;
  purpose: GeoBotPurpose;
  critical: boolean;
  httpStatus: number | null;
  blocked: boolean;
  cfMitigated: boolean;
  error: string | null;
  robotsAllowed: boolean | null;
}

export interface GeoCitedUrlItem {
  url: string;
  normalizedUrl: string;
  domain: string;
  title?: string | null;
  position?: number | null;
  authority?: number | null;
  rerankScore?: number | null;
}

// Daily Layer-1 technical readiness snapshot (robots.txt, 3-purpose AI crawler
// probes, WAF mismatches, optional /llms.txt validation, static HTML & date metadata).
export const siteGeoReadinessChecks = pgTable(
  'site_geo_readiness_checks',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    checkedDate: text('checked_date').notNull(), // YYYY-MM-DD (UTC)
    summaryStatus: text('summary_status').$type<GeoReadinessSummaryStatus>().notNull(),
    robotsStatus: integer('robots_status'),
    robotsAllowsJson: jsonb('robots_allows_json')
      .$type<Record<string, boolean | null>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    wafMismatchBotsJson: jsonb('waf_mismatch_bots_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    crawlerProbesJson: jsonb('crawler_probes_json')
      .$type<GeoCrawlerProbeItem[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    llmsTxtStatus: integer('llms_txt_status'),
    llmsTxtUrl: text('llms_txt_url'),
    llmsTxtBytes: integer('llms_txt_bytes'),
    llmsTxtValid: boolean('llms_txt_valid').notNull().default(false),
    llmsTxtIssue: text('llms_txt_issue'),
    staticHtmlOk: boolean('static_html_ok').notNull().default(false),
    dateMetadataOk: boolean('date_metadata_ok').notNull().default(false),
    checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('site_geo_readiness_checks_site_date_uq').on(t.siteId, t.checkedDate),
    index('site_geo_readiness_checks_org_site_date_idx').on(t.orgId, t.siteId, t.checkedDate),
    check(
      'site_geo_readiness_checks_summary_chk',
      sql`${t.summaryStatus} IN ('ok', 'warning', 'critical')`,
    ),
  ],
);

// Compact daily AI crawler hit rollup (not raw hit-by-hit logs) fed by either
// Cloudflare GraphQL Analytics sync or POST /api/sites/:id/geo/crawler-ingest.
export const siteAiCrawlerDaily = pgTable(
  'site_ai_crawler_daily',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(), // YYYY-MM-DD (UTC)
    botName: text('bot_name').notNull(),
    botPurpose: text('bot_purpose').$type<GeoBotPurpose>().notNull(),
    verification: text('verification').$type<GeoBotVerification>().notNull().default('ua_only'),
    source: text('source').$type<GeoCrawlerSource>().notNull(),
    pathPrefix: text('path_prefix').notNull().default('/'),
    requests: integer('requests').notNull().default(0),
    status2xx: integer('status_2xx').notNull().default(0),
    status3xx: integer('status_3xx').notNull().default(0),
    status4xx: integer('status_4xx').notNull().default(0),
    status5xx: integer('status_5xx').notNull().default(0),
    bytesServed: bigint('bytes_served', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('site_ai_crawler_daily_key_uq').on(
      t.siteId,
      t.date,
      t.botName,
      t.verification,
      t.source,
      t.pathPrefix,
    ),
    index('site_ai_crawler_daily_org_site_date_idx').on(t.orgId, t.siteId, t.date),
    check(
      'site_ai_crawler_daily_purpose_chk',
      sql`${t.botPurpose} IN ('ai_search', 'user_fetch', 'training', 'other_ai')`,
    ),
    check(
      'site_ai_crawler_daily_verification_chk',
      sql`${t.verification} IN ('ua_only', 'official_ip', 'edge_verified')`,
    ),
    check('site_ai_crawler_daily_source_chk', sql`${t.source} IN ('cf_graphql', 'edge_ingest')`),
  ],
);

// Tiered prompt panel tracked per site across search-grounded AI engines.
export const siteGeoPrompts = pgTable(
  'site_geo_prompts',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    promptText: text('prompt_text').notNull(),
    normalizedHash: text('normalized_hash').notNull(),
    clusterSlug: text('cluster_slug').notNull().default('general'),
    funnelStage: text('funnel_stage').$type<GeoFunnelStage>().notNull().default('bofu'),
    tier: text('tier').$type<GeoPromptTier>().notNull().default('core'),
    country: text('country').notNull().default('US'),
    language: text('language').notNull().default('en'),
    cadence: text('cadence').$type<GeoPromptCadence>().notNull().default('weekly'),
    enginesJson: jsonb('engines_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'["chatgpt_search","perplexity_sonar","deepseek_search"]'::jsonb`),
    brandAliasesJson: jsonb('brand_aliases_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    competitorDomainsJson: jsonb('competitor_domains_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    isActive: boolean('is_active').notNull().default(true),
    lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('site_geo_prompts_site_hash_uq').on(t.siteId, t.normalizedHash),
    index('site_geo_prompts_org_site_active_idx').on(t.orgId, t.siteId, t.isActive),
    check('site_geo_prompts_stage_chk', sql`${t.funnelStage} IN ('tofu', 'mofu', 'bofu')`),
    check('site_geo_prompts_tier_chk', sql`${t.tier} IN ('core', 'cluster')`),
    check('site_geo_prompts_cadence_chk', sql`${t.cadence} IN ('3x_week', 'weekly', 'manual')`),
  ],
);

// Individual grounded prompt run observations (deterministic extraction only;
// response excerpt capped at 4 KB to keep PostgreSQL compact).
export const siteGeoPromptRuns = pgTable(
  'site_geo_prompt_runs',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    promptId: integer('prompt_id')
      .notNull()
      .references(() => siteGeoPrompts.id, { onDelete: 'cascade' }),
    engine: text('engine').notNull(),
    runDate: text('run_date').notNull(), // YYYY-MM-DD (UTC)
    status: text('status').$type<GeoPromptRunStatus>().notNull().default('ok'),
    brandMentioned: boolean('brand_mentioned').notNull().default(false),
    brandPosition: integer('brand_position'),
    ownDomainCited: boolean('own_domain_cited').notNull().default(false),
    competitorsMentionedJson: jsonb('competitors_mentioned_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    citedUrlsJson: jsonb('cited_urls_json')
      .$type<GeoCitedUrlItem[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    fanoutQueriesJson: jsonb('fanout_queries_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    responseExcerpt: text('response_excerpt'),
    rawCostMicros: integer('raw_cost_micros').notNull().default(0),
    toolUsageUid: text('tool_usage_uid'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('site_geo_prompt_runs_lookup_idx').on(t.orgId, t.siteId, t.promptId, t.engine, t.runDate),
    index('site_geo_prompt_runs_org_site_date_idx').on(t.orgId, t.siteId, t.runDate),
    check(
      'site_geo_prompt_runs_status_chk',
      sql`${t.status} IN ('ok', 'error', 'timeout', 'skipped')`,
    ),
  ],
);

// Recurring third-party URLs cited by AI answer engines where competitors appear
// and the site is absent (or underrepresented), cross-joined to site_authority_placements.
export const siteGeoCitationGaps = pgTable(
  'site_geo_citation_gaps',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    urlKey: text('url_key').notNull(),
    citedUrl: text('cited_url').notNull(),
    sourceDomain: text('source_domain').notNull(),
    urlClass: text('url_class').$type<GeoUrlClass>().notNull().default('other'),
    actionHint: text('action_hint').notNull().default('editorial_outreach'),
    citations30d: integer('citations_30d').notNull().default(0),
    enginesCount: integer('engines_count').notNull().default(0),
    promptIdsJson: jsonb('prompt_ids_json')
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    competitorsPresentJson: jsonb('competitors_present_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    brandPresentInAnswer: boolean('brand_present_in_answer').notNull().default(false),
    dsAuthority: integer('ds_authority'),
    priorityScore: doublePrecision('priority_score').notNull().default(0),
    linkedPlacementId: integer('linked_placement_id').references(() => siteAuthorityPlacements.id, {
      onDelete: 'set null',
    }),
    status: text('status').$type<GeoCitationGapStatus>().notNull().default('open'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('site_geo_citation_gaps_site_url_uq').on(t.siteId, t.urlKey),
    index('site_geo_citation_gaps_org_site_status_idx').on(
      t.orgId,
      t.siteId,
      t.status,
      t.priorityScore,
    ),
    check(
      'site_geo_citation_gaps_status_chk',
      sql`${t.status} IN ('open', 'promoted', 'dismissed', 'resolved')`,
    ),
    check(
      'site_geo_citation_gaps_url_class_chk',
      sql`${t.urlClass} IN ('directory', 'community', 'developer_registry', 'video', 'comparison_editorial', 'other')`,
    ),
  ],
);
