import { useMemo, useState } from 'react';
import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpDownIcon,
  CaretUpIcon,
  MagnifyingGlassIcon,
  XIcon,
} from '@phosphor-icons/react';

import { formatCount, formatPercent } from '@/ui/format';

export type SearchInventoryItem = {
  /** Unique key and raw identifier passed to onSelectRow. */
  id: string;
  /** Visible text for the first column (e.g. query string or compacted URL). */
  label: string;
  /** Optional tooltip title for truncated strings. */
  title?: string;
  clicks: number;
  impressions: number;
  /** Decimal CTR in 0..1. */
  ctr: number;
  /** Optional average ranking position (null/undefined/<=0 displays as n/a). */
  position?: number | null;
  /** Optional period-over-period click change. Column renders when any row defines it. */
  deltaClicks?: number | null;
};

export type SearchInventorySortKey =
  | 'label'
  | 'clicks'
  | 'deltaClicks'
  | 'impressions'
  | 'ctr'
  | 'position';

export type SortDirection = 'asc' | 'desc';

export type SearchInventoryPageSize = 10 | 25 | 50;

export const SEARCH_INVENTORY_PAGE_SIZES: ReadonlyArray<SearchInventoryPageSize> = [10, 25, 50];

export function defaultSortDirection(key: SearchInventorySortKey): SortDirection {
  return key === 'label' || key === 'position' ? 'asc' : 'desc';
}

export function nextSortState(
  currentKey: SearchInventorySortKey,
  currentDirection: SortDirection,
  clickedKey: SearchInventorySortKey,
): { key: SearchInventorySortKey; direction: SortDirection } {
  if (currentKey === clickedKey) {
    return {
      key: clickedKey,
      direction: currentDirection === 'asc' ? 'desc' : 'asc',
    };
  }
  return {
    key: clickedKey,
    direction: defaultSortDirection(clickedKey),
  };
}

export function filterInventoryRows<T extends SearchInventoryItem>(
  rows: ReadonlyArray<T>,
  searchQuery: string,
): T[] {
  const needle = searchQuery.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter(
    (row) =>
      row.label.toLowerCase().includes(needle) ||
      row.id.toLowerCase().includes(needle) ||
      (row.title ? row.title.toLowerCase().includes(needle) : false),
  );
}

export function sortInventoryRows<T extends SearchInventoryItem>(
  rows: ReadonlyArray<T>,
  sortKey: SearchInventorySortKey,
  direction: SortDirection,
): T[] {
  const factor = direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortKey === 'label') {
      const cmp = a.label.localeCompare(b.label) * factor;
      return cmp !== 0 ? cmp : b.clicks - a.clicks;
    }

    if (sortKey === 'deltaClicks') {
      const aMissing = a.deltaClicks == null || !Number.isFinite(a.deltaClicks);
      const bMissing = b.deltaClicks == null || !Number.isFinite(b.deltaClicks);
      if (aMissing && bMissing) return b.clicks - a.clicks;
      if (aMissing) return 1;
      if (bMissing) return -1;
      const cmp = (a.deltaClicks! - b.deltaClicks!) * factor;
      return cmp !== 0 ? cmp : b.clicks - a.clicks;
    }

    if (sortKey === 'position') {
      const aMissing = a.position == null || !Number.isFinite(a.position) || a.position <= 0;
      const bMissing = b.position == null || !Number.isFinite(b.position) || b.position <= 0;
      if (aMissing && bMissing) return b.clicks - a.clicks;
      if (aMissing) return 1;
      if (bMissing) return -1;
      const cmp = (a.position! - b.position!) * factor;
      return cmp !== 0 ? cmp : b.clicks - a.clicks;
    }

    const cmp = (a[sortKey] - b[sortKey]) * factor;
    if (cmp !== 0) return cmp;
    const clickTie = b.clicks - a.clicks;
    return clickTie !== 0 ? clickTie : a.label.localeCompare(b.label);
  });
}

