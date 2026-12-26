import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowSquareOutIcon as FiExternalLink,
  MagnifyingGlassIcon as FiSearch,
  XIcon as FiX,
} from '@phosphor-icons/react';

import { CountryFlag } from '@/ui/country-flag';
import type { AnalyticsRange } from '@/ui/analytics-range';
import { DashboardError } from '@/ui/dashboard';
import { formatCount, formatPercent } from '@/ui/format';
import { siteGscKeywordQueryOptions, siteGscPageQueriesQueryOptions } from '@/ui/query-options';
import { TechIcon } from '@/ui/semantic-icon';

export type GscSelection = { type: 'keyword'; value: string } | { type: 'page'; value: string };

export function GscDrilldown({
  workspaceId,
  siteId,
  range,
  selection,
  onClose,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  selection: GscSelection;
  onClose: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="journey-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <aside
        className="journey-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gsc-drilldown-title"
      >
        <header className="journey-drawer-head">
          <div>
            <small>{selection.type === 'keyword' ? 'Keyword details' : 'Page search demand'}</small>
            <h2 id="gsc-drilldown-title">
              {selection.type === 'page' ? compactUrl(selection.value) : selection.value}
            </h2>
          </div>
          <button type="button" aria-label="Close search detail" onClick={onClose}>
            <FiX aria-hidden="true" />
          </button>
        </header>
        {selection.type === 'keyword' ? (
          <KeywordDetails
            workspaceId={workspaceId}
            siteId={siteId}
            range={range}
            keyword={selection.value}
          />
        ) : (
          <PageDetails
            workspaceId={workspaceId}
            siteId={siteId}
            range={range}
            page={selection.value}
          />
        )}
      </aside>
    </div>
  );
}

function KeywordDetails({
  workspaceId,
  siteId,
  range,
  keyword,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  keyword: string;
}) {
  const detail = useQuery(siteGscKeywordQueryOptions(workspaceId, siteId, keyword, range));
  if (detail.isPending)
    return <div className="state">Loading Google Search Console dimensions…</div>;
  if (detail.isError) {
    return (
      <DashboardError
        title="Keyword details are unavailable"
        error={detail.error}
        onRetry={() => void detail.refetch()}
      />
    );
  }

  return (
    <div className="journey-drawer-body gsc-drilldown-body">
      <MetricTable
        title="Ranking pages"
        description="Pages Google associates with this query."
        rows={detail.data.pages.map((row) => ({
          key: row.page,
          label: compactUrl(row.page),
          clicks: row.clicks,
          impressions: row.impressions,
          ctr: row.ctr,
          position: row.position,
          icon: <FiExternalLink aria-hidden="true" />,
        }))}
      />
      <MetricTable
        title="Countries"
        description="Markets generating impressions for this query."
        rows={detail.data.countries.map((row) => ({
          key: row.country,
          label: countryName(row.country_code || row.country),
          clicks: row.clicks,
          impressions: row.impressions,
          ctr: row.ctr,
          position: row.position,
          icon: <CountryFlag code={row.country_code} />,
        }))}
      />
      <MetricTable
        title="Devices"
        description="Ranking and click behavior by device class."
        rows={detail.data.devices.map((row) => ({
          key: row.device,
          label: titleCase(row.device),
          clicks: row.clicks,
          impressions: row.impressions,
          ctr: row.ctr,
          position: row.position,
          icon: <TechIcon type="device" name={row.device} />,
        }))}
      />
    </div>
  );
}

function PageDetails({
  workspaceId,
  siteId,
  range,
  page,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  page: string;
}) {
  const detail = useQuery(siteGscPageQueriesQueryOptions(workspaceId, siteId, page, range));
  if (detail.isPending) return <div className="state">Loading cached page queries…</div>;
  if (detail.isError) {
    return (
      <DashboardError
        title="Page queries are unavailable"
        error={detail.error}
        onRetry={() => void detail.refetch()}
      />
    );
  }

  const totalImpressions = detail.data.queries.reduce((sum, row) => sum + row.impressions, 0);
  return (
    <div className="journey-drawer-body gsc-drilldown-body">
      <div className="gsc-page-summary">
        <div>
          <small>Queries</small>
          <strong>{formatCount(detail.data.queries.length)}</strong>
        </div>
        <div>
          <small>Impressions</small>
          <strong>{formatCount(totalImpressions)}</strong>
        </div>
      </div>
      <MetricTable
        title="Queries for this page"
        description="Cached query-page rows from the selected period."
        rows={detail.data.queries.map((row) => ({
          key: row.query,
          label: row.query,
          clicks: row.clicks,
          impressions: row.impressions,
          ctr: row.ctr,
          position: row.position,
          icon: <FiSearch aria-hidden="true" />,
        }))}
      />
    </div>
  );
}

function MetricTable({
  title,
  description,
  rows,
}: {
  title: string;
  description: string;
  rows: Array<{
    key: string;
    label: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
    icon: React.ReactNode;
  }>;
}) {
  return (
    <section className="gsc-detail-section">
      <header>
        <div>
          <h3>{title}</h3>
          <p>{description}</p>
        </div>
        <span>{formatCount(rows.length)}</span>
      </header>
      {rows.length === 0 ? (
        <div className="state">No dimension rows are available.</div>
      ) : (
        <div className="arcops-data-table">
          <table className="gsc-detail-table">
            <thead>
              <tr>
                <th>Name</th>
                <th className="num">Clicks</th>
                <th className="num">Impressions</th>
                <th className="num">CTR</th>
                <th className="num">Position</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>
                    <span className="table-icon-line">
                      {row.icon}
                      <span className="traffic-source-name">{row.label}</span>
                    </span>
                  </td>
                  <td className="num">{formatCount(row.clicks)}</td>
                  <td className="num">{formatCount(row.impressions)}</td>
                  <td className="num">{formatPercent(row.ctr)}</td>
                  <td className="num">{row.position.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function compactUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.pathname}${url.search}`;
  } catch {
    return value;
  }
}

function countryName(value: string): string {
  if (!/^[a-z]{2}$/i.test(value)) return value || 'Unknown';
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(value.toUpperCase()) || value;
  } catch {
    return value;
  }
}

function titleCase(value: string): string {
  return value.toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase());
}
