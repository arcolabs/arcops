import { useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { DatePicker, type DateRange } from '@cloudflare/kumo/components/date-picker';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { CalendarBlankIcon } from '@phosphor-icons/react';
import { utcDayKey } from '@/lib/utc-day';

export type AnalyticsPeriod = '24h' | '7d' | '30d' | '90d' | '12m';

export type AnalyticsRange =
  | { period: AnalyticsPeriod; from?: undefined; to?: undefined }
  | { period?: undefined; from: string; to: string };

export type AnalyticsRangeSearch = {
  period?: AnalyticsPeriod;
  from?: string;
  to?: string;
};

export const DEFAULT_ANALYTICS_RANGE = { period: '30d' } as const satisfies AnalyticsRange;

const PERIOD_OPTIONS: ReadonlyArray<{ value: AnalyticsPeriod; label: string; longLabel: string }> =
  [
    { value: '24h', label: '1D', longLabel: 'Last 24 hours' },
    { value: '7d', label: '7D', longLabel: 'Last 7 days' },
    { value: '30d', label: '1M', longLabel: 'Last 30 days' },
    { value: '90d', label: '3M', longLabel: 'Last 90 days' },
    { value: '12m', label: '1Y', longLabel: 'Last 12 months' },
  ];

const PERIOD_LABELS = new Map<AnalyticsPeriod, string>([
  ...PERIOD_OPTIONS.map((option) => [option.value, option.longLabel] as const),
]);

export function validateAnalyticsRangeSearch(
  search: Record<string, unknown>,
): AnalyticsRangeSearch {
  const from = validDate(search.from);
  const to = validDate(search.to);
  if (from && to && from <= to) return { from, to };

  const period =
    typeof search.period === 'string' && isAnalyticsPeriod(search.period)
      ? search.period
      : undefined;
  return { period };
}

export function analyticsRangeFromSearch(search: AnalyticsRangeSearch): AnalyticsRange {
  if (search.from && search.to && search.from <= search.to) {
    return { from: search.from, to: search.to };
  }
  return { period: search.period ?? DEFAULT_ANALYTICS_RANGE.period };
}

export function analyticsRangeToSearch(range: AnalyticsRange): AnalyticsRangeSearch {
  if (range.from && range.to) return { period: undefined, from: range.from, to: range.to };
  return { period: range.period ?? '30d', from: undefined, to: undefined };
}

export function analyticsRangeSearchString(range: AnalyticsRange): string {
  const search = analyticsRangeToSearch(range);
  const params = new URLSearchParams();
  if (search.period) params.set('period', search.period);
  if (search.from) params.set('from', search.from);
  if (search.to) params.set('to', search.to);
  const value = params.toString();
  return value ? `?${value}` : '';
}

export function analyticsRangeKey(range: AnalyticsRange): string {
  return range.from && range.to ? `${range.from}:${range.to}` : (range.period ?? '30d');
}

export function analyticsRangeParams(range: AnalyticsRange): URLSearchParams {
  const params = new URLSearchParams();
  if (range.from && range.to) {
    params.set('from', range.from);
    params.set('to', range.to);
  } else {
    params.set('period', range.period ?? '30d');
  }
  params.set('tz', String(new Date().getTimezoneOffset()));
  return params;
}

export function AnalyticsRangePicker({
  range,
  onChange,
}: {
  range: AnalyticsRange;
  onChange: (range: AnalyticsRange) => void;
}) {
  const [showCustom, setShowCustom] = useState(false);
  const [customRange, setCustomRange] = useState<DateRange>();
  const [customError, setCustomError] = useState('');

  const openCustom = () => {
    const defaults = defaultCustomRange();
    setCustomRange({
      from: new Date(`${range.from ?? defaults.from}T00:00:00`),
      to: new Date(`${range.to ?? defaults.to}T00:00:00`),
    });
    setCustomError('');
    setShowCustom(true);
  };

  const applyCustom = () => {
    if (!customRange?.from || !customRange.to) {
      setCustomError('Choose both a start and end date.');
      return;
    }
    onChange({ from: localDate(customRange.from), to: localDate(customRange.to) });
    setShowCustom(false);
  };

  return (
    <>
      <Tabs
        className="arcops-analytics-range-tabs"
        listClassName="arcops-analytics-range-list"
        indicatorClassName="arcops-analytics-range-indicator"
        variant="segmented"
        size="sm"
        value={range.from && range.to ? 'custom' : range.period}
        tabs={[
          ...PERIOD_OPTIONS.map((option) => ({
            value: option.value,
            label: option.label,
            className: 'arcops-analytics-range-option',
          })),
          {
            value: 'custom',
            label: (
              <span className="arcops-analytics-range-custom">
                <CalendarBlankIcon aria-hidden="true" />
                Custom
              </span>
            ),
            className: 'arcops-analytics-range-option',
          },
        ]}
        onValueChange={(value) => {
          if (value === 'custom') {
            openCustom();
            return;
          }
          if (isAnalyticsPeriod(value)) onChange({ period: value });
        }}
      />

      <Dialog.Root open={showCustom} onOpenChange={setShowCustom}>
        <Dialog size="base" className="arcops-analytics-range-dialog">
          <Dialog.Title>Custom date range</Dialog.Title>
          <Dialog.Description>Dates are interpreted in your local timezone.</Dialog.Description>
          <DatePicker
            className="arcops-analytics-range-calendar"
            mode="range"
            selected={customRange}
            onChange={setCustomRange}
            defaultMonth={customRange?.from}
            numberOfMonths={1}
            showOutsideDays
          />
          {customError && (
            <p className="arcops-analytics-range-error" role="alert">
              {customError}
            </p>
          )}
          <div className="arcops-analytics-range-actions">
            <Button type="button" onClick={() => setShowCustom(false)}>
              Cancel
            </Button>
            <Button variant="primary" type="button" onClick={applyCustom}>
              Apply range
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </>
  );
}

export function analyticsRangeLabel(range: AnalyticsRange): string {
  if (range.from && range.to) return `${formatDate(range.from)} – ${formatDate(range.to)}`;
  return PERIOD_LABELS.get(range.period ?? '30d') ?? 'Last 30 days';
}

function isAnalyticsPeriod(value: string): value is AnalyticsPeriod {
  return value === '24h' || value === '7d' || value === '30d' || value === '90d' || value === '12m';
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || utcDayKey(date) !== value ? undefined : value;
}

function defaultCustomRange(): { from: string; to: string } {
  const to = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - 29);
  return { from: localDate(from), to: localDate(to) };
}

function localDate(value: Date): string {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatDate(value: string): string {
  return new Date(`${value}T00:00:00`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}
