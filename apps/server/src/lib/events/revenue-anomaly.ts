// revenue.anomaly — deterministic threshold cron (design §1/§6). Hourly.
//
// Checks per active site (covering Stripe AND all non-Stripe payment providers
// such as Waffo, OxaPay, PayGate, BoomFi via stripe_charges provider prefix):
//
//   revenue_zero_24h              site-wide gross succeeded volume dropped to 0
//                                 in the last 24h while the prior 7 days averaged
//                                 real revenue.
//   revenue_zero_24h:<provider>   a single payment provider dropped to $0 in the
//                                 last 24h while its prior 7d gross >= $50
//                                 (catches a 100% PayGate/Waffo/OxaPay/BoomFi
//                                 outage even when other providers still settle).
//   refund_spike_24h              >=3 succeeded refunds in 24h AND they erase
//                                 >=25% of trailing 30d gross ($100 floor).
//   webhook_silence_72h           a previously-chatty Stripe-configured site
//                                 received zero webhook events for 72h.
//
// Every fired anomaly carries {metric, threshold, window, observed} and routes
// critical revenue drops to sendOpsAlert (with real site.domain).
import { and, desc, eq, gte, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';

import type { DBOrTx } from '@/db/types';
import { systemDb as db } from '@/lib/db/tenant';
import {
  outboundEvents,
  sites,
  stripeCharges,
  stripeRefunds,
  stripeWebhookEvents,
} from '@/db/schema';
import { sendOpsAlert } from '@/lib/ops-alerts';
import { resolveDetectedOpsIssue, upsertDetectedOpsIssue } from '@/lib/ops-issues';
import { formatPaymentProviderLabel } from '@/lib/payments/contracts';
import { emitEvent } from './emit';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const COOLDOWN_MS = DAY_MS;
const ZERO_24H_PREV7D_FLOOR_CENTS = 5_000; // $50 USD
const NON_USD_MIN_PREV7D_CHARGES = 3; // Avoid conflating non-USD minor units (CNY/JPY/etc.) with USD cents
const REFUND_SPIKE_MIN_COUNT = 3;
const REFUND_SPIKE_RATIO = 0.25;
const REFUND_SPIKE_30D_FLOOR_CENTS = 10_000; // $100
const SILENCE_WINDOW_MS = 3 * DAY_MS;
const SILENCE_MIN_PRIOR_EVENTS = 3;

type SiteRow = { id: number; orgId: string; domain: string; hasStripeKey?: boolean };

const PROVIDER_EXPR_SQL = sql<string>`CASE WHEN position(':' in ${stripeCharges.stripeChargeId}) > 0 THEN lower(split_part(${stripeCharges.stripeChargeId}, ':', 1)) ELSE 'stripe' END`;
const CURRENCY_EXPR_SQL = sql<string>`lower(COALESCE(NULLIF(trim(${stripeCharges.currency}), ''), 'usd'))`;
const REFUND_CURRENCY_EXPR_SQL = sql<string>`CASE WHEN ${stripeCharges.id} IS NULL OR NULLIF(trim(${stripeCharges.currency}), '') IS NULL THEN 'unknown' ELSE lower(trim(${stripeCharges.currency})) END`;

async function anomalyRecentlyEmitted(
  siteId: number,
  metric: string,
  now: Date,
  conn: DBOrTx = db,
): Promise<boolean> {
  const [row] = await conn
    .select({ id: outboundEvents.id })
    .from(outboundEvents)
    .where(
      and(
        eq(outboundEvents.eventType, 'revenue.anomaly'),
        eq(outboundEvents.siteId, siteId),
        gte(outboundEvents.createdAt, new Date(now.getTime() - COOLDOWN_MS)),
        sql`${outboundEvents.payloadJson}->>'metric' = ${metric}`,
      ),
    )
    .limit(1);
  return row != null;
}

async function grossCentsByCurrency(
  siteId: number,
  from: Date,
  to: Date,
  conn: DBOrTx = db,
): Promise<Map<string, number>> {
  const rows = await conn
    .select({
      currency: CURRENCY_EXPR_SQL,
      total: sql<number>`COALESCE(SUM(CASE WHEN ${stripeCharges.amountCents} > 0 THEN ${stripeCharges.amountCents} ELSE 0 END), 0)::int`,
    })
    .from(stripeCharges)
    .where(
      and(
        eq(stripeCharges.siteId, siteId),
        eq(stripeCharges.status, 'succeeded'),
        gte(stripeCharges.capturedAt, from),
        lt(stripeCharges.capturedAt, to),
      ),
    )
    .groupBy(CURRENCY_EXPR_SQL);

  const map = new Map<string, number>();
  for (const row of rows) {
    const currency = String(row.currency || 'usd').toLowerCase();
    map.set(currency, (map.get(currency) ?? 0) + Number(row.total ?? 0));
  }
  return map;
}

export type RefundSpikeEvaluation = {
  firing: boolean;
  currency: string;
  refundCount: number;
  refundCents: number;
  gross30dCents: number;
  formattedRefund: string;
  formattedGross30d: string;
  threshold: string;
  observed: string;
  summary: string;
};

async function evaluateSiteRefundSpike(
  siteId: number,
  dayAgo: Date,
  thirtyDaysAgo: Date,
  now: Date,
  conn: DBOrTx = db,
): Promise<RefundSpikeEvaluation> {
  const refundRows = await conn
    .select({
      currency: REFUND_CURRENCY_EXPR_SQL,
      n: sql<number>`COUNT(*)::int`,
      total: sql<number>`COALESCE(SUM(${stripeRefunds.amountCents}), 0)::int`,
    })
    .from(stripeRefunds)
    .leftJoin(
      stripeCharges,
      and(
        eq(stripeCharges.siteId, stripeRefunds.siteId),
        eq(stripeCharges.stripeChargeId, stripeRefunds.stripeChargeId),
      ),
    )
    .where(
      and(
        eq(stripeRefunds.siteId, siteId),
        eq(stripeRefunds.kind, 'refund'),
        or(isNull(stripeRefunds.status), eq(stripeRefunds.status, 'succeeded')),
        gte(stripeRefunds.createdAt, dayAgo),
      ),
    )
    .groupBy(REFUND_CURRENCY_EXPR_SQL);

  const normalizedRefunds = refundRows.map((row) => ({
    currency: String(row.currency ?? 'usd').toLowerCase(),
    count: Number(row.n ?? 0),
    total: Number(row.total ?? 0),
  }));

  // Exclude refunds whose originating charge is missing/unknown currency from
  // USD/native currency ratio calculations so an unsynced non-USD refund can
  // never falsely inflate the USD refund ratio.
  const candidateBuckets = normalizedRefunds.filter(
    (r) => r.currency !== 'unknown' && r.count >= REFUND_SPIKE_MIN_COUNT,
  );
  if (candidateBuckets.length > 0) {
    const grossByCurrency = await grossCentsByCurrency(siteId, thirtyDaysAgo, now, conn);
    for (const bucket of candidateBuckets) {
      const gross30d = grossByCurrency.get(bucket.currency) ?? 0;
      const isUsd = bucket.currency === 'usd';
      const meetsFloor = isUsd ? gross30d >= REFUND_SPIKE_30D_FLOOR_CENTS : gross30d > 0;
      if (meetsFloor && bucket.total >= REFUND_SPIKE_RATIO * gross30d) {
        const formattedRefund = formatCurrencyAmount(bucket.total, bucket.currency);
        const formattedGross30d = formatCurrencyAmount(gross30d, bucket.currency);
        const threshold = isUsd
          ? `refunds_24h >= ${REFUND_SPIKE_MIN_COUNT} AND refund_cents_24h >= ${REFUND_SPIKE_RATIO} * gross_30d (USD floor ${REFUND_SPIKE_30D_FLOOR_CENTS})`
          : `refunds_24h >= ${REFUND_SPIKE_MIN_COUNT} AND refund_minor_24h >= ${REFUND_SPIKE_RATIO} * gross_30d (${bucket.currency.toUpperCase()})`;
        const observed = `currency=${bucket.currency} refund_count_24h=${bucket.count} refund_minor_24h=${bucket.total} gross_30d_minor=${gross30d}`;
        return {
          firing: true,
          currency: bucket.currency,
          refundCount: bucket.count,
          refundCents: bucket.total,
          gross30dCents: gross30d,
          formattedRefund,
          formattedGross30d,
          threshold,
          observed,
          summary: `${bucket.count} refunds totaling ${formattedRefund} in 24h reached >=25% of 30d gross (${formattedGross30d}).`,
        };
      }
    }
  }

  const totalCount = normalizedRefunds.reduce((acc, r) => acc + r.count, 0);
  const totalMinor = normalizedRefunds.reduce((acc, r) => acc + r.total, 0);
  return {
    firing: false,
    currency: normalizedRefunds[0]?.currency ?? 'usd',
    refundCount: totalCount,
    refundCents: totalMinor,
    gross30dCents: 0,
    formattedRefund: formatCurrencyAmount(totalMinor, normalizedRefunds[0]?.currency ?? 'usd'),
    formattedGross30d: formatCurrencyAmount(0, normalizedRefunds[0]?.currency ?? 'usd'),
    threshold: `refunds_24h >= ${REFUND_SPIKE_MIN_COUNT} AND refund_24h >= ${REFUND_SPIKE_RATIO} * gross_30d`,
    observed: `refund_count_24h=${totalCount} refund_minor_24h=${totalMinor}`,
    summary: `Refund rate within normal bounds (refund_count_24h=${totalCount}, refund_minor_24h=${totalMinor}).`,
  };
}

export type ProviderGrossRow = {
  provider: string;
  currency?: string;
  gross24hCents: number;
  grossPrev7dCents: number;
  count24h?: number;
  countPrev7d?: number;
};

export type EvaluatedProviderDrop = {
  provider: string;
  currency: string;
  isUsd: boolean;
  gross24hCents: number;
  grossPrev7dCents: number;
  count24h: number;
  countPrev7d: number;
  formattedPrev7d: string;
  threshold: string;
  observed: string;
};

function formatCurrencyAmount(minorUnits: number, currency: string): string {
  const code = currency.toUpperCase();
  if (code === 'USD') return `$${(minorUnits / 100).toFixed(2)} USD`;
  return `${(minorUnits / 100).toFixed(2)} ${code}`;
}

export async function grossCentsByProvider(
  siteId: number,
  dayAgo: Date,
  eightDaysAgo: Date,
  now: Date,
  conn: DBOrTx = db,
): Promise<ProviderGrossRow[]> {
  // Bind ISO strings with explicit ::timestamptz casts inside raw SQL CASE
  // expressions: Drizzle raw sql`` template tags cannot serialize Date objects
  // directly through postgres-js under Bun (ERR_INVALID_ARG_TYPE).
  // Group by (provider, currency) so non-USD charges (CNY/EUR/JPY/etc.) are
  // never summed directly as USD cents.
  const dayAgoIso = dayAgo.toISOString();
  const eightDaysAgoIso = eightDaysAgo.toISOString();
  const nowIso = now.toISOString();
  const rows = await conn
    .select({
      provider: PROVIDER_EXPR_SQL,
      currency: CURRENCY_EXPR_SQL,
      gross24h: sql<number>`COALESCE(SUM(CASE WHEN ${stripeCharges.capturedAt} >= ${dayAgoIso}::timestamptz AND ${stripeCharges.capturedAt} < ${nowIso}::timestamptz AND ${stripeCharges.amountCents} > 0 THEN ${stripeCharges.amountCents} ELSE 0 END), 0)::int`,
      grossPrev7d: sql<number>`COALESCE(SUM(CASE WHEN ${stripeCharges.capturedAt} >= ${eightDaysAgoIso}::timestamptz AND ${stripeCharges.capturedAt} < ${dayAgoIso}::timestamptz AND ${stripeCharges.amountCents} > 0 THEN ${stripeCharges.amountCents} ELSE 0 END), 0)::int`,
      count24h: sql<number>`COALESCE(SUM(CASE WHEN ${stripeCharges.capturedAt} >= ${dayAgoIso}::timestamptz AND ${stripeCharges.capturedAt} < ${nowIso}::timestamptz AND ${stripeCharges.amountCents} > 0 THEN 1 ELSE 0 END), 0)::int`,
      countPrev7d: sql<number>`COALESCE(SUM(CASE WHEN ${stripeCharges.capturedAt} >= ${eightDaysAgoIso}::timestamptz AND ${stripeCharges.capturedAt} < ${dayAgoIso}::timestamptz AND ${stripeCharges.amountCents} > 0 THEN 1 ELSE 0 END), 0)::int`,
    })
    .from(stripeCharges)
    .where(
      and(
        eq(stripeCharges.siteId, siteId),
        eq(stripeCharges.status, 'succeeded'),
        gte(stripeCharges.capturedAt, eightDaysAgo),
        lt(stripeCharges.capturedAt, now),
      ),
    )
    .groupBy(PROVIDER_EXPR_SQL, CURRENCY_EXPR_SQL);

  return rows.map((row) => ({
    provider: String(row.provider || 'stripe').toLowerCase(),
    currency: String(row.currency || 'usd').toLowerCase(),
    gross24hCents: Number(row.gross24h ?? 0),
    grossPrev7dCents: Number(row.grossPrev7d ?? 0),
    count24h: Number(row.count24h ?? 0),
    countPrev7d: Number(row.countPrev7d ?? 0),
  }));
}

export function evaluateProviderRevenueDrops(
  rows: readonly ProviderGrossRow[],
  floorCents = ZERO_24H_PREV7D_FLOOR_CENTS,
): {
  totalGross24hCents: number;
  totalGrossPrev7dCents: number;
  totalCount24h: number;
  totalCountPrev7d: number;
  droppedProviders: EvaluatedProviderDrop[];
  activeProviders: Array<{ provider: string; gross24hCents: number; count24h: number }>;
} {
  let totalGross24hCents = 0;
  let totalGrossPrev7dCents = 0;
  let totalCount24h = 0;
  let totalCountPrev7d = 0;

  // Aggregate per provider across currencies so a provider active in EUR doesn't
  // fire a zero-revenue alert while its USD slice is 0, and non-USD cents are
  // never conflated with the USD dollar floor.
  const byProvider = new Map<
    string,
    {
      usd24hCents: number;
      usdPrev7dCents: number;
      totalCount24h: number;
      totalCountPrev7d: number;
      nonUsdBuckets: Array<{ currency: string; prev7dCents: number; countPrev7d: number }>;
    }
  >();

  for (const row of rows) {
    const provider = row.provider.toLowerCase();
    const currency = (row.currency ?? 'usd').toLowerCase();
    const isUsd = currency === 'usd';
    // Only positive-amount charges count as active revenue or non-USD baseline:
    // a $0 succeeded charge (e.g. trial/coupon) must NEVER suppress a real drop.
    const c24 = row.gross24hCents > 0 ? Math.max(1, row.count24h ?? 1) : 0;
    const c7 = row.grossPrev7dCents > 0 ? Math.max(1, row.countPrev7d ?? 1) : 0;

    totalCount24h += c24;
    totalCountPrev7d += c7;
    if (isUsd) {
      totalGross24hCents += row.gross24hCents;
      totalGrossPrev7dCents += row.grossPrev7dCents;
    }

    let agg = byProvider.get(provider);
    if (!agg) {
      agg = {
        usd24hCents: 0,
        usdPrev7dCents: 0,
        totalCount24h: 0,
        totalCountPrev7d: 0,
        nonUsdBuckets: [],
      };
      byProvider.set(provider, agg);
    }
    agg.totalCount24h += c24;
    agg.totalCountPrev7d += c7;
    if (isUsd) {
      agg.usd24hCents += row.gross24hCents;
      agg.usdPrev7dCents += row.grossPrev7dCents;
    } else if (row.grossPrev7dCents > 0 || c7 > 0) {
      agg.nonUsdBuckets.push({ currency, prev7dCents: row.grossPrev7dCents, countPrev7d: c7 });
    }
  }

  const droppedProviders: EvaluatedProviderDrop[] = [];
  const activeProviders: Array<{ provider: string; gross24hCents: number; count24h: number }> = [];

  for (const [provider, agg] of byProvider) {
    if (agg.totalCount24h > 0 || agg.usd24hCents > 0) {
      activeProviders.push({
        provider,
        gross24hCents: agg.usd24hCents,
        count24h: agg.totalCount24h,
      });
      continue;
    }

    if (agg.usdPrev7dCents >= floorCents) {
      droppedProviders.push({
        provider,
        currency: 'usd',
        isUsd: true,
        gross24hCents: 0,
        grossPrev7dCents: agg.usdPrev7dCents,
        count24h: 0,
        countPrev7d: agg.totalCountPrev7d,
        formattedPrev7d: formatCurrencyAmount(agg.usdPrev7dCents, 'usd'),
        threshold: `prev_7d_usd_cents >= ${floorCents} (${provider})`,
        observed: `gross_usd_cents_24h=0 prev_7d_usd_cents=${agg.usdPrev7dCents} provider=${provider}`,
      });
    } else if (agg.nonUsdBuckets.length > 0 && agg.totalCountPrev7d >= NON_USD_MIN_PREV7D_CHARGES) {
      // Non-USD provider with sustained prior-7d volume dropped to 0 charges in 24h:
      // alert using native currency units + charge count, never claiming USD dollars.
      const primary = agg.nonUsdBuckets.sort((a, b) => b.countPrev7d - a.countPrev7d)[0]!;
      droppedProviders.push({
        provider,
        currency: primary.currency,
        isUsd: false,
        gross24hCents: 0,
        grossPrev7dCents: primary.prev7dCents,
        count24h: 0,
        countPrev7d: agg.totalCountPrev7d,
        formattedPrev7d: `${formatCurrencyAmount(primary.prev7dCents, primary.currency)} (${agg.totalCountPrev7d} charges)`,
        threshold: `prev_7d_charges >= ${NON_USD_MIN_PREV7D_CHARGES} (${provider}, non-USD)`,
        observed: `charges_24h=0 prev_7d_charges=${agg.totalCountPrev7d} currency=${primary.currency} prev_7d_minor=${primary.prev7dCents} provider=${provider}`,
      });
    }
  }

  return {
    totalGross24hCents,
    totalGrossPrev7dCents,
    totalCount24h,
    totalCountPrev7d,
    droppedProviders,
    activeProviders,
  };
}

export type RevenueAnomalyMetric =
  | 'revenue_zero_24h'
  | `revenue_zero_24h:${string}`
  | 'refund_spike_24h'
  | 'webhook_silence_72h';

export async function evaluateSiteRevenueAnomalyCondition(
  siteId: number,
  metric: RevenueAnomalyMetric,
  now: Date = new Date(),
  conn: DBOrTx = db,
): Promise<{
  firing: boolean;
  cleared: boolean;
  detail: string;
  observed: string;
  threshold: string;
}> {
  const dayAgo = new Date(now.getTime() - DAY_MS);

  if (metric === 'revenue_zero_24h' || metric.startsWith('revenue_zero_24h:')) {
    const eightDaysAgo = new Date(now.getTime() - 8 * DAY_MS);
    const providerFilter = metric.startsWith('revenue_zero_24h:')
      ? metric.slice('revenue_zero_24h:'.length).toLowerCase()
      : null;

    const byProvider = await grossCentsByProvider(siteId, dayAgo, eightDaysAgo, now, conn);
    const filteredRows = providerFilter
      ? byProvider.filter((r) => r.provider === providerFilter)
      : byProvider;
    const evaluated = evaluateProviderRevenueDrops(filteredRows);

    if (providerFilter) {
      const dropped = evaluated.droppedProviders.find((d) => d.provider === providerFilter);
      const active = evaluated.activeProviders.find((a) => a.provider === providerFilter);
      const label = `${formatPaymentProviderLabel(providerFilter)} `;
      const firing = dropped != null;
      const cleared = active != null;
      return {
        firing,
        cleared,
        threshold: dropped?.threshold ?? `prev_7d_usd_cents >= ${ZERO_24H_PREV7D_FLOOR_CENTS}`,
        observed:
          dropped?.observed ??
          `gross_usd_cents_24h=${active?.gross24hCents ?? 0} charges_24h=${active?.count24h ?? 0} provider=${providerFilter}`,
        detail: cleared
          ? `24h ${label}revenue active (charges_24h=${active!.count24h}, gross_usd_cents_24h=${active!.gross24hCents}).`
          : dropped
            ? `Zero succeeded ${label}revenue in last 24h vs prior 7d ${dropped.formattedPrev7d}.`
            : `No active 24h ${label}drop above floor.`,
      };
    }

    const firing =
      evaluated.totalCount24h === 0 &&
      evaluated.totalGross24hCents === 0 &&
      (evaluated.totalGrossPrev7dCents >= ZERO_24H_PREV7D_FLOOR_CENTS ||
        evaluated.droppedProviders.length > 0);
    const cleared = evaluated.totalCount24h > 0 || evaluated.totalGross24hCents > 0;
    return {
      firing,
      cleared,
      threshold: `prev_7d_usd_cents >= ${ZERO_24H_PREV7D_FLOOR_CENTS}`,
      observed: `gross_usd_cents_24h=${evaluated.totalGross24hCents} prev_7d_usd_cents=${evaluated.totalGrossPrev7dCents} charges_24h=${evaluated.totalCount24h}`,
      detail: cleared
        ? `24h revenue active (charges_24h=${evaluated.totalCount24h}, gross_usd_cents_24h=${evaluated.totalGross24hCents}).`
        : `Zero succeeded revenue in last 24h vs prior 7d ${formatCurrencyAmount(evaluated.totalGrossPrev7dCents, 'usd')}.`,
    };
  }

  if (metric === 'refund_spike_24h') {
    const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS);
    const refundEval = await evaluateSiteRefundSpike(siteId, dayAgo, thirtyDaysAgo, now, conn);
    return {
      firing: refundEval.firing,
      cleared: !refundEval.firing,
      threshold: refundEval.threshold,
      observed: refundEval.observed,
      detail: refundEval.summary,
    };
  }

  const silenceStart = new Date(now.getTime() - SILENCE_WINDOW_MS);
  const priorStart = new Date(now.getTime() - SILENCE_WINDOW_MS - 7 * DAY_MS);
  const [recentRow] = await conn
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(stripeWebhookEvents)
    .where(
      and(
        eq(stripeWebhookEvents.siteId, siteId),
        gte(stripeWebhookEvents.receivedAt, silenceStart),
      ),
    );
  const recentCount = Number(recentRow?.n ?? 0);
  if (recentCount > 0) {
    return {
      firing: false,
      cleared: true,
      threshold: `prior_7d_events >= ${SILENCE_MIN_PRIOR_EVENTS}`,
      observed: `events_72h=${recentCount}`,
      detail: `Payment webhooks active (${recentCount} event(s) in last 72h).`,
    };
  }
  const [priorRow] = await conn
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(stripeWebhookEvents)
    .where(
      and(
        eq(stripeWebhookEvents.siteId, siteId),
        gte(stripeWebhookEvents.receivedAt, priorStart),
        lt(stripeWebhookEvents.receivedAt, silenceStart),
      ),
    );
  const priorCount = Number(priorRow?.n ?? 0);
  const firing = priorCount >= SILENCE_MIN_PRIOR_EVENTS;
  return {
    firing,
    cleared: false,
    threshold: `prior_7d_events >= ${SILENCE_MIN_PRIOR_EVENTS}`,
    observed: `events_72h=0 prior_7d_events=${priorCount}`,
    detail: firing
      ? `Zero payment webhook events received in 72h (prior 7d had ${priorCount} events).`
      : `No recent payment webhook traffic to flag (prior_7d_events=${priorCount}).`,
  };
}

