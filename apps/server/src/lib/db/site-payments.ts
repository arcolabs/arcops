import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { siteIntegrations, sites } from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import type { NormalizedPaymentEvent, PaymentProviderName } from '@/lib/payments/contracts';
import { ingestPaymentBatch } from '@/lib/payments/ingest';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';
import type { TenantScope } from './internal';

export type SitePaymentsStoredConfig = {
  webhookSecret: string;
  defaultProvider: PaymentProviderName;
};

export type SitePaymentsStats = {
  total_charges: number;
  external_charges: number;
  gross_cents: number;
  attributed_customers: number;
  total_customers: number;
};

export type SitePaymentsState = {
  connected: boolean;
  status: string;
  provider: PaymentProviderName;
  webhook_url: string;
  ingest_url: string;
  secret_hint: string | null;
  credential_version: number;
  stats: SitePaymentsStats;
  updated_at: string | null;
};

function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return '••••••••';
  return `••••${secret.slice(-4)}`;
}

export function generatePaymentWebhookSecret(): string {
  return `pay_whsec_${crypto.randomBytes(24).toString('hex')}`;
}

export function parseStoredPaymentsConfig(
  encryptedConfig: string | null | undefined,
  keyId: string | null | undefined,
): SitePaymentsStoredConfig | null {
  if (!encryptedConfig) return null;
  const plain = decrypt(encryptedConfig, keyId);
  if (!plain) return null;
  try {
    const parsed = JSON.parse(plain) as Partial<SitePaymentsStoredConfig>;
    if (typeof parsed.webhookSecret === 'string' && parsed.webhookSecret.trim()) {
      return {
        webhookSecret: parsed.webhookSecret.trim(),
        defaultProvider: (parsed.defaultProvider as PaymentProviderName) || 'oxapay',
      };
    }
  } catch {
    // Fallback if plain string was stored directly
    if (plain.trim()) {
      return { webhookSecret: plain.trim(), defaultProvider: 'oxapay' };
    }
  }
  return null;
}

async function querySitePaymentStats(ctx: TenantScope, siteId: number): Promise<SitePaymentsStats> {
  const rows = await ctx.exec<{
    total_charges: number | string;
    external_charges: number | string;
    gross_cents: number | string;
    attributed_customers: number | string;
    total_customers: number | string;
  }>(sql`
    SELECT
      (SELECT COUNT(*)::int FROM stripe_charges
        WHERE site_id = ${siteId} AND status = 'succeeded') AS total_charges,
      (SELECT COUNT(*)::int FROM stripe_charges
        WHERE site_id = ${siteId} AND status = 'succeeded'
          AND stripe_charge_id LIKE '%:%') AS external_charges,
      (SELECT COALESCE(SUM(amount_cents), 0)::bigint FROM stripe_charges
        WHERE site_id = ${siteId} AND status = 'succeeded') AS gross_cents,
      (SELECT COUNT(*)::int FROM stripe_customers
        WHERE site_id = ${siteId} AND first_visitor_id IS NOT NULL) AS attributed_customers,
      (SELECT COUNT(*)::int FROM stripe_customers
        WHERE site_id = ${siteId}) AS total_customers
  `);
  const row = rows[0];
  return {
    total_charges: Number(row?.total_charges ?? 0),
    external_charges: Number(row?.external_charges ?? 0),
    gross_cents: Number(row?.gross_cents ?? 0),
    attributed_customers: Number(row?.attributed_customers ?? 0),
    total_customers: Number(row?.total_customers ?? 0),
  };
}

export async function getSitePaymentsState(
  ctx: TenantScope,
  siteId: number,
  baseUrl: string,
): Promise<SitePaymentsState> {
  await ctx.assertSiteInOrg(siteId);
  const cleanBase = baseUrl.replace(/\/+$/, '') || resolveRuntimeOrigin();
  const webhookUrl = `${cleanBase}/api/payments/webhook/${siteId}`;
  const ingestUrl = `${cleanBase}/api/sites/${siteId}/payments/ingest`;

  const [integration] = await ctx.db
    .select()
    .from(siteIntegrations)
    .where(
      and(
        eq(siteIntegrations.orgId, ctx.orgId),
        eq(siteIntegrations.siteId, siteId),
        eq(siteIntegrations.providerType, 'payments'),
      ),
    )
    .limit(1);

  const stats = await querySitePaymentStats(ctx, siteId);
  const decoded = integration
    ? parseStoredPaymentsConfig(integration.encryptedConfig, integration.ciphertextKeyId)
    : null;

  const isActive = Boolean(integration && integration.status === 'active' && decoded);
  const hasExternalCharges = stats.external_charges > 0;

  return {
    connected: isActive || hasExternalCharges,
    status: integration?.status ?? (hasExternalCharges ? 'active' : 'unconfigured'),
    provider:
      decoded?.defaultProvider ?? ((integration?.provider as PaymentProviderName) || 'oxapay'),
    webhook_url: webhookUrl,
    ingest_url: ingestUrl,
    secret_hint: decoded ? maskSecret(decoded.webhookSecret) : null,
    credential_version: integration?.credentialVersion ?? 1,
    stats,
    updated_at: integration?.updatedAt?.toISOString() ?? null,
  };
}

