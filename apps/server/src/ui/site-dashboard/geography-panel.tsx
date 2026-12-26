import { useMemo, useState } from 'react';

import { echarts, ArcopsEChart, type ArcopsEChartOption } from '@/ui/echart';
import worldGeoJson from '@/ui/geo/world-countries.geo.json';
import { ChartViewSwitch } from '@/ui/chart-utils';
import { DashboardPanel } from '@/ui/dashboard';
import { CountryFlag } from '@/ui/country-flag';
import { formatCount, formatPercent } from '@/ui/format';
import { countryCode, countryName, RankedList } from './shared';

echarts.registerMap('arcops-world', worldGeoJson as never);

type GeoRow = { name: string | null; count: number };

/**
 * Cohesive sequential density color for choropleth map countries based on share of max traffic.
 */
function sequentialDensityColor(value: number, max: number): string {
  if (max <= 0 || value <= 0) return '#e2e8f0';
  const ratio = Math.max(0, Math.min(1, value / max));
  if (ratio >= 0.85) return '#1d4ed8';
  if (ratio >= 0.6) return '#2563eb';
  if (ratio >= 0.35) return '#3b82f6';
  if (ratio >= 0.15) return '#60a5fa';
  return '#93c5fd';
}

export function GeographyPanel({
  countries,
  cities,
  total,
  activeCountry,
  activeCity,
  live,
  onToggleCountry,
  onToggleCity,
}: {
  countries: GeoRow[];
  cities: GeoRow[];
  total: number;
  activeCountry?: string;
  activeCity?: string;
  /** Visitors present right now, by country; omitted when nobody is live. */
  live?: GeoRow[];
  onToggleCountry: (alpha2: string) => void;
  onToggleCity: (city: string) => void;
}) {
  const [view, setView] = useState<'range' | 'live'>('range');
  const liveRows = live ?? [];
  const liveTotal = liveRows.reduce((sum, row) => sum + row.count, 0);
  const showLive = view === 'live' && liveTotal > 0;
  const sourceRows = showLive ? liveRows : countries;
  const sourceTotal = showLive ? liveTotal : total;

  const ranked = useMemo(
    () =>
      sourceRows
        .map((row) => ({ row, alpha2: countryCode(row.name)?.toUpperCase() }))
        .filter((entry): entry is { row: GeoRow; alpha2: string } => Boolean(entry.alpha2))
        .sort((a, b) => b.row.count - a.row.count),
    [sourceRows],
  );

  const maxCount = useMemo(() => Math.max(...ranked.map((entry) => entry.row.count), 1), [ranked]);

  const mapOption = useMemo<ArcopsEChartOption>(() => {
    return {
      tooltip: {
        trigger: 'item',
        borderColor: 'rgba(15, 23, 42, 0.08)',
        backgroundColor: '#ffffff',
        textStyle: { color: '#0f172a', fontSize: 12.5 },
        formatter: (params: unknown) => {
          const point = params as { data?: { alpha2?: string; value?: number } };
          const alpha2 = point.data?.alpha2;
          if (!alpha2 || point.data?.value == null) return '';
          const value = point.data.value;
          const share = sourceTotal > 0 ? ` · ${formatPercent(value / sourceTotal)}` : '';
          const unit = showLive ? 'live now' : 'sessions';
          return `<strong>${countryName(alpha2)}</strong><br/>${formatCount(value)} ${unit}${share}`;
        },
      },
      series: [
        {
          type: 'map',
          map: 'arcops-world',
          nameProperty: 'iso_a2',
          top: 8,
          bottom: 8,
          left: 12,
          right: 12,
          aspectScale: 1,
          roam: false,
          selectedMode: false,
          stateAnimation: { duration: 150, easing: 'cubicOut' },
          itemStyle: {
            areaColor: '#f1f5f9',
            borderColor: '#cbd5e1',
            borderWidth: 0.55,
          },
          emphasis: {
            label: { show: false },
            itemStyle: {
              areaColor: '#1e40af',
              opacity: 1,
            },
          },
          data: ranked.map(({ row, alpha2 }) => {
            const isActive = activeCountry != null && alpha2 === activeCountry.toUpperCase();
            const dimmed = activeCountry != null && !isActive;
            return {
              name: alpha2,
              value: row.count,
              alpha2,
              itemStyle: {
                areaColor: isActive ? '#1e3a8a' : sequentialDensityColor(row.count, maxCount),
                borderColor: '#ffffff',
                borderWidth: 0.75,
                opacity: dimmed ? 0.28 : 1,
              },
            };
          }),
        },
      ],
    };
  }, [ranked, maxCount, sourceTotal, activeCountry, showLive]);

  const handlePick = (params: Record<string, unknown>) => {
    const alpha2 = (params.data as { alpha2?: string } | undefined)?.alpha2;
    if (alpha2) onToggleCountry(alpha2);
  };

  return (
    <DashboardPanel
      title="Geography"
      action={
        <div
          className="dashboard-panel-actions"
          style={{ display: 'flex', alignItems: 'center', gap: 8 }}
        >
          {activeCountry && (
            <button
              type="button"
              onClick={() => onToggleCountry(activeCountry)}
              style={{
                height: 26,
                padding: '0 10px',
                borderRadius: 999,
                border: '1px solid oklch(89% 0.004 260)',
                background: '#fff',
                color: 'oklch(24% 0.01 260)',
                font: 'inherit',
                fontSize: 12,
                fontWeight: 560,
                cursor: 'pointer',
              }}
            >
              {countryName(activeCountry)} ×
            </button>
          )}
          {liveTotal > 0 && (
            <ChartViewSwitch<'range' | 'live'>
              value={view}
              options={[
                { value: 'range', label: 'This range' },
                { value: 'live', label: `Live now · ${formatCount(liveTotal)}` },
              ]}
              onChange={setView}
              label="Geography view"
            />
          )}
        </div>
      }
    >
      {countries.length === 0 ? (
        <div className="state">No data in this period.</div>
      ) : (
        <div className="geography-layout">
          <div className="geography-map-stage">
            <ArcopsEChart
              className="geography-map"
              option={mapOption}
              ariaLabel="World map of sessions by country"
              onClick={handlePick}
            />
          </div>
          <div className="geography-below">
            <section className="geography-list">
              <h3>Countries</h3>
              <RankedList
                total={sourceTotal}
                rows={ranked.slice(0, 10).map(({ row, alpha2 }) => ({
                  label: countryName(alpha2),
                  value: row.count,
                  actionValue: alpha2,
                  icon: <CountryFlag code={alpha2} />,
                }))}
                activeLabel={activeCountry ? countryName(activeCountry) : undefined}
                onRowClick={(row) => onToggleCountry(row.actionValue || row.label)}
              />
            </section>
            <section className="geography-list">
              <h3>Cities{activeCountry ? ` · ${countryName(activeCountry)}` : ''}</h3>
              <RankedList
                total={total}
                empty="No city data in this period."
                rows={cities
                  .slice(0, 10)
                  .map((row) => ({ label: row.name || 'Unknown', value: row.count }))}
                activeLabel={activeCity}
                onRowClick={(row) => onToggleCity(row.label)}
              />
            </section>
          </div>
        </div>
      )}
    </DashboardPanel>
  );
}
