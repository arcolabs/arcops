import http from 'node:http';
import https from 'node:https';
import { and, desc, eq, gt, gte, inArray, isNull, sql } from 'drizzle-orm';
import {
  gscDailyPages,
  gscDailyTotals,
  gscSiteLinks,
  opsIssues,
  outboundEvents,
  sites,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { emitSiteEvent } from '@/lib/events/emit';
import { resolveValidatedDeliveryUrl, type LookupFn } from '@/lib/events/url-guard';
import { createPinnedLookup } from '@/lib/indexnow';
import { sendOpsAlert } from '@/lib/ops-alerts';
import { resolveDetectedOpsIssue, upsertDetectedOpsIssue } from '@/lib/ops-issues';
import { utcDayKey } from '@/lib/utc-day';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DROP_THRESHOLD_PCT = 40;
const DEFAULT_MIN_BASELINE_CLICKS_WEEKLY = 20;
const DEFAULT_MIN_BASELINE_IMPRESSIONS_WEEKLY = 200;
const DEFAULT_URL_TIMEOUT_MS = 5_000;
const MAX_URL_PROBE_REDIRECTS = 5;
const MAX_KEY_URLS = 5;
const DEFAULT_SITEMAP_SAMPLE_SIZE = 16;
const MAX_SITEMAP_INDEX_CHILDREN = 8;
const MAX_HTML_BYTES = 128 * 1024;
const MAX_SITEMAP_BYTES = 512 * 1024;
const COOLDOWN_MS = DAY_MS;

export const HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD = 25;

const UTILITY_LOCALE_PREFIX_RE = /^\/(?:en|zh-cn|zh-tw|pt-br|ja|ko|es|fr|de|it|ru|ar|hi)(?=\/|$)/i;
const UTILITY_AUTH_PATH_RE =
  /^\/(?:app|dashboard|admin|login|signin|sign-in|signup|sign-up|register|logout|auth|account|settings|billing|checkout|cart|keys|api-keys|api|oauth|callback|preview|embed|me|unsubscribe|verify|reset-password|forgot-password)(?:\/|$)/i;

/**
 * Returns true for authenticated or utility routes where `noindex` is expected
 * (e.g. `/app/keys`, `/en/login`, `/dashboard/billing`), using exact segment
 * boundaries so public marketing routes like `/apps/`, `/docs/`, `/pricing`,
 * or `/api-reference` remain fully checked.
 */
export function isUtilityOrAuthPathname(pathname: string): boolean {
  const pathOnly = pathname.split(/[?#]/, 1)[0] ?? '/';
  const normalized = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
  const stripped = normalized.replace(UTILITY_LOCALE_PREFIX_RE, '') || '/';
  return UTILITY_AUTH_PATH_RE.test(stripped);
}

const AI_CRAWLER_PROBES = [
  {
    name: 'GPTBot',
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.0; +https://openai.com/gptbot)',
  },
  {
    name: 'ClaudeBot',
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +https://anthropic.com/claudebot)',
  },
] as const;

export type GscAnomalyKind =
  | 'gsc_clicks_drop_7d_vs_28d'
  | 'gsc_impressions_drop_7d_vs_28d'
  | 'gsc_http_url_indexed'
  | 'url_plaintext_http_200'
  | 'ai_crawler_blocked_403'
  | 'url_http_error'
  | 'url_noindex_detected'
  | 'url_canonical_mismatch';

export type GscAnomalySeverity = 'warning' | 'critical';

export interface GscAnomalyItem {
  metric: GscAnomalyKind;
  severity: GscAnomalySeverity;
  threshold: string;
  window: string;
  observed: string;
  url: string | null;
  detail: string;
}

export interface GscDailyAggregateRow {
  date: string; // YYYY-MM-DD
  clicks: number;
  impressions: number;
}

export interface GscTrafficDropInput {
  rows: readonly GscDailyAggregateRow[];
  dropThresholdPct?: number;
  minBaselineClicksWeekly?: number;
  minBaselineImpressionsWeekly?: number;
}

export interface GscTrafficMetricsSummary {
  anchor_date: string | null;
  recent_days: number;
  baseline_days: number;
  recent_7d: { clicks: number; impressions: number };
  baseline_weekly: { clicks: number; impressions: number };
  clicks_change_pct: number | null;
  impressions_change_pct: number | null;
}

export interface GscUrlProbeResult {
  url: string;
  http_status: number | null;
  canonical_url: string | null;
  has_noindex: boolean;
  error: string | null;
  anomalies: GscAnomalyItem[];
}

export type SpecializedProbeOutcome =
  | { status: 'ok'; detail: string }
  | { status: 'anomaly'; anomalies: GscAnomalyItem[] }
  | { status: 'unknown'; detail: string };

export interface GscAnomaliesReport {
  site_id: number;
  domain: string;
  checked_at: string;
  anchor_date: string | null;
  thresholds: {
    drop_pct: number;
    min_baseline_clicks_weekly: number;
    min_baseline_impressions_weekly: number;
  };
  metrics: GscTrafficMetricsSummary;
  urls_checked: GscUrlProbeResult[];
  anomalies: GscAnomalyItem[];
  probe_outcomes?: {
    plaintext_http: SpecializedProbeOutcome;
    ai_crawlers: SpecializedProbeOutcome;
  };
}

function addDaysUtc(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return utcDayKey(dt);
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

export function cleanSiteDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
}

export function evaluateGscTrafficDrops(input: GscTrafficDropInput): {
  summary: GscTrafficMetricsSummary;
  anomalies: GscAnomalyItem[];
} {
  const dropPct =
    typeof input.dropThresholdPct === 'number' &&
    Number.isFinite(input.dropThresholdPct) &&
    input.dropThresholdPct > 0 &&
    input.dropThresholdPct < 100
      ? input.dropThresholdPct
      : DEFAULT_DROP_THRESHOLD_PCT;
  const minClicks =
    typeof input.minBaselineClicksWeekly === 'number' &&
    Number.isFinite(input.minBaselineClicksWeekly) &&
    input.minBaselineClicksWeekly >= 0
      ? input.minBaselineClicksWeekly
      : DEFAULT_MIN_BASELINE_CLICKS_WEEKLY;
  const minImpressions =
    typeof input.minBaselineImpressionsWeekly === 'number' &&
    Number.isFinite(input.minBaselineImpressionsWeekly) &&
    input.minBaselineImpressionsWeekly >= 0
      ? input.minBaselineImpressionsWeekly
      : DEFAULT_MIN_BASELINE_IMPRESSIONS_WEEKLY;

  const normalized = input.rows
    .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date))
    .map((r) => ({
      date: r.date,
      clicks: Number(r.clicks) || 0,
      impressions: Number(r.impressions) || 0,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  if (normalized.length === 0) {
    return {
      summary: {
        anchor_date: null,
        recent_days: 0,
        baseline_days: 0,
        recent_7d: { clicks: 0, impressions: 0 },
        baseline_weekly: { clicks: 0, impressions: 0 },
        clicks_change_pct: null,
        impressions_change_pct: null,
      },
      anomalies: [],
    };
  }

  const anchorDate = normalized[normalized.length - 1].date;
  const recentStart = addDaysUtc(anchorDate, -6);
  const baselineEnd = addDaysUtc(anchorDate, -7);
  const baselineStart = addDaysUtc(anchorDate, -34);

  const recentRows = normalized.filter((r) => r.date >= recentStart && r.date <= anchorDate);
  const baselineRows = normalized.filter((r) => r.date >= baselineStart && r.date <= baselineEnd);

  const recentClicks = recentRows.reduce((s, r) => s + r.clicks, 0);
  const recentImpressions = recentRows.reduce((s, r) => s + r.impressions, 0);

  const baselineClicksTotal = baselineRows.reduce((s, r) => s + r.clicks, 0);
  const baselineImpressionsTotal = baselineRows.reduce((s, r) => s + r.impressions, 0);
  const baselineDays = baselineRows.length;
  const baselineWeeks = baselineDays >= 7 ? baselineDays / 7 : 0;

  const baselineWeeklyClicks = baselineWeeks > 0 ? round1(baselineClicksTotal / baselineWeeks) : 0;
  const baselineWeeklyImpressions =
    baselineWeeks > 0 ? round1(baselineImpressionsTotal / baselineWeeks) : 0;

  const clicksChangePct =
    baselineWeeklyClicks > 0
      ? round1(((recentClicks - baselineWeeklyClicks) / baselineWeeklyClicks) * 100)
      : null;
  const impressionsChangePct =
    baselineWeeklyImpressions > 0
      ? round1(((recentImpressions - baselineWeeklyImpressions) / baselineWeeklyImpressions) * 100)
      : null;

  const anomalies: GscAnomalyItem[] = [];

  if (
    baselineDays >= 7 &&
    baselineWeeklyClicks >= minClicks &&
    clicksChangePct !== null &&
    clicksChangePct <= -dropPct
  ) {
    anomalies.push({
      metric: 'gsc_clicks_drop_7d_vs_28d',
      severity: clicksChangePct <= -Math.max(60, dropPct + 15) ? 'critical' : 'warning',
      threshold: `drop >= ${dropPct}% vs 28d weekly avg (min ${minClicks} clicks/wk)`,
      window: `${recentStart}..${anchorDate} vs ${baselineStart}..${baselineEnd}`,
      observed: `recent_7d=${recentClicks}, baseline_weekly=${baselineWeeklyClicks} (${clicksChangePct}%)`,
      url: null,
      detail: `GSC clicks dropped ${Math.abs(clicksChangePct)}% (${recentClicks} vs ${baselineWeeklyClicks}/wk baseline).`,
    });
  }

  if (
    baselineDays >= 7 &&
    baselineWeeklyImpressions >= minImpressions &&
    impressionsChangePct !== null &&
    impressionsChangePct <= -dropPct
  ) {
    anomalies.push({
      metric: 'gsc_impressions_drop_7d_vs_28d',
      severity: impressionsChangePct <= -Math.max(60, dropPct + 15) ? 'critical' : 'warning',
      threshold: `drop >= ${dropPct}% vs 28d weekly avg (min ${minImpressions} impressions/wk)`,
      window: `${recentStart}..${anchorDate} vs ${baselineStart}..${baselineEnd}`,
      observed: `recent_7d=${recentImpressions}, baseline_weekly=${baselineWeeklyImpressions} (${impressionsChangePct}%)`,
      url: null,
      detail: `GSC impressions dropped ${Math.abs(impressionsChangePct)}% (${recentImpressions} vs ${baselineWeeklyImpressions}/wk baseline).`,
    });
  }

  return {
    summary: {
      anchor_date: anchorDate,
      recent_days: recentRows.length,
      baseline_days: baselineDays,
      recent_7d: { clicks: recentClicks, impressions: recentImpressions },
      baseline_weekly: {
        clicks: baselineWeeklyClicks,
        impressions: baselineWeeklyImpressions,
      },
      clicks_change_pct: clicksChangePct,
      impressions_change_pct: impressionsChangePct,
    },
    anomalies,
  };
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  return attrs;
}

export function extractHtmlSeoSignals(html: string): {
  canonicalUrl: string | null;
  hasNoindex: boolean;
} {
  let canonicalUrl: string | null = null;
  let hasNoindex = false;

  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const attrs = parseAttributes(tag);
    const rel = (attrs.rel ?? '').toLowerCase().split(/\s+/);
    if (rel.includes('canonical') && attrs.href) {
      canonicalUrl = attrs.href;
      break;
    }
  }

  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    const attrs = parseAttributes(tag);
    const name = (attrs.name ?? '').toLowerCase();
    if (name === 'robots' || name === 'googlebot') {
      const content = (attrs.content ?? '').toLowerCase();
      if (/\bnoindex\b/i.test(content)) {
        hasNoindex = true;
      }
    }
  }

  return { canonicalUrl, hasNoindex };
}

function normalizeUrlForCanonicalCompare(raw: string, baseUrl: string): URL | null {
  try {
    const u = new URL(raw, baseUrl);
    u.hash = '';
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u;
  } catch {
    return null;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

async function performPinnedRequest(
  url: URL,
  address: { address: string; family: number },
  timeoutMs: number,
  opts: { userAgent?: string; maxBytes?: number } = {},
): Promise<{
  status: number;
  location: string | null;
  xRobotsTag: string;
  contentType: string;
  body: string;
  truncated: boolean;
}> {
  const maxBytes = opts.maxBytes ?? MAX_HTML_BYTES;
  const userAgent = opts.userAgent ?? 'ArcopsGscAnomalyMonitor/1.0';
  const isHttp = url.protocol === 'http:';

  return new Promise((resolve, reject) => {
    const bareHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(bareHost) || bareHost.includes(':');
    const port = url.port ? Number(url.port) : isHttp ? 80 : 443;
    const reqOptions = {
      protocol: url.protocol,
      hostname: bareHost,
      port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      timeout: timeoutMs,
      lookup: createPinnedLookup(address),
      ...(!isHttp ? { rejectUnauthorized: true, ...(!isIp ? { servername: bareHost } : {}) } : {}),
      headers: {
        host: url.host,
        'user-agent': userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    };

    const transport = isHttp ? http : https;
    const req = transport.request(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const rawLoc = res.headers.location;
      const location = (Array.isArray(rawLoc) ? rawLoc[0] : rawLoc)?.trim() || null;
      const rawRobots = res.headers['x-robots-tag'];
      const xRobotsTag = Array.isArray(rawRobots) ? rawRobots.join(', ') : (rawRobots ?? '');
      const rawCt = res.headers['content-type'];
      const contentType = (Array.isArray(rawCt) ? rawCt[0] : rawCt) ?? '';

      if (status >= 300 && status < 400) {
        res.destroy();
        resolve({ status, location, xRobotsTag, contentType, body: '', truncated: false });
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve({
          status,
          location,
          xRobotsTag,
          contentType,
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
        });
      };
      res.on('data', (chunk: Buffer) => {
        if (total >= maxBytes) {
          truncated = true;
          return;
        }
        const remaining = maxBytes - total;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        total += slice.length;
        if (chunk.length > remaining || total >= maxBytes) {
          truncated = true;
          res.destroy();
        }
      });
      res.on('end', done);
      res.on('close', done);
      res.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('probe_timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

class UrlGuardRejectedError extends Error {}

function normalizeUrlForSitemapMatch(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

export async function probeKeyUrlHealth(
  targetUrl: string,
  opts: {
    fetchFn?: FetchLike;
    lookupFn?: LookupFn;
    timeoutMs?: number;
    inSitemap?: boolean | null;
  } = {},
): Promise<GscUrlProbeResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_URL_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;
  let currentUrl = targetUrl;

  try {
    let finalStatus = 0;
    let xRobots = '';
    let contentType = '';
    let body = '';

    for (let hop = 0; hop <= MAX_URL_PROBE_REDIRECTS; hop += 1) {
      let validated: Awaited<ReturnType<typeof resolveValidatedDeliveryUrl>>;
      try {
        validated = await resolveValidatedDeliveryUrl(currentUrl, {
          allowOwnDomain: true,
          allowHttp: false,
          lookup: opts.lookupFn,
        });
      } catch (err) {
        throw new UrlGuardRejectedError(err instanceof Error ? err.message : String(err));
      }

      const remainingMs = Math.max(1, deadlineMs - Date.now());
      if (opts.fetchFn) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remainingMs);
        let res: Response;
        try {
          res = await opts.fetchFn(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'user-agent': 'ArcopsGscAnomalyMonitor/1.0',
              accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            },
          });
        } finally {
          clearTimeout(timer);
        }

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location')?.trim();
          await Promise.resolve(res.body?.cancel()).catch(() => undefined);
          if (!location) {
            finalStatus = res.status;
            break;
          }
          if (hop === MAX_URL_PROBE_REDIRECTS) {
            throw new UrlGuardRejectedError('redirect_limit_exceeded');
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        finalStatus = res.status;
        xRobots = res.headers.get('x-robots-tag') ?? '';
        contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        if (finalStatus < 400 && (contentType.includes('text/html') || contentType === '')) {
          body = (await res.text()).slice(0, MAX_HTML_BYTES);
        } else {
          await Promise.resolve(res.body?.cancel()).catch(() => undefined);
        }
        break;
      }

      const selectedAddress =
        validated.addresses.find((a) => a.family === 4) ?? validated.addresses[0];
      if (!selectedAddress) {
        throw new UrlGuardRejectedError('url_dns_unresolvable');
      }
      const pinned = await performPinnedRequest(validated.url, selectedAddress, remainingMs);
      if (pinned.status >= 300 && pinned.status < 400) {
        if (!pinned.location) {
          finalStatus = pinned.status;
          break;
        }
        if (hop === MAX_URL_PROBE_REDIRECTS) {
          throw new UrlGuardRejectedError('redirect_limit_exceeded');
        }
        currentUrl = new URL(pinned.location, currentUrl).toString();
        continue;
      }

      finalStatus = pinned.status;
      xRobots = pinned.xRobotsTag;
      contentType = pinned.contentType.toLowerCase();
      body = pinned.body.slice(0, MAX_HTML_BYTES);
      break;
    }

    const anomalies: GscAnomalyItem[] = [];
    const isConfirmedRetired = finalStatus === 410 && opts.inSitemap === false;
    let hasNoindex = /\bnoindex\b/i.test(xRobots);
    let canonicalUrl: string | null = null;

    if (finalStatus >= 400) {
      if (isConfirmedRetired) {
        // Double-confirmed intentional retirement: absent from complete sitemap + HTTP 410 Gone.
      } else if (finalStatus === 404 && opts.inSitemap === false) {
        anomalies.push({
          metric: 'url_http_error',
          severity: 'warning',
          threshold: 'HTTP status < 400',
          window: 'live',
          observed: `HTTP ${finalStatus}`,
          url: targetUrl,
          detail: `Retired/unlisted GSC URL returned HTTP 404 (not in sitemap): ${targetUrl}`,
        });
      } else {
        anomalies.push({
          metric: 'url_http_error',
          severity:
            finalStatus >= 500 || finalStatus === 404 || finalStatus === 410
              ? 'critical'
              : 'warning',
          threshold: 'HTTP status < 400',
          window: 'live',
          observed: `HTTP ${finalStatus}`,
          url: targetUrl,
          detail: `Key URL returned HTTP ${finalStatus}: ${targetUrl}`,
        });
      }
    } else if (contentType.includes('text/html') || contentType === '') {
      const signals = extractHtmlSeoSignals(body);
      if (signals.hasNoindex) hasNoindex = true;
      canonicalUrl = signals.canonicalUrl;
    }

    if (hasNoindex && !isConfirmedRetired) {
      let isUtilityRoute = false;
      try {
        isUtilityRoute = isUtilityOrAuthPathname(new URL(targetUrl).pathname);
      } catch {
        isUtilityRoute = false;
      }
      if (!isUtilityRoute) {
        anomalies.push({
          metric: 'url_noindex_detected',
          severity: 'critical',
          threshold: 'no noindex directive on key URL',
          window: 'live',
          observed: 'noindex present',
          url: targetUrl,
          detail: `noindex directive detected on key URL: ${targetUrl}`,
        });
      }
    }

    if (canonicalUrl) {
      const expected = normalizeUrlForCanonicalCompare(currentUrl || targetUrl, targetUrl);
      const declared = normalizeUrlForCanonicalCompare(canonicalUrl, currentUrl || targetUrl);
      if (
        expected &&
        declared &&
        (declared.hostname.toLowerCase() !== expected.hostname.toLowerCase() ||
          declared.pathname !== expected.pathname)
      ) {
        anomalies.push({
          metric: 'url_canonical_mismatch',
          severity: 'warning',
          threshold: 'canonical matches requested host and path',
          window: 'live',
          observed: `canonical=${declared.toString()}`,
          url: targetUrl,
          detail: `Canonical mismatch on ${targetUrl}: declared canonical points to ${declared.toString()}`,
        });
      }
    }

    return {
      url: targetUrl,
      http_status: finalStatus,
      canonical_url: canonicalUrl,
      has_noindex: hasNoindex,
      error: null,
      anomalies,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof UrlGuardRejectedError) {
      return {
        url: targetUrl,
        http_status: null,
        canonical_url: null,
        has_noindex: false,
        error: msg,
        anomalies: [],
      };
    }
    return {
      url: targetUrl,
      http_status: null,
      canonical_url: null,
      has_noindex: false,
      error: msg,
      anomalies: [
        {
          metric: 'url_http_error',
          severity: 'critical',
          threshold: 'URL reachable within 5s',
          window: 'live',
          observed: `fetch_failed (${msg.slice(0, 120)})`,
          url: targetUrl,
          detail: `Failed to fetch key URL ${targetUrl}: ${msg.slice(0, 120)}`,
        },
      ],
    };
  }
}

/**
 * Active probe for plaintext `http://<domain>/` serving 200 instead of
 * redirecting to HTTPS (`301`/`308`), returning an explicit tri-state outcome
 * (`ok` | `anomaly` | `unknown`) so transport/DNS failures never falsely resolve issues.
 */
export async function probeHttpUrlRedirectsToHttps(
  rawHttpUrl: string,
  opts: { fetchFn?: FetchLike; lookupFn?: LookupFn; timeoutMs?: number } = {},
): Promise<SpecializedProbeOutcome> {
  const httpUrl = rawHttpUrl.trim();
  if (!httpUrl.toLowerCase().startsWith('http://')) {
    return { status: 'unknown', detail: `Invalid plaintext http:// URL: ${httpUrl}.` };
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_URL_TIMEOUT_MS;

  try {
    const validated = await resolveValidatedDeliveryUrl(httpUrl, {
      allowOwnDomain: true,
      allowHttp: true,
      lookup: opts.lookupFn,
    });

    let status = 0;
    let location: string | null = null;
    if (opts.fetchFn) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await opts.fetchFn(httpUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'user-agent': 'ArcopsGscAnomalyMonitor/1.0' },
        });
        status = res.status;
        location = res.headers.get('location')?.trim() || null;
        await Promise.resolve(res.body?.cancel()).catch(() => undefined);
      } finally {
        clearTimeout(timer);
      }
    } else {
      const selectedAddress =
        validated.addresses.find((a) => a.family === 4) ?? validated.addresses[0];
      if (!selectedAddress) {
        return { status: 'unknown', detail: `No resolved IP address for ${httpUrl}.` };
      }
      const res = await performPinnedRequest(validated.url, selectedAddress, timeoutMs, {
        maxBytes: 1024,
      });
      status = res.status;
      location = res.location;
    }

    if (status === 200) {
      return {
        status: 'anomaly',
        anomalies: [
          {
            metric: 'url_plaintext_http_200',
            severity: 'critical',
            threshold: 'http:// must redirect to https:// (301/308)',
            window: 'live',
            observed: 'HTTP 200 on plaintext http://',
            url: httpUrl,
            detail: `Plaintext ${httpUrl} returned HTTP 200 instead of redirecting to HTTPS (enables http:// duplicate indexing).`,
          },
        ],
      };
    }

    if (status >= 300 && status < 400 && location) {
      if (location.toLowerCase().startsWith('https://')) {
        return {
          status: 'ok',
          detail: `Plaintext ${httpUrl} redirects cleanly to ${location} (HTTP ${status}).`,
        };
      }
      if (location.toLowerCase().startsWith('http://')) {
        return {
          status: 'anomaly',
          anomalies: [
            {
              metric: 'url_plaintext_http_200',
              severity: 'warning',
              threshold: 'http:// must redirect to https://',
              window: 'live',
              observed: `HTTP ${status} -> ${location}`,
              url: httpUrl,
              detail: `Plaintext ${httpUrl} redirects to non-HTTPS location ${location}.`,
            },
          ],
        };
      }
      return {
        status: 'unknown',
        detail: `Plaintext ${httpUrl} returned HTTP ${status} with non-HTTPS relative location ${location}.`,
      };
    }

    return {
      status: 'unknown',
      detail: `Plaintext ${httpUrl} returned unexpected HTTP ${status} without HTTPS redirect.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'unknown',
      detail: `Plaintext HTTP probe failed for ${httpUrl}: ${msg.slice(0, 120)}`,
    };
  }
}

export async function probePlaintextHttpRedirectStatus(
  domain: string,
  opts: { fetchFn?: FetchLike; lookupFn?: LookupFn; timeoutMs?: number } = {},
): Promise<SpecializedProbeOutcome> {
  const cleanDomain = cleanSiteDomain(domain);
  if (!cleanDomain) {
    return { status: 'unknown', detail: 'Invalid site domain for plaintext HTTP redirect probe.' };
  }
  return probeHttpUrlRedirectsToHttps(`http://${cleanDomain}/`, opts);
}

export async function probePlaintextHttpRedirect(
  domain: string,
  opts: { fetchFn?: FetchLike; lookupFn?: LookupFn; timeoutMs?: number } = {},
): Promise<GscAnomalyItem | null> {
  const outcome = await probePlaintextHttpRedirectStatus(domain, opts);
  return outcome.status === 'anomaly' ? (outcome.anomalies[0] ?? null) : null;
}

/**
 * Active probe for AI crawlers (`GPTBot`, `ClaudeBot`) receiving HTTP 403
 * (e.g. Cloudflare AI bot blocking misconfiguration), returning an explicit
 * tri-state outcome (`ok` | `anomaly` | `unknown`).
 */
export async function probeAiCrawlerAccessStatus(
  domain: string,
  opts: { fetchFn?: FetchLike; lookupFn?: LookupFn; timeoutMs?: number } = {},
): Promise<SpecializedProbeOutcome> {
  const cleanDomain = cleanSiteDomain(domain);
  if (!cleanDomain) {
    return { status: 'unknown', detail: 'Invalid site domain for AI crawler probe.' };
  }
  const httpsUrl = `https://${cleanDomain}/`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_URL_TIMEOUT_MS;
  const blocked: string[] = [];
  const allowed: string[] = [];
  const inconclusive: string[] = [];

  for (const bot of AI_CRAWLER_PROBES) {
    try {
      let currentUrl = httpsUrl;
      let finalStatus = 0;
      let hopError: string | null = null;

      for (let hop = 0; hop <= MAX_URL_PROBE_REDIRECTS; hop += 1) {
        let validated: Awaited<ReturnType<typeof resolveValidatedDeliveryUrl>>;
        try {
          validated = await resolveValidatedDeliveryUrl(currentUrl, {
            allowOwnDomain: true,
            allowHttp: false,
            lookup: opts.lookupFn,
          });
        } catch {
          hopError = 'guard-error';
          break;
        }

        let status = 0;
        let location: string | null = null;
        if (opts.fetchFn) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await opts.fetchFn(currentUrl, {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: { 'user-agent': bot.userAgent },
            });
            status = res.status;
            location = res.headers.get('location')?.trim() || null;
            await Promise.resolve(res.body?.cancel()).catch(() => undefined);
          } finally {
            clearTimeout(timer);
          }
        } else {
          const selectedAddress =
            validated.addresses.find((a) => a.family === 4) ?? validated.addresses[0];
          if (!selectedAddress) {
            hopError = 'no-ip';
            break;
          }
          const res = await performPinnedRequest(validated.url, selectedAddress, timeoutMs, {
            userAgent: bot.userAgent,
            maxBytes: 1024,
          });
          status = res.status;
          location = res.location;
        }

        if (status >= 300 && status < 400) {
          if (!location || hop === MAX_URL_PROBE_REDIRECTS) {
            hopError = !location ? `HTTP ${status} missing-location` : 'too-many-redirects';
            break;
          }
          try {
            currentUrl = new URL(location, currentUrl).toString();
          } catch {
            hopError = 'invalid-redirect';
            break;
          }
          continue;
        }

        finalStatus = status;
        break;
      }

      if (hopError) {
        inconclusive.push(`${bot.name}(${hopError})`);
      } else if (finalStatus === 403) {
        blocked.push(bot.name);
      } else if (finalStatus >= 200 && finalStatus < 300) {
        allowed.push(bot.name);
      } else {
        inconclusive.push(`${bot.name}(HTTP ${finalStatus})`);
      }
    } catch {
      inconclusive.push(`${bot.name}(network-error)`);
    }
  }

  if (blocked.length > 0) {
    return {
      status: 'anomaly',
      anomalies: [
        {
          metric: 'ai_crawler_blocked_403',
          severity: 'critical',
          threshold: 'GPTBot & ClaudeBot must not receive HTTP 403',
          window: 'live',
          observed: `HTTP 403 for ${blocked.join(', ')}`,
          url: httpsUrl,
          detail: `AI crawlers blocked with HTTP 403 on ${httpsUrl}: ${blocked.join(', ')}.`,
        },
      ],
    };
  }

  if (allowed.length === AI_CRAWLER_PROBES.length) {
    return {
      status: 'ok',
      detail: `AI crawlers (${allowed.join(', ')}) received valid access on ${httpsUrl}.`,
    };
  }

  return {
    status: 'unknown',
    detail: `AI crawler probe inconclusive on ${httpsUrl}: ${inconclusive.join(', ')}.`,
  };
}

export async function probeAiCrawlerAccess(
  domain: string,
  opts: { fetchFn?: FetchLike; lookupFn?: LookupFn; timeoutMs?: number } = {},
): Promise<GscAnomalyItem[]> {
  const outcome = await probeAiCrawlerAccessStatus(domain, opts);
  return outcome.status === 'anomaly' ? outcome.anomalies : [];
}

export function extractSitemapLocs(xml: string): {
  isIndex: boolean;
  locs: string[];
} {
  const isIndex = /<sitemapindex\b/i.test(xml);
  const locs: string[] = [];
  const locRe = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = locRe.exec(xml)) !== null) {
    const raw = m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
    if (raw.startsWith('http://') || raw.startsWith('https://')) {
      locs.push(raw);
    }
  }
  return { isIndex, locs };
}

function urlStratumKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length === 0) return '/';
    if (parts.length === 1) return `/${parts[0]}`;
    return `/${parts[0]}/${parts[1]}`;
  } catch {
    return '/';
  }
}