export async function provisionSitePaymentsSecret(
  ctx: TenantScope,
  siteId: number,
  input: {
    provider?: PaymentProviderName;
    customSecret?: string;
    baseUrl: string;
  },
): Promise<{ payments: SitePaymentsState; secret: string }> {
  await ctx.assertSiteInOrg(siteId);
  const provider: PaymentProviderName = input.provider ?? 'oxapay';
  const secret = input.customSecret?.trim() || generatePaymentWebhookSecret();
  const payloadJson = JSON.stringify({
    webhookSecret: secret,
    defaultProvider: provider,
  } satisfies SitePaymentsStoredConfig);

  const ciphertext = encrypt(payloadJson);
  const keyId = currentCiphertextKeyId();
  const now = new Date();

  await ctx.db
    .insert(siteIntegrations)
    .values({
      orgId: ctx.orgId,
      siteId,
      providerType: 'payments',
      provider,
      encryptedConfig: ciphertext,
      ciphertextKeyId: keyId,
      credentialVersion: 1,
      status: 'active',
      lastHealthCheckAt: now,
      lastHealthStatus: 'ok',
      lastHealthError: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [siteIntegrations.siteId, siteIntegrations.providerType],
      targetWhere: sql`site_id IS NOT NULL`,
      set: {
        provider,
        encryptedConfig: ciphertext,
        ciphertextKeyId: keyId,
        credentialVersion: sql`${siteIntegrations.credentialVersion} + 1`,
        status: 'active',
        lastHealthCheckAt: now,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        updatedAt: now,
      },
    });

  const payments = await getSitePaymentsState(ctx, siteId, input.baseUrl);
  return { payments, secret };
}

export async function disableSitePayments(
  ctx: TenantScope,
  siteId: number,
  baseUrl: string,
): Promise<SitePaymentsState> {
  await ctx.assertSiteInOrg(siteId);
  const now = new Date();
  await ctx.db
    .update(siteIntegrations)
    .set({
      status: 'disabled',
      updatedAt: now,
    })
    .where(
      and(
        eq(siteIntegrations.orgId, ctx.orgId),
        eq(siteIntegrations.siteId, siteId),
        eq(siteIntegrations.providerType, 'payments'),
      ),
    );
  return getSitePaymentsState(ctx, siteId, baseUrl);
}

export async function ingestSitePayments(
  ctx: TenantScope,
  siteId: number,
  events: NormalizedPaymentEvent[],
) {
  await ctx.assertSiteInOrg(siteId);
  return ingestPaymentBatch(ctx.db, siteId, events);
}

export async function resolvePublicSitePaymentWebhookSource(
  db: DBOrTx,
  siteId: number,
): Promise<{
  siteId: number;
  orgId: string;
  integrationId: number;
  webhookSecret: string;
  defaultProvider: PaymentProviderName;
} | null> {
  const [row] = await db
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      integrationId: siteIntegrations.id,
      provider: siteIntegrations.provider,
      encryptedConfig: siteIntegrations.encryptedConfig,
      ciphertextKeyId: siteIntegrations.ciphertextKeyId,
      status: siteIntegrations.status,
    })
    .from(siteIntegrations)
    .innerJoin(
      sites,
      and(eq(sites.id, siteIntegrations.siteId), eq(sites.orgId, siteIntegrations.orgId)),
    )
    .where(
      and(
        eq(siteIntegrations.siteId, siteId),
        eq(siteIntegrations.providerType, 'payments'),
        eq(siteIntegrations.status, 'active'),
        sql`${sites.archivedAt} IS NULL`,
      ),
    )
    .limit(1);

  if (!row) return null;
  const parsed = parseStoredPaymentsConfig(row.encryptedConfig, row.ciphertextKeyId);
  if (!parsed) return null;
  return {
    siteId: row.siteId,
    orgId: row.orgId,
    integrationId: row.integrationId,
    webhookSecret: parsed.webhookSecret,
    defaultProvider: parsed.defaultProvider,
  };
}