export type RevenueAnomalyDeps = {
  db?: DBOrTx;
  emitEventFn?: typeof emitEvent;
  upsertIssueFn?: typeof upsertDetectedOpsIssue;
  resolveIssueFn?: typeof resolveDetectedOpsIssue;
  sendOpsAlertFn?: typeof sendOpsAlert;
};

async function checkSite(
  site: SiteRow,
  now: Date,
  deps: RevenueAnomalyDeps = {},
): Promise<string[]> {
  const conn = deps.db ?? db;
  const emitFn = deps.emitEventFn ?? emitEvent;
  const upsertIssue = deps.upsertIssueFn ?? upsertDetectedOpsIssue;
  const resolveIssue = deps.resolveIssueFn ?? resolveDetectedOpsIssue;
  const opsAlert = deps.sendOpsAlertFn ?? sendOpsAlert;

  const fired: string[] = [];
  const emit = async (
    metric: string,
    threshold: string,
    window: string,
    observed: string,
    extra: Record<string, unknown> = {},
  ) => {
    if (await anomalyRecentlyEmitted(site.id, metric, now, conn)) return;
    const result = await emitFn(
      {
        orgId: site.orgId,
        siteId: site.id,
        type: 'revenue.anomaly',
        data: { metric, threshold, window, observed, detail: `Site: ${site.domain}`, ...extra },
      },
      conn,
    );
    if (result) fired.push(metric);
  };

  // 1. Revenue dropped to zero — evaluated BOTH per payment provider AND site-wide
  // (currency-aware so non-USD minor units are never conflated with USD cents).
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const eightDaysAgo = new Date(now.getTime() - 8 * DAY_MS);
  const providerRows = await grossCentsByProvider(site.id, dayAgo, eightDaysAgo, now, conn);
  const {
    totalGross24hCents,
    totalGrossPrev7dCents,
    totalCount24h,
    droppedProviders,
    activeProviders,
  } = evaluateProviderRevenueDrops(providerRows);

  for (const dropped of droppedProviders) {
    const providerLabel = formatPaymentProviderLabel(dropped.provider);
    const metric = `revenue_zero_24h:${dropped.provider}`;
    await emit(metric, dropped.threshold, '24h', dropped.observed, {
      provider: dropped.provider,
      currency: dropped.currency,
    });
    await upsertIssue(
      {
        orgId: site.orgId,
        siteId: site.id,
        kind: 'revenue_anomaly',
        severity: 'critical',
        fingerprint: metric,
        title: `24h ${providerLabel} revenue dropped to 0 (${site.domain})`,
        summary: `Zero succeeded ${providerLabel} revenue in the last 24h vs ${dropped.formattedPrev7d} over the prior 7 days.`,
        evidenceJson: {
          metric,
          provider: dropped.provider,
          currency: dropped.currency,
          threshold: dropped.threshold,
          window: '24h',
          observed: dropped.observed,
          gross_24h_cents: 0,
          prev_7d_gross_cents: dropped.grossPrev7dCents,
          prev_7d_charges: dropped.countPrev7d,
          detail: `Site: ${site.domain}`,
        },
        verificationMode: 'instant_probe',
        now,
      },
      conn,
    );
    await opsAlert({
      code: 'revenue_provider_zero_24h',
      siteId: site.id,
      siteDomain: site.domain,
      scopeKey: dropped.provider,
      severity: 'p1',
      title: `${providerLabel} 24h revenue dropped to 0 on ${site.domain}`,
      detail: {
        provider: dropped.provider,
        currency: dropped.currency.toUpperCase(),
        prev7d: dropped.formattedPrev7d,
        siteTotal24hUsd: `$${(totalGross24hCents / 100).toFixed(2)}`,
      },
    });
  }

  for (const active of activeProviders) {
    await resolveIssue(
      site.orgId,
      site.id,
      `revenue_zero_24h:${active.provider}`,
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: `24h ${formatPaymentProviderLabel(active.provider)} revenue active (charges_24h=${active.count24h}, gross_usd_cents_24h=${active.gross24hCents}).`,
      },
      conn,
      now,
    );
  }

  if (
    totalCount24h === 0 &&
    totalGross24hCents === 0 &&
    (totalGrossPrev7dCents >= ZERO_24H_PREV7D_FLOOR_CENTS || droppedProviders.length > 0)
  ) {
    const threshold = `prev_7d_usd_cents >= ${ZERO_24H_PREV7D_FLOOR_CENTS}`;
    const observed = `gross_usd_cents_24h=0 prev_7d_usd_cents=${totalGrossPrev7dCents} charges_24h=0`;
    const prev7dSummary =
      totalGrossPrev7dCents >= ZERO_24H_PREV7D_FLOOR_CENTS
        ? `$${(totalGrossPrev7dCents / 100).toFixed(2)} USD`
        : droppedProviders.map((d) => `${d.provider}: ${d.formattedPrev7d}`).join(', ');
    await emit('revenue_zero_24h', threshold, '24h', observed);
    await upsertIssue(
      {
        orgId: site.orgId,
        siteId: site.id,
        kind: 'revenue_anomaly',
        severity: 'critical',
        fingerprint: 'revenue_zero_24h',
        title: `24h revenue dropped to 0 (${site.domain})`,
        summary: `Zero succeeded revenue across all providers in the last 24h vs ${prev7dSummary} over the prior 7 days.`,
        evidenceJson: {
          metric: 'revenue_zero_24h',
          threshold,
          window: '24h',
          observed,
          gross_24h_cents: 0,
          prev_7d_gross_cents: totalGrossPrev7dCents,
          detail: `Site: ${site.domain}`,
        },
        verificationMode: 'instant_probe',
        now,
      },
      conn,
    );
    await opsAlert({
      code: 'revenue_zero_24h',
      siteId: site.id,
      siteDomain: site.domain,
      severity: 'p0',
      title: `Total 24h revenue dropped to 0 on ${site.domain}`,
      detail: {
        prev7d: prev7dSummary,
        providers: [...new Set(providerRows.map((p) => p.provider))].join(','),
      },
    });
  } else if (totalCount24h > 0 || totalGross24hCents > 0) {
    await resolveIssue(
      site.orgId,
      site.id,
      'revenue_zero_24h',
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: `24h revenue active (charges_24h=${totalCount24h}, gross_usd_cents_24h=${totalGross24hCents}).`,
      },
      conn,
      now,
    );
  }

  // 2. Refund spike (currency-aware via stripe_refunds -> stripe_charges join).
  const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS);
  const refundEval = await evaluateSiteRefundSpike(site.id, dayAgo, thirtyDaysAgo, now, conn);
  if (refundEval.firing) {
    await emit('refund_spike_24h', refundEval.threshold, '24h', refundEval.observed, {
      currency: refundEval.currency,
    });
    await upsertIssue(
      {
        orgId: site.orgId,
        siteId: site.id,
        kind: 'revenue_anomaly',
        severity: 'warning',
        fingerprint: 'refund_spike_24h',
        title: `24h refund spike (${refundEval.refundCount} refunds, ${refundEval.formattedRefund})`,
        summary: refundEval.summary,
        evidenceJson: {
          metric: 'refund_spike_24h',
          currency: refundEval.currency,
          threshold: refundEval.threshold,
          window: '24h',
          observed: refundEval.observed,
          refund_count_24h: refundEval.refundCount,
          refund_cents_24h: refundEval.refundCents,
          gross_30d_cents: refundEval.gross30dCents,
          detail: `Site: ${site.domain}`,
        },
        verificationMode: 'metric_window_7d',
        now,
      },
      conn,
    );
    await opsAlert({
      code: 'revenue_refund_spike_24h',
      siteId: site.id,
      siteDomain: site.domain,
      severity: 'p1',
      title: `24h refund spike on ${site.domain} (${refundEval.refundCount} refunds, ${refundEval.formattedRefund})`,
      detail: {
        currency: refundEval.currency.toUpperCase(),
        refundCount: refundEval.refundCount,
        refundAmount: refundEval.formattedRefund,
        gross30dAmount: refundEval.formattedGross30d,
      },
    });
  } else {
    await resolveIssue(
      site.orgId,
      site.id,
      'refund_spike_24h',
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: refundEval.summary,
      },
      conn,
      now,
    );
  }

  // 3. Webhook silence from a previously-active site.
  const silenceStart = new Date(now.getTime() - SILENCE_WINDOW_MS);
  const priorStart = new Date(now.getTime() - SILENCE_WINDOW_MS - 7 * DAY_MS);
  const [recentRow] = await conn
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(stripeWebhookEvents)
    .where(
      and(
        eq(stripeWebhookEvents.siteId, site.id),
        gte(stripeWebhookEvents.receivedAt, silenceStart),
      ),
    );
  const recentCount = Number(recentRow?.n ?? 0);
  if (recentCount === 0) {
    const [priorRow] = await conn
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(stripeWebhookEvents)
      .where(
        and(
          eq(stripeWebhookEvents.siteId, site.id),
          gte(stripeWebhookEvents.receivedAt, priorStart),
          lt(stripeWebhookEvents.receivedAt, silenceStart),
        ),
      );
    const priorCount = Number(priorRow?.n ?? 0);
    if (priorCount >= SILENCE_MIN_PRIOR_EVENTS) {
      const threshold = `prior_7d_events >= ${SILENCE_MIN_PRIOR_EVENTS}`;
      const observed = `events_72h=0 prior_7d_events=${priorCount}`;
      await emit('webhook_silence_72h', threshold, '72h', observed);
      await upsertIssue(
        {
          orgId: site.orgId,
          siteId: site.id,
          kind: 'revenue_anomaly',
          severity: 'warning',
          fingerprint: 'webhook_silence_72h',
          title: `Payment webhook silence for 72h (${site.domain})`,
          summary: `Zero payment webhook events received in the last 72h despite ${priorCount} events in the prior 7d.`,
          evidenceJson: {
            metric: 'webhook_silence_72h',
            threshold,
            window: '72h',
            observed,
            events_72h: 0,
            prior_7d_events: priorCount,
            detail: `Site: ${site.domain}`,
          },
          verificationMode: 'instant_probe',
          now,
        },
        conn,
      );
      await opsAlert({
        code: 'revenue_webhook_silence_72h',
        siteId: site.id,
        siteDomain: site.domain,
        severity: 'p1',
        title: `Payment webhook silence for 72h on ${site.domain}`,
        detail: { prior7dEvents: priorCount },
      });
    }
  } else {
    await resolveIssue(
      site.orgId,
      site.id,
      'webhook_silence_72h',
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: `Payment webhooks active (${recentCount} event(s) in last 72h).`,
      },
      conn,
      now,
    );
  }

  return fired;
}