/**
 * Selects up to `limit` URLs stratified across path/locale clusters so every
 * URL template is represented rather than sampling only one locale or hub.
 */
export function sampleStratifiedSitemapUrls(
  urls: readonly string[],
  limit: number,
  seedOffset = 0,
): string[] {
  if (limit <= 0 || urls.length === 0) return [];
  const deduped = [...new Set(urls)];
  if (deduped.length <= limit) return deduped;

  const buckets = new Map<string, string[]>();
  for (const url of deduped) {
    const key = urlStratumKey(url);
    const list = buckets.get(key) ?? [];
    list.push(url);
    buckets.set(key, list);
  }

  const rawBuckets = [...buckets.values()].map((list) => {
    const offset = Math.abs(seedOffset) % list.length;
    return offset === 0 ? list : [...list.slice(offset), ...list.slice(0, offset)];
  });
  const bucketRotation = rawBuckets.length > 0 ? Math.abs(seedOffset) % rawBuckets.length : 0;
  const bucketLists =
    bucketRotation === 0
      ? rawBuckets
      : [...rawBuckets.slice(bucketRotation), ...rawBuckets.slice(0, bucketRotation)];

  const selected: string[] = [];
  let cursor = 0;
  while (selected.length < limit) {
    let addedInRound = false;
    for (const list of bucketLists) {
      if (cursor < list.length) {
        selected.push(list[cursor]!);
        addedInRound = true;
        if (selected.length >= limit) break;
      }
    }
    if (!addedInRound) break;
    cursor += 1;
  }
  return selected;
}

