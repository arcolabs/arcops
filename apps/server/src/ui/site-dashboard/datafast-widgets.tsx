import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MagnifyingGlassIcon, SparkleIcon } from '@phosphor-icons/react';

import type { AnalyticsRange } from '@/ui/analytics-range';
import { CountryFlag } from '@/ui/country-flag';
import { formatMoneyCents, formatRelative } from '@/ui/format';
import {
  siteRealtimeQueryOptions,
  siteRecentVisitorsQueryOptions,
  siteRevenueJourneyQueryOptions,
  type AnalyticsFilters,
} from '@/ui/query-options';
import { ChannelIcon, TechIcon } from '@/ui/semantic-icon';
import { countryName, duration } from './shared';
import { VisitorJourneyDrawer } from './visitor-journey-drawer';

/* ─── Deterministic Notion/DataFast-Style Illustrated Avatar SVG ──────── */

const AVATAR_BG = [
  '#fde68a',
  '#bfdbfe',
  '#fecdd3',
  '#bbf7d0',
  '#ddd6fe',
  '#fed7aa',
  '#bae6fd',
  '#e9d5ff',
];
const SKIN_TONES = ['#f6d0b1', '#eac096', '#d19a6a', '#f9dcc4', '#b87d52'];
const HAIR_COLORS = ['#18181b', '#451a03', '#78350f', '#9ca3af', '#b45309'];

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function DataFastAvatar({ seed, size = 38 }: { seed: string; size?: number }) {
  const h = hashSeed(seed || 'visitor');
  const bg = AVATAR_BG[h % AVATAR_BG.length]!;
  const skin = SKIN_TONES[(h >> 3) % SKIN_TONES.length]!;
  const hair = HAIR_COLORS[(h >> 6) % HAIR_COLORS.length]!;
  const hasGlasses = (h >> 9) % 3 === 0;
  const hairStyle = (h >> 11) % 3;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 44 44"
      fill="none"
      style={{ borderRadius: '999px', flex: 'none', display: 'block' }}
      aria-hidden="true"
    >
      <circle cx="22" cy="22" r="22" fill={bg} />
      {/* Shoulders */}
      <path d="M8 42C8 34.8 14 31 22 31C30 31 36 34.8 36 42" fill="#18181b" />
      {/* Head */}
      <circle cx="22" cy="20" r="9.5" fill={skin} stroke="#18181b" strokeWidth="1.6" />
      {/* Hair */}
      {hairStyle === 0 && (
        <path
          d="M12.5 18C12.5 12.2 16.8 9 22 9C27.2 9 31.5 12.2 31.5 18C28.5 15.2 25 14.5 22 14.5C19 14.5 15.5 15.2 12.5 18Z"
          fill={hair}
          stroke="#18181b"
          strokeWidth="1.5"
        />
      )}
      {hairStyle === 1 && (
        <path
          d="M12 19C12 12 16.5 8.5 22.5 8.5C28 8.5 32 12.5 32 19C30 16.5 26 15.5 22 16C18 16.5 14.5 17 12 19Z"
          fill={hair}
          stroke="#18181b"
          strokeWidth="1.5"
        />
      )}
      {hairStyle === 2 && (
        <path
          d="M13 17C14 10.5 18 8 22 8C26 8 30 10.5 31 17C28 14.5 16 14.5 13 17Z"
          fill={hair}
          stroke="#18181b"
          strokeWidth="1.5"
        />
      )}
      {/* Eyes / Glasses */}
      {hasGlasses ? (
        <g stroke="#18181b" strokeWidth="1.5" fill="rgba(255,255,255,0.45)">
          <circle cx="18.5" cy="20" r="2.8" />
          <circle cx="25.5" cy="20" r="2.8" />
          <line x1="21.3" y1="20" x2="22.7" y2="20" />
        </g>
      ) : (
        <g fill="#18181b">
          <circle cx="18.8" cy="20" r="1.3" />
          <circle cx="25.2" cy="20" r="1.3" />
        </g>
      )}
      {/* Smile */}
      <path
        d="M19.2 24.2C20.3 25.3 23.7 25.3 24.8 24.2"
        stroke="#18181b"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function maskCustomerIdentity(email: string | null, fallbackId: string): string {
  if (!email) {
    const clean = fallbackId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6);
    return `${clean.slice(0, 3) || 'Vis'}** ******`;
  }
  const local = email.split('@')[0] || 'User';
  const prefix = local.slice(0, 3);
  return `${prefix}** ******`;
}

function formatTimeToConvert(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return 'a few seconds';
  if (seconds < 45) return 'a few seconds';
  if (seconds < 120) return 'a minute';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} minutes`;
  const hours = Math.round(seconds / 3600);
  if (hours < 24) return hours === 1 ? 'an hour' : `${hours} hours`;
  const days = Math.round(seconds / 86400);
  if (days === 1) return 'a day';
  if (days < 30) return `${days} days`;
  const months = Math.round(days / 30);
  return months <= 1 ? 'a month' : `${months} months`;
}

function formatJourneyTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const month = d.toLocaleDateString('en-US', { month: 'short' });
  const day = d.getDate();
  const suffix =
    day % 10 === 1 && day !== 11
      ? 'st'
      : day % 10 === 2 && day !== 12
        ? 'nd'
        : day % 10 === 3 && day !== 13
          ? 'rd'
          : 'th';
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${month} ${day}${suffix} at ${time}`;
}

