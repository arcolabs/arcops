import type { ReactNode } from 'react';

export function ChartEmpty({ children = 'No data in this period.' }: { children?: ReactNode }) {
  return <div className="chart-empty">{children}</div>;
}

export function ChartViewSwitch<T extends string>({
  value,
  options,
  onChange,
  label = 'Chart view',
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  label?: string;
}) {
  return (
    <div className="chart-view-switch" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          type="button"
          className={value === option.value ? 'active' : undefined}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          key={option.value}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function formatChartDate(value: string): string {
  const date = parseChartDate(value);
  if (!date) return value;
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatChartLabel(value: string): string {
  const date = parseChartDate(value);
  if (!date) return value;
  return date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export type TrendBucketGranularity = 'hour' | 'day' | 'week' | 'month';

/** Axis/tooltip label for a bucket start date; month buckets read "Aug 2026". */
export function formatBucketLabel(value: string, granularity?: TrendBucketGranularity): string {
  if (granularity === 'month') {
    const date = parseChartDate(value);
    if (date) {
      return date.toLocaleDateString('en-US', {
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      });
    }
  }
  return formatChartDate(value);
}

/** Tooltip heading variant of formatBucketLabel (week buckets get a prefix). */
export function formatBucketHeading(value: string, granularity?: TrendBucketGranularity): string {
  if (granularity === 'month') return formatBucketLabel(value, granularity);
  if (granularity === 'week') return `Week of ${formatChartLabel(value)}`;
  return formatChartLabel(value);
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Intl.NumberFormat('en-US', {
    notation: Math.abs(value) >= 10_000 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatCompactMoneyCents(value: number): string {
  if (!Number.isFinite(value)) return '$0';
  return Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: Math.abs(value) >= 100_000 ? 'compact' : 'standard',
    minimumFractionDigits: 0,
    maximumFractionDigits: Math.abs(value) >= 100_000 ? 1 : 0,
  }).format(value / 100);
}

function parseChartDate(value: string): Date | null {
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}