async function fetchXmlDocument(
  url: string,
  opts: { fetchFn?: FetchLike; lookupFn?: LookupFn; timeoutMs?: number },
): Promise<{ text: string; truncated: boolean } | null> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_URL_TIMEOUT_MS;
  try {
    const validated = await resolveValidatedDeliveryUrl(url, {
      allowOwnDomain: true,
      allowHttp: false,
      lookup: opts.lookupFn,
    });
    if (opts.fetchFn) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await opts.fetchFn(url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'user-agent': 'ArcopsGscAnomalyMonitor/1.0',
            accept: 'application/xml,text/xml',
          },
        });
        if (!res.ok) {
          await Promise.resolve(res.body?.cancel()).catch(() => undefined);
          return null;
        }
        const raw = await res.text();
        return {
          text: raw.slice(0, MAX_SITEMAP_BYTES),
          truncated: Buffer.byteLength(raw, 'utf8') > MAX_SITEMAP_BYTES,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    const selectedAddress =
      validated.addresses.find((a) => a.family === 4) ?? validated.addresses[0];
    if (!selectedAddress) return null;
    const pinned = await performPinnedRequest(validated.url, selectedAddress, timeoutMs, {
      maxBytes: MAX_SITEMAP_BYTES,
    });
    return pinned.status >= 200 && pinned.status < 300
      ? { text: pinned.body, truncated: pinned.truncated }
      : null;
  } catch {
    return null;
  }
}