export function paginateInventoryRows<T>(
  rows: ReadonlyArray<T>,
  page: number,
  pageSize: number,
): {
  pageRows: T[];
  page: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
} {
  const safePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(rows.length / safePageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  if (rows.length === 0) {
    return {
      pageRows: [],
      page: 1,
      totalPages: 1,
      startIndex: 0,
      endIndex: 0,
    };
  }
  const offset = (safePage - 1) * safePageSize;
  const pageRows = rows.slice(offset, offset + safePageSize);
  return {
    pageRows,
    page: safePage,
    totalPages,
    startIndex: offset + 1,
    endIndex: offset + pageRows.length,
  };
}

export function stepInventoryPage(currentPage: number, totalPages: number, delta: -1 | 1): number {
  const safeTotal = Math.max(1, totalPages);
  const safeCurrent = Math.min(Math.max(1, currentPage), safeTotal);
  return Math.min(safeTotal, Math.max(1, safeCurrent + delta));
}

export type SearchInventoryTableProps = {
  rows: ReadonlyArray<SearchInventoryItem>;
  itemLabel: string;
  emptyMessage?: string;
  searchPlaceholder?: string;
  showPosition?: boolean;
  showShare?: boolean;
  totalImpressions?: number;
  defaultPageSize?: SearchInventoryPageSize;
  onSelectRow?: (row: SearchInventoryItem) => void;
  className?: string;
};

export function SearchInventoryTable({
  rows,
  itemLabel,
  emptyMessage,
  searchPlaceholder,
  showPosition = true,
  showShare = false,
  totalImpressions = 0,
  defaultPageSize = 10,
  onSelectRow,
  className,
}: SearchInventoryTableProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [sortKey, setSortKey] = useState<SearchInventorySortKey>('clicks');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const [pageSize, setPageSize] = useState<SearchInventoryPageSize>(defaultPageSize);
  const [page, setPage] = useState(1);

  const hasDeltaClicks = useMemo(
    () => rows.some((row) => row.deltaClicks != null && Number.isFinite(row.deltaClicks)),
    [rows],
  );

  const effectiveSortKey: SearchInventorySortKey =
    sortKey === 'deltaClicks' && !hasDeltaClicks
      ? 'clicks'
      : sortKey === 'position' && !showPosition
        ? 'clicks'
        : sortKey;

  const filtered = useMemo(() => filterInventoryRows(rows, searchQuery), [rows, searchQuery]);
  const sorted = useMemo(
    () => sortInventoryRows(filtered, effectiveSortKey, sortDirection),
    [filtered, effectiveSortKey, sortDirection],
  );
  const paged = useMemo(
    () => paginateInventoryRows(sorted, page, pageSize),
    [sorted, page, pageSize],
  );

  if (rows.length === 0) {
    return (
      <div className="state">
        {emptyMessage ?? `No ${itemLabel.toLowerCase()}s reported in this period.`}
      </div>
    );
  }

  const handleSort = (clickedKey: SearchInventorySortKey) => {
    const next = nextSortState(effectiveSortKey, sortDirection, clickedKey);
    setSortKey(next.key);
    setSortDirection(next.direction);
    setPage(1);
  };

  const renderSortIcon = (key: SearchInventorySortKey) => {
    if (effectiveSortKey !== key) {
      return <CaretUpDownIcon className="search-sort-icon is-idle" aria-hidden="true" />;
    }
    return sortDirection === 'asc' ? (
      <CaretUpIcon className="search-sort-icon" aria-hidden="true" />
    ) : (
      <CaretDownIcon className="search-sort-icon" aria-hidden="true" />
    );
  };

  const ariaSort = (key: SearchInventorySortKey): 'ascending' | 'descending' | 'none' => {
    if (effectiveSortKey !== key) return 'none';
    return sortDirection === 'asc' ? 'ascending' : 'descending';
  };

  const isFiltered = searchQuery.trim().length > 0;
  const countLabel = isFiltered
    ? `${formatCount(filtered.length)} of ${formatCount(rows.length)}`
    : `${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`;

  return (
    <div className={`search-inventory${className ? ` ${className}` : ''}`}>
      <div className="search-inventory-toolbar">
        <div className="search-inventory-search">
          <MagnifyingGlassIcon className="search-inventory-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="search-inventory-input"
            value={searchQuery}
            onChange={(event) => {
              setSearchQuery(event.target.value);
              setPage(1);
            }}
            placeholder={searchPlaceholder ?? `Filter ${itemLabel.toLowerCase()}s`}
            aria-label={`Filter ${itemLabel.toLowerCase()}s`}
          />
          {isFiltered && (
            <button
              type="button"
              className="search-inventory-clear"
              aria-label="Clear filter"
              onClick={() => {
                setSearchQuery('');
                setPage(1);
              }}
            >
              <XIcon aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="search-inventory-controls">
          <span className="search-inventory-count">{countLabel}</span>
          <label className="search-inventory-page-size">
            <select
              value={pageSize}
              aria-label="Rows per page"
              onChange={(event) => {
                setPageSize(Number(event.target.value) as SearchInventoryPageSize);
                setPage(1);
              }}
            >
              {SEARCH_INVENTORY_PAGE_SIZES.map((size) => (
                <option value={size} key={size}>
                  {size} / page
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="state">No rows match &ldquo;{searchQuery.trim()}&rdquo;.</div>
      ) : (
        <>
          <div className="arcops-data-table">
            <table className="search-inventory-table">
              <thead>
                <tr>
                  <th aria-sort={ariaSort('label')}>
                    <button
                      type="button"
                      className="search-sort-button"
                      onClick={() => handleSort('label')}
                    >
                      <span>{itemLabel}</span>
                      {renderSortIcon('label')}
                    </button>
                  </th>
                  <th className="num" aria-sort={ariaSort('clicks')}>
                    <button
                      type="button"
                      className="search-sort-button is-num"
                      onClick={() => handleSort('clicks')}
                    >
                      <span>Clicks</span>
                      {renderSortIcon('clicks')}
                    </button>
                  </th>
                  {hasDeltaClicks && (
                    <th className="num" aria-sort={ariaSort('deltaClicks')}>
                      <button
                        type="button"
                        className="search-sort-button is-num"
                        onClick={() => handleSort('deltaClicks')}
                      >
                        <span>Change</span>
                        {renderSortIcon('deltaClicks')}
                      </button>
                    </th>
                  )}
                  <th className="num" aria-sort={ariaSort('impressions')}>
                    <button
                      type="button"
                      className="search-sort-button is-num"
                      onClick={() => handleSort('impressions')}
                    >
                      <span>Impressions</span>
                      {renderSortIcon('impressions')}
                    </button>
                  </th>
                  {showShare && (
                    <th className="num">
                      <span>Share</span>
                    </th>
                  )}
                  <th className="num" aria-sort={ariaSort('ctr')}>
                    <button
                      type="button"
                      className="search-sort-button is-num"
                      onClick={() => handleSort('ctr')}
                    >
                      <span>CTR</span>
                      {renderSortIcon('ctr')}
                    </button>
                  </th>
                  {showPosition && (
                    <th className="num" aria-sort={ariaSort('position')}>
                      <button
                        type="button"
                        className="search-sort-button is-num"
                        onClick={() => handleSort('position')}
                      >
                        <span>Position</span>
                        {renderSortIcon('position')}
                      </button>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {paged.pageRows.map((row) => (
                  <tr className={onSelectRow ? 'clickable-table-row' : undefined} key={row.id}>
                    <td>
                      {onSelectRow ? (
                        <button
                          type="button"
                          className="table-row-trigger"
                          title={row.title ?? row.id}
                          onClick={() => onSelectRow(row)}
                        >
                          {row.label}
                        </button>
                      ) : (
                        <span className="search-inventory-label" title={row.title ?? row.id}>
                          {row.label}
                        </span>
                      )}
                    </td>
                    <td className="num">{formatCount(row.clicks)}</td>
                    {hasDeltaClicks && (
                      <td
                        className={`num${row.deltaClicks != null && row.deltaClicks > 0 ? ' dashboard-tone-positive' : row.deltaClicks != null && row.deltaClicks < 0 ? ' dashboard-tone-warning' : ''}`}
                      >
                        {row.deltaClicks == null
                          ? 'n/a'
                          : `${row.deltaClicks > 0 ? '+' : ''}${formatCount(row.deltaClicks)}`}
                      </td>
                    )}
                    <td className="num">{formatCount(row.impressions)}</td>
                    {showShare && (
                      <td className="num">
                        {formatPercent(
                          totalImpressions > 0 ? row.impressions / totalImpressions : 0,
                        )}
                      </td>
                    )}
                    <td className="num">{formatPercent(row.ctr)}</td>
                    {showPosition && (
                      <td className="num">
                        {row.position != null && row.position > 0 ? row.position.toFixed(1) : 'n/a'}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="search-inventory-pagination">
            <span className="search-inventory-range">
              Showing {formatCount(paged.startIndex)}-{formatCount(paged.endIndex)} of{' '}
              {formatCount(filtered.length)}
            </span>
            {paged.totalPages > 1 && (
              <div className="search-inventory-pager">
                <button
                  type="button"
                  className="search-pager-button"
                  disabled={paged.page <= 1}
                  aria-label="Previous page"
                  onClick={() => setPage((p) => stepInventoryPage(p, paged.totalPages, -1))}
                >
                  <CaretLeftIcon aria-hidden="true" />
                  <span>Prev</span>
                </button>
                <span className="search-pager-status">
                  {paged.page} / {paged.totalPages}
                </span>
                <button
                  type="button"
                  className="search-pager-button"
                  disabled={paged.page >= paged.totalPages}
                  aria-label="Next page"
                  onClick={() => setPage((p) => stepInventoryPage(p, paged.totalPages, 1))}
                >
                  <span>Next</span>
                  <CaretRightIcon aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
