export const SILENT_REVENUE_WINDOW_DAYS = 14;
export const SILENT_REVENUE_MIN_VISITORS_7D = 50;

const DAY_MS = 86_400_000;

export type RevenueSilenceInput = {
  hasStripe: boolean;
  archivedAt: string | Date | null | undefined;
  visitors7d: number;
  conversions14d: number;
  lastChargeAt: string | Date | null | undefined;
  createdAt?: string | Date | null | undefined;
  nowMs?: number;
};

export type RevenueSilenceStatus = {
  revenue_silent: boolean;
  silent_revenue_days: number | null;
};

function toMillis(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Flags established, actively visited products with a configured payment source
 * that have recorded zero succeeded charges over the last 14 days.
 */
export function evaluateRevenueSilence(input: RevenueSilenceInput): RevenueSilenceStatus {
  if (
    input.archivedAt != null ||
    !input.hasStripe ||
    input.visitors7d < SILENT_REVENUE_MIN_VISITORS_7D ||
    input.conversions14d > 0
  ) {
    return { revenue_silent: false, silent_revenue_days: null };
  }

  const nowMs = input.nowMs ?? Date.now();
  const referenceMs = toMillis(input.lastChargeAt) ?? toMillis(input.createdAt);
  if (referenceMs == null) {
    return { revenue_silent: false, silent_revenue_days: null };
  }

  const elapsedDays = Math.floor((nowMs - referenceMs) / DAY_MS);
  if (elapsedDays < SILENT_REVENUE_WINDOW_DAYS) {
    return { revenue_silent: false, silent_revenue_days: null };
  }

  return { revenue_silent: true, silent_revenue_days: elapsedDays };
}

export function normalizeTimestampIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}