export async function fetchSiteSitemapInventory(
  domain: string,
  opts: {
    fetchFn?: FetchLike;
    lookupFn?: LookupFn;
    timeoutMs?: number;
    maxUrls?: number;
  } = {},
): Promise<{ urls: string[]; complete: boolean }> {
  const cleanDomain = cleanSiteDomain(domain);
  if (!cleanDomain) return { urls: [], complete: false };
  const maxUrls = opts.maxUrls ?? 2_000;
  const isOwnHost = (raw: string) => {
    try {
      const h = new URL(raw).hostname.toLowerCase();
      return h === cleanDomain || h.endsWith(`.${cleanDomain}`);
    } catch {
      return false;
    }
  };

  const hasCompleteUrlsetXml = (xml: string) =>
    /<(?:[a-z0-9_-]+:)?urlset\b/i.test(xml) && /<\/(?:[a-z0-9_-]+:)?urlset\s*>/i.test(xml);
  const hasCompleteSitemapIndexXml = (xml: string) =>
    /<(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(xml) &&
    /<\/(?:[a-z0-9_-]+:)?sitemapindex\s*>/i.test(xml);

  const rootCandidates = [
    `https://${cleanDomain}/sitemap.xml`,
    `https://${cleanDomain}/sitemap-index.xml`,
  ];

  let rootDoc: { text: string; truncated: boolean } | null = null;
  for (const candidate of rootCandidates) {
    const candidateDoc = await fetchXmlDocument(candidate, opts);
    if (candidateDoc && /<(urlset|sitemapindex)\b/i.test(candidateDoc.text)) {
      rootDoc = candidateDoc;
      break;
    }
  }
  if (!rootDoc) return { urls: [], complete: false };

  let complete = !rootDoc.truncated;
  const parsed = extractSitemapLocs(rootDoc.text);
  if (!parsed.isIndex) {
    if (!hasCompleteUrlsetXml(rootDoc.text)) complete = false;
    const ownLocs = parsed.locs.filter(isOwnHost);
    if (ownLocs.length > maxUrls) complete = false;
    return {
      urls: ownLocs.slice(0, maxUrls),
      complete: complete && ownLocs.length > 0,
    };
  }

  if (!hasCompleteSitemapIndexXml(rootDoc.text)) {
    complete = false;
  }

  const collected: string[] = [];
  const allChildren = parsed.locs.filter(isOwnHost);
  if (allChildren.length > MAX_SITEMAP_INDEX_CHILDREN) {
    complete = false;
  }
  const childSitemaps = allChildren.slice(0, MAX_SITEMAP_INDEX_CHILDREN);
  for (const childUrl of childSitemaps) {
    if (collected.length >= maxUrls) {
      complete = false;
      break;
    }
    const childDoc = await fetchXmlDocument(childUrl, opts);
    if (!childDoc) {
      complete = false;
      continue;
    }
    if (childDoc.truncated) {
      complete = false;
    }
    const childParsed = extractSitemapLocs(childDoc.text);
    if (childParsed.isIndex || !hasCompleteUrlsetXml(childDoc.text)) {
      complete = false;
      continue;
    }
    for (const loc of childParsed.locs) {
      if (isOwnHost(loc)) {
        if (collected.length >= maxUrls) {
          complete = false;
          break;
        }
        collected.push(loc);
      }
    }
  }
  return { urls: collected, complete: complete && collected.length > 0 };
}

export async function fetchSiteSitemapUrls(
  domain: string,
  opts: {
    fetchFn?: FetchLike;
    lookupFn?: LookupFn;
    timeoutMs?: number;
    maxUrls?: number;
  } = {},
): Promise<string[]> {
  return (await fetchSiteSitemapInventory(domain, opts)).urls;
}

export async function detectIndexedHttpUrls(
  siteId: number,
  domain: string,
  db = systemDb,
  now = new Date(),
  opts: {
    urlRedirectsToHttps?: (httpUrl: string) => Promise<boolean>;
  } = {},
): Promise<GscAnomalyItem[]> {
  const cleanDomain = cleanSiteDomain(domain);
  const cutoff = utcDayKey(new Date(now.getTime() - 30 * DAY_MS));
  const httpRows = await db
    .select({
      page: gscDailyPages.page,
      clicks: sql<number>`COALESCE(SUM(${gscDailyPages.clicks}), 0)::int`,
      impressions: sql<number>`COALESCE(SUM(${gscDailyPages.impressions}), 0)::int`,
    })
    .from(gscDailyPages)
    .where(
      and(
        eq(gscDailyPages.siteId, siteId),
        gte(gscDailyPages.date, cutoff),
        sql`lower(${gscDailyPages.page}) LIKE 'http://%'`,
      ),
    )
    .groupBy(gscDailyPages.page)
    .orderBy(desc(sql`COALESCE(SUM(${gscDailyPages.impressions}), 0)`))
    .limit(5);

  const anomalies: GscAnomalyItem[] = [];
  for (const row of httpRows) {
    if (!row.page || !row.page.toLowerCase().startsWith('http://')) continue;
    try {
      const host = new URL(row.page).hostname.toLowerCase();
      if (host !== cleanDomain && !host.endsWith(`.${cleanDomain}`)) continue;
    } catch {
      continue;
    }
    const clicks = Number(row.clicks ?? 0);
    const redirectsToHttps = opts.urlRedirectsToHttps
      ? await opts.urlRedirectsToHttps(row.page)
      : false;
    if (redirectsToHttps && clicks < HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD) {
      continue;
    }
    const severity: GscAnomalyItem['severity'] = redirectsToHttps ? 'warning' : 'critical';
    const detailSuffix = redirectsToHttps ? ' (live http:// already redirects to HTTPS)' : '';
    anomalies.push({
      metric: 'gsc_http_url_indexed',
      severity,
      threshold: '0 plaintext http:// URLs indexed in GSC',
      window: '30d',
      observed: `clicks=${clicks}, impressions=${row.impressions}`,
      url: row.page,
      detail: `Plaintext http:// URL indexed in GSC: ${row.page} (${clicks} clicks, ${row.impressions} impressions in 30d)${detailSuffix}.`,
    });
  }
  return anomalies;
}

export async function checkIndexedHttpUrlStatus(
  siteId: number,
  targetUrl: string | null,
  db = systemDb,
  now = new Date(),
): Promise<{
  status: 'ok' | 'still_indexed' | 'unknown';
  detail: string;
  clicks?: number;
  impressions?: number;
}> {
  const cutoff = utcDayKey(new Date(now.getTime() - 30 * DAY_MS));
  const [windowRow] = await db
    .select({
      cnt: sql<number>`COUNT(*)::int`,
    })
    .from(gscDailyPages)
    .where(and(eq(gscDailyPages.siteId, siteId), gte(gscDailyPages.date, cutoff)))
    .limit(1);

  if (!windowRow || Number(windowRow.cnt ?? 0) === 0) {
    return {
      status: 'unknown',
      detail: 'No GSC page rows available in the 30d window to confirm http:// de-indexing.',
    };
  }

  const normalizedTarget = targetUrl?.trim() || null;
  const matchCondition = normalizedTarget
    ? and(
        eq(gscDailyPages.siteId, siteId),
        gte(gscDailyPages.date, cutoff),
        eq(gscDailyPages.page, normalizedTarget),
      )
    : and(
        eq(gscDailyPages.siteId, siteId),
        gte(gscDailyPages.date, cutoff),
        sql`lower(${gscDailyPages.page}) LIKE 'http://%'`,
      );

  const [matchRow] = await db
    .select({
      page: gscDailyPages.page,
      clicks: sql<number>`COALESCE(SUM(${gscDailyPages.clicks}), 0)::int`,
      impressions: sql<number>`COALESCE(SUM(${gscDailyPages.impressions}), 0)::int`,
    })
    .from(gscDailyPages)
    .where(matchCondition)
    .groupBy(gscDailyPages.page)
    .limit(1);

  if (matchRow?.page) {
    const clicks = Number(matchRow.clicks ?? 0);
    const impressions = Number(matchRow.impressions ?? 0);
    return {
      status: 'still_indexed',
      detail: `Plaintext http:// URL still present in GSC 30d window: ${matchRow.page} (${clicks} clicks, ${impressions} impressions).`,
      clicks,
      impressions,
    };
  }

  return {
    status: 'ok',
    detail: normalizedTarget
      ? `Plaintext http:// URL ${normalizedTarget} no longer appears in the GSC 30d window.`
      : 'No plaintext http:// URLs remain in the GSC 30d window.',
  };
}

export async function collectSiteKeyUrls(
  siteId: number,
  domain: string,
  db = systemDb,
): Promise<string[]> {
  const cleanDomain = cleanSiteDomain(domain);
  const homepage = `https://${cleanDomain}/`;
  const urls = new Set<string>([homepage]);

  const cutoff = utcDayKey(new Date(Date.now() - 30 * DAY_MS));
  const topPages = await db
    .select({
      page: gscDailyPages.page,
      clicks: sql<number>`COALESCE(SUM(${gscDailyPages.clicks}), 0)::int`,
    })
    .from(gscDailyPages)
    .where(
      and(
        eq(gscDailyPages.siteId, siteId),
        gte(gscDailyPages.date, cutoff),
        gt(gscDailyPages.clicks, 0),
      ),
    )
    .groupBy(gscDailyPages.page)
    .orderBy(desc(sql`COALESCE(SUM(${gscDailyPages.clicks}), 0)`))
    .limit(MAX_KEY_URLS);

  for (const row of topPages) {
    if (Number(row.clicks ?? 0) <= 0) continue;
    try {
      const parsed = new URL(
        row.page.startsWith('http')
          ? row.page
          : `https://${cleanDomain}${row.page.startsWith('/') ? '' : '/'}${row.page}`,
      );
      const host = parsed.hostname.toLowerCase();
      if (host === cleanDomain || host.endsWith(`.${cleanDomain}`)) {
        // Never silently rewrite http:// pages into https:// here — http://
        // indexed pages are flagged explicitly by detectIndexedHttpUrls.
        // Keep utility/auth routes in keyUrls so HTTP errors (e.g. 500 on /login)
        // and stale noindex auto-resolution still run; probeKeyUrlHealth exempts
        // only url_noindex_detected on those routes.
        if (parsed.protocol === 'https:') {
          urls.add(parsed.toString());
        }
      }
    } catch {
      // Ignore malformed page entries from historical sync
    }
    if (urls.size >= MAX_KEY_URLS) break;
  }

  return [...urls].slice(0, MAX_KEY_URLS);
}

export async function inspectSiteGscAnomalies(
  site: { id: number; domain: string },
  opts: {
    db?: typeof systemDb;
    dropThresholdPct?: number;
    minBaselineClicksWeekly?: number;
    minBaselineImpressionsWeekly?: number;
    checkUrls?: boolean;
    sitemapSampleSize?: number;
    fetchFn?: FetchLike;
    lookupFn?: LookupFn;
    now?: Date;
  } = {},
): Promise<GscAnomaliesReport> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const dropPct =
    opts.dropThresholdPct ??
    (Number(process.env.GSC_ANOMALY_DROP_PCT) || DEFAULT_DROP_THRESHOLD_PCT);
  const minClicks =
    opts.minBaselineClicksWeekly ??
    (Number(process.env.GSC_ANOMALY_MIN_CLICKS) || DEFAULT_MIN_BASELINE_CLICKS_WEEKLY);
  const minImpressions =
    opts.minBaselineImpressionsWeekly ??
    (Number(process.env.GSC_ANOMALY_MIN_IMPRESSIONS) || DEFAULT_MIN_BASELINE_IMPRESSIONS_WEEKLY);

  const windowStart = utcDayKey(new Date(now.getTime() - 45 * DAY_MS));
  const rows = await db
    .select({
      date: gscDailyTotals.date,
      clicks: sql<number>`COALESCE(${gscDailyTotals.clicks}, 0)::int`,
      impressions: sql<number>`COALESCE(${gscDailyTotals.impressions}, 0)::int`,
    })
    .from(gscDailyTotals)
    .where(and(eq(gscDailyTotals.siteId, site.id), gte(gscDailyTotals.date, windowStart)))
    .orderBy(gscDailyTotals.date);

  const { summary, anomalies } = evaluateGscTrafficDrops({
    rows,
    dropThresholdPct: dropPct,
    minBaselineClicksWeekly: minClicks,
    minBaselineImpressionsWeekly: minImpressions,
  });

  const urlsChecked: GscUrlProbeResult[] = [];
  let probeOutcomes: GscAnomaliesReport['probe_outcomes'];
  if (opts.checkUrls !== false) {
    // Active plaintext http:// 200 probe first, cached per exact URL so
    // suppress/downgrade only applies when that specific http:// URL redirects to HTTPS.
    const plaintextHttpOutcome = await probePlaintextHttpRedirectStatus(site.domain, {
      fetchFn: opts.fetchFn,
      lookupFn: opts.lookupFn,
    });
    const httpRedirectCache = new Map<string, SpecializedProbeOutcome>();
    const apexClean = cleanSiteDomain(site.domain);
    if (apexClean) {
      httpRedirectCache.set(`http://${apexClean}/`, plaintextHttpOutcome);
    }
    const indexedHttpAnomalies = await detectIndexedHttpUrls(site.id, site.domain, db, now, {
      urlRedirectsToHttps: async (httpUrl) => {
        const cached = httpRedirectCache.get(httpUrl);
        if (cached) return cached.status === 'ok';
        const outcome = await probeHttpUrlRedirectsToHttps(httpUrl, {
          fetchFn: opts.fetchFn,
          lookupFn: opts.lookupFn,
        });
        httpRedirectCache.set(httpUrl, outcome);
        return outcome.status === 'ok';
      },
    });
    anomalies.push(...indexedHttpAnomalies);
    if (plaintextHttpOutcome.status === 'anomaly') {
      anomalies.push(...plaintextHttpOutcome.anomalies);
    }

    // Active AI crawler (GPTBot / ClaudeBot) 403 probe.
    const aiCrawlersOutcome = await probeAiCrawlerAccessStatus(site.domain, {
      fetchFn: opts.fetchFn,
      lookupFn: opts.lookupFn,
    });
    if (aiCrawlersOutcome.status === 'anomaly') {
      anomalies.push(...aiCrawlersOutcome.anomalies);
    }

    probeOutcomes = {
      plaintext_http: plaintextHttpOutcome,
      ai_crawlers: aiCrawlersOutcome,
    };

    // Combine top GSC key URLs with 15-20 stratified sitemap URLs so unindexed
    // or non-top pages with 404s / broken canonicals are actively caught.
    const keyUrls = await collectSiteKeyUrls(site.id, site.domain, db);
    const sitemapSampleSize = opts.sitemapSampleSize ?? DEFAULT_SITEMAP_SAMPLE_SIZE;
    const sitemapInventory =
      sitemapSampleSize > 0
        ? await fetchSiteSitemapInventory(site.domain, {
            fetchFn: opts.fetchFn,
            lookupFn: opts.lookupFn,
          })
        : { urls: [] as string[], complete: false };
    const allSitemapUrls = sitemapInventory.urls;
    const daySeed = Math.floor(now.getTime() / DAY_MS) + site.id;
    const sampledSitemapUrls = sampleStratifiedSitemapUrls(
      allSitemapUrls.filter((u) => !keyUrls.includes(u)),
      sitemapSampleSize,
      daySeed,
    );
    const targetUrls = [...new Set([...keyUrls, ...sampledSitemapUrls])];

    const sitemapUrlSet = new Set<string>();
    for (const sitemapUrl of allSitemapUrls) {
      const normalized = normalizeUrlForSitemapMatch(sitemapUrl);
      if (normalized) sitemapUrlSet.add(normalized);
    }
    const normalizedHomepage = normalizeUrlForSitemapMatch(
      `https://${cleanSiteDomain(site.domain)}/`,
    );

    for (const url of targetUrls) {
      const normalizedUrl = normalizeUrlForSitemapMatch(url);
      const isFoundInSitemap =
        normalizedUrl === normalizedHomepage ||
        (normalizedUrl != null && sitemapUrlSet.has(normalizedUrl));
      const inSitemap = isFoundInSitemap ? true : sitemapInventory.complete ? false : null;
      const probe = await probeKeyUrlHealth(url, {
        fetchFn: opts.fetchFn,
        lookupFn: opts.lookupFn,
        inSitemap,
      });
      urlsChecked.push(probe);
      anomalies.push(...probe.anomalies);
    }
  } else {
    const indexedHttpAnomalies = await detectIndexedHttpUrls(site.id, site.domain, db, now);
    anomalies.push(...indexedHttpAnomalies);
  }

  return {
    site_id: site.id,
    domain: site.domain,
    checked_at: now.toISOString(),
    anchor_date: summary.anchor_date,
    thresholds: {
      drop_pct: dropPct,
      min_baseline_clicks_weekly: minClicks,
      min_baseline_impressions_weekly: minImpressions,
    },
    metrics: summary,
    urls_checked: urlsChecked,
    anomalies,
    ...(probeOutcomes ? { probe_outcomes: probeOutcomes } : {}),
  };
}

