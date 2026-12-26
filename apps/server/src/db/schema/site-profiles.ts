import { pgTable, integer, text, timestamp, jsonb, numeric, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';

// One row per site. Stores marketing-facing facts about the product so
// (a) directory/backlink submissions can be auto-filled and (b) future
// LLM agents (auto-reply, SEO, etc.) get a stable site context blob via
// /api/sites/[id]/context. Length caps mirror the longest fields most
// directories expect; the CHECK constraints are belt-and-suspenders for
// the Zod validation on the API layer.

export const siteProfiles = pgTable(
  'site_profiles',
  {
    siteId: integer('site_id')
      .primaryKey()
      .references(() => sites.id, { onDelete: 'cascade' }),
    productName: text('product_name'),
    tagline: text('tagline'),
    oneLiner: text('one_liner'),
    descriptionShort: text('description_short'),
    descriptionLong: text('description_long'),
    category: text('category'),
    primaryUrl: text('primary_url'),
    logoUrl: text('logo_url'),
    pricingModel: text('pricing_model'),
    startingPriceUsd: numeric('starting_price_usd', { precision: 10, scale: 2 }),
    targetAudience: text('target_audience'),
    keyFeatures: jsonb('key_features'),
    social: jsonb('social'),
    foundedYear: integer('founded_year'),
    notesMd: text('notes_md'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    check('site_profiles_tagline_len', sql`${t.tagline} IS NULL OR length(${t.tagline}) <= 80`),
    check(
      'site_profiles_one_liner_len',
      sql`${t.oneLiner} IS NULL OR length(${t.oneLiner}) <= 160`,
    ),
    check(
      'site_profiles_desc_short_len',
      sql`${t.descriptionShort} IS NULL OR length(${t.descriptionShort}) <= 300`,
    ),
    check(
      'site_profiles_desc_long_len',
      sql`${t.descriptionLong} IS NULL OR length(${t.descriptionLong}) <= 500`,
    ),
    check(
      'site_profiles_target_audience_len',
      sql`${t.targetAudience} IS NULL OR length(${t.targetAudience}) <= 120`,
    ),
    check(
      'site_profiles_pricing_model',
      sql`${t.pricingModel} IS NULL OR ${t.pricingModel} IN ('free','freemium','paid','trial')`,
    ),
    check(
      'site_profiles_founded_year',
      sql`${t.foundedYear} IS NULL OR (${t.foundedYear} >= 1900 AND ${t.foundedYear} <= 2100)`,
    ),
  ],
);
