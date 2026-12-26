// src/lib/integrations/config-schemas.ts
//
// Per-provider zod schemas for the DECRYPTED plaintext config of a
// site_integrations row (P1 design §3.5). The DB column
// `encrypted_config` is a single AES-GCM ciphertext of JSON.stringify(config);
// read path = decrypt -> JSON.parse -> parseConfig(provider, raw).
//
// All provider schemas live here (not just email) so the S8a/S8c/S8d slices
// extend the dispatch table instead of re-inventing the file.

import { z } from 'zod';

// ── email (S8b) ────────────────────────────────────────────────────────
export const resendEmailConfig = z.object({
  apiKey: z.string().min(1), // outbound + received-email fetch
  signingSecret: z.string().min(1), // inbound webhook svix verification (whsec_…)
  fromDomain: z.string().min(1), // verified sending domain
});
export type ResendEmailConfig = z.infer<typeof resendEmailConfig>;

export const cloudflareEmailConfig = z.object({
  accountId: z.string().min(1),
  token: z.string().min(1),
  signingSecret: z.string().min(1), // per-site replacement for global INBOX_INGEST_SECRET
});
export type CloudflareEmailConfig = z.infer<typeof cloudflareEmailConfig>;

// ── payments (S8a) ─────────────────────────────────────────────────────
export const stripePaymentsConfig = z.object({
  secretKey: z.string().min(1), // restricted key
  webhookSecret: z.string().min(1),
});
export type StripePaymentsConfig = z.infer<typeof stripePaymentsConfig>;

// ── search console (S8c) ───────────────────────────────────────────────
export const googleGscConfig = z.object({
  refreshToken: z.string().min(1),
  googleEmail: z.string().email(),
  propertyUrl: z.string().min(1),
});
export type GoogleGscConfig = z.infer<typeof googleGscConfig>;

// ── notification (S8d) ─────────────────────────────────────────────────
export const larkNotificationConfig = z.object({
  webhookUrl: z.string().url(),
  secret: z.string().optional(),
});
export type LarkNotificationConfig = z.infer<typeof larkNotificationConfig>;

const SCHEMAS: Record<string, z.ZodType<unknown>> = {
  resend: resendEmailConfig,
  cloudflare_email: cloudflareEmailConfig,
  stripe: stripePaymentsConfig,
  google_gsc: googleGscConfig,
  lark: larkNotificationConfig,
};

// Dispatch by provider name. Throws IntegrationConfigError-shaped plain
// Errors with stable `integration_config_*` prefixes so callers can map
// them to structured API errors without importing zod internals.
export function parseConfig(provider: string, raw: unknown): unknown {
  const schema = SCHEMAS[provider];
  if (!schema) throw new Error(`integration_config_unknown_provider: ${provider}`);
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`integration_config_invalid: ${provider}: ${issues}`);
  }
  return result.data;
}