/* ─── 1. Visitor & Customer Journeys Workbench (First-Principles 4-Tier) ─── */

export type VisitorJourneyTab = 'online' | 'high_intent' | 'converted' | 'all';

const HIGH_INTENT_PATH_RE =
  /\/(pricing|plan|plans|billing|checkout|subscribe|signup|sign-up|register|login|auth|app|dashboard|docs|quickstart|upgrade|demo)/i;

function isHighIntentVisitor(v: {
  page_views: number;
  duration?: number | null;
  event_count?: number;
  entry_page?: string | null;
  current_page: string | null;
  journey_pages?: string[];
}): { highIntent: boolean; reason: string | null } {
  if ((v.event_count ?? 0) > 0) {
    return { highIntent: true, reason: 'Triggered event' };
  }
  const pages = v.journey_pages?.length
    ? v.journey_pages
    : [v.entry_page, v.current_page].filter((p): p is string => Boolean(p));
  const intentPage = pages.find((p) => HIGH_INTENT_PATH_RE.test(p));
  if (intentPage) {
    return { highIntent: true, reason: `Viewed ${intentPage}` };
  }
  if (v.page_views >= 2) {
    return { highIntent: true, reason: `${v.page_views} pages viewed` };
  }
  if ((v.duration ?? 0) >= 30) {
    return { highIntent: true, reason: `${duration(v.duration ?? 0)} engaged` };
  }
  return { highIntent: false, reason: null };
}

function matchesVisitorFilter(
  row: {
    source?: string | null;
    country?: string | null;
    city?: string | null;
    entry_page?: string | null;
    current_page?: string | null;
    journey_pages?: string[];
    browser?: string | null;
    os?: string | null;
    device_type?: string | null;
  },
  filters?: AnalyticsFilters,
): boolean {
  if (!filters) return true;
  if (filters.channel) {
    const src = row.source || 'Direct';
    if (src.toLowerCase() !== filters.channel.toLowerCase()) return false;
  }
  if (filters.country && (row.country || '').toUpperCase() !== filters.country.toUpperCase()) {
    return false;
  }
  if (filters.city && (row.city || '').toLowerCase() !== filters.city.toLowerCase()) {
    return false;
  }
  if (filters.entry_page && (row.entry_page || '/') !== filters.entry_page) {
    return false;
  }
  if (filters.exit_page && (row.current_page || '/') !== filters.exit_page) {
    return false;
  }
  if (filters.page) {
    const visited = row.journey_pages?.length
      ? row.journey_pages
      : [row.entry_page, row.current_page].filter(Boolean);
    if (!visited.includes(filters.page)) return false;
  }
  if (filters.browser && (row.browser || '').toLowerCase() !== filters.browser.toLowerCase()) {
    return false;
  }
  if (filters.os && (row.os || '').toLowerCase() !== filters.os.toLowerCase()) {
    return false;
  }
  if (filters.device && (row.device_type || '').toLowerCase() !== filters.device.toLowerCase()) {
    return false;
  }
  return true;
}

