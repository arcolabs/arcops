// Display formatters for the dashboard. Pure functions so later slices (Sites,
// Analytics) reuse the same money/number rendering without a shared component.

export function formatMoneyCents(cents: number): string {
  return (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

// Metric-card money (Kai ruling 2026-07-19): cards read trend, not ledger, so
// amounts >= $1k drop the cents ("$4,812", not "$4,812.00"). Below $1k keep
// full precision. Table columns always use formatMoneyCents.
export function formatMoneyCard(cents: number): string {
  const digits = Math.abs(cents) >= 100_000 ? 0 : 2;
  return (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

// Compact integer formatter for dense table sub-lines & KPI summaries (e.g.
// 6,530 -> "6.5k", 114,928 -> "115k", 999,500 -> "1M", 1,250,000 -> "1.3M").
export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 1_000) return `${sign}${Math.round(abs).toLocaleString('en-US')}`;

  if (abs < 1_000_000) {
    const thousands = abs / 1_000;
    const formatted =
      thousands < 100 ? thousands.toFixed(1).replace(/\.0$/, '') : Math.round(thousands).toString();
    if (Number(formatted) >= 1_000) return `${sign}1M`;
    return `${sign}${formatted}k`;
  }

  const millions = abs / 1_000_000;
  const formatted =
    millions < 100 ? millions.toFixed(1).replace(/\.0$/, '') : Math.round(millions).toString();
  return `${sign}${formatted}M`;
}

export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

// Signed WoW delta label for metric sub-lines, e.g. "+12.3% vs prev 7d".
export function formatDelta(ratio: number): { label: string; tone: 'up' | 'down' | 'muted' } {
  if (!Number.isFinite(ratio) || ratio === 0) return { label: 'flat vs prev 7d', tone: 'muted' };
  const pct = Math.abs(ratio * 100).toFixed(1);
  return ratio > 0
    ? { label: `+${pct}% vs prev 7d`, tone: 'up' }
    : { label: `−${pct}% vs prev 7d`, tone: 'down' };
}

// Compact signed delta for table sub-lines, e.g. "+6.2%" (no suffix).
export function formatDeltaShort(ratio: number): { label: string; tone: 'up' | 'down' | 'muted' } {
  if (!Number.isFinite(ratio) || ratio === 0) return { label: 'flat', tone: 'muted' };
  const pct = Math.abs(ratio * 100).toFixed(1);
  return ratio > 0 ? { label: `+${pct}%`, tone: 'up' } : { label: `−${pct}%`, tone: 'down' };
}

// Relative "last event" age for table cells: "3m ago", "2h ago", "5d ago",
// then a short date past 30 days. Callers handle the no-event state.
export function formatRelative(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return 'Unknown';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
