import { apiFetch } from '@/ui/query-request';

// Shared read model + helpers for the Sites screens. Both /sites and
// /sites/$id consume the same endpoint so navigation can reuse cached data.

export type SiteRow = {
  id: number;
  name: string;
  domain: string;
  logo_url: string | null;
  created_at: string;
  archived_at: string | null;
  has_allowlist: boolean;
  has_stripe: boolean;
  has_gsc: boolean;
  visitors_7d: number;
  visitors_prev_7d: number;
  visitors_wow_delta: number;
  pageviews_7d: number;
  conversions_7d: number;
  revenue_7d_cents: number;
  conversion_rate_7d: number;
  last_event_at: string | null;
  last_charge_at?: string | null;
  is_stale: boolean;
  is_dropping: boolean;
  revenue_silent?: boolean;
  silent_revenue_days?: number | null;
  sparkline: Array<{ date: string; visitors: number }>;
};

export type SitesPayload = {
  sites: SiteRow[];
  totals: {
    visitors_7d: number;
    visitors_prev_7d: number;
    stale_count: number;
    dropping_count: number;
    revenue_silent_count?: number;
  };
};

export async function fetchSites(includeArchived: boolean): Promise<SitesPayload> {
  return apiFetch<SitesPayload>(includeArchived ? '/api/sites?include_archived=1' : '/api/sites');
}

export function normalizeSiteDomain(value: string): string | null {
  const candidate = value.trim();
  if (!candidate) return null;
  try {
    const url = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(url.host)) return null;
    return url.host.toLowerCase() || null;
  } catch {
    return null;
  }
}

// Status priority matches Overview: Archived > Dropping > Stale > Revenue silent > Healthy.
export function statusChip(site: SiteRow): { cls: string; label: string } {
  if (site.archived_at) return { cls: 'c-mute', label: 'Archived' };
  if (site.is_dropping) return { cls: 'c-warn', label: 'Dropping' };
  if (site.is_stale) return { cls: 'c-warn', label: 'Stale' };
  if (site.revenue_silent) return { cls: 'c-warn', label: 'Revenue silent' };
  return { cls: 'c-ok', label: 'Healthy' };
}

// 7-day visitor sparkline as a bare stroke path. Muted color, no fill, no
// dots: data ink only, the accent stays reserved for actions (design.md §2).
export function Sparkline({ points }: { points: Array<{ date: string; visitors: number }> }) {
  const w = 72;
  const h = 18;
  const pad = 1.5;
  if (points.length < 2) return null;
  const max = Math.max(...points.map((p) => p.visitors), 1);
  const step = (w - pad * 2) / (points.length - 1);
  const d = points
    .map((p, i) => {
      const x = pad + i * step;
      const y = h - pad - (p.visitors / max) * (h - pad * 2);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
