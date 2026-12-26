import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRightIcon as FiArrowUpRight } from '@phosphor-icons/react';

import { ChartEmpty, formatBucketLabel, formatCompactMoneyCents } from '@/ui/chart-utils';
import { ArcopsEChart, type ArcopsEChartOption, trendAxisPointer } from '@/ui/echart';
import type { AnalyticsRange } from '@/ui/analytics-range';
import { CountryFlag } from '@/ui/country-flag';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  PeriodBadge,
  DashboardStateNotice,
} from '@/ui/dashboard';
import { formatCount, formatMoneyCard, formatMoneyCents, formatPercent } from '@/ui/format';
import {
  siteAttributionHealthQueryOptions,
  siteRevenueJourneyQueryOptions,
  siteRevenueQueryOptions,
} from '@/ui/query-options';
import { ChannelIcon, TechIcon } from '@/ui/semantic-icon';
import { duration, RankedList, SplitPanel } from './shared';
import { VisitorJourneyDrawer } from './visitor-journey-drawer';

export function RevenueDashboard({
  workspaceId,
  siteId,
  range,
  readOnly = false,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  readOnly?: boolean;
}) {
  const [selectedPayment, setSelectedPayment] = useState<{
    visitorId: string;
    conversionId: number;
  } | null>(null);
  const revenue = useQuery({
    ...siteRevenueQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const journey = useQuery({
    ...siteRevenueJourneyQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const attribution = useQuery({
    ...siteAttributionHealthQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });

  if (revenue.isPending) {
    return (
      <DashboardLoading
        title="Revenue"
        description="Track recurring revenue, cash movement, retention, and attribution quality."
        metrics={6}
        panels={7}
        showHeader={false}
      />
    );
  }
  if (revenue.isError) {
    return (
      <DashboardError
        title="Revenue is unavailable"
        error={revenue.error}
        onRetry={() => void revenue.refetch()}
      />
    );
  }
  const data = revenue.data;
  const revenueSeries = data.time_series ?? [];
  const revenueGranularity = data.granularity;
  const hasAdjustments = revenueSeries.some((row) => (row.adjustment_cents ?? 0) > 0);
  const revenueChartOption: ArcopsEChartOption = {
    grid: { top: hasAdjustments ? 36 : 18, right: 18, bottom: 28, left: 52 },
    ...(hasAdjustments
      ? {
          legend: {
            top: 0,
            left: 0,
            icon: 'roundRect',
            itemWidth: 10,
            itemHeight: 10,
            itemGap: 18,
            textStyle: { color: 'var(--text-2)' },
          },
        }
      : {}),
    tooltip: {
      trigger: 'axis',
      axisPointer: trendAxisPointer(),
      borderColor: 'var(--border-strong)',
      backgroundColor: 'var(--surface)',
      textStyle: { color: 'var(--text)' },
      valueFormatter: (value: unknown) => formatMoneyCard(Number(value)),
    },
    xAxis: {
      type: 'category',
      data: revenueSeries.map((row) => row.date),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: 'var(--text-2)',
        hideOverlap: true,
        formatter: (value: string) => formatBucketLabel(value, revenueGranularity),
      },
    },
    yAxis: {
      type: 'value',
      min: 0,
      splitLine: { lineStyle: { color: 'var(--border-soft)' } },
      axisLabel: {
        color: 'var(--text-2)',
        formatter: (value: number) => formatCompactMoneyCents(value),
      },
    },
    series: [
      {
        type: 'line',
        name: 'Net revenue',
        data: revenueSeries.map((row) => row.net_cents),
        smooth: true,
        showSymbol: false,
        lineStyle: { color: '#18181b', width: 2.2 },
        itemStyle: { color: '#18181b' },
        areaStyle: { color: 'rgba(24, 24, 27, 0.06)' },
      },
      ...(hasAdjustments
        ? [
            {
              type: 'line' as const,
              name: 'Refunds & adjustments',
              data: revenueSeries.map((row) => row.adjustment_cents),
              smooth: true,
              showSymbol: false,
              lineStyle: { color: '#71717a', width: 1.6, type: 'dashed' as const },
              itemStyle: { color: '#71717a' },
            },
          ]
        : []),
    ],
  };

  return (
    <div className="site-dashboard">
      {data.mrr.active_subs === 0 && data.revenue.charge_count === 0 ? (
        <DashboardStateNotice
          title="No billing activity in this range."
          body="Revenue is read from the connected Stripe account, so an empty range means no charges, subscriptions or cancellations landed in it. If Stripe is not connected yet, connect it before reading anything into these numbers."
          detail={`Range ${data.range.from.slice(0, 10)} to ${data.range.to.slice(0, 10)}`}
        />
      ) : (
        <div className="dashboard-metrics dashboard-metrics-six">
          <DashboardMetric
            label="MRR"
            definitionId="mrr"
            value={formatMoneyCard(data.mrr.committed_cents)}
            detail={`${formatCount(data.mrr.active_subs)} active subscriptions`}
          />
          <DashboardMetric
            label="ARR"
            definitionId="arr"
            value={formatMoneyCard(data.mrr.arr_cents)}
            detail="Committed MRR × 12"
          />
          <DashboardMetric
            label="Net revenue"
            definitionId="netRevenue"
            value={formatMoneyCard(data.revenue.net_cents)}
            detail="After refunds and disputes"
          />
          <DashboardMetric
            label="ARPU"
            definitionId="arpu"
            value={formatMoneyCard(data.revenue.arpu_cents)}
            detail={`${formatCount(data.revenue.paying_customers)} paying customers`}
          />
          <DashboardMetric
            label="Estimated LTV"
            definitionId="estimatedLtv"
            value={data.ltv_cents == null ? 'Not available' : formatMoneyCard(data.ltv_cents)}
            detail="ARPU adjusted for churn"
          />
          <DashboardMetric
            label="Customer churn"
            definitionId="customerChurn"
            value={formatPercent(data.churn.rate)}
            detail={`${formatCount(data.churn.canceled_this_month)} canceled this month`}
            tone={data.churn.rate > 0 ? 'warning' : 'neutral'}
          />
        </div>
      )}

      <DashboardPanel
        title="Revenue trend"
        description="Daily gross revenue, refunds and disputes, and the resulting net cash."
      >
        {revenueSeries.length === 0 ? (
          <ChartEmpty />
        ) : (
          <ArcopsEChart
            option={revenueChartOption}
            ariaLabel="Daily gross, adjustments, and net revenue"
          />
        )}
      </DashboardPanel>

      <div className="site-overview-grid">
        <DashboardPanel
          title="Subscription health"
          description="Recurring revenue and subscriber state."
        >
          <div className="setting-list">
            <Fact label="Committed MRR" value={formatMoneyCents(data.mrr.committed_cents)} />
            <Fact
              label="MRR per active customer"
              value={formatMoneyCents(data.mrr.mrr_per_active_cents)}
            />
            <Fact label="Active subscriptions" value={formatCount(data.mrr.active_subs)} />
            <Fact label="Past due" value={formatCount(data.mrr.past_due_subs)} />
            <Fact label="Trialing" value={formatCount(data.mrr.trialing_subs)} />
          </div>
        </DashboardPanel>
        <DashboardPanel
          title="Cash movement"
          description="Gross-to-net reconciliation for the period."
        >
          <div className="setting-list">
            <Fact label="Gross" value={formatMoneyCents(data.revenue.gross_cents)} />
            <Fact label="Refunds" value={`−${formatMoneyCents(data.revenue.refund_cents)}`} />
            <Fact
              label="Disputes withdrawn"
              value={`−${formatMoneyCents(data.revenue.dispute_withdrawn_cents)}`}
            />
            <Fact
              label="Disputes reversed"
              value={`+${formatMoneyCents(data.revenue.dispute_reversed_cents)}`}
            />
            <Fact label="Successful charges" value={formatCount(data.revenue.charge_count)} />
          </div>
        </DashboardPanel>
      </div>

      <SplitPanel
        title="Revenue composition"
        description="Which billing motions and acquisition sources produce cash."
        leftTitle="Product types"
        left={
          <RankedList
            total={data.revenue.gross_cents}
            valueFormatter={formatMoneyCard}
            rows={data.product_types.map((row) => ({
              label: humanize(row.product_type || 'unclassified'),
              value: row.amount_cents,
              detail: `${formatCount(row.charges)} charges · ${formatMoneyCents(row.amount_cents)}`,
            }))}
          />
        }
        rightTitle="First-touch UTM"
        right={
          <RankedList
            total={data.revenue.gross_cents}
            valueFormatter={formatMoneyCard}
            rows={data.by_utm.slice(0, 10).map((row) => ({
              label: [row.utm_source || 'Unattributed', row.utm_campaign]
                .filter(Boolean)
                .join(' · '),
              value: row.revenue_cents,
              detail: `${formatCount(row.customers)} customers · ${formatMoneyCents(row.revenue_cents)}`,
            }))}
          />
        }
      />

      <div className="site-overview-grid">
        <DashboardPanel
          title="Top-up health"
          description="Repeat behavior for usage-based and credit products."
        >
          <div className="setting-list">
            <Fact label="Monthly active revenue" value={formatMoneyCents(data.topup.mar_cents)} />
            <Fact label="Top-up customers" value={formatCount(data.topup.total_topup_customers)} />
            <Fact label="Repeat customers" value={formatCount(data.topup.repeat_customers)} />
            <Fact label="Repeat rate" value={formatPercent(data.topup.repeat_rate)} />
          </div>
        </DashboardPanel>
        <DashboardPanel
          title="Attribution health"
          description={`Customer matching over the last ${attribution.data?.window_days ?? 30} days.`}
        >
          {attribution.isPending ? (
            <div className="state">Loading attribution health…</div>
          ) : attribution.data ? (
            <div className="setting-list">
              <Fact label="Status" value={humanize(attribution.data.status)} />
              <Fact
                label="Tracker coverage"
                value={nullablePercent(attribution.data.ratios.tracker_coverage)}
              />
              <Fact
                label="Session match"
                value={nullablePercent(attribution.data.ratios.session_match)}
              />
              <Fact
                label="UTM coverage"
                value={nullablePercent(attribution.data.ratios.utm_coverage)}
              />
            </div>
          ) : attribution.isError ? (
            <DashboardError
              title="Attribution diagnostics are unavailable"
              error={attribution.error}
              onRetry={() => void attribution.refetch()}
            />
          ) : (
            <div className="state">Attribution diagnostics are unavailable.</div>
          )}
        </DashboardPanel>
      </div>

      <DashboardPanel
        title="Recent payments"
        description="Customer, acquisition, device, and journey context for successful charges."
        action={
          <PeriodBadge>{formatCount(journey.data?.pagination.total ?? 0)} payments</PeriodBadge>
        }
      >
        {journey.isPending ? (
          <div className="state">Loading payments…</div>
        ) : journey.data ? (
          <div className="arcops-data-table">
            <table className="revenue-journey-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Acquisition</th>
                  <th>Entry</th>
                  <th className="num">Journey</th>
                  <th className="num">Amount</th>
                  <th className="num">Paid</th>
                  {!readOnly && <th aria-label="Actions" />}
                </tr>
              </thead>
              <tbody>
                {journey.data.conversions.map((payment) => (
                  <tr key={payment.id}>
                    <td>
                      <span className="table-icon-line">
                        <CountryFlag code={payment.country} />
                        <span className="traffic-source-name">
                          {payment.stripe_customer_email || 'Anonymous customer'}
                        </span>
                      </span>
                      <small className="table-subline">
                        {[payment.city, payment.country, payment.device_type]
                          .filter(Boolean)
                          .join(' · ') || 'No visitor metadata'}
                      </small>
                    </td>
                    <td>
                      <span className="table-icon-line">
                        <ChannelIcon name={payment.utm_source || payment.referrer_domain} />
                        <span className="traffic-source-name">
                          {payment.utm_source || payment.referrer_domain || 'Unattributed'}
                        </span>
                      </span>
                      <small className="table-subline">
                        {[
                          payment.payment_provider_label &&
                          payment.payment_provider &&
                          payment.payment_provider !== 'stripe'
                            ? payment.payment_provider_label
                            : null,
                          payment.utm_campaign || humanize(payment.product_type || 'unknown'),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </small>
                    </td>
                    <td>
                      <span className="traffic-source-name">{payment.entry_page || 'Unknown'}</span>
                    </td>
                    <td className="num">
                      <span className="table-icon-line table-icon-line-end">
                        <TechIcon type="device" name={payment.device_type} />
                        {/* The session's pageviews, not page_count: that counts
                            activity events, so it overstates pages opened. Rows
                            with no resolved session fall back to the visitor's
                            journey length, which is all that is known there. */}
                        {payment.pageviews ?? payment.journey.length} pages
                      </span>
                      <small className="table-subline">
                        {payment.timeToComplete == null
                          ? 'Not available'
                          : duration(payment.timeToComplete)}
                      </small>
                    </td>
                    <td className="num">{formatMoneyCents(payment.amount)}</td>
                    <td className="num">{new Date(payment.created_at).toLocaleDateString()}</td>
                    {!readOnly && (
                      <td className="num">
                        <button
                          className="table-icon-action"
                          type="button"
                          disabled={!payment.visitor_id}
                          onClick={() =>
                            payment.visitor_id &&
                            setSelectedPayment({
                              visitorId: payment.visitor_id,
                              conversionId: payment.id,
                            })
                          }
                          aria-label={`Inspect journey for ${payment.stripe_customer_email || 'anonymous customer'}`}
                        >
                          <FiArrowUpRight aria-hidden="true" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : journey.isError ? (
          <DashboardError
            title="Payment journeys are unavailable"
            error={journey.error}
            onRetry={() => void journey.refetch()}
          />
        ) : (
          <div className="state">Payment journeys are unavailable.</div>
        )}
      </DashboardPanel>

      {data.cohort_matrix.length > 0 && (
        <DashboardPanel
          title="Customer retention"
          description="Revenue cohort retention by months since first payment."
        >
          <ArcopsEChart
            className="cohort-heatmap"
            option={buildCohortOption(data.cohort_matrix)}
            ariaLabel="Customer retention cohort heatmap"
          />
        </DashboardPanel>
      )}
      {selectedPayment && (
        <VisitorJourneyDrawer
          workspaceId={workspaceId}
          siteId={siteId}
          visitorId={selectedPayment.visitorId}
          conversionId={selectedPayment.conversionId}
          onClose={() => setSelectedPayment(null)}
        />
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="setting-row">
      <span className="setting-label">{label}</span>
      <span className="setting-value">{value}</span>
      <span />
    </div>
  );
}

function humanize(value: string): string {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function nullablePercent(value: number | null): string {
  return value == null ? 'N/A' : formatPercent(value);
}

type CohortRow = {
  cohort: string;
  size: number;
  retention: Array<number | null>;
};

/** Sequential orange ramp (design.md §4): white → brand orange by retention. */
function buildCohortOption(rows: CohortRow[]): ArcopsEChartOption {
  const months = Math.max(...rows.map((row) => row.retention.length));
  const cells: Array<Record<string, unknown>> = [];
  rows.forEach((row, cohortIndex) => {
    row.retention.forEach((value, monthIndex) => {
      if (value == null) return;
      cells.push({
        value: [monthIndex, cohortIndex, value],
        label: {
          show: months <= 14,
          color: value > 0.55 ? '#ffffff' : 'var(--text)',
          fontSize: 10,
        },
      });
    });
  });
  return {
    grid: { top: 12, right: 20, bottom: 56, left: 76 },
    tooltip: {
      trigger: 'item',
      borderColor: 'var(--border-strong)',
      backgroundColor: 'var(--surface)',
      textStyle: { color: 'var(--text)' },
      formatter: (params: unknown) => {
        const point = params as { value: [number, number, number] };
        const [monthIndex, cohortIndex, value] = point.value;
        const row = rows[cohortIndex];
        return (
          `<div style="font-weight:600">Cohort ${row.cohort} · M${monthIndex}</div>` +
          `<div><strong>${formatPercent(value)}</strong> retained</div>` +
          `<div><span style="color:var(--text-2)">${formatCount(row.size)} customers</span></div>`
        );
      },
    },
    xAxis: {
      type: 'category',
      data: Array.from({ length: months }, (_unused, index) => `M${index}`),
      position: 'top',
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: 'var(--text-2)' },
      splitArea: { show: false },
    },
    yAxis: {
      type: 'category',
      data: rows.map((row) => row.cohort),
      inverse: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: 'var(--text-2)' },
    },
    visualMap: {
      min: 0,
      max: 1,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemWidth: 12,
      itemHeight: 90,
      text: ['100%', '0%'],
      textStyle: { color: 'var(--text-2)', fontSize: 10 },
      inRange: { color: ['#fdf1e3', '#f6821f'] },
    },
    series: [
      {
        type: 'heatmap',
        data: cells,
        label: {
          show: true,
          fontSize: 10,
          formatter: (params: unknown) => {
            const point = params as { value: [number, number, number] };
            return formatPercent(point.value[2]);
          },
        },
        itemStyle: { borderColor: 'var(--surface)', borderWidth: 2, borderRadius: 3 },
        emphasis: { itemStyle: { shadowBlur: 0 }, label: { fontWeight: 600 } },
      },
    ],
  };
}