async function anomalyRecentlyEmitted(
  db: typeof systemDb,
  siteId: number,
  metric: string,
  url: string | null,
  now: Date,
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - COOLDOWN_MS);
  const urlCondition = url
    ? sql`${outboundEvents.payloadJson}->>'url' = ${url}`
    : sql`(${outboundEvents.payloadJson}->>'url') IS NULL`;
  const [existing] = await db
    .select({ id: outboundEvents.id })
    .from(outboundEvents)
    .where(
      and(
        eq(outboundEvents.eventType, 'gsc.anomaly.detected'),
        eq(outboundEvents.siteId, siteId),
        gte(outboundEvents.createdAt, cutoff),
        sql`${outboundEvents.payloadJson}->>'metric' = ${metric}`,
        urlCondition,
      ),
    )
    .limit(1);
  return existing != null;
}

export interface RunGscAnomalyChecksResult {
  sitesChecked: number;
  anomaliesDetected: number;
  eventsEmitted: number;
  opsAlertsSent: number;
}

const URL_PROBE_METRICS = [
  'url_http_error',
  'url_noindex_detected',
  'url_canonical_mismatch',
] as const;

const GSC_DROP_METRICS = ['gsc_clicks_drop_7d_vs_28d', 'gsc_impressions_drop_7d_vs_28d'] as const;

