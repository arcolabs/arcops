import crypto from 'node:crypto';
import { z } from 'zod';
import type { ChargeProductType, PlanInterval } from '@/lib/stripe-types';

export const PAYMENT_PROVIDERS = [
  'oxapay',
  'waffo',
  'paygate',
  'boomfi',
  'lemonsqueezy',
  'paddle',
  'polar',
  'creem',
  'stripe',
  'custom',
] as const;

export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];

export const PAYMENT_PRODUCT_TYPES = [
  'topup',
  'one_time',
  'subscription_new',
  'subscription_renewal',
  'subscription_proration',
] as const;

export const PAYMENT_EVENT_KINDS = [
  'charge',
  'refund',
  'subscription_active',
  'subscription_canceled',
] as const;

export type PaymentEventKind = (typeof PAYMENT_EVENT_KINDS)[number];

export type NormalizedPaymentEvent = {
  provider: PaymentProviderName;
  kind: PaymentEventKind;
  externalChargeId: string;
  externalRefundId: string | null;
  externalSubscriptionId: string | null;
  amountCents: number;
  currency: string;
  originalCurrency: string | null;
  amountUsdCents: number | null;
  productType: ChargeProductType;
  status: 'succeeded' | 'pending' | 'failed';
  interval: PlanInterval | null;
  intervalCount: number | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  canceledAt: Date | null;
  cancelAtPeriodEnd: boolean;
  reason: string | null;
  occurredAt: Date;
  customer: {
    externalCustomerId: string | null;
    userExternalId: string | null;
    accountExternalId: string | null;
    accountName: string | null;
    accountPlan: string | null;
    email: string | null;
    visitorId: string | null;
    sessionId: string | null;
  };
};

export type NormalizedPaymentParseResult =
  | { ok: true; items: NormalizedPaymentEvent[]; ignoredCount: number }
  | { ok: false; code: string; message: string; field?: string | null };

const customerInputSchema = z
  .object({
    id: z.string().trim().min(1).max(200).optional(),
    customer_id: z.string().trim().min(1).max(200).optional(),
    user_id: z.string().trim().min(1).max(200).optional(),
    account_id: z.string().trim().min(1).max(200).optional(),
    account_name: z.string().trim().min(1).max(200).optional(),
    account_plan: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().email().max(254).optional(),
    visitor_id: z.string().trim().min(1).max(200).optional(),
    session_id: z.string().trim().min(1).max(200).optional(),
  })
  .passthrough();

export const canonicalPaymentItemSchema = z
  .object({
    provider: z.string().trim().min(1).max(60).optional(),
    kind: z.enum(PAYMENT_EVENT_KINDS).optional(),
    external_charge_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    order_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    track_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    charge_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    external_refund_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    refund_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    external_subscription_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    subscription_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    amount_cents: z.number().int().min(0).max(100_000_000).optional(),
    amount_usd_cents: z.number().int().min(0).max(100_000_000).optional(),
    amount_usd: z.union([z.number().min(0).max(1_000_000), z.string().trim()]).optional(),
    amount: z.union([z.number().min(0).max(100_000_000), z.string().trim()]).optional(),
    value: z.union([z.number().min(0).max(1_000_000), z.string().trim()]).optional(),
    currency: z.string().trim().min(1).max(20).optional(),
    pay_currency: z.string().trim().min(1).max(20).optional(),
    product_type: z.enum(PAYMENT_PRODUCT_TYPES).optional(),
    status: z.string().trim().min(1).max(60).optional(),
    interval: z.string().trim().min(1).max(20).optional(),
    interval_count: z.number().int().min(1).max(365).optional(),
    current_period_start: z.union([z.string().trim(), z.number()]).optional(),
    current_period_end: z.union([z.string().trim(), z.number()]).optional(),
    canceled_at: z.union([z.string().trim(), z.number()]).optional(),
    cancel_at_period_end: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
    occurred_at: z.union([z.string().trim(), z.number()]).optional(),
    date: z.union([z.string().trim(), z.number()]).optional(),
    customer: customerInputSchema.optional(),
    customer_id: z.string().trim().min(1).max(200).optional(),
    user_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    account_id: z.union([z.string().trim().min(1).max(200), z.number()]).optional(),
    email: z.string().trim().max(254).optional(),
    visitor_id: z.string().trim().min(1).max(200).optional(),
    session_id: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(1_000).optional(),
    note: z.string().trim().max(1_000).optional(),
  })
  .passthrough();

