import { z } from 'zod';

export const emailProviderSchema = z.enum(['resend', 'cloudflare_email']);
export const emailDirectionSchema = z.enum(['send', 'receive']);
export const emailAddressSchema = z.string().trim().email().max(320);
export const emailReceiveAddressStatusSchema = z.enum([
  'draft',
  'pending_provider',
  'active',
  'error',
  'disabled',
]);
const EMAIL_RETURN_BASE = 'https://arcops.local';

function normalizeSafeRelativePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2_048 || !trimmed.startsWith('/') || trimmed.includes('\\')) {
    return null;
  }
  try {
    const url = new URL(trimmed, EMAIL_RETURN_BASE);
    if (url.origin !== EMAIL_RETURN_BASE) return null;
    // Reject protocol-relative paths both before and after WHATWG dot-segment
    // normalization (e.g. `/.//evil.example` -> `//evil.example`).
    if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

export const emailReturnToSchema = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .refine((value) => normalizeSafeRelativePath(value) !== null);

export type EmailProviderName = z.infer<typeof emailProviderSchema>;
export type EmailDirection = z.infer<typeof emailDirectionSchema>;
export type EmailReceiveAddressStatus = z.infer<typeof emailReceiveAddressStatusSchema>;

export type PreviousEmailWebhookSecret = {
  webhookId?: string;
  signingSecret: string;
  expiresAt: string;
};

export const emailChannelInputSchema = z
  .object({
    connection_uid: z.string().trim().min(5).max(100).optional(),
    address: emailAddressSchema,
    account_id: z.string().trim().min(1).max(100).optional(),
    zone_id: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const emailChannelPlanInputSchema = z
  .object({
    connection_uid: z.string().trim().min(5).max(100).optional(),
  })
  .strict();

// Clients only ever submit a local prefix when adding a receiving address; the
// server constructs the full address from the prefix + the channel's
// authoritative domain, so a client can never inject a foreign domain.
export const emailReceiveAddressInputSchema = z
  .object({
    local_part: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9._+-]*$/i, 'Invalid address prefix.'),
  })
  .strict();

export const emailReceiveAddressDesiredSchema = z
  .object({
    desired_enabled: z.boolean(),
  })
  .strict();

export const emailProvisionInputSchema = z
  .object({
    plan_hash: z.string().regex(/^[a-f0-9]{64}$/),
    plan_expires_at: z.string().datetime({ offset: true }),
    confirm: z.literal(true),
    replace_existing_route: z.boolean().optional().default(false),
    connection_uid: z.string().trim().min(5).max(100).optional(),
  })
  .strict();

export const legacyEmailAdoptionSchema = z
  .object({
    source_site_id: z.number().int().positive(),
    shared_site_ids: z.array(z.number().int().positive()).min(1).max(100),
    confirm: z.literal(true),
  })
  .strict();

export type EmailChannelInput = z.infer<typeof emailChannelInputSchema>;

export type EmailCredentialBundle = {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  scope: string[];
  expiresAt?: string;
  accountId?: string;
  webhookId?: string;
  webhookSigningSecret?: string;
  previousWebhookSecrets?: PreviousEmailWebhookSecret[];
};

export type OAuthTokenBundle = EmailCredentialBundle;

export type ApiTokenBundle = EmailCredentialBundle & {
  tokenType: 'Bearer';
};

export type EmailWebhookCredentialBundle = {
  kind: 'webhook_only';
  webhookId?: string;
  webhookSigningSecret: string;
  previousWebhookSecrets?: PreviousEmailWebhookSecret[];
};

export class EmailIntegrationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
    this.name = 'EmailIntegrationError';
  }
}

export function emailV2Enabled(): boolean {
  return process.env.EMAIL_INTEGRATION_V2_ENABLED === '1';
}

export function provisioningWritesEnabled(): boolean {
  return process.env.EMAIL_PROVISIONING_WRITES_ENABLED === '1';
}

export function providerOAuthEnabled(provider: EmailProviderName): boolean {
  const key =
    provider === 'resend' ? 'EMAIL_OAUTH_RESEND_ENABLED' : 'EMAIL_OAUTH_CLOUDFLARE_ENABLED';
  return process.env[key] === '1';
}

export function normalizeEmailAddress(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeEmailReturnTo(
  value: unknown,
  fallback = '/settings/integrations',
): string {
  if (typeof value !== 'string') return fallback;
  return normalizeSafeRelativePath(value) ?? fallback;
}

export function domainFromEmail(value: string): string {
  const address = normalizeEmailAddress(value);
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) {
    throw new EmailIntegrationError('invalid_email_address', 'A valid email address is required.');
  }
  return address.slice(at + 1);
}

export function assertV2Enabled(): void {
  if (!emailV2Enabled()) {
    throw new EmailIntegrationError(
      'email_integration_v2_disabled',
      'Email Integration v2 is not enabled.',
      503,
    );
  }
}
