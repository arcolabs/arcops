import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { sites } from './sites';

export type SeoOnboardingBusinessFactKind =
  | 'summary'
  | 'audience'
  | 'value_proposition'
  | 'capability'
  | 'differentiator'
  | 'proof'
  | 'pricing';

export type SeoOnboardingBusinessFact = {
  kind: SeoOnboardingBusinessFactKind;
  value: string;
};

export type SeoOnboardingBusinessContextV1 = {
  schemaVersion: 1;
  productName: string;
  oneLiner: string;
  audience: string;
  valuePropositions: string[];
};

export type SeoOnboardingBusinessContextV2 = {
  schemaVersion: 2;
  productName: string;
  facts: SeoOnboardingBusinessFact[];
};

export type SeoOnboardingBusinessContext =
  | SeoOnboardingBusinessContextV1
  | SeoOnboardingBusinessContextV2;

type SeoOnboardingEvidenceLocale = {
  schemaVersion: 1;
  sourceUrl: string;
  title: string | null;
  description: string | null;
  detectedLocale?: string | null;
  detectedCountryCode?: string | null;
  detectedLanguageCode?: string | null;
  localeDetectionSource?:
    | 'context_dev'
    | 'domain_technologies'
    | 'content_parsing'
    | 'domain_suffix'
    | null;
  contentExcerpt: string;
  links: Array<{ text: string | null; url: string }>;
  capturedAt: string;
};

export type SeoOnboardingPublicEvidence = SeoOnboardingEvidenceLocale &
  (
    | {
        provider: 'context_dev';
        endpoint: 'web/extract';
        // Present only when the call went through the Monid gateway
        // (CONTEXT_DEV_GATEWAY=monid); the provider/endpoint stay the facts.
        gateway?: { name: 'monid'; runIds: string[] };
        urlsAnalyzed: string[];
        crawlMetadata: {
          numUrls: number | null;
          maxCrawlDepth: number | null;
          numSucceeded: number | null;
          numFailed: number | null;
        };
      }
    | {
        provider: 'dataforseo';
        endpoint: 'on_page/content_parsing/live';
      }
  );

// One recoverable setup draft per Product. The draft ends at the Dashboard
// handoff; Calendar generation remains owned by the Employee runtime.
export const seoOnboardingDrafts = pgTable(
  'seo_onboarding_drafts',
  {
    siteId: integer('site_id').primaryKey(),
    orgId: text('org_id').notNull(),
    step: text('step').notNull().default('market'),
    countryCode: text('country_code'),
    locationName: text('location_name'),
    languageCode: text('language_code'),
    languageName: text('language_name'),
    discoveryStatus: text('discovery_status').notNull().default('idle'),
    contextJson: jsonb('context_json').$type<SeoOnboardingBusinessContext>(),
    publicEvidenceJson: jsonb('public_evidence_json').$type<SeoOnboardingPublicEvidence>(),
    providerCostUsd: numeric('provider_cost_usd', { precision: 10, scale: 6 }),
    errorCode: text('error_code'),
    discoveryStartedAt: timestamp('discovery_started_at', { withTimezone: true, mode: 'date' }),
    contextCapturedAt: timestamp('context_captured_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'seo_onboarding_drafts_org_site_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    check('seo_onboarding_drafts_step_ck', sql`${t.step} IN ('market', 'context', 'complete')`),
    check(
      'seo_onboarding_drafts_discovery_ck',
      sql`
    ${t.discoveryStatus} IN ('idle', 'discovering', 'ready', 'failed')
  `,
    ),
    check(
      'seo_onboarding_drafts_market_ck',
      sql`(
    ${t.countryCode} IS NULL AND ${t.locationName} IS NULL
    AND ${t.languageCode} IS NULL AND ${t.languageName} IS NULL
  ) OR (
    ${t.countryCode} IS NOT NULL AND ${t.locationName} IS NOT NULL
    AND ${t.languageCode} IS NOT NULL AND ${t.languageName} IS NOT NULL
  )`,
    ),
    check(
      'seo_onboarding_drafts_context_json_ck',
      sql`
    ${t.contextJson} IS NULL OR jsonb_typeof(${t.contextJson}) = 'object'
  `,
    ),
    check(
      'seo_onboarding_drafts_evidence_json_ck',
      sql`
    ${t.publicEvidenceJson} IS NULL OR jsonb_typeof(${t.publicEvidenceJson}) = 'object'
  `,
    ),
    check(
      'seo_onboarding_drafts_complete_ck',
      sql`
    ${t.step} <> 'complete' OR (
      ${t.discoveryStatus} = 'ready'
      AND ${t.contextJson} IS NOT NULL
      AND ${t.publicEvidenceJson} IS NOT NULL
      AND ${t.completedAt} IS NOT NULL
    )
  `,
    ),
  ],
);