export const paymentSecretProvisionSchema = z
  .object({
    action: z.enum(['provision_secret', 'rotate_secret']),
    provider: z.string().trim().min(1).max(60).optional(),
    webhook_secret: z.string().trim().min(8).max(500).optional(),
  })
  .strict();

function normalizeProvider(
  raw: string | undefined,
  fallback: PaymentProviderName = 'custom',
): PaymentProviderName {
  if (!raw) return fallback;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (cleaned === 'oxapay' || cleaned === 'oxa') return 'oxapay';
  if (cleaned === 'waffo') return 'waffo';
  if (cleaned === 'paygate' || cleaned === 'paygateto') return 'paygate';
  if (cleaned === 'boomfi' || cleaned === 'boomfixyz') return 'boomfi';
  if (cleaned === 'lemonsqueezy' || cleaned === 'lemon') return 'lemonsqueezy';
  if (cleaned === 'paddle') return 'paddle';
  if (cleaned === 'polar') return 'polar';
  if (cleaned === 'creem') return 'creem';
  if (cleaned === 'stripe') return 'stripe';
  return 'custom';
}

function parseStrictTimestamp(raw: string | number | undefined): Date | null {
  if (raw == null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (Number.isFinite(num) && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    if (num <= 0) return null;
    const ms = num < 10_000_000_000 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const d = new Date(trimmed);
  return Number.isFinite(d.getTime()) ? d : null;
}

function normalizePlanInterval(raw: string | undefined): PlanInterval | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (s === 'month' || s === 'monthly') return 'month';
  if (s === 'year' || s === 'yearly' || s === 'annual' || s === 'annually') return 'year';
  if (s === 'week' || s === 'weekly') return 'week';
  if (s === 'day' || s === 'daily') return 'day';
  return null;
}

function extractEmailCandidate(...candidates: Array<string | undefined | null>): string | null {
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.includes('@') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      return trimmed.slice(0, 254);
    }
    const match = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (match?.[0]) {
      return match[0].toLowerCase().slice(0, 254);
    }
  }
  return null;
}

function classifyPaymentStatus(
  rawStatus: string | undefined,
  kind: PaymentEventKind,
  isOxapayShape: boolean,
): 'succeeded' | 'pending' | 'failed' | 'ignore' | 'unsupported' {
  if (!rawStatus) return 'succeeded';
  const s = rawStatus.trim().toLowerCase();
  if (
    s === 'succeeded' ||
    s === 'paid' ||
    s === 'completed' ||
    s === 'complete' ||
    s === 'confirmed' ||
    s === 'settled' ||
    s === 'active' ||
    (kind === 'refund' && s === 'refunded') ||
    (kind === 'subscription_canceled' && (s === 'canceled' || s === 'cancelled'))
  ) {
    return 'succeeded';
  }
  if (
    s === 'waiting' ||
    s === 'paying' ||
    s === 'confirming' ||
    s === 'new' ||
    s === 'pending' ||
    s === 'processing'
  ) {
    return isOxapayShape ? 'ignore' : 'pending';
  }
  if (s === 'expired' || s === 'canceled' || s === 'cancelled' || s === 'underpaid') {
    return 'ignore';
  }
  if (s === 'failed' || s === 'declined') {
    return isOxapayShape ? 'ignore' : 'failed';
  }
  return 'unsupported';
}

