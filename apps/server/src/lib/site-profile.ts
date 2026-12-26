import { z } from 'zod';

// One source of truth for what a site profile looks like coming in/out
// of the API. The DB has matching CHECK constraints — Zod is the
// friendlier first line that returns a 422 with a useful message
// instead of letting Postgres raise a generic "violates check
// constraint" error.

const trimmedString = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => (s === '' ? null : s))
    .nullable()
    .optional();

export const PRICING_MODELS = ['free', 'freemium', 'paid', 'trial'] as const;

const socialSchema = z
  .record(z.string(), z.string().url().or(z.literal('')))
  .nullable()
  .optional();

export const siteProfileSchema = z.object({
  product_name: trimmedString(120),
  tagline: trimmedString(80),
  one_liner: trimmedString(160),
  description_short: trimmedString(300),
  description_long: trimmedString(500),
  category: trimmedString(80),
  primary_url: z
    .string()
    .url()
    .or(z.literal('').transform(() => null))
    .nullable()
    .optional(),
  logo_url: z
    .string()
    .url()
    .or(z.literal('').transform(() => null))
    .nullable()
    .optional(),
  pricing_model: z.enum(PRICING_MODELS).nullable().optional(),
  starting_price_usd: z.number().nonnegative().nullable().optional(),
  target_audience: trimmedString(120),
  key_features: z.array(z.string().trim().min(1).max(120)).max(5).nullable().optional(),
  social: socialSchema,
  founded_year: z.number().int().min(1900).max(2100).nullable().optional(),
  notes_md: z.string().max(20000).nullable().optional(),
});

export type SiteProfileInput = z.infer<typeof siteProfileSchema>;