function mapGscAnomalyToIssueSpec(anomaly: GscAnomalyItem, domain: string) {
  const isGscDrop =
    anomaly.metric === 'gsc_clicks_drop_7d_vs_28d' ||
    anomaly.metric === 'gsc_impressions_drop_7d_vs_28d';

  if (isGscDrop) {
    return {
      kind: 'gsc_drop' as const,
      verificationMode: 'metric_window_7d' as const,
      fingerprint: anomaly.metric,
      title:
        anomaly.metric === 'gsc_clicks_drop_7d_vs_28d'
          ? `GSC clicks drop (${domain})`
          : `GSC impressions drop (${domain})`,
    };
  }

  const title =
    anomaly.metric === 'gsc_http_url_indexed'
      ? `Plaintext http:// URL indexed in GSC (${domain})`
      : anomaly.metric === 'url_plaintext_http_200'
        ? `Plaintext http:// serves HTTP 200 (${domain})`
        : anomaly.metric === 'ai_crawler_blocked_403'
          ? `AI crawlers blocked with HTTP 403 (${domain})`
          : anomaly.metric === 'url_http_error'
            ? `URL probe error (${anomaly.observed})`
            : anomaly.metric === 'url_noindex_detected'
              ? `noindex detected on key URL`
              : `Canonical URL mismatch`;

  return {
    kind: 'url_probe' as const,
    verificationMode: 'instant_probe' as const,
    fingerprint: `url_probe:${anomaly.metric}:${anomaly.url ?? ''}`,
    title,
  };
}