function resolveMultiCurrencyAmounts(
  item: z.infer<typeof canonicalPaymentItemSchema>,
  isOxapayShape: boolean,
  kind: PaymentEventKind,
): {
  amountCents: number;
  currency: string;
  originalCurrency: string | null;
  amountUsdCents: number | null;
} | null {
  const rawCurrency = item.currency?.trim().toLowerCase() ?? null;
  const rawPayCurrency = item.pay_currency?.trim().toLowerCase() ?? null;
  const originalCurrency = rawPayCurrency ?? rawCurrency ?? null;

  const explicitUsdCents =
    typeof item.amount_usd_cents === 'number' && Number.isInteger(item.amount_usd_cents)
      ? item.amount_usd_cents
      : item.amount_usd !== undefined &&
          Number.isFinite(Number(item.amount_usd)) &&
          Number(item.amount_usd) >= 0
        ? Math.round(Number(item.amount_usd) * 100)
        : null;

  const currencyUpper = (item.currency ?? 'USD').trim().toUpperCase();
  const isUsdPegged =
    currencyUpper === 'USD' ||
    currencyUpper === 'USDT' ||
    currencyUpper === 'USDC' ||
    currencyUpper === 'DAI';

  if (isOxapayShape) {
    // OxaPay invoice callbacks carry `amount` in the invoice pricing currency
    // (when USD-pegged) or `value` (fiat USD value for crypto-denominated callbacks).
    // Never treat a non-USD crypto `amount` (e.g. TRX/POL/BTC) as USD when `value` is absent.
    if (typeof item.amount_cents === 'number' && Number.isInteger(item.amount_cents)) {
      const currency = rawCurrency ?? 'usd';
      return {
        amountCents: item.amount_cents,
        currency,
        originalCurrency,
        amountUsdCents: explicitUsdCents ?? (currency === 'usd' ? item.amount_cents : null),
      };
    }
    if (isUsdPegged && item.amount !== undefined) {
      const n = Number(item.amount);
      if (Number.isFinite(n) && n >= 0) {
        const cents = Math.round(n * 100);
        return {
          amountCents: cents,
          currency: 'usd',
          originalCurrency,
          amountUsdCents: explicitUsdCents ?? cents,
        };
      }
    }
    if (item.value !== undefined) {
      const v = Number(item.value);
      if (Number.isFinite(v) && v >= 0) {
        const cents = Math.round(v * 100);
        return {
          amountCents: cents,
          currency: 'usd',
          originalCurrency,
          amountUsdCents: explicitUsdCents ?? cents,
        };
      }
    }
    if (explicitUsdCents !== null) {
      return {
        amountCents: explicitUsdCents,
        currency: 'usd',
        originalCurrency,
        amountUsdCents: explicitUsdCents,
      };
    }
    return null;
  }

  // Canonical multi-currency path: preserve original non-USD currency (EUR, CNY, GBP, etc.)
  const currency = rawCurrency || 'usd';
  if (typeof item.amount_cents === 'number' && Number.isInteger(item.amount_cents)) {
    return {
      amountCents: item.amount_cents,
      currency,
      originalCurrency: originalCurrency ?? currency,
      amountUsdCents: explicitUsdCents ?? (currency === 'usd' ? item.amount_cents : null),
    };
  }
  if (item.amount !== undefined) {
    const n = Number(item.amount);
    if (Number.isFinite(n) && n >= 0) {
      const cents = Math.round(n * 100);
      return {
        amountCents: cents,
        currency,
        originalCurrency: originalCurrency ?? currency,
        amountUsdCents: explicitUsdCents ?? (currency === 'usd' ? cents : null),
      };
    }
  }
  if (item.value !== undefined) {
    const v = Number(item.value);
    if (Number.isFinite(v) && v >= 0) {
      const cents = Math.round(v * 100);
      return {
        amountCents: cents,
        currency,
        originalCurrency: originalCurrency ?? currency,
        amountUsdCents: explicitUsdCents ?? (currency === 'usd' ? cents : null),
      };
    }
  }
  if (explicitUsdCents !== null) {
    return {
      amountCents: explicitUsdCents,
      currency: rawCurrency ?? 'usd',
      originalCurrency: originalCurrency ?? 'usd',
      amountUsdCents: explicitUsdCents,
    };
  }
  if (kind === 'subscription_canceled') {
    return {
      amountCents: 0,
      currency,
      originalCurrency: originalCurrency ?? currency,
      amountUsdCents: explicitUsdCents ?? (currency === 'usd' ? 0 : null),
    };
  }
  return null;
}

