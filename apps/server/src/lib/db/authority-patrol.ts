// Calibratable after observing real week-over-week backlink quality changes.
export const AUTHORITY_SPAM_SCORE_RISE_THRESHOLD = 10;

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function isoWeekStartUtc(date: Date): number {
  const day = date.getUTCDay();
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((day + 6) % 7));
}

export function isFirstPatrolOfIsoWeek(
  previousRunAt: Date | string | null | undefined,
  now: Date | string,
): boolean {
  const prevDate = toValidDate(previousRunAt);
  const nowDate = toValidDate(now) ?? new Date();
  return !prevDate || isoWeekStartUtc(prevDate) < isoWeekStartUtc(nowDate);
}