export type RevenueAnomalyResult = {
  sites: number;
  fired: Array<{ siteId: number; metrics: string[] }>;
};

export async function runRevenueAnomalyChecks(
  now = new Date(),
  deps: RevenueAnomalyDeps = {},
): Promise<RevenueAnomalyResult> {
  const conn = deps.db ?? db;
  // Do NOT gate on `sites.stripeSecretKey IS NOT NULL` — sites using Waffo,
  // OxaPay, PayGate, BoomFi, or external payment ingest have zero Stripe key
  // configured yet still record charges in `stripe_charges`.
  const activeSites = await conn
    .select({
      id: sites.id,
      orgId: sites.orgId,
      domain: sites.domain,
      stripeSecretKey: sites.stripeSecretKey,
    })
    .from(sites)
    .where(and(isNull(sites.archivedAt), isNotNull(sites.orgId)))
    .orderBy(desc(sites.id));

  const fired: Array<{ siteId: number; metrics: string[] }> = [];
  for (const site of activeSites) {
    if (!site.orgId) continue;
    try {
      const metrics = await checkSite(
        {
          id: site.id,
          orgId: site.orgId,
          domain: site.domain,
          hasStripeKey: Boolean(site.stripeSecretKey),
        },
        now,
        deps,
      );
      if (metrics.length > 0) fired.push({ siteId: site.id, metrics });
    } catch (err) {
      console.error(`[revenue-anomaly] check failed site=${site.id}: ${(err as Error).message}`);
    }
  }
  return { sites: activeSites.length, fired };
}