function normalizeSinglePaymentItem(
  rawItem: unknown,
  defaultProvider: PaymentProviderName = 'custom',
):
  | { status: 'ok'; event: NormalizedPaymentEvent }
  | { status: 'ignored' }
  | { status: 'error'; code: string; message: string; field?: string | null } {
  const parsed = canonicalPaymentItemSchema.safeParse(rawItem);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      status: 'error',
      code: 'invalid_payment_payload',
      message: issue?.message ?? 'Invalid payment event payload.',
      field: issue?.path.join('.') || null,
    };
  }

  const data = parsed.data;
  const isOxapayShape =
    Boolean(data.track_id) ||
    Boolean(data.pay_currency) ||
    data.provider?.toLowerCase() === 'oxapay' ||
    (rawItem != null &&
      typeof rawItem === 'object' &&
      'module_name' in rawItem &&
      String((rawItem as Record<string, unknown>).module_name).toLowerCase() === 'oxapay');

  const provider = normalizeProvider(data.provider, isOxapayShape ? 'oxapay' : defaultProvider);
  const kind: PaymentEventKind = data.kind ?? 'charge';

  const normalizedStatus = classifyPaymentStatus(data.status, kind, isOxapayShape);
  if (normalizedStatus === 'ignore') {
    return { status: 'ignored' };
  }
  if (normalizedStatus === 'unsupported') {
    return {
      status: 'error',
      code: 'unsupported_payment_status',
      message: `Unsupported payment status: ${data.status ?? 'unknown'}.`,
      field: 'status',
    };
  }

  const rawOccurredAt = data.occurred_at ?? data.date;
  if (rawOccurredAt == null || (typeof rawOccurredAt === 'string' && rawOccurredAt.trim() === '')) {
    return {
      status: 'error',
      code: 'missing_occurred_at',
      message: 'occurred_at is required (ISO 8601 timestamp or unix epoch).',
      field: 'occurred_at',
    };
  }
  const occurredAt = parseStrictTimestamp(rawOccurredAt);
  if (!occurredAt) {
    return {
      status: 'error',
      code: 'invalid_occurred_at',
      message: 'occurred_at must be a valid ISO 8601 timestamp or unix epoch.',
      field: 'occurred_at',
    };
  }

  const rawSubId = data.external_subscription_id ?? data.subscription_id;
  const externalSubscriptionId =
    rawSubId != null && String(rawSubId).trim() !== ''
      ? String(rawSubId).trim().slice(0, 200)
      : null;

  const isSubscriptionEvent = kind === 'subscription_active' || kind === 'subscription_canceled';
  if (isSubscriptionEvent && !externalSubscriptionId) {
    return {
      status: 'error',
      code: 'missing_external_subscription_id',
      message: 'external_subscription_id (or subscription_id) is required for subscription events.',
      field: 'external_subscription_id',
    };
  }

  let interval: PlanInterval | null = null;
  let intervalCount: number | null = null;
  if (kind === 'subscription_active') {
    interval = normalizePlanInterval(data.interval);
    if (!interval) {
      return {
        status: 'error',
        code: 'invalid_subscription_interval',
        message: 'interval (day, week, month, or year) is required for subscription_active.',
        field: 'interval',
      };
    }
    intervalCount = data.interval_count ?? 1;
  } else if (kind === 'subscription_canceled' && data.interval) {
    interval = normalizePlanInterval(data.interval);
    intervalCount = data.interval_count ?? 1;
  }

  const rawChargeId = data.external_charge_id ?? data.charge_id ?? data.order_id ?? data.track_id;
  const externalChargeId =
    rawChargeId != null && String(rawChargeId).trim() !== ''
      ? String(rawChargeId).trim().slice(0, 200)
      : isSubscriptionEvent && externalSubscriptionId
        ? externalSubscriptionId
        : '';

  if (!externalChargeId) {
    return {
      status: 'error',
      code: 'missing_external_charge_id',
      message: 'external_charge_id (or order_id / track_id) is required.',
      field: 'external_charge_id',
    };
  }

  const rawRefundId = data.external_refund_id ?? data.refund_id;
  const externalRefundId =
    rawRefundId != null && String(rawRefundId).trim() !== ''
      ? String(rawRefundId).trim().slice(0, 200)
      : null;

  if (kind === 'refund' && !externalRefundId) {
    return {
      status: 'error',
      code: 'missing_external_refund_id',
      message:
        'external_refund_id (or refund_id) is required for refund events to prevent partial refund collisions.',
      field: 'external_refund_id',
    };
  }

  if (kind === 'charge' && !data.product_type && !isOxapayShape) {
    return {
      status: 'error',
      code: 'missing_product_type',
      message:
        'product_type is required for charge events (topup, one_time, subscription_new, subscription_renewal, or subscription_proration).',
      field: 'product_type',
    };
  }

  const productType: ChargeProductType =
    data.product_type ??
    (isSubscriptionEvent ? 'subscription_new' : isOxapayShape ? 'topup' : 'one_time');

  const resolvedAmounts = resolveMultiCurrencyAmounts(data, isOxapayShape, kind);
  if (
    !resolvedAmounts ||
    resolvedAmounts.amountCents < 0 ||
    resolvedAmounts.amountCents > 100_000_000
  ) {
    return {
      status: 'error',
      code: 'invalid_amount',
      message: 'Valid non-negative amount_cents or amount is required.',
      field: 'amount_cents',
    };
  }

  const userExternalIdRaw = data.customer?.user_id ?? data.user_id;
  const userExternalId =
    userExternalIdRaw != null && String(userExternalIdRaw).trim() !== ''
      ? String(userExternalIdRaw).trim().slice(0, 200)
      : null;

  const accountExternalIdRaw = data.customer?.account_id ?? data.account_id;
  const accountExternalId =
    accountExternalIdRaw != null && String(accountExternalIdRaw).trim() !== ''
      ? String(accountExternalIdRaw).trim().slice(0, 200)
      : null;

  const externalCustomerIdRaw = data.customer?.id ?? data.customer?.customer_id ?? data.customer_id;
  const externalCustomerId =
    externalCustomerIdRaw != null && String(externalCustomerIdRaw).trim() !== ''
      ? String(externalCustomerIdRaw).trim().slice(0, 200)
      : null;

  const email = extractEmailCandidate(
    data.customer?.email,
    data.email,
    data.description,
    data.note,
  );

  const visitorId = (data.customer?.visitor_id ?? data.visitor_id)?.trim() || null;
  const sessionId = (data.customer?.session_id ?? data.session_id)?.trim() || null;

  const currentPeriodStart = parseStrictTimestamp(data.current_period_start);
  const currentPeriodEnd = parseStrictTimestamp(data.current_period_end);
  const canceledAt =
    parseStrictTimestamp(data.canceled_at) ??
    (kind === 'subscription_canceled' ? occurredAt : null);

  return {
    status: 'ok',
    event: {
      provider,
      kind,
      externalChargeId,
      externalRefundId,
      externalSubscriptionId,
      amountCents: resolvedAmounts.amountCents,
      currency: resolvedAmounts.currency,
      originalCurrency: resolvedAmounts.originalCurrency,
      amountUsdCents: resolvedAmounts.amountUsdCents,
      productType,
      status: normalizedStatus,
      interval,
      intervalCount,
      currentPeriodStart,
      currentPeriodEnd,
      canceledAt,
      cancelAtPeriodEnd: data.cancel_at_period_end === true,
      reason: data.reason?.trim() || null,
      occurredAt,
      customer: {
        externalCustomerId,
        userExternalId,
        accountExternalId,
        accountName: data.customer?.account_name?.trim() || null,
        accountPlan: data.customer?.account_plan?.trim() || null,
        email,
        visitorId,
        sessionId,
      },
    },
  };
}

