import { DashboardPanel } from '@/ui/dashboard';
import { formatCount } from '@/ui/format';

export type RankedRow = {
  label: string;
  value: number;
  detail?: string;
  icon?: React.ReactNode;
  actionValue?: string;
};

export function RankedList({
  rows,
  empty = 'No data in this period.',
  onRowClick,
  activeLabel,
  total,
  valueFormatter = formatCount,
  labelHeader,
  valueLabel,
  shareLabel,
}: {
  rows: RankedRow[];
  empty?: string;
  onRowClick?: (row: RankedRow) => void;
  activeLabel?: string;
  total?: number;
  valueFormatter?: (value: number) => string;
  labelHeader?: string;
  valueLabel?: string;
  shareLabel?: string;
}) {
  if (rows.length === 0) return <div className="state">{empty}</div>;
  const max = Math.max(...rows.map((row) => row.value), 1);
  const hasHeader = Boolean(labelHeader || valueLabel || shareLabel);
  return (
    <div className={`ranked-list${hasHeader ? ' has-header' : ''}`}>
      {hasHeader && (
        <div className="ranked-head">
          <span>{labelHeader || 'Item'}</span>
          <span className="ranked-head-values">
            <span>{valueLabel || 'Value'}</span>
            {total != null && total > 0 && <span>{shareLabel || 'Share'}</span>}
          </span>
        </div>
      )}
      {rows.map((row, index) => {
        const style = {
          '--ranked-width': `${Math.max(0, Math.min(100, (row.value / max) * 100))}%`,
        } as React.CSSProperties;
        const content = (
          <>
            <div className="ranked-copy">
              <span className="ranked-label" title={row.label}>
                {row.icon}
                <span>{row.label}</span>
              </span>
              {row.detail && <small>{row.detail}</small>}
            </div>
            <span className="ranked-value">
              <strong>{valueFormatter(row.value)}</strong>
              {total != null && total > 0 && (
                <small>{((row.value / total) * 100).toFixed(1)}%</small>
              )}
            </span>
          </>
        );
        const className = `ranked-row${onRowClick ? ' clickable' : ''}${activeLabel === row.label ? ' active' : ''}`;
        return onRowClick ? (
          <button
            className={className}
            style={style}
            key={`${row.label}-${index}`}
            type="button"
            onClick={() => onRowClick(row)}
          >
            {content}
          </button>
        ) : (
          <div className={className} style={style} key={`${row.label}-${index}`}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

export function SplitPanel({
  title,
  description,
  leftTitle,
  left,
  rightTitle,
  right,
}: {
  title: string;
  description: string;
  leftTitle: string;
  left: React.ReactNode;
  rightTitle: string;
  right: React.ReactNode;
}) {
  return (
    <DashboardPanel title={title} description={description}>
      <div className="dashboard-split">
        <section>
          <h3>{leftTitle}</h3>
          {left}
        </section>
        <section>
          <h3>{rightTitle}</h3>
          {right}
        </section>
      </div>
    </DashboardPanel>
  );
}

/**
 * One way to describe a comparison, for every panel that shows one.
 *
 * Two panels phrasing the same absence differently is a defect, not a detail:
 * the Monitor tiles said "No prior data" while the Overview said "No prior
 * baseline" for the same missing previous period, and the Overview's two
 * variants disagreed with each other — its percentage rule refused to compare
 * against an empty baseline while its points rule happily reported "+100.0 pts".
 *
 * A baseline is missing, not zero, when there was nothing to average over. Only
 * the caller knows that (the payload carries the previous session or impression
 * count), so `null` is how it says so.
 *
 * The two variants still differ on a real zero, and that is the arithmetic, not
 * the copy: no percent change exists from zero, while a point change from zero
 * is ordinary arithmetic and hiding it would under-claim a genuine rise in a
 * rate.
 */
export const NO_BASELINE_LABEL = 'No prior baseline';

const NO_BASELINE = { label: NO_BASELINE_LABEL, tone: 'neutral' } as const;
const NO_CHANGE = { label: 'No change', tone: 'neutral' } as const;

export type ChangeDescription = {
  label: string;
  tone: 'positive' | 'negative' | 'neutral';
};

/** Percent change, or that there is nothing to compare against. */
export function relativeChange(
  current: number,
  previous: number | null,
  inverse = false,
): ChangeDescription {
  if (previous == null || previous === 0 || !Number.isFinite(previous)) {
    return current === 0 ? NO_CHANGE : NO_BASELINE;
  }
  const change = ((current - previous) / Math.abs(previous)) * 100;
  const improving = inverse ? change < 0 : change > 0;
  return {
    label: `${change > 0 ? '+' : ''}${change.toFixed(1)}% vs prior`,
    tone: change === 0 ? 'neutral' : improving ? 'positive' : 'negative',
  };
}

/** Point change, for metrics that are already a rate (engagement, CTR). */
export function pointChange(
  current: number,
  previous: number | null,
  inverse = false,
): ChangeDescription {
  if (previous == null || !Number.isFinite(previous)) {
    return current === 0 ? NO_CHANGE : NO_BASELINE;
  }
  const change = current - previous;
  if (change === 0) return NO_CHANGE;
  const improving = inverse ? change < 0 : change > 0;
  return {
    label: `${change > 0 ? '+' : ''}${change.toFixed(1)} pts vs prior`,
    tone: improving ? 'positive' : 'negative',
  };
}

/**
 * The same statement as a bare line of text, for the tiles that receive an
 * already-computed change from the API.
 */
export function signedPercent(value: number | null | undefined, invert = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return NO_BASELINE_LABEL;
  }
  const normalized = invert ? -value : value;
  if (Math.abs(normalized) < 0.05) return 'Flat vs previous period';
  return `${normalized > 0 ? '+' : ''}${normalized.toFixed(1)}% vs previous period`;
}

/**
 * Tone for a "vs previous period" line, so the five metric tiles cannot disagree
 * about what counts as good news. `direction` is which way is an improvement:
 * growth for counts, a fall for bounce rate. A missing comparison is never
 * coloured, because "we cannot tell" is not a win.
 */
export function changeTone(
  value: number | null | undefined,
  direction: 'up' | 'down' = 'up',
): 'positive' | 'neutral' {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'neutral';
  return (direction === 'up' ? value > 0 : value < 0) ? 'positive' : 'neutral';
}

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

export function countryCode(value: string | null): string | null {
  if (!value) return null;
  return /^[a-z]{2}$/i.test(value) ? value : null;
}

export function countryName(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  if (!/^[a-z]{2}$/i.test(value)) return value;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(value.toUpperCase()) || value;
  } catch {
    return value;
  }
}