export async function runGscAnomalyChecks(
  opts: {
    db?: typeof systemDb;
    emitEventFn?: typeof emitSiteEvent;
    upsertIssueFn?: typeof upsertDetectedOpsIssue;
    resolveIssueFn?: typeof resolveDetectedOpsIssue;
    sendOpsAlertFn?: typeof sendOpsAlert;
    fetchFn?: FetchLike;
    lookupFn?: LookupFn;
    now?: Date;
  } = {},
): Promise<RunGscAnomalyChecksResult> {
  const db = opts.db ?? systemDb;
  const emitFn = opts.emitEventFn ?? emitSiteEvent;
  const opsAlert = opts.sendOpsAlertFn ?? sendOpsAlert;
  const hasWritableDb = typeof (db as { insert?: unknown }).insert === 'function';
  const upsertIssue = opts.upsertIssueFn ?? (hasWritableDb ? upsertDetectedOpsIssue : null);
  const resolveIssue = opts.resolveIssueFn ?? (hasWritableDb ? resolveDetectedOpsIssue : null);
  const now = opts.now ?? new Date();

  const linkedSites = await db
    .select({
      id: sites.id,
      orgId: sites.orgId,
      domain: sites.domain,
    })
    .from(gscSiteLinks)
    .innerJoin(sites, eq(sites.id, gscSiteLinks.siteId))
    .where(and(eq(gscSiteLinks.status, 'active'), isNull(sites.archivedAt)));

  const summary: RunGscAnomalyChecksResult = {
    sitesChecked: 0,
    anomaliesDetected: 0,
    eventsEmitted: 0,
    opsAlertsSent: 0,
  };

  for (const site of linkedSites) {
    summary.sitesChecked += 1;
    try {
      const report = await inspectSiteGscAnomalies(site, {
        db,
        fetchFn: opts.fetchFn,
        lookupFn: opts.lookupFn,
        now,
      });

      if (site.orgId && upsertIssue) {
        for (const anomaly of report.anomalies) {
          const spec = mapGscAnomalyToIssueSpec(anomaly, site.domain);
          await upsertIssue(
            {
              orgId: site.orgId,
              siteId: site.id,
              kind: spec.kind,
              severity: anomaly.severity,
              fingerprint: spec.fingerprint,
              title: spec.title,
              summary: anomaly.detail,
              evidenceJson: {
                metric: anomaly.metric,
                threshold: anomaly.threshold,
                window: anomaly.window,
                observed: anomaly.observed,
                url: anomaly.url,
                detail: anomaly.detail,
              },
              verificationMode: spec.verificationMode,
              now,
            },
            db,
          );
        }
      }

      if (resolveIssue && site.orgId) {
        const cleanDomain = cleanSiteDomain(site.domain);
        if (cleanDomain) {
          if (report.probe_outcomes?.plaintext_http.status === 'ok') {
            await resolveIssue(
              site.orgId,
              site.id,
              `url_probe:url_plaintext_http_200:http://${cleanDomain}/`,
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: report.probe_outcomes.plaintext_http.detail,
              },
              db,
              now,
            );
          }
          if (report.probe_outcomes?.ai_crawlers.status === 'ok') {
            await resolveIssue(
              site.orgId,
              site.id,
              `url_probe:ai_crawler_blocked_403:https://${cleanDomain}/`,
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: report.probe_outcomes.ai_crawlers.detail,
              },
              db,
              now,
            );
          }
        }

        // Scheduled auto-resolution for open gsc_http_url_indexed issues via exact
        // untruncated 30d GSC existence check (only closes when 30d data window is valid
        // and the target URL is confirmed absent).
        const openHttpIndexedIssues = await db
          .select({ fingerprint: opsIssues.fingerprint })
          .from(opsIssues)
          .where(
            and(
              eq(opsIssues.orgId, site.orgId),
              eq(opsIssues.siteId, site.id),
              eq(opsIssues.kind, 'url_probe'),
              inArray(opsIssues.status, ['open', 'in_progress', 'verifying']),
              sql`${opsIssues.fingerprint} LIKE 'url_probe:gsc_http_url_indexed:%'`,
            ),
          );
        const httpIndexedPrefix = 'url_probe:gsc_http_url_indexed:';
        const siteRedirectCache = new Map<string, SpecializedProbeOutcome>();
        const apexClean = cleanSiteDomain(site.domain);
        if (apexClean && report.probe_outcomes?.plaintext_http) {
          siteRedirectCache.set(`http://${apexClean}/`, report.probe_outcomes.plaintext_http);
        }
        for (const row of openHttpIndexedIssues) {
          if (!row?.fingerprint?.startsWith(httpIndexedPrefix)) continue;
          const targetUrl = row.fingerprint.slice(httpIndexedPrefix.length) || null;
          const status = await checkIndexedHttpUrlStatus(site.id, targetUrl, db, now);
          if (status.status === 'ok') {
            await resolveIssue(
              site.orgId,
              site.id,
              row.fingerprint,
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: status.detail,
              },
              db,
              now,
            );
          } else if (
            status.status === 'still_indexed' &&
            targetUrl &&
            targetUrl.toLowerCase().startsWith('http://') &&
            (status.clicks ?? 0) < HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD
          ) {
            let redirectOutcome = siteRedirectCache.get(targetUrl);
            if (!redirectOutcome) {
              redirectOutcome = await probeHttpUrlRedirectsToHttps(targetUrl, {
                fetchFn: opts.fetchFn,
                lookupFn: opts.lookupFn,
              });
              siteRedirectCache.set(targetUrl, redirectOutcome);
            }
            if (redirectOutcome.status === 'ok') {
              await resolveIssue(
                site.orgId,
                site.id,
                row.fingerprint,
                {
                  passed: true,
                  checked_at: now.toISOString(),
                  detail: `Live ${targetUrl} already redirects cleanly to HTTPS and legacy GSC tail has ${status.clicks ?? 0} clicks (< ${HTTP_INDEXED_LEGACY_CLICKS_THRESHOLD} in 30d).`,
                },
                db,
                now,
              );
            }
          }
        }
        for (const probe of report.urls_checked) {
          if (
            probe.error == null &&
            probe.http_status === 410 &&
            !probe.anomalies.some((a) => a.metric === 'url_http_error')
          ) {
            for (const metric of URL_PROBE_METRICS) {
              if (!probe.anomalies.some((a) => a.metric === metric)) {
                await resolveIssue(
                  site.orgId,
                  site.id,
                  `url_probe:${metric}:${probe.url}`,
                  {
                    passed: true,
                    checked_at: now.toISOString(),
                    detail: `URL intentionally retired (HTTP 410, absent from sitemap): ${probe.url}`,
                  },
                  db,
                  now,
                );
              }
            }
            continue;
          }
          if (probe.error != null || probe.http_status == null || probe.http_status >= 400) {
            continue;
          }
          for (const metric of URL_PROBE_METRICS) {
            if (!probe.anomalies.some((a) => a.metric === metric)) {
              await resolveIssue(
                site.orgId,
                site.id,
                `url_probe:${metric}:${probe.url}`,
                {
                  passed: true,
                  checked_at: now.toISOString(),
                  detail: `URL probe clean (HTTP ${probe.http_status}): ${probe.url}`,
                },
                db,
                now,
              );
            }
          }
        }
        if (report.metrics.anchor_date != null && report.metrics.baseline_days >= 7) {
          for (const metric of GSC_DROP_METRICS) {
            if (!report.anomalies.some((a) => a.metric === metric)) {
              await resolveIssue(
                site.orgId,
                site.id,
                metric,
                {
                  passed: true,
                  checked_at: now.toISOString(),
                  detail: `GSC ${metric === 'gsc_clicks_drop_7d_vs_28d' ? 'clicks' : 'impressions'} within normal range.`,
                },
                db,
                now,
              );
            }
          }
        }
      }

      for (const anomaly of report.anomalies) {
        summary.anomaliesDetected += 1;
        if (anomaly.severity === 'critical') {
          const delivered = await opsAlert({
            code: `gsc_${anomaly.metric}`,
            siteId: site.id,
            siteDomain: site.domain,
            scopeKey: anomaly.url ?? anomaly.metric,
            severity: 'p1',
            title: anomaly.detail,
            detail: {
              metric: anomaly.metric,
              observed: anomaly.observed,
              threshold: anomaly.threshold,
              url: anomaly.url ?? 'site-wide',
            },
          });
          if (delivered) summary.opsAlertsSent += 1;
        }
        if (await anomalyRecentlyEmitted(db, site.id, anomaly.metric, anomaly.url, now)) {
          continue;
        }
        const emitted = await emitFn(
          site.id,
          'gsc.anomaly.detected',
          {
            metric: anomaly.metric,
            severity: anomaly.severity,
            threshold: anomaly.threshold,
            window: anomaly.window,
            observed: anomaly.observed,
            url: anomaly.url,
            detail: anomaly.detail,
          },
          db,
        );
        if (emitted) summary.eventsEmitted += 1;
      }
    } catch (err) {
      console.error(
        `[gsc-anomalies] check failed site=${site.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return summary;
}