export function parsePaymentIngestPayload(
  body: unknown,
  defaultProvider: PaymentProviderName = 'custom',
): NormalizedPaymentParseResult {
  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      code: 'invalid_payment_payload',
      message: 'Request body must be a JSON object.',
    };
  }

  const envelope = body as Record<string, unknown>;
  const rawList = Array.isArray(envelope.events)
    ? envelope.events
    : Array.isArray(body)
      ? body
      : [body];

  if (rawList.length === 0) {
    return {
      ok: false,
      code: 'empty_payment_batch',
      message: 'At least one payment event is required.',
      field: 'events',
    };
  }
  if (rawList.length > 500) {
    return {
      ok: false,
      code: 'batch_too_large',
      message: 'A single request may ingest at most 500 payment events.',
      field: 'events',
    };
  }

  const envelopeProvider =
    typeof envelope.provider === 'string'
      ? normalizeProvider(envelope.provider, defaultProvider)
      : defaultProvider;

  const items: NormalizedPaymentEvent[] = [];
  let ignoredCount = 0;

  for (let i = 0; i < rawList.length; i++) {
    const res = normalizeSinglePaymentItem(rawList[i], envelopeProvider);
    if (res.status === 'ignored') {
      ignoredCount += 1;
      continue;
    }
    if (res.status === 'error') {
      return {
        ok: false,
        code: res.code,
        message: res.message,
        field: res.field ? (rawList.length > 1 ? `events.${i}.${res.field}` : res.field) : null,
      };
    }
    items.push(res.event);
  }

  return { ok: true, items, ignoredCount };
}

