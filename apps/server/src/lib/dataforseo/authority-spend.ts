export type AuthorityMode = 'summary' | 'changes' | 'top_targets' | 'broken' | 'referring_domains';

const AUTHORITY_CALL_FLAT_BOUND_USD = 0.05;
const AUTHORITY_ROW_BOUND_USD = 0.0001;
export const AUTHORITY_LINKED_PAGE_SIZE = 100;
export const AUTHORITY_LINKED_PAGE_MAX_PAGES = 5;
const AUTHORITY_SUMMARY_CALL_ROWS = [
  1,
  1,
  1,
  25,
  100,
  25,
  ...Array.from({ length: AUTHORITY_LINKED_PAGE_MAX_PAGES }, () => AUTHORITY_LINKED_PAGE_SIZE),
];

export function authorityCallBoundUsd(rows: number): number {
  return AUTHORITY_CALL_FLAT_BOUND_USD + rows * AUTHORITY_ROW_BOUND_USD;
}

export function authorityReservedUsd(mode: AuthorityMode, limit: number): number {
  if (mode === 'summary')
    return AUTHORITY_SUMMARY_CALL_ROWS.reduce((sum, rows) => sum + authorityCallBoundUsd(rows), 0);
  return authorityCallBoundUsd(mode === 'changes' ? 1 : limit);
}

function isoWeekStartUtcMs(date: Date): number {
  const day = date.getUTCDay();
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((day + 6) % 7));
}

export function isAuthoritySnapshotReusable(fetchedAt: Date | string, now: Date | string): boolean {
  const fetchedDate = fetchedAt instanceof Date ? fetchedAt : new Date(fetchedAt);
  const nowDate = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(fetchedDate.getTime()) || !Number.isFinite(nowDate.getTime())) return false;
  return (
    nowDate.getTime() >= fetchedDate.getTime() &&
    isoWeekStartUtcMs(fetchedDate) === isoWeekStartUtcMs(nowDate)
  );
}