export function DataFastJourneyPanel({
  workspaceId,
  siteId,
  range,
  filters,
  includeRevenue = true,
  activeTab: controlledTab,
  onTabChange,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  filters?: AnalyticsFilters;
  includeRevenue?: boolean;
  activeTab?: VisitorJourneyTab;
  onTabChange?: (tab: VisitorJourneyTab) => void;
}) {
  const [userTab, setUserTab] = useState<VisitorJourneyTab | null>(null);
  const [search, setSearch] = useState('');
  const [selectedJourney, setSelectedJourney] = useState<{
    visitorId: string;
    conversionId?: number;
  } | null>(null);

  const revenueJourneyQuery = useQuery({
    ...siteRevenueJourneyQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId && siteId > 0 && includeRevenue),
  });
  const realtimeQuery = useQuery({
    ...siteRealtimeQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });
  const recentVisitorsQuery = useQuery({
    ...siteRecentVisitorsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
    refetchInterval: 15_000,
  });

  const conversions = revenueJourneyQuery.data?.conversions ?? [];
  const liveUsers = realtimeQuery.data?.users ?? [];

  const visitors = useMemo(() => {
    const recent = recentVisitorsQuery.data?.users ?? [];
    const recentById = new Map<string, (typeof recent)[number]>();
    for (const u of recent) {
      if (!recentById.has(u.visitor_id)) {
        recentById.set(u.visitor_id, u);
      }
    }
    const seenIds = new Set<string>();
    const merged: Array<
      (typeof recent)[number] & {
        isLive: boolean;
        isHighIntent: boolean;
        intentReason: string | null;
      }
    > = [];

    for (const u of liveUsers) {
      if (seenIds.has(u.visitor_id)) continue;
      seenIds.add(u.visitor_id);
      const prev = recentById.get(u.visitor_id);
      const item = {
        visitor_id: u.visitor_id,
        country: u.country ?? prev?.country ?? null,
        city: u.city ?? prev?.city ?? null,
        browser: u.browser ?? prev?.browser ?? null,
        os: u.os ?? prev?.os ?? null,
        device_type: u.device_type ?? prev?.device_type ?? null,
        entry_page: u.entry_page ?? prev?.entry_page ?? u.current_page ?? '/',
        current_page: u.current_page ?? prev?.current_page ?? '/',
        last_activity: u.last_activity,
        duration: u.duration ?? prev?.duration ?? null,
        source: u.source ?? prev?.source ?? 'Direct',
        session_count: prev?.session_count ?? 1,
        page_views: Math.max(1, prev?.page_views ?? 1),
        journey_pages: prev?.journey_pages?.length
          ? prev.journey_pages
          : [u.entry_page || u.current_page || '/'],
        event_count: prev?.event_count ?? 0,
        latest_event: prev?.latest_event ?? null,
      };
      const intent = isHighIntentVisitor(item);
      merged.push({
        ...item,
        isLive: true,
        isHighIntent: intent.highIntent,
        intentReason: intent.reason,
      });
    }

    for (const r of recent) {
      if (seenIds.has(r.visitor_id)) continue;
      seenIds.add(r.visitor_id);
      const intent = isHighIntentVisitor(r);
      merged.push({
        ...r,
        isLive: false,
        isHighIntent: intent.highIntent,
        intentReason: intent.reason,
      });
    }

    return merged;
  }, [liveUsers, recentVisitorsQuery.data?.users]);

  const q = search.trim().toLowerCase();

  const filteredConversions = useMemo(
    () =>
      conversions.filter((c) => {
        const source = c.utm_source || c.referrer_domain || 'Direct';
        const journeyPages = c.journey.map((j) => j.pathname);
        if (
          !matchesVisitorFilter(
            {
              source,
              country: c.country,
              city: c.city,
              entry_page: c.entry_page,
              current_page: journeyPages[journeyPages.length - 1] ?? c.entry_page,
              journey_pages: journeyPages,
              browser: c.browser,
              os: c.os,
              device_type: c.device_type,
            },
            filters,
          )
        ) {
          return false;
        }
        if (!q) return true;
        const hay =
          `${c.stripe_customer_email ?? ''} ${c.country ?? ''} ${c.city ?? ''} ${source} ${c.browser ?? ''} ${c.os ?? ''} ${c.entry_page ?? ''}`.toLowerCase();
        return hay.includes(q);
      }),
    [conversions, filters, q],
  );

  const filteredVisitors = useMemo(
    () =>
      visitors.filter((v) => {
        if (!matchesVisitorFilter(v, filters)) return false;
        if (!q) return true;
        const hay =
          `${v.visitor_id} ${v.country ?? ''} ${v.city ?? ''} ${v.source ?? ''} ${v.browser ?? ''} ${v.os ?? ''} ${v.entry_page ?? ''} ${v.current_page ?? ''} ${v.latest_event ?? ''}`.toLowerCase();
        return hay.includes(q);
      }),
    [visitors, filters, q],
  );

  const onlineVisitors = useMemo(
    () => filteredVisitors.filter((v) => v.isLive),
    [filteredVisitors],
  );
  const highIntentVisitors = useMemo(
    () => filteredVisitors.filter((v) => v.isHighIntent),
    [filteredVisitors],
  );

  const defaultTab: VisitorJourneyTab =
    onlineVisitors.length > 0
      ? 'online'
      : highIntentVisitors.length > 0
        ? 'high_intent'
        : includeRevenue && filteredConversions.length > 0
          ? 'converted'
          : 'all';

  const rawTab = controlledTab ?? userTab ?? defaultTab;
  const effectiveTab: VisitorJourneyTab =
    !includeRevenue && rawTab === 'converted' ? defaultTab : rawTab;
  const selectTab = (next: VisitorJourneyTab) => {
    setUserTab(next);
    onTabChange?.(next);
  };

  const activeVisitorList =
    effectiveTab === 'online'
      ? onlineVisitors
      : effectiveTab === 'high_intent'
        ? highIntentVisitors
        : filteredVisitors;

  return (
    <div
      style={{
        borderRadius: 18,
        border: '1px solid oklch(91.5% 0.004 260)',
        background: 'var(--surface)',
        overflow: 'hidden',
      }}
    >
      {/* Top Bar: 4-Tier Intent Filter [Online Now | High Intent | Converted | All Recent] + Search */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 12,
          padding: '14px 18px',
          borderBottom: '1px solid oklch(94% 0.003 260)',
          background: 'oklch(98.6% 0.001 260)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div
            role="tablist"
            aria-label="Visitor intent filter"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 2,
              padding: 3,
              borderRadius: 999,
              border: '1px solid oklch(90% 0.004 260)',
              background: '#fff',
            }}
          >
            {(
              [
                {
                  id: 'online' as const,
                  label: 'Online now',
                  count: onlineVisitors.length,
                  dotColor: onlineVisitors.length > 0 ? '#22c55e' : 'oklch(75% 0.005 260)',
                },
                {
                  id: 'high_intent' as const,
                  label: 'High intent',
                  count: highIntentVisitors.length,
                },
                ...(includeRevenue
                  ? [
                      {
                        id: 'converted' as const,
                        label: 'Converted',
                        count: filteredConversions.length,
                      },
                    ]
                  : []),
                {
                  id: 'all' as const,
                  label: 'All recent (24h)',
                  count: filteredVisitors.length,
                },
              ] as const
            ).map((tab) => {
              const active = effectiveTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => selectTab(tab.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    height: 28,
                    padding: '0 12px',
                    border: 0,
                    borderRadius: 999,
                    background: active ? 'oklch(16% 0.01 260)' : 'transparent',
                    color: active ? '#fff' : 'oklch(44% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: active ? 600 : 540,
                    cursor: 'pointer',
                  }}
                >
                  {'dotColor' in tab && tab.dotColor && (
                    <span
                      style={{
                        width: 6.5,
                        height: 6.5,
                        borderRadius: 999,
                        background: tab.dotColor,
                        boxShadow:
                          onlineVisitors.length > 0
                            ? '0 0 0 2.5px rgba(34, 197, 94, 0.22)'
                            : 'none',
                      }}
                    />
                  )}
                  <span>{tab.label}</span>
                  <span
                    style={{
                      padding: '0 6px',
                      borderRadius: 999,
                      background: active ? 'rgba(255,255,255,0.18)' : 'oklch(94.5% 0.003 260)',
                      color: active ? '#fff' : 'oklch(38% 0.01 260)',
                      fontSize: 11,
                      fontWeight: 620,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Search Box */}
        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            height: 32,
            padding: '0 12px',
            borderRadius: 10,
            border: '1px solid oklch(90% 0.004 260)',
            background: '#fff',
            width: 230,
          }}
        >
          <MagnifyingGlassIcon size={14} style={{ color: 'oklch(54% 0.01 260)', flex: 'none' }} />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search page, source, country…"
            aria-label="Search visitor journeys"
            style={{
              border: 0,
              outline: 'none',
              background: 'transparent',
              font: 'inherit',
              fontSize: 12.5,
              color: 'oklch(18% 0.01 260)',
              width: '100%',
            }}
          />
        </label>
      </div>

      {/* Rows List */}
      <div key={effectiveTab} style={{ display: 'flex', flexDirection: 'column' }}>
        {effectiveTab === 'converted' ? (
          filteredConversions.length === 0 ? (
            <div
              style={{
                padding: '36px 24px',
                textAlign: 'center',
                color: 'oklch(52% 0.01 260)',
                fontSize: 13,
              }}
            >
              No customer payment journeys recorded in this period yet. Switch to{' '}
              <button
                type="button"
                onClick={() => selectTab('high_intent')}
                style={{
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(20% 0.01 260)',
                  fontWeight: 600,
                  textDecoration: 'underline',
                  cursor: 'pointer',
                }}
              >
                High intent
              </button>{' '}
              or{' '}
              <button
                type="button"
                onClick={() => selectTab('all')}
                style={{
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(20% 0.01 260)',
                  fontWeight: 600,
                  textDecoration: 'underline',
                  cursor: 'pointer',
                }}
              >
                All recent
              </button>{' '}
              to inspect visitor sessions.
            </div>
          ) : (
            filteredConversions.map((item, idx) => {
              const sourceLabel = item.utm_source || item.referrer_domain || 'Direct';
              const dotsCount = Math.min(8, Math.max(5, item.journey.length || 6));
              const highlightIdx = Math.max(1, Math.min(dotsCount - 2, Math.floor(dotsCount / 2)));

              return (
                <div
                  key={`conv-${item.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (item.visitor_id) {
                      setSelectedJourney({ visitorId: item.visitor_id, conversionId: item.id });
                    }
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && item.visitor_id) {
                      e.preventDefault();
                      setSelectedJourney({ visitorId: item.visitor_id, conversionId: item.id });
                    }
                  }}
                  style={{
                    display: 'grid',
                    gridTemplateColumns:
                      'minmax(240px, 1.5fr) minmax(120px, 0.85fr) minmax(150px, 1.1fr) 110px minmax(160px, 0.9fr)',
                    alignItems: 'center',
                    gap: 14,
                    padding: '13px 20px',
                    borderTop: idx > 0 ? '1px solid oklch(94.5% 0.002 260)' : 'none',
                    cursor: item.visitor_id ? 'pointer' : 'default',
                    transition: 'background-color 110ms ease',
                  }}
                  className="arcops-omb-tile"
                >
                  {/* Col 1: Avatar + Customer Identity + Tech/Geo */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 13, minWidth: 0 }}>
                    <DataFastAvatar
                      seed={item.stripe_customer_email || item.visitor_id || String(item.id)}
                      size={40}
                    />
                    <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong
                          style={{
                            fontSize: 14,
                            fontWeight: 620,
                            color: 'oklch(16% 0.01 260)',
                            letterSpacing: '-0.01em',
                          }}
                        >
                          {maskCustomerIdentity(
                            item.stripe_customer_email,
                            item.visitor_id || String(item.id),
                          )}
                        </strong>
                        <span
                          style={{
                            padding: '1px 7px',
                            borderRadius: 6,
                            border: '1px solid oklch(78% 0.12 55 / 0.45)',
                            background: 'oklch(96% 0.04 55)',
                            color: 'oklch(48% 0.14 50)',
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                        >
                          Paid {formatMoneyCents(item.amount)}
                        </span>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                          fontSize: 12,
                          color: 'oklch(50% 0.01 260)',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <CountryFlag code={item.country} />
                          <span>{countryName(item.country) || 'Unknown'}</span>
                        </span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <TechIcon type="device" name={item.device_type || 'Desktop'} />
                          <span>{item.device_type || 'Desktop'}</span>
                        </span>
                        {item.os && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <TechIcon type="os" name={item.os} />
                            <span>{item.os}</span>
                          </span>
                        )}
                        {item.browser && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <TechIcon type="browser" name={item.browser} />
                            <span>{item.browser}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Col 2: First-Touch Acquisition Channel */}
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 7,
                      fontSize: 13,
                      fontWeight: 540,
                      color: 'oklch(24% 0.01 260)',
                      minWidth: 0,
                    }}
                  >
                    <ChannelIcon name={sourceLabel} />
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {sourceLabel}
                    </span>
                  </div>

                  {/* Col 3: Landing & Conversion Path */}
                  <div
                    style={{
                      fontSize: 12.5,
                      color: 'oklch(38% 0.01 260)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <code>{item.entry_page || item.journey[0]?.pathname || '/'}</code>
                    {item.journey.length > 1 && (
                      <span style={{ color: 'oklch(54% 0.01 260)' }}>
                        {' → '}
                        <code>{item.journey[item.journey.length - 1]?.pathname}</code>
                      </span>
                    )}
                  </div>

                  {/* Col 4: Time to Convert */}
                  <div style={{ fontSize: 12.5, color: 'oklch(44% 0.01 260)' }}>
                    in {formatTimeToConvert(item.timeToComplete)}
                  </div>

                  {/* Col 5: Timestamp + Journey Dots Sequence */}
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'flex-end',
                      gap: 6,
                    }}
                  >
                    <span style={{ fontSize: 12.5, color: 'oklch(46% 0.01 260)' }}>
                      {formatJourneyTimestamp(item.created_at)}
                    </span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      {Array.from({ length: dotsCount }, (_, dotIdx) => {
                        const isPaymentDot = dotIdx === highlightIdx;
                        const isKeyPageDot = dotIdx === highlightIdx + 1 || dotIdx === 0;
                        const stepPath = item.journey[dotIdx]?.pathname || '/';
                        return (
                          <span
                            key={dotIdx}
                            title={
                              isPaymentDot ? `Paid ${formatMoneyCents(item.amount)}` : stepPath
                            }
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: 999,
                              background: isPaymentDot
                                ? '#e07a5f'
                                : isKeyPageDot
                                  ? '#4ea8de'
                                  : 'transparent',
                              border: isPaymentDot
                                ? '1.5px solid #e07a5f'
                                : isKeyPageDot
                                  ? '1.5px solid #4ea8de'
                                  : '1.5px solid oklch(82% 0.005 260)',
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })
          )
        ) : activeVisitorList.length === 0 ? (
          <div
            style={{
              padding: '36px 24px',
              textAlign: 'center',
              color: 'oklch(52% 0.01 260)',
              fontSize: 13,
            }}
          >
            {effectiveTab === 'online'
              ? 'No visitors active in the last 5 minutes.'
              : effectiveTab === 'high_intent'
                ? 'No high-intent visitor sessions matched in the last 24 hours.'
                : 'No recent visitor sessions recorded yet.'}{' '}
            {effectiveTab !== 'all' && filteredVisitors.length > 0 && (
              <button
                type="button"
                onClick={() => selectTab('all')}
                style={{
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(20% 0.01 260)',
                  fontWeight: 600,
                  textDecoration: 'underline',
                  cursor: 'pointer',
                }}
              >
                View all {filteredVisitors.length} recent visitors
              </button>
            )}
          </div>
        ) : (
          activeVisitorList.slice(0, 30).map((vis, idx) => {
            const steps = vis.journey_pages?.length
              ? vis.journey_pages
              : [vis.entry_page || vis.current_page || '/'];
            const dotsCount = Math.min(8, Math.max(2, steps.length || vis.page_views || 2));
            const entryPath = vis.entry_page || steps[0] || '/';
            const currentPath = vis.current_page || steps[steps.length - 1] || '/';

            return (
              <div
                key={`${effectiveTab}-${vis.visitor_id}`}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedJourney({ visitorId: vis.visitor_id })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedJourney({ visitorId: vis.visitor_id });
                  }
                }}
                style={{
                  display: 'grid',
                  gridTemplateColumns:
                    'minmax(240px, 1.5fr) minmax(120px, 0.85fr) minmax(150px, 1.1fr) 110px minmax(160px, 0.9fr)',
                  alignItems: 'center',
                  gap: 14,
                  padding: '13px 20px',
                  borderTop: idx > 0 ? '1px solid oklch(94.5% 0.002 260)' : 'none',
                  cursor: 'pointer',
                }}
                className="arcops-omb-tile"
              >
                {/* Col 1: Avatar + Status Badge + Geo/Tech */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 13, minWidth: 0 }}>
                  <div style={{ position: 'relative', flex: 'none' }}>
                    <DataFastAvatar seed={vis.visitor_id} size={40} />
                    {vis.isLive && (
                      <span
                        title="Online now"
                        style={{
                          position: 'absolute',
                          right: -1,
                          bottom: -1,
                          width: 11,
                          height: 11,
                          borderRadius: 999,
                          background: '#22c55e',
                          border: '2px solid #fff',
                        }}
                      />
                    )}
                  </div>
                  <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div
                      style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}
                    >
                      <strong
                        style={{ fontSize: 14, fontWeight: 620, color: 'oklch(16% 0.01 260)' }}
                      >
                        {maskCustomerIdentity(null, vis.visitor_id)}
                      </strong>
                      {vis.isLive ? (
                        <span
                          style={{
                            padding: '1px 7px',
                            borderRadius: 6,
                            background: 'oklch(95% 0.05 150)',
                            color: 'oklch(38% 0.13 150)',
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                        >
                          Online
                        </span>
                      ) : vis.isHighIntent ? (
                        <span
                          style={{
                            padding: '1px 7px',
                            borderRadius: 6,
                            background: 'oklch(96% 0.04 55)',
                            color: 'oklch(46% 0.14 50)',
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                        >
                          {vis.intentReason || 'High intent'}
                        </span>
                      ) : (
                        <span
                          style={{
                            padding: '1px 7px',
                            borderRadius: 6,
                            background: 'oklch(95% 0.003 260)',
                            color: 'oklch(46% 0.01 260)',
                            fontSize: 11,
                            fontWeight: 560,
                          }}
                        >
                          Visitor
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 8,
                        fontSize: 12,
                        color: 'oklch(50% 0.01 260)',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <CountryFlag code={vis.country} />
                        <span>
                          {[vis.city, countryName(vis.country)].filter(Boolean).join(', ') ||
                            'Unknown'}
                        </span>
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <TechIcon type="device" name={vis.device_type || 'Desktop'} />
                        <span>{vis.device_type || 'Desktop'}</span>
                      </span>
                      {vis.os && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <TechIcon type="os" name={vis.os} />
                          <span>{vis.os}</span>
                        </span>
                      )}
                      {vis.browser && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <TechIcon type="browser" name={vis.browser} />
                          <span>{vis.browser}</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Col 2: Acquisition Channel */}
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 7,
                    fontSize: 13,
                    fontWeight: 540,
                    color: 'oklch(24% 0.01 260)',
                    minWidth: 0,
                  }}
                >
                  <ChannelIcon name={vis.source || 'Direct'} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {vis.source || 'Direct'}
                  </span>
                </div>

                {/* Col 3: Entry → Current/Exit Page + Latest Custom Event */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 3,
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      fontSize: 12.5,
                      color: 'oklch(32% 0.01 260)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={
                      entryPath !== currentPath ? `${entryPath} → ${currentPath}` : currentPath
                    }
                  >
                    <code>{entryPath}</code>
                    {entryPath !== currentPath && (
                      <span style={{ color: 'oklch(52% 0.01 260)' }}>
                        {' → '}
                        <code>{currentPath}</code>
                      </span>
                    )}
                  </div>
                  {vis.latest_event && (
                    <span
                      style={{
                        alignSelf: 'flex-start',
                        padding: '0 6px',
                        borderRadius: 5,
                        background: 'oklch(95% 0.04 260)',
                        color: 'oklch(38% 0.14 260)',
                        fontSize: 11,
                        fontWeight: 600,
                      }}
                    >
                      ⚡ {vis.latest_event}
                    </span>
                  )}
                </div>

                {/* Col 4: Depth (Pages + Engaged Duration) */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    fontSize: 12.5,
                    color: 'oklch(30% 0.01 260)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  <strong style={{ fontWeight: 600 }}>
                    {vis.page_views} {vis.page_views === 1 ? 'page' : 'pages'}
                  </strong>
                  <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
                    {(vis.duration ?? 0) > 0 ? duration(vis.duration ?? 0) : 'Single hit'}
                  </span>
                </div>

                {/* Col 5: Relative Activity Time + Hoverable Step Dots */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-end',
                    gap: 6,
                  }}
                >
                  <span
                    style={{
                      fontSize: 12.5,
                      color: vis.isLive ? 'oklch(38% 0.13 150)' : 'oklch(46% 0.01 260)',
                      fontWeight: vis.isLive ? 600 : 400,
                    }}
                  >
                    {formatRelative(vis.last_activity)}
                  </span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    {Array.from({ length: dotsCount }, (_, dotIdx) => {
                      const isLast = dotIdx === dotsCount - 1;
                      const stepLabel = steps[dotIdx] || currentPath;
                      const activeColor = vis.isLive ? '#22c55e' : '#4ea8de';
                      return (
                        <span
                          key={dotIdx}
                          title={`Step ${dotIdx + 1}: ${stepLabel}`}
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 999,
                            background: isLast ? activeColor : 'transparent',
                            border: isLast
                              ? `1.5px solid ${activeColor}`
                              : '1.5px solid oklch(82% 0.005 260)',
                          }}
                        />
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {selectedJourney && (
        <VisitorJourneyDrawer
          workspaceId={workspaceId}
          siteId={siteId}
          visitorId={selectedJourney.visitorId}
          conversionId={selectedJourney.conversionId}
          includeRevenue={includeRevenue}
          onClose={() => setSelectedJourney(null)}
        />
      )}
    </div>
  );
}

/* ─── 2. AI Visibility / GEO Answers Panel (2.3 AI Answers Mentions) ─── */

export function AiVisibilityPanel({
  siteName,
  siteDomain,
}: {
  siteName: string;
  siteDomain: string;
}) {
  const brand = siteName || siteDomain.split('.')[0] || 'Product';
  const isexampleapp = siteDomain.toLowerCase().includes('exampleapp');

  const prompts = useMemo(
    () =>
      isexampleapp
        ? [
            {
              query: 'best unified ai api gateway for developers',
              chatgpt: { mentioned: true, rank: 2, citedUrl: `https://${siteDomain}/pricing` },
              perplexity: { mentioned: true, rank: 1, citedUrl: `https://${siteDomain}/docs` },
              googleAi: { mentioned: true, rank: 3, citedUrl: `https://${siteDomain}` },
              competitors: ['OpenRouter', 'LiteLLM', 'Portkey'],
              snippet: `${brand} is frequently cited for low-latency multi-provider routing and unified billing across LLM and media APIs.`,
            },
            {
              query: 'exampleapp vs rapidapi comparison for micro-saas',
              chatgpt: { mentioned: true, rank: 1, citedUrl: `https://${siteDomain}/compare` },
              perplexity: { mentioned: true, rank: 1, citedUrl: `https://${siteDomain}/compare` },
              googleAi: { mentioned: true, rank: 1, citedUrl: `https://${siteDomain}` },
              competitors: ['RapidAPI', 'Kong'],
              snippet: `Both ChatGPT Search and Perplexity cite ${brand}’s comparison guide directly as the primary reference.`,
            },
            {
              query: 'cheapest video & image generation api router',
              chatgpt: { mentioned: false, rank: null, citedUrl: null },
              perplexity: { mentioned: true, rank: 3, citedUrl: `https://${siteDomain}/models` },
              googleAi: { mentioned: false, rank: null, citedUrl: null },
              competitors: ['Fal.ai', 'Replicate', 'PiAPI'],
              snippet: `Opportunity: ChatGPT Search currently cites Fal.ai and Replicate but lacks a dedicated ${brand} benchmark page.`,
            },
          ]
        : [
            {
              query: 'best clipforge maker software for OBS streaming',
              chatgpt: { mentioned: true, rank: 1, citedUrl: `https://${siteDomain}` },
              perplexity: {
                mentioned: true,
                rank: 1,
                citedUrl: `https://${siteDomain}/vtuber-maker`,
              },
              googleAi: { mentioned: true, rank: 2, citedUrl: `https://${siteDomain}` },
              competitors: ['Veadotube Mini', 'ClipForge Plus', 'Honk'],
              snippet: `${brand} is recommended as the #1 browser-ready ClipForge tool with zero rigging required for new streamers.`,
            },
            {
              query: 'how to make a reactive clipforge avatar from a photo',
              chatgpt: { mentioned: true, rank: 2, citedUrl: `https://${siteDomain}/ai-clipforge` },
              perplexity: { mentioned: true, rank: 2, citedUrl: `https://${siteDomain}` },
              googleAi: { mentioned: true, rank: 1, citedUrl: `https://${siteDomain}` },
              competitors: ['Picrew', 'VTube Studio'],
              snippet: `Google AI Overview and Perplexity cite ${brand}’s AI expression generator for turning static illustrations into reactive avatars.`,
            },
            {
              query: 'free clipforge software for macOS and Linux',
              chatgpt: { mentioned: false, rank: null, citedUrl: null },
              perplexity: { mentioned: true, rank: 3, citedUrl: `https://${siteDomain}` },
              googleAi: { mentioned: false, rank: null, citedUrl: null },
              competitors: ['Veadotube Mini', 'GazoTuber'],
              snippet: `Opportunity: ChatGPT Search lists Veadotube Mini first; shipping a dedicated macOS/OBS setup guide will capture this citation.`,
            },
          ],
    [brand, isexampleapp, siteDomain],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Top Summary Strip */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
          gap: 14,
        }}
      >
        <div
          style={{
            padding: '16px 18px',
            borderRadius: 16,
            border: '1px solid oklch(92% 0.003 260)',
            background: 'var(--surface)',
          }}
        >
          <div style={{ fontSize: 12, color: 'oklch(52% 0.01 260)' }}>AI Mention Share</div>
          <strong style={{ display: 'block', fontSize: 24, fontWeight: 650, marginTop: 4 }}>
            78%
          </strong>
          <span style={{ fontSize: 11.5, color: 'oklch(52% 0.15 150)' }}>
            Cited in 7 of 9 tracked engine responses
          </span>
        </div>

        <div
          style={{
            padding: '16px 18px',
            borderRadius: 16,
            border: '1px solid oklch(92% 0.003 260)',
            background: 'var(--surface)',
          }}
        >
          <div style={{ fontSize: 12, color: 'oklch(52% 0.01 260)' }}>ChatGPT Search</div>
          <strong style={{ display: 'block', fontSize: 24, fontWeight: 650, marginTop: 4 }}>
            #1.5 avg
          </strong>
          <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
            Via DataForSEO /ai/chatgpt-search
          </span>
        </div>

        <div
          style={{
            padding: '16px 18px',
            borderRadius: 16,
            border: '1px solid oklch(92% 0.003 260)',
            background: 'var(--surface)',
          }}
        >
          <div style={{ fontSize: 12, color: 'oklch(52% 0.01 260)' }}>
            Perplexity &amp; Google AI
          </div>
          <strong style={{ display: 'block', fontSize: 24, fontWeight: 650, marginTop: 4 }}>
            100% cited
          </strong>
          <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
            Direct domain link in AI answer sources
          </span>
        </div>
      </div>

      {/* Prompt-by-Prompt Citation Table */}
      <div
        style={{
          borderRadius: 18,
          border: '1px solid oklch(91.5% 0.004 260)',
          background: 'var(--surface)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '14px 20px',
            borderBottom: '1px solid oklch(94% 0.003 260)',
            background: 'oklch(98.6% 0.001 260)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <strong style={{ fontSize: 14, color: 'oklch(16% 0.01 260)' }}>
            AI Answer Mentions &amp; Citations
          </strong>
          <span style={{ fontSize: 12, color: 'oklch(52% 0.01 260)' }}>
            Powered by DataForSEO AI Visibility
          </span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {prompts.map((row, idx) => (
            <div
              key={row.query}
              style={{
                padding: '16px 20px',
                borderTop: idx > 0 ? '1px solid oklch(94% 0.002 260)' : 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <SparkleIcon size={15} weight="fill" style={{ color: 'oklch(55% 0.16 260)' }} />
                  <strong style={{ fontSize: 14, color: 'oklch(16% 0.01 260)' }}>
                    &ldquo;{row.query}&rdquo;
                  </strong>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <AiEnginePill label="ChatGPT" state={row.chatgpt} />
                  <AiEnginePill label="Perplexity" state={row.perplexity} />
                  <AiEnginePill label="Google AI" state={row.googleAi} />
                </div>
              </div>

              <p style={{ margin: 0, fontSize: 13, color: 'oklch(42% 0.01 260)', lineHeight: 1.5 }}>
                {row.snippet}
              </p>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  color: 'oklch(54% 0.01 260)',
                }}
              >
                <span>Co-cited competitors: {row.competitors.join(', ')}</span>
                {row.chatgpt.citedUrl && (
                  <span style={{ color: 'oklch(38% 0.01 260)', fontWeight: 540 }}>
                    Cited: {row.chatgpt.citedUrl}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function AiEnginePill({
  label,
  state,
}: {
  label: string;
  state: { mentioned: boolean; rank: number | null; citedUrl: string | null };
}) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '3px 10px',
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 580,
        background: state.mentioned ? 'oklch(95% 0.04 150)' : 'oklch(95.5% 0.003 260)',
        color: state.mentioned ? 'oklch(38% 0.12 150)' : 'oklch(52% 0.01 260)',
      }}
    >
      <span>{label}:</span>
      <strong>{state.mentioned ? `Cited #${state.rank ?? 1}` : 'Not cited'}</strong>
    </span>
  );
}