export function detectPaymentProviderFromChargeId(
  stripeChargeId: string | null | undefined,
): PaymentProviderName {
  if (!stripeChargeId) return 'stripe';
  const lower = stripeChargeId.toLowerCase();
  for (const p of PAYMENT_PROVIDERS) {
    if (p !== 'stripe' && lower.startsWith(`${p}:`)) {
      return p;
    }
  }
  return 'stripe';
}

export function formatPaymentProviderLabel(provider: string | null | undefined): string {
  switch ((provider ?? 'stripe').toLowerCase()) {
    case 'oxapay':
      return 'OxaPay';
    case 'waffo':
      return 'Waffo';
    case 'paygate':
      return 'PayGate';
    case 'boomfi':
      return 'BoomFi';
    case 'lemonsqueezy':
      return 'Lemon Squeezy';
    case 'paddle':
      return 'Paddle';
    case 'polar':
      return 'Polar';
    case 'creem':
      return 'Creem';
    case 'custom':
      return 'Custom';
    default:
      return 'Stripe';
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const DEFAULT_HMAC_REPLAY_WINDOW_SECS = 300;

/**
 * Verifies inbound payment webhook authentication. Supports:
 *   1. `Authorization: Bearer <secret>` or `x-arcops-secret: <secret>`
 *   2. `x-arcops-signature` + `x-arcops-timestamp`: HMAC-SHA256 hex digest of
 *      `${timestamp}.${rawBody}` within ±300s replay window
 *   3. `hmac` / `x-oxapay-hmac`: OxaPay native HMAC-SHA512 hex digest of raw body
 */
export function verifyPaymentWebhookAuth(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string | null | undefined,
  options?: { nowMs?: number; maxSkewSecs?: number },
): boolean {
  if (!secret || !secret.trim()) return false;
  const cleanSecret = secret.trim();

  const headerVal = (name: string): string | null => {
    const raw = headers[name] ?? headers[name.toLowerCase()];
    if (Array.isArray(raw)) return raw[0]?.trim() || null;
    return typeof raw === 'string' ? raw.trim() : null;
  };

  const authHeader = headerVal('authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token && timingSafeStringEqual(token, cleanSecret)) return true;
  }

  const directSecret = headerVal('x-arcops-secret');
  if (directSecret && timingSafeStringEqual(directSecret, cleanSecret)) {
    return true;
  }

  const sha256Sig = headerVal('x-arcops-signature');
  if (sha256Sig) {
    const tsHeader = headerVal('x-arcops-timestamp');
    if (!tsHeader) return false;
    const parsedTs = parseStrictTimestamp(tsHeader);
    if (!parsedTs) return false;
    const nowMs = options?.nowMs ?? Date.now();
    const maxSkewMs = (options?.maxSkewSecs ?? DEFAULT_HMAC_REPLAY_WINDOW_SECS) * 1000;
    if (Math.abs(nowMs - parsedTs.getTime()) > maxSkewMs) return false;

    const normalizedSig = sha256Sig.replace(/^sha256=/i, '').toLowerCase();
    const signedPayload = Buffer.concat([Buffer.from(`${tsHeader}.`, 'utf8'), rawBody]);
    const expected = crypto
      .createHmac('sha256', cleanSecret)
      .update(signedPayload)
      .digest('hex')
      .toLowerCase();
    if (timingSafeStringEqual(normalizedSig, expected)) return true;
  }

  const oxapayHmac = headerVal('hmac') ?? headerVal('x-oxapay-hmac');
  if (oxapayHmac) {
    const normalizedHmac = oxapayHmac.replace(/^sha512=/i, '').toLowerCase();
    const expected512 = crypto
      .createHmac('sha512', cleanSecret)
      .update(rawBody)
      .digest('hex')
      .toLowerCase();
    if (timingSafeStringEqual(normalizedHmac, expected512)) return true;
  }

  return false;
}
