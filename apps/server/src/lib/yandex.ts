import crypto from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';

import {
  opsIssues,
  sites,
  yandexProviderConnections,
  yandexSiteBindings,
  type YandexCachedSnapshot,
  type YandexDailyStat,
  type YandexQueryRow,
  type YandexRecrawlQuota,
  type YandexSiteProblemItem,
  type YandexSiteProblemSeverity,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { normalizeHost } from '@/lib/bing';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import type { IntegrationErrorCode } from '@/lib/integration-control-plane/contracts';
import {
  OPS_ISSUE_ACTIVE_STATUSES,
  resolveDetectedOpsIssue,
  upsertDetectedOpsIssue,
} from '@/lib/ops-issues';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import { utcDayKey } from '@/lib/utc-day';

const YANDEX_API_BASE = 'https://api.webmaster.yandex.net/v4';
const YANDEX_SCOPES = ['webmaster:hostinfo', 'webmaster:verify'] as const;
export const YANDEX_FETCH_TIMEOUT_MS = 20_000;
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;
export const YANDEX_SNAPSHOT_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
export const YANDEX_RECRAWL_BATCH_MAX = 20;

export class YandexIntegrationError extends Error {
  constructor(
    public readonly code: IntegrationErrorCode,
    message: string,
    public readonly httpStatus = 400,
    public readonly rateLimited = false,
  ) {
    super(message);
    this.name = 'YandexIntegrationError';
  }
}

export type YandexCredentialBundle = {
  authMode: 'oauth' | 'api_token';
  accessToken: string;
  yandexUserId: string;
  tokenType: 'OAuth';
  scope: string[];
};

export type YandexConnectionRow = typeof yandexProviderConnections.$inferSelect;

export type YandexHostSummary = {
  hostId: string;
  hostUrl: string;
  verified: boolean;
  dataStatus: string | null;
};

export type YandexDateWindow = {
  fromDt: string;
  toDt: string;
};

export type YandexSearchWindow = {
  current: YandexDateWindow;
  previous: YandexDateWindow;
};

export type YandexSearchSnapshot = YandexCachedSnapshot & {
  previousFromDt: string;
  previousToDt: string;
  trafficAvailable: boolean;
  diagnosticsAvailable: boolean;
  previousDaily: YandexDailyStat[];
  stale: boolean;
  cached: boolean;
  diagnosticsSync: { upserted: number; resolved: number } | null;
};

export function yandexIntegrationEnabled(): boolean {
  return process.env.YANDEX_INTEGRATION_ENABLED !== '0';
}

export function fixedYandexError(
  code: IntegrationErrorCode,
  customMessage?: string,
): YandexIntegrationError {
  const specs: Partial<Record<IntegrationErrorCode, { message: string; status: number }>> = {
    yandex_integration_disabled: {
      message: 'Yandex Webmaster integration is not enabled.',
      status: 503,
    },
    yandex_quota_exceeded: {
      message: 'The Yandex recrawl daily quota is exhausted for this batch.',
      status: 409,
    },
    credential_invalid: {
      message: customMessage ?? 'The Yandex OAuth token is invalid or missing permissions.',
      status: 400,
    },
    grant_binding_mismatch: {
      message: 'The selected grant does not match this site binding.',
      status: 409,
    },
    grant_reconnect_required: {
      message: 'The Yandex Webmaster token must be reconnected.',
      status: 409,
    },
    grant_selection_required: {
      message: 'Connect or select a Yandex Webmaster grant first.',
      status: 409,
    },
    provider_request_failed: {
      message: 'The Yandex Webmaster request failed. Try again later.',
      status: 502,
    },
    site_binding_invalid: {
      message: 'The selected Yandex host does not match this Arcops site.',
      status: 400,
    },
  };
  const spec = specs[code];
  return new YandexIntegrationError(
    code,
    customMessage ?? spec?.message ?? 'Integration request failed.',
    spec?.status ?? 400,
  );
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function keyFingerprint(value: string): string {
  const stableKey = process.env.PROVIDER_FINGERPRINT_KEY?.trim();
  if (!stableKey) {
    throw new YandexIntegrationError(
      'credential_invalid',
      'Provider fingerprinting is not configured.',
      503,
    );
  }
  return crypto.createHmac('sha256', stableKey).update(`yandex:${value}`).digest('hex');
}

export function yandexPropertyUid(hostId: string): string {
  return `yp_${keyFingerprint(`property:${hostId}`).slice(0, 32)}`;
}

/**
 * Normalize either a Yandex Webmaster host ID (`https:partner.example.com:443`) or URL
 * (`https://www.partner.example.com/`) into a canonical lowercase hostname without `www.`.
 */
export function normalizeYandexHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2_048) return null;

  // Yandex host_id format: "<scheme>:<domain>:<port>", e.g. "https:partner.example.com:443"
  const hostIdMatch = /^(https?):([^:/\s]+):(\d{1,5})$/i.exec(trimmed);
  const candidate = hostIdMatch
    ? `${hostIdMatch[1].toLowerCase()}://${hostIdMatch[2].toLowerCase()}`
    : trimmed;
  const host = normalizeHost(candidate);
  return host ? host.replace(/^www\./, '') : null;
}

export function yandexHostMatchesDomain(hostUrlOrId: unknown, siteDomain: unknown): boolean {
  if (typeof siteDomain !== 'string') return false;
  const providerHost = normalizeYandexHost(hostUrlOrId);
  const siteHost = normalizeYandexHost(siteDomain);
  return Boolean(providerHost && siteHost && providerHost === siteHost);
}

const CALENDAR_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseCalendarDayUtcMs(day: unknown): number | null {
  if (typeof day !== 'string') return null;
  const m = CALENDAR_DAY_RE.exec(day.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return ms;
}

function addCalendarDays(day: string, deltaDays: number): string {
  const ms = parseCalendarDayUtcMs(day);
  if (ms === null) return day;
  return utcDayKey(new Date(ms + deltaDays * 86_400_000));
}

function daysBetweenInclusive(fromDay: string, toDay: string): number {
  const fromMs = parseCalendarDayUtcMs(fromDay);
  const toMs = parseCalendarDayUtcMs(toDay);
  if (fromMs === null || toMs === null || toMs < fromMs) return 1;
  return Math.round((toMs - fromMs) / 86_400_000) + 1;
}

/**
 * Derive pure calendar YYYY-MM-DD windows for Yandex Webmaster without
 * timezone-to-UTC boundary shifting or current/previous period overlap.
 */
export function resolveYandexCalendarWindows(
  query: Record<string, unknown>,
  now = new Date(),
): YandexSearchWindow {
  const fromRaw = typeof query.from === 'string' ? query.from.trim() : '';
  const toRaw = typeof query.to === 'string' ? query.to.trim() : '';
  const fromMs = parseCalendarDayUtcMs(fromRaw);
  const toMs = parseCalendarDayUtcMs(toRaw);

  if (fromMs !== null && toMs !== null && toMs >= fromMs) {
    const dayCount = daysBetweenInclusive(fromRaw, toRaw);
    const prevTo = addCalendarDays(fromRaw, -1);
    const prevFrom = addCalendarDays(fromRaw, -dayCount);
    return {
      current: { fromDt: fromRaw, toDt: toRaw },
      previous: { fromDt: prevFrom, toDt: prevTo },
    };
  }

  const tzRaw = Number.parseInt(String(query.tz ?? ''), 10);
  const offsetMinutes = Number.isFinite(tzRaw) ? tzRaw : 0;
  const localNow = new Date(now.getTime() - offsetMinutes * 60_000);
  const today = utcDayKey(localNow);

  const periodDays: Record<string, number> = {
    '24h': 1,
    '7d': 7,
    '30d': 30,
    '90d': 90,
    '12m': 365,
  };
  const periodStr = typeof query.period === 'string' ? query.period.trim() : '';
  const daysRaw = Number.parseInt(String(query.days ?? ''), 10);
  const days = periodDays[periodStr] ?? (Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : 30);

  const currentFrom = addCalendarDays(today, -(days - 1));
  const prevTo = addCalendarDays(currentFrom, -1);
  const prevFrom = addCalendarDays(currentFrom, -days);

  return {
    current: { fromDt: currentFrom, toDt: today },
    previous: { fromDt: prevFrom, toDt: prevTo },
  };
}

function normalizeYandexHostUrl(value: unknown, hostId: string): string {
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = new URL(value.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `${parsed.protocol}//${parsed.hostname.toLowerCase()}/`;
      }
    } catch {
      // fall back to hostId parse
    }
  }
  const match = /^(https?):([^:/\s]+):(\d{1,5})$/i.exec(hostId.trim());
  if (match) {
    return `${match[1].toLowerCase()}://${match[2].toLowerCase()}/`;
  }
  const host = normalizeYandexHost(hostId) ?? 'example.com';
  return `https://${host}/`;
}

function encryptBundle(bundle: YandexCredentialBundle): string {
  const ciphertext = encrypt(JSON.stringify(bundle));
  if (!ciphertext) {
    throw new YandexIntegrationError(
      'credential_invalid',
      'Provider credentials could not be encrypted.',
      500,
    );
  }
  return ciphertext;
}

function decryptBundle(
  ciphertext: string | null,
  ciphertextKeyId?: string | null,
): YandexCredentialBundle {
  const plaintext = decrypt(ciphertext, ciphertextKeyId);
  if (!plaintext) throw fixedYandexError('credential_invalid');
  try {
    const parsed = JSON.parse(plaintext) as Partial<YandexCredentialBundle>;
    if (parsed.authMode !== 'oauth' && parsed.authMode !== 'api_token') {
      throw new Error('authMode');
    }
    if (!boundedString(parsed.accessToken, 16_384)) {
      throw new Error('accessToken');
    }
    if (!boundedString(parsed.yandexUserId, 64)) {
      throw new Error('yandexUserId');
    }
    if (parsed.tokenType !== 'OAuth') {
      throw new Error('tokenType');
    }
    if (
      !Array.isArray(parsed.scope) ||
      parsed.scope.length === 0 ||
      parsed.scope.length > 50 ||
      parsed.scope.some((s) => !boundedString(s, 200))
    ) {
      throw new Error('scope');
    }
    return parsed as YandexCredentialBundle;
  } catch {
    throw fixedYandexError('credential_invalid');
  }
}

async function readBoundedResponseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (text.length > MAX_PROVIDER_RESPONSE_BYTES) {
      throw fixedYandexError('provider_request_failed');
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_PROVIDER_RESPONSE_BYTES) {
          await reader.cancel();
          throw fixedYandexError('provider_request_failed');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function readJson(response: Response): Promise<any> {
  const text = await readBoundedResponseText(response);
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw fixedYandexError('provider_request_failed');
  }
}

export async function yandexFetchJson(
  path: string,
  accessToken: string,
  opts: {
    method?: 'GET' | 'POST';
    body?: unknown;
    query?: Array<[string, string]>;
    fetchImpl?: typeof fetch;
    authErrorMode?: 'connect' | 'runtime';
  } = {},
): Promise<any> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const url = new URL(`${YANDEX_API_BASE}${path.startsWith('/') ? path : `/${path}`}`);
  for (const [k, v] of opts.query ?? []) {
    url.searchParams.append(k, v);
  }
  let response: Response;
  try {
    response = await fetchFn(url.toString(), {
      method: opts.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `OAuth ${accessToken}`,
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(YANDEX_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw fixedYandexError('provider_request_failed');
  }

  const json = await readJson(response);
  if (!response.ok) {
    if (response.status === 401) {
      if (opts.authErrorMode === 'connect') {
        throw fixedYandexError(
          'credential_invalid',
          'The Yandex OAuth token is invalid or expired.',
        );
      }
      throw fixedYandexError('grant_reconnect_required');
    }
    if (response.status === 403) {
      throw fixedYandexError(
        'credential_invalid',
        'The Yandex OAuth token lacks required webmaster:hostinfo or webmaster:verify permissions.',
      );
    }
    if (response.status === 429) {
      throw new YandexIntegrationError(
        'provider_request_failed',
        'Yandex Webmaster rate limit exceeded. Try again shortly.',
        429,
        true,
      );
    }
    throw fixedYandexError('provider_request_failed');
  }
  return json;
}

export function normalizeYandexHosts(data: unknown): YandexHostSummary[] {
  const rawHosts = Array.isArray((data as { hosts?: unknown })?.hosts)
    ? ((data as { hosts: unknown[] }).hosts ?? [])
    : Array.isArray(data)
      ? data
      : [];
  const results: YandexHostSummary[] = [];
  for (const item of rawHosts) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const hostId = typeof row.host_id === 'string' ? row.host_id.trim() : '';
    if (!hostId || hostId.length > 512) continue;
    if (row.verified !== true) continue;
    const hostUrl = normalizeYandexHostUrl(
      row.unicode_host_url ?? row.ascii_host_url ?? row.host_url,
      hostId,
    );
    const dataStatus =
      typeof row.host_data_status === 'string' ? row.host_data_status.trim() : null;
    results.push({ hostId, hostUrl, verified: true, dataStatus });
  }
  return results;
}

export function parseYandexSummary(data: unknown): YandexCachedSnapshot['summary'] {
  const src = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const toOptNum = (v: unknown): number | null => {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
    return null;
  };
  const problemCounts: Record<string, number> = {};
  if (src.site_problems && typeof src.site_problems === 'object') {
    for (const [k, v] of Object.entries(src.site_problems as Record<string, unknown>)) {
      const n = toOptNum(v);
      if (n !== null && n >= 0) problemCounts[k] = n;
    }
  }
  return {
    sqi: toOptNum(src.sqi),
    searchablePagesCount: toOptNum(src.searchable_pages_count),
    excludedPagesCount: toOptNum(src.excluded_pages_count),
    problemCounts,
  };
}

const VALID_PROBLEM_SEVERITIES = new Set<YandexSiteProblemSeverity>([
  'FATAL',
  'CRITICAL',
  'POSSIBLE_PROBLEM',
  'RECOMMENDATION',
]);

const PROBLEM_SEVERITY_ORDER: Record<YandexSiteProblemSeverity, number> = {
  FATAL: 0,
  CRITICAL: 1,
  POSSIBLE_PROBLEM: 2,
  RECOMMENDATION: 3,
};

export function parseYandexDiagnostics(data: unknown): YandexSiteProblemItem[] {
  const src = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const rawProblems = src.problems;
  const items: YandexSiteProblemItem[] = [];

  const pushEntry = (type: string, entry: unknown) => {
    if (!type || !entry || typeof entry !== 'object') return;
    const obj = entry as Record<string, unknown>;
    const rawSeverity =
      typeof obj.severity === 'string' ? obj.severity.trim().toUpperCase() : 'RECOMMENDATION';
    const severity: YandexSiteProblemSeverity = VALID_PROBLEM_SEVERITIES.has(
      rawSeverity as YandexSiteProblemSeverity,
    )
      ? (rawSeverity as YandexSiteProblemSeverity)
      : 'RECOMMENDATION';
    const rawState = typeof obj.state === 'string' ? obj.state.trim().toUpperCase() : 'ABSENT';
    const state = rawState === 'PRESENT' ? 'PRESENT' : 'ABSENT';
    if (state !== 'PRESENT') return;
    const lastStateUpdate =
      typeof obj.last_state_update === 'string' && obj.last_state_update.trim()
        ? obj.last_state_update.trim()
        : null;
    items.push({ type, severity, state, lastStateUpdate });
  };

  if (Array.isArray(rawProblems)) {
    for (const entry of rawProblems) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const type = typeof obj.problem_type === 'string' ? obj.problem_type : String(obj.type ?? '');
      pushEntry(type, obj);
    }
  } else if (rawProblems && typeof rawProblems === 'object') {
    for (const [type, entry] of Object.entries(rawProblems as Record<string, unknown>)) {
      pushEntry(type, entry);
    }
  }

  return items.sort(
    (a, b) =>
      PROBLEM_SEVERITY_ORDER[a.severity] - PROBLEM_SEVERITY_ORDER[b.severity] ||
      a.type.localeCompare(b.type),
  );
}

function normalizeYandexDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  if (match) return match[1];
  const parsed = new Date(raw.trim());
  return Number.isNaN(parsed.getTime()) ? null : utcDayKey(parsed);
}

function nonNegativeNumber(value: unknown): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : 0;
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function parseYandexHistory(data: unknown): YandexDailyStat[] {
  const src = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const indicators =
    src.indicators && typeof src.indicators === 'object'
      ? (src.indicators as Record<string, unknown>)
      : {};

  const byDate = new Map<
    string,
    { clicks: number; impressions: number; clickPos: number; showPos: number }
  >();

  const ingest = (
    key: string,
    assign: (
      bucket: { clicks: number; impressions: number; clickPos: number; showPos: number },
      value: number,
    ) => void,
  ) => {
    const arr = Array.isArray(indicators[key]) ? (indicators[key] as unknown[]) : [];
    for (const row of arr) {
      if (!row || typeof row !== 'object') continue;
      const obj = row as Record<string, unknown>;
      const date = normalizeYandexDate(obj.date);
      if (!date) continue;
      const bucket = byDate.get(date) ?? {
        clicks: 0,
        impressions: 0,
        clickPos: 0,
        showPos: 0,
      };
      assign(bucket, nonNegativeNumber(obj.value));
      byDate.set(date, bucket);
    }
  };

  ingest('TOTAL_CLICKS', (b, v) => {
    b.clicks = v;
  });
  ingest('TOTAL_SHOWS', (b, v) => {
    b.impressions = v;
  });
  ingest('AVG_CLICK_POSITION', (b, v) => {
    b.clickPos = v;
  });
  ingest('AVG_SHOW_POSITION', (b, v) => {
    b.showPos = v;
  });

  return [...byDate.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, b]) => {
      const position = b.showPos > 0 ? b.showPos : b.clickPos > 0 ? b.clickPos : 0;
      return {
        date,
        clicks: b.clicks,
        impressions: b.impressions,
        ctr: b.impressions > 0 ? b.clicks / b.impressions : 0,
        position,
      };
    });
}

export function parseYandexPopularQueries(data: unknown, limit = 100): YandexQueryRow[] {
  const src = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const rawQueries = Array.isArray(src.queries) ? (src.queries as unknown[]) : [];
  const rows: YandexQueryRow[] = [];
  for (const item of rawQueries) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const queryText = typeof obj.query_text === 'string' ? obj.query_text.trim() : '';
    if (!queryText) continue;
    const ind =
      obj.indicators && typeof obj.indicators === 'object'
        ? (obj.indicators as Record<string, unknown>)
        : {};
    const clicks = nonNegativeNumber(ind.TOTAL_CLICKS);
    const impressions = nonNegativeNumber(ind.TOTAL_SHOWS);
    const clickPos = nonNegativeNumber(ind.AVG_CLICK_POSITION);
    const showPos = nonNegativeNumber(ind.AVG_SHOW_POSITION);
    rows.push({
      query: queryText,
      clicks,
      impressions,
      ctr: impressions > 0 ? clicks / impressions : 0,
      position: showPos > 0 ? showPos : clickPos,
    });
  }
  return rows
    .sort(
      (a, b) =>
        b.clicks - a.clicks || b.impressions - a.impressions || a.query.localeCompare(b.query),
    )
    .slice(0, Math.max(0, limit));
}

export function parseYandexQuota(data: unknown): YandexRecrawlQuota {
  const src = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const dailyQuota = Math.trunc(nonNegativeNumber(src.daily_quota));
  const quotaRemainder = Math.trunc(nonNegativeNumber(src.quota_remainder));
  return { dailyQuota, quotaRemainder };
}

function summarizeDailyTotals(rows: YandexDailyStat[]): YandexCachedSnapshot['currentTotals'] {
  let clicks = 0;
  let impressions = 0;
  let weightedPos = 0;
  let posWeight = 0;
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    if (row.position > 0) {
      const weight = row.impressions > 0 ? row.impressions : 1;
      weightedPos += row.position * weight;
      posWeight += weight;
    }
  }
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: posWeight > 0 ? weightedPos / posWeight : 0,
  };
}

async function autoBindMatchingYandexOrgSites(
  tx: Parameters<Parameters<typeof systemDb.transaction>[0]>[0],
  input: {
    orgId: string;
    connectionId: number;
    hosts: YandexHostSummary[];
    actor: { userId?: number | null; email: string };
  },
): Promise<void> {
  if (input.hosts.length === 0) return;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('yandex_auto_bind:' || ${input.orgId}))`,
  );
  const orgSites = await tx
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.orgId, input.orgId), sql`${sites.archivedAt} IS NULL`))
    .for('update');

  for (const site of orgSites) {
    const matched = input.hosts.find((entry) => yandexHostMatchesDomain(entry.hostId, site.domain));
    if (!matched) continue;
    const [existing] = await tx
      .select({
        id: yandexSiteBindings.id,
        status: yandexSiteBindings.status,
        connectionId: yandexSiteBindings.connectionId,
      })
      .from(yandexSiteBindings)
      .where(and(eq(yandexSiteBindings.siteId, site.id), eq(yandexSiteBindings.orgId, input.orgId)))
      .for('update')
      .limit(1);

    if (existing?.status === 'active') {
      const [boundConn] = await tx
        .select({
          status: yandexProviderConnections.status,
          lastHealthStatus: yandexProviderConnections.lastHealthStatus,
        })
        .from(yandexProviderConnections)
        .where(
          and(
            eq(yandexProviderConnections.id, existing.connectionId),
            eq(yandexProviderConnections.orgId, input.orgId),
          ),
        )
        .limit(1);
      if (boundConn && boundConn.status === 'active' && boundConn.lastHealthStatus !== 'fail') {
        continue;
      }
    }

    const binding = existing
      ? (
          await tx
            .update(yandexSiteBindings)
            .set({
              connectionId: input.connectionId,
              yandexHostId: matched.hostId,
              yandexHostUrl: matched.hostUrl,
              bindingVersion: sql`${yandexSiteBindings.bindingVersion} + 1`,
              status: 'active',
              snapshotJson: null,
              lastHealthStatus: 'unknown',
              lastHealthError: null,
              updatedAt: new Date(),
            })
            .where(eq(yandexSiteBindings.id, existing.id))
            .returning({ bindingUid: yandexSiteBindings.bindingUid })
        )[0]
      : (
          await tx
            .insert(yandexSiteBindings)
            .values({
              bindingUid: `ydx_bind_${crypto.randomUUID().replaceAll('-', '')}`,
              orgId: input.orgId,
              siteId: site.id,
              connectionId: input.connectionId,
              yandexHostId: matched.hostId,
              yandexHostUrl: matched.hostUrl,
              status: 'active',
              lastHealthStatus: 'unknown',
            })
            .returning({ bindingUid: yandexSiteBindings.bindingUid })
        )[0];
    if (binding) {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.actor,
        action: 'yandex.site_binding_saved',
        targetType: 'yandex_site_binding',
        targetId: binding.bindingUid,
        siteId: site.id,
      });
    }
  }
}

export async function saveYandexApiToken(input: {
  orgId: string;
  apiToken: string;
  createdByUserId?: string | null;
  actor: { userId?: number | null; email: string };
  fetchImpl?: typeof fetch;
}): Promise<YandexConnectionRow> {
  if (!yandexIntegrationEnabled()) throw fixedYandexError('yandex_integration_disabled');
  const token = input.apiToken.trim();
  if (!boundedString(token, 16_384)) throw fixedYandexError('credential_invalid');

  const userJson = await yandexFetchJson('/user', token, {
    fetchImpl: input.fetchImpl,
    authErrorMode: 'connect',
  });
  const rawUserId = userJson?.user_id;
  const yandexUserId =
    typeof rawUserId === 'number' && Number.isSafeInteger(rawUserId) && rawUserId > 0
      ? String(rawUserId)
      : typeof rawUserId === 'string' && /^\d+$/.test(rawUserId.trim())
        ? rawUserId.trim()
        : '';
  if (!yandexUserId) {
    throw fixedYandexError('credential_invalid', 'Could not verify Yandex Webmaster user ID.');
  }

  const hostsJson = await yandexFetchJson(
    `/user/${encodeURIComponent(yandexUserId)}/hosts`,
    token,
    {
      fetchImpl: input.fetchImpl,
      authErrorMode: 'connect',
    },
  );
  const verifiedHosts = normalizeYandexHosts(hostsJson);
  const fingerprint = keyFingerprint(`user:${yandexUserId}`);
  const encrypted = encryptBundle({
    authMode: 'api_token',
    accessToken: token,
    yandexUserId,
    tokenType: 'OAuth',
    scope: [...YANDEX_SCOPES],
  });

  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('yandex_conn:' || ${input.orgId}))`);
    const [existing] = await tx
      .select()
      .from(yandexProviderConnections)
      .where(
        and(
          eq(yandexProviderConnections.orgId, input.orgId),
          eq(yandexProviderConnections.providerAccountFingerprint, fingerprint),
          eq(yandexProviderConnections.status, 'active'),
        ),
      )
      .for('update')
      .limit(1);

    const now = new Date();
    const row = existing
      ? (
          await tx
            .update(yandexProviderConnections)
            .set({
              authMode: 'api_token',
              encryptedCredentials: encrypted,
              ciphertextKeyId: currentCiphertextKeyId(),
              scopesJson: [...YANDEX_SCOPES],
              yandexUserId,
              credentialVersion: sql`${yandexProviderConnections.credentialVersion} + 1`,
              externalAccountJson: { userId: yandexUserId, hostCount: verifiedHosts.length },
              status: 'active',
              lastHealthStatus: 'ok',
              lastHealthCheckAt: now,
              lastHealthError: null,
              updatedAt: now,
            })
            .where(eq(yandexProviderConnections.id, existing.id))
            .returning()
        )[0]
      : (
          await tx
            .insert(yandexProviderConnections)
            .values({
              connectionUid: `ydx_conn_${crypto.randomUUID().replaceAll('-', '')}`,
              orgId: input.orgId,
              authMode: 'api_token',
              encryptedCredentials: encrypted,
              ciphertextKeyId: currentCiphertextKeyId(),
              scopesJson: [...YANDEX_SCOPES],
              providerAccountFingerprint: fingerprint,
              yandexUserId,
              externalAccountJson: { userId: yandexUserId, hostCount: verifiedHosts.length },
              status: 'active',
              lastHealthStatus: 'ok',
              lastHealthCheckAt: now,
              createdByUserId: input.createdByUserId ?? null,
            })
            .returning()
        )[0];

    if (!row) throw fixedYandexError('credential_invalid');
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: existing ? 'yandex.connection_updated' : 'yandex.connection_created',
      targetType: 'yandex_provider_connection',
      targetId: row.connectionUid,
    });
    await autoBindMatchingYandexOrgSites(tx, {
      orgId: input.orgId,
      connectionId: row.id,
      hosts: verifiedHosts,
      actor: input.actor,
    });
    return row;
  });
}

export async function listYandexConnections(orgId: string) {
  const rows = await systemDb
    .select()
    .from(yandexProviderConnections)
    .where(eq(yandexProviderConnections.orgId, orgId));
  return rows.map((row) => ({
    connection_uid: row.connectionUid,
    provider: 'yandex_webmaster' as const,
    auth_mode: row.authMode,
    status: row.status,
    scopes: row.scopesJson,
    external_account: row.externalAccountJson
      ? {
          connected: true,
          ...(row.externalAccountJson.hostCount !== undefined
            ? { host_count: row.externalAccountJson.hostCount }
            : {}),
        }
      : null,
    authorization_version: row.authorizationVersion,
    credential_version: row.credentialVersion,
    health: {
      status: row.lastHealthStatus ?? 'unknown',
      checked_at: row.lastHealthCheckAt,
      error: row.lastHealthError,
    },
    connected_at: row.connectedAt,
    disconnected_at: row.disconnectedAt,
  }));
}

export async function disconnectYandexConnection(input: {
  orgId: string;
  connectionUid: string;
  actor: { userId?: number | null; email: string };
}): Promise<boolean> {
  return systemDb.transaction(async (tx) => {
    const [connection] = await tx
      .select()
      .from(yandexProviderConnections)
      .where(
        and(
          eq(yandexProviderConnections.orgId, input.orgId),
          eq(yandexProviderConnections.connectionUid, input.connectionUid),
        ),
      )
      .for('update')
      .limit(1);
    if (!connection) return false;
    await tx
      .update(yandexProviderConnections)
      .set({
        status: 'disconnected',
        encryptedCredentials: null,
        ciphertextKeyId: null,
        authorizationVersion: sql`${yandexProviderConnections.authorizationVersion} + 1`,
        credentialVersion: sql`${yandexProviderConnections.credentialVersion} + 1`,
        disconnectedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(yandexProviderConnections.id, connection.id));
    await tx
      .update(yandexSiteBindings)
      .set({
        status: 'disabled',
        bindingVersion: sql`${yandexSiteBindings.bindingVersion} + 1`,
        snapshotJson: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(yandexSiteBindings.orgId, input.orgId),
          eq(yandexSiteBindings.connectionId, connection.id),
        ),
      );
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'yandex.connection_disconnected',
      targetType: 'yandex_provider_connection',
      targetId: input.connectionUid,
      metadata: { provider_revoke: 'provider_console_required', auth_mode: connection.authMode },
    });
    return true;
  });
}

export async function getYandexManagementConnection(
  siteId: number,
  orgId: string,
  connectionUid?: string,
): Promise<{
  site: { id: number; orgId: string; domain: string };
  row: YandexConnectionRow;
} | null> {
  const [site] = await systemDb
    .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
  if (!site) return null;
  if (connectionUid) {
    const [selected] = await systemDb
      .select()
      .from(yandexProviderConnections)
      .where(
        and(
          eq(yandexProviderConnections.orgId, orgId),
          eq(yandexProviderConnections.connectionUid, connectionUid),
          eq(yandexProviderConnections.status, 'active'),
        ),
      )
      .limit(1);
    return selected ? { site, row: selected } : null;
  }
  const [bound] = await systemDb
    .select({ row: yandexProviderConnections })
    .from(yandexSiteBindings)
    .innerJoin(
      yandexProviderConnections,
      and(
        eq(yandexProviderConnections.id, yandexSiteBindings.connectionId),
        eq(yandexProviderConnections.orgId, orgId),
      ),
    )
    .where(
      and(
        eq(yandexSiteBindings.siteId, siteId),
        eq(yandexSiteBindings.orgId, orgId),
        eq(yandexSiteBindings.status, 'active'),
        eq(yandexProviderConnections.status, 'active'),
      ),
    )
    .limit(1);
  if (bound) return { site, row: bound.row };
  const rows = await systemDb
    .select()
    .from(yandexProviderConnections)
    .where(
      and(
        eq(yandexProviderConnections.orgId, orgId),
        eq(yandexProviderConnections.status, 'active'),
      ),
    )
    .limit(2);
  return rows.length === 1 ? { site, row: rows[0] } : null;
}

export async function listYandexSites(
  siteId: number,
  orgId: string,
  connectionUid?: string,
  fetchImpl?: typeof fetch,
): Promise<{ siteDomain: string; hosts: YandexHostSummary[]; allVerifiedCount: number }> {
  if (!yandexIntegrationEnabled()) throw fixedYandexError('yandex_integration_disabled');
  const managed = await getYandexManagementConnection(siteId, orgId, connectionUid);
  if (!managed) throw fixedYandexError('grant_selection_required');
  if (managed.row.status !== 'active' || !managed.row.encryptedCredentials) {
    throw fixedYandexError('grant_reconnect_required');
  }
  const expectedCredentialVersion = managed.row.credentialVersion;
  const bundle = decryptBundle(managed.row.encryptedCredentials, managed.row.ciphertextKeyId);
  try {
    const data = await yandexFetchJson(
      `/user/${encodeURIComponent(bundle.yandexUserId)}/hosts`,
      bundle.accessToken,
      { fetchImpl },
    );
    const all = normalizeYandexHosts(data);
    return {
      siteDomain: managed.site.domain,
      hosts: all.filter((entry) => yandexHostMatchesDomain(entry.hostId, managed.site.domain)),
      allVerifiedCount: all.length,
    };
  } catch (error) {
    if (error instanceof YandexIntegrationError && error.code === 'grant_reconnect_required') {
      await markYandexConnectionReconnectRequired(managed.row.id, orgId, expectedCredentialVersion);
    }
    throw error;
  }
}

export async function resolveYandexPropertyUid(
  siteId: number,
  orgId: string,
  connectionUid: string,
  propertyUid: string,
): Promise<YandexHostSummary | null> {
  if (!/^yp_[a-f0-9]{32}$/.test(propertyUid)) return null;
  const { hosts } = await listYandexSites(siteId, orgId, connectionUid);
  return hosts.find((entry) => yandexPropertyUid(entry.hostId) === propertyUid) ?? null;
}

export async function bindYandexSite(input: {
  siteId: number;
  orgId: string;
  connectionUid: string;
  yandexHostId: string;
  yandexHostUrl: string;
  actor: { userId?: number | null; email: string };
}): Promise<void> {
  if (!yandexIntegrationEnabled()) throw fixedYandexError('yandex_integration_disabled');
  const [site] = await systemDb
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)));
  if (!site || !yandexHostMatchesDomain(input.yandexHostId, site.domain)) {
    throw fixedYandexError('site_binding_invalid');
  }
  const [connection] = await systemDb
    .select()
    .from(yandexProviderConnections)
    .where(
      and(
        eq(yandexProviderConnections.orgId, input.orgId),
        eq(yandexProviderConnections.connectionUid, input.connectionUid),
      ),
    )
    .limit(1);
  if (!connection || connection.status !== 'active') {
    throw fixedYandexError('grant_binding_mismatch');
  }
  const { hosts } = await listYandexSites(input.siteId, input.orgId, input.connectionUid);
  const verified = hosts.find((h) => h.hostId === input.yandexHostId);
  if (!verified) throw fixedYandexError('site_binding_invalid');

  await systemDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('yandex_auto_bind:' || ${input.orgId}))`,
    );
    const [existing] = await tx
      .select({ id: yandexSiteBindings.id })
      .from(yandexSiteBindings)
      .where(
        and(eq(yandexSiteBindings.siteId, input.siteId), eq(yandexSiteBindings.orgId, input.orgId)),
      )
      .for('update')
      .limit(1);

    const binding = existing
      ? (
          await tx
            .update(yandexSiteBindings)
            .set({
              connectionId: connection.id,
              yandexHostId: verified.hostId,
              yandexHostUrl: verified.hostUrl,
              bindingVersion: sql`${yandexSiteBindings.bindingVersion} + 1`,
              status: 'active',
              snapshotJson: null,
              lastHealthStatus: 'unknown',
              lastHealthError: null,
              updatedAt: new Date(),
            })
            .where(eq(yandexSiteBindings.id, existing.id))
            .returning({ bindingUid: yandexSiteBindings.bindingUid })
        )[0]
      : (
          await tx
            .insert(yandexSiteBindings)
            .values({
              bindingUid: `ydx_bind_${crypto.randomUUID().replaceAll('-', '')}`,
              orgId: input.orgId,
              siteId: input.siteId,
              connectionId: connection.id,
              yandexHostId: verified.hostId,
              yandexHostUrl: verified.hostUrl,
              status: 'active',
              lastHealthStatus: 'unknown',
            })
            .returning({ bindingUid: yandexSiteBindings.bindingUid })
        )[0];

    if (!binding) throw fixedYandexError('site_binding_invalid');
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'yandex.site_binding_saved',
      targetType: 'yandex_site_binding',
      targetId: binding.bindingUid,
      siteId: input.siteId,
    });
  });
}

export async function markYandexConnectionReconnectRequired(
  connectionId: number,
  orgId: string,
  expectedCredentialVersion: number,
  db: DBOrTx = systemDb,
): Promise<boolean> {
  const updated = await db
    .update(yandexProviderConnections)
    .set({
      status: 'reconnect_required',
      lastHealthStatus: 'fail',
      lastHealthCheckAt: new Date(),
      lastHealthError: 'token_rejected',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(yandexProviderConnections.id, connectionId),
        eq(yandexProviderConnections.orgId, orgId),
        eq(yandexProviderConnections.status, 'active'),
        eq(yandexProviderConnections.credentialVersion, expectedCredentialVersion),
      ),
    )
    .returning({ id: yandexProviderConnections.id });
  return updated.length > 0;
}

export async function getYandexDoctor(siteId: number, orgId?: string) {
  if (!yandexIntegrationEnabled()) {
    return {
      provider: 'yandex_webmaster' as const,
      enabled: false,
      site_id: siteId,
      grant_uid: null,
      grant: { status: 'not_connected', auth_mode: null, authorization_version: null },
      binding: { status: 'unconfigured', configured: false, binding_version: null },
      effective_route: {
        status: 'unconfigured' as const,
        source: 'none' as const,
        configured: false,
      },
      health: { status: 'unknown' as const, checked_at: null, error: null },
      provider_freshness: 'unknown' as const,
      sync_freshness: 'missing' as const,
      coverage: 'unknown' as const,
      permission_lost: false,
      aggregate: 'blocked' as const,
    };
  }
  const siteWhere = orgId
    ? and(eq(sites.id, siteId), eq(sites.orgId, orgId))
    : eq(sites.id, siteId);
  const [row] = await systemDb
    .select({
      binding: yandexSiteBindings,
      connection: yandexProviderConnections,
      site: { id: sites.id, orgId: sites.orgId, domain: sites.domain },
    })
    .from(sites)
    .leftJoin(
      yandexSiteBindings,
      and(eq(yandexSiteBindings.siteId, sites.id), eq(yandexSiteBindings.orgId, sites.orgId)),
    )
    .leftJoin(
      yandexProviderConnections,
      and(
        eq(yandexProviderConnections.id, yandexSiteBindings.connectionId),
        eq(yandexProviderConnections.orgId, sites.orgId),
      ),
    )
    .where(siteWhere);
  if (!row?.site) return null;
  const binding = row.binding;
  const connection = row.connection;
  const syncFresh = binding?.lastSyncAt
    ? Date.now() - binding.lastSyncAt.getTime() < 26 * 60 * 60 * 1_000
    : false;
  const blocked =
    !connection || connection.status !== 'active' || !binding || binding.status !== 'active';
  return {
    provider: 'yandex_webmaster' as const,
    enabled: true,
    site_id: row.site.id,
    grant_uid: connection?.connectionUid ?? null,
    grant: {
      status: connection?.status ?? 'not_connected',
      auth_mode: connection?.authMode ?? null,
      authorization_version: connection?.authorizationVersion ?? null,
    },
    binding: {
      status: binding?.status ?? 'unconfigured',
      configured: Boolean(binding?.yandexHostId),
      binding_version: binding?.bindingVersion ?? null,
    },
    effective_route: {
      status: blocked ? ('unconfigured' as const) : ('active' as const),
      source: blocked ? ('none' as const) : ('managed' as const),
      configured: !blocked,
    },
    health: {
      status: binding?.lastHealthStatus ?? connection?.lastHealthStatus ?? 'unknown',
      checked_at: binding?.lastHealthCheckAt ?? connection?.lastHealthCheckAt ?? null,
      error: binding?.lastHealthError ?? connection?.lastHealthError ?? null,
    },
    provider_freshness: 'unknown' as const,
    sync_freshness: syncFresh
      ? ('fresh' as const)
      : binding?.lastSyncAt
        ? ('stale' as const)
        : ('missing' as const),
    coverage: 'unknown' as const,
    permission_lost: connection?.status === 'reconnect_required',
    aggregate: blocked
      ? ('blocked' as const)
      : binding?.lastHealthStatus === 'fail' || !syncFresh
        ? ('needs_attention' as const)
        : ('ready' as const),
  };
}

export function yandexProblemLabel(problemType: string): string {
  return problemType
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export async function syncYandexSiteProblemsForOpsIssues(input: {
  siteId: number;
  orgId: string;
  siteDomain: string;
  problems: YandexSiteProblemItem[];
  db?: DBOrTx;
  now?: Date;
  upsertIssueFn?: typeof upsertDetectedOpsIssue;
  resolveIssueFn?: typeof resolveDetectedOpsIssue;
}): Promise<{ upserted: number; resolved: number }> {
  const db = input.db ?? systemDb;
  const now = input.now ?? new Date();
  const upsertIssue = input.upsertIssueFn ?? upsertDetectedOpsIssue;
  const resolveIssue = input.resolveIssueFn ?? resolveDetectedOpsIssue;

  const actionables = input.problems.filter(
    (p) => p.state === 'PRESENT' && (p.severity === 'FATAL' || p.severity === 'CRITICAL'),
  );
  const activeFingerprints = new Set(
    actionables.map((p) => `yandex_problem:${input.siteId}:${p.type}`),
  );

  let upserted = 0;
  let resolved = 0;

  for (const problem of actionables) {
    const fingerprint = `yandex_problem:${input.siteId}:${problem.type}`;
    const res = await upsertIssue(
      {
        orgId: input.orgId,
        siteId: input.siteId,
        kind: 'yandex_site_problem',
        severity: problem.severity === 'FATAL' ? 'critical' : 'warning',
        fingerprint,
        title: `Yandex ${problem.severity}: ${yandexProblemLabel(problem.type)} (${input.siteDomain})`,
        summary: `Yandex Webmaster diagnostics reported active ${problem.severity} issue (${problem.type}) on ${input.siteDomain}.`,
        evidenceJson: {
          metric: 'yandex_site_problem',
          provider: 'yandex_webmaster',
          problem_type: problem.type,
          yandex_severity: problem.severity,
          last_state_update: problem.lastStateUpdate ?? null,
          detail: `Open Yandex Webmaster Diagnostics for ${input.siteDomain} to inspect ${problem.type}.`,
        },
        verificationMode: 'manual',
        now,
      },
      db,
    );
    if (res.action === 'created' || res.action === 'updated') upserted += 1;
  }

  const existing = await db
    .select({ fingerprint: opsIssues.fingerprint })
    .from(opsIssues)
    .where(
      and(
        eq(opsIssues.orgId, input.orgId),
        eq(opsIssues.siteId, input.siteId),
        eq(opsIssues.kind, 'yandex_site_problem'),
        ne(opsIssues.status, 'resolved'),
        ne(opsIssues.status, 'dismissed'),
      ),
    );

  for (const row of existing) {
    if (activeFingerprints.has(row.fingerprint)) continue;
    const out = await resolveIssue(
      input.orgId,
      input.siteId,
      row.fingerprint,
      {
        passed: true,
        checked_at: now.toISOString(),
        detail: 'Yandex Webmaster problem is no longer marked PRESENT in diagnostics.',
      },
      db,
      now,
    );
    if (out) resolved += 1;
  }

  return { upserted, resolved };
}

export type YandexRouteRow = {
  siteId: number;
  orgId: string;
  siteDomain: string;
  bindingId: number;
  bindingVersion: number;
  yandexHostId: string;
  yandexHostUrl: string;
  snapshotJson: YandexCachedSnapshot | null;
  lastSyncAt: Date | null;
  connectionId: number;
  connectionUid: string;
  credentialVersion: number;
  encryptedCredentials: string | null;
  ciphertextKeyId: string | null;
  connectionStatus: string;
};

async function loadActiveYandexRoute(
  siteId: number,
  orgId: string,
): Promise<YandexRouteRow | null> {
  if (!yandexIntegrationEnabled()) return null;
  const [row] = await systemDb
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      siteDomain: sites.domain,
      bindingId: yandexSiteBindings.id,
      bindingVersion: yandexSiteBindings.bindingVersion,
      yandexHostId: yandexSiteBindings.yandexHostId,
      yandexHostUrl: yandexSiteBindings.yandexHostUrl,
      snapshotJson: yandexSiteBindings.snapshotJson,
      lastSyncAt: yandexSiteBindings.lastSyncAt,
      connectionId: yandexProviderConnections.id,
      connectionUid: yandexProviderConnections.connectionUid,
      credentialVersion: yandexProviderConnections.credentialVersion,
      encryptedCredentials: yandexProviderConnections.encryptedCredentials,
      ciphertextKeyId: yandexProviderConnections.ciphertextKeyId,
      connectionStatus: yandexProviderConnections.status,
    })
    .from(sites)
    .innerJoin(
      yandexSiteBindings,
      and(
        eq(yandexSiteBindings.siteId, sites.id),
        eq(yandexSiteBindings.orgId, sites.orgId),
        eq(yandexSiteBindings.status, 'active'),
      ),
    )
    .innerJoin(
      yandexProviderConnections,
      and(
        eq(yandexProviderConnections.id, yandexSiteBindings.connectionId),
        eq(yandexProviderConnections.orgId, sites.orgId),
        eq(yandexProviderConnections.status, 'active'),
      ),
    )
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
    .limit(1);
  return row ?? null;
}

function emptyUnavailableSnapshot(
  fromDt: string,
  toDt: string,
  previousFromDt: string,
  previousToDt: string,
): YandexSearchSnapshot {
  return {
    fetchedAt: new Date(0).toISOString(),
    fromDt,
    toDt,
    previousFromDt,
    previousToDt,
    trafficAvailable: false,
    diagnosticsAvailable: false,
    summary: {
      sqi: null,
      searchablePagesCount: null,
      excludedPagesCount: null,
      problemCounts: {},
    },
    problems: [],
    currentTotals: { clicks: 0, impressions: 0, ctr: 0, position: 0 },
    previousTotals: { clicks: 0, impressions: 0, ctr: 0, position: 0 },
    daily: [],
    previousDaily: [],
    queries: [],
    quota: null,
    stale: false,
    cached: true,
    diagnosticsSync: null,
  };
}

export async function fetchLiveYandexSnapshotForRoute(
  route: YandexRouteRow,
  window: YandexSearchWindow,
  opts: { fetchImpl?: typeof fetch; db?: DBOrTx } = {},
): Promise<YandexSearchSnapshot> {
  const bundle = decryptBundle(route.encryptedCredentials, route.ciphertextKeyId);
  const currentFrom = routeDayOrSlice(window.current.fromDt);
  const currentTo = routeDayOrSlice(window.current.toDt);
  const previousFrom = routeDayOrSlice(window.previous.fromDt);
  const previousTo = routeDayOrSlice(window.previous.toDt);

  const encodedUid = encodeURIComponent(bundle.yandexUserId);
  const encodedHost = encodeURIComponent(route.yandexHostId);
  const basePath = `/user/${encodedUid}/hosts/${encodedHost}`;
  const db = opts.db ?? systemDb;

  const [summaryRes, diagRes, historyRes, popularRes, quotaRes] = await Promise.allSettled([
    yandexFetchJson(`${basePath}/summary`, bundle.accessToken, { fetchImpl: opts.fetchImpl }),
    yandexFetchJson(`${basePath}/diagnostics`, bundle.accessToken, { fetchImpl: opts.fetchImpl }),
    yandexFetchJson(`${basePath}/search-queries/all/history`, bundle.accessToken, {
      fetchImpl: opts.fetchImpl,
      query: [
        ['query_indicator', 'TOTAL_SHOWS'],
        ['query_indicator', 'TOTAL_CLICKS'],
        ['query_indicator', 'AVG_SHOW_POSITION'],
        ['query_indicator', 'AVG_CLICK_POSITION'],
        ['date_from', previousFrom],
        ['date_to', currentTo],
      ],
    }),
    yandexFetchJson(`${basePath}/search-queries/popular`, bundle.accessToken, {
      fetchImpl: opts.fetchImpl,
      query: [
        ['order_by', 'TOTAL_CLICKS'],
        ['query_indicator', 'TOTAL_CLICKS'],
        ['query_indicator', 'TOTAL_SHOWS'],
        ['query_indicator', 'AVG_CLICK_POSITION'],
        ['query_indicator', 'AVG_SHOW_POSITION'],
        ['date_from', currentFrom],
        ['date_to', currentTo],
        ['limit', '100'],
      ],
    }),
    yandexFetchJson(`${basePath}/recrawl/quota`, bundle.accessToken, { fetchImpl: opts.fetchImpl }),
  ]);

  const results = [summaryRes, diagRes, historyRes, popularRes, quotaRes];
  const authRejected = results.find(
    (r) =>
      r.status === 'rejected' &&
      r.reason instanceof YandexIntegrationError &&
      r.reason.code === 'grant_reconnect_required',
  );
  if (authRejected?.status === 'rejected') {
    await markYandexConnectionReconnectRequired(
      route.connectionId,
      route.orgId,
      route.credentialVersion,
      db,
    );
    throw authRejected.reason;
  }

  const cachedMatchesRange =
    route.snapshotJson &&
    route.snapshotJson.fromDt === currentFrom &&
    route.snapshotJson.toDt === currentTo;
  const cachedHasValidTraffic = Boolean(
    cachedMatchesRange && route.snapshotJson?.trafficAvailable !== false,
  );

  if (results.every((r) => r.status === 'rejected')) {
    if (cachedMatchesRange && route.snapshotJson) {
      return {
        ...route.snapshotJson,
        previousFromDt: route.snapshotJson.previousFromDt ?? previousFrom,
        previousToDt: route.snapshotJson.previousToDt ?? previousTo,
        trafficAvailable: route.snapshotJson.trafficAvailable ?? true,
        diagnosticsAvailable: route.snapshotJson.diagnosticsAvailable ?? true,
        previousDaily: route.snapshotJson.previousDaily ?? [],
        stale: true,
        cached: true,
        diagnosticsSync: null,
      };
    }
    const firstErr = historyRes.status === 'rejected' ? historyRes.reason : null;
    if (firstErr instanceof YandexIntegrationError) throw firstErr;
    throw fixedYandexError('provider_request_failed');
  }

  const historyOk = historyRes.status === 'fulfilled';
  const diagnosticsAvailable = diagRes.status === 'fulfilled';

  const summary =
    summaryRes.status === 'fulfilled'
      ? parseYandexSummary(summaryRes.value)
      : (route.snapshotJson?.summary ?? {
          sqi: null,
          searchablePagesCount: null,
          excludedPagesCount: null,
          problemCounts: {},
        });
  const problems = diagnosticsAvailable
    ? parseYandexDiagnostics(diagRes.value)
    : route.snapshotJson && route.snapshotJson.diagnosticsAvailable !== false
      ? route.snapshotJson.problems
      : [];
  const allDaily = historyOk ? parseYandexHistory(historyRes.value) : [];
  const daily = historyOk
    ? allDaily.filter((d) => d.date >= currentFrom && d.date <= currentTo)
    : cachedHasValidTraffic
      ? route.snapshotJson!.daily
      : [];
  const previousDaily = historyOk
    ? allDaily.filter((d) => d.date >= previousFrom && d.date <= previousTo)
    : cachedHasValidTraffic
      ? (route.snapshotJson!.previousDaily ?? [])
      : [];
  const currentTotals = historyOk
    ? summarizeDailyTotals(daily)
    : cachedHasValidTraffic
      ? route.snapshotJson!.currentTotals
      : { clicks: 0, impressions: 0, ctr: 0, position: 0 };
  const previousTotals = historyOk
    ? summarizeDailyTotals(previousDaily)
    : cachedHasValidTraffic
      ? route.snapshotJson!.previousTotals
      : { clicks: 0, impressions: 0, ctr: 0, position: 0 };
  const queries =
    popularRes.status === 'fulfilled'
      ? parseYandexPopularQueries(popularRes.value, 100)
      : cachedMatchesRange && route.snapshotJson
        ? route.snapshotJson.queries
        : [];
  const quota =
    quotaRes.status === 'fulfilled'
      ? parseYandexQuota(quotaRes.value)
      : (route.snapshotJson?.quota ?? null);

  const now = new Date();
  const trafficAvailable = historyOk || cachedHasValidTraffic;
  const stale = !historyOk;

  // Never poison the 6h fresh snapshot cache or overwrite prior traffic when
  // the required history endpoint failed.
  if (historyOk) {
    const snapshot: YandexCachedSnapshot = {
      fetchedAt: now.toISOString(),
      fromDt: currentFrom,
      toDt: currentTo,
      previousFromDt: previousFrom,
      previousToDt: previousTo,
      trafficAvailable: true,
      diagnosticsAvailable,
      summary,
      problems,
      currentTotals,
      previousTotals,
      daily,
      previousDaily,
      queries,
      quota,
    };
    await db
      .update(yandexSiteBindings)
      .set({
        snapshotJson: snapshot,
        lastSyncAt: now,
        lastHealthCheckAt: now,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(yandexSiteBindings.id, route.bindingId),
          eq(yandexSiteBindings.bindingVersion, route.bindingVersion),
          eq(yandexSiteBindings.status, 'active'),
        ),
      );
  } else {
    await db
      .update(yandexSiteBindings)
      .set({
        lastHealthCheckAt: now,
        lastHealthStatus: 'fail',
        lastHealthError: 'history_unavailable',
        updatedAt: now,
      })
      .where(
        and(
          eq(yandexSiteBindings.id, route.bindingId),
          eq(yandexSiteBindings.bindingVersion, route.bindingVersion),
          eq(yandexSiteBindings.status, 'active'),
        ),
      );
  }

  let diagnosticsSync: { upserted: number; resolved: number } | null = null;
  if (diagnosticsAvailable) {
    diagnosticsSync = await syncYandexSiteProblemsForOpsIssues({
      siteId: route.siteId,
      orgId: route.orgId,
      siteDomain: route.siteDomain,
      problems,
      db,
      now,
    }).catch((err) => {
      console.error(`[yandex] ops-issues sync failed: ${(err as Error).message}`);
      return null;
    });
  }

  return {
    fetchedAt: historyOk ? now.toISOString() : (route.snapshotJson?.fetchedAt ?? now.toISOString()),
    fromDt: currentFrom,
    toDt: currentTo,
    previousFromDt: previousFrom,
    previousToDt: previousTo,
    trafficAvailable,
    diagnosticsAvailable,
    summary,
    problems,
    currentTotals,
    previousTotals,
    daily,
    previousDaily,
    queries,
    quota,
    stale,
    cached: !historyOk && cachedHasValidTraffic,
    diagnosticsSync,
  };
}

function routeDayOrSlice(value: string): string {
  const m = CALENDAR_DAY_RE.exec(value.trim());
  if (m) return value.trim();
  return utcDayKey(new Date(value));
}

export async function getYandexSearchSnapshot(
  siteId: number,
  orgId: string,
  window: YandexSearchWindow,
  opts: { forceRefresh?: boolean; cacheOnly?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<YandexSearchSnapshot> {
  if (!yandexIntegrationEnabled()) throw fixedYandexError('yandex_integration_disabled');
  const route = await loadActiveYandexRoute(siteId, orgId);
  const currentFrom = routeDayOrSlice(window.current.fromDt);
  const currentTo = routeDayOrSlice(window.current.toDt);
  const previousFrom = routeDayOrSlice(window.previous.fromDt);
  const previousTo = routeDayOrSlice(window.previous.toDt);
  if (!route) {
    if (opts.cacheOnly) {
      return emptyUnavailableSnapshot(currentFrom, currentTo, previousFrom, previousTo);
    }
    throw fixedYandexError('grant_reconnect_required');
  }

  const cached = route.snapshotJson;

  if (opts.cacheOnly) {
    if (cached && cached.fromDt === currentFrom && cached.toDt === currentTo) {
      return {
        ...cached,
        previousFromDt: cached.previousFromDt ?? previousFrom,
        previousToDt: cached.previousToDt ?? previousTo,
        trafficAvailable: cached.trafficAvailable ?? true,
        diagnosticsAvailable: cached.diagnosticsAvailable ?? true,
        previousDaily: cached.previousDaily ?? [],
        stale: false,
        cached: true,
        diagnosticsSync: null,
      };
    }
    return emptyUnavailableSnapshot(currentFrom, currentTo, previousFrom, previousTo);
  }

  if (
    !opts.forceRefresh &&
    cached &&
    cached.trafficAvailable !== false &&
    cached.fromDt === currentFrom &&
    cached.toDt === currentTo &&
    Date.now() - Date.parse(cached.fetchedAt) < YANDEX_SNAPSHOT_CACHE_TTL_MS
  ) {
    return {
      ...cached,
      previousFromDt: cached.previousFromDt ?? previousFrom,
      previousToDt: cached.previousToDt ?? previousTo,
      trafficAvailable: true,
      diagnosticsAvailable: cached.diagnosticsAvailable ?? true,
      previousDaily: cached.previousDaily ?? [],
      stale: false,
      cached: true,
      diagnosticsSync: null,
    };
  }

  return fetchLiveYandexSnapshotForRoute(route, window, { fetchImpl: opts.fetchImpl });
}

export async function getYandexRecrawlQuota(
  siteId: number,
  orgId: string,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<YandexRecrawlQuota & { checkedAt: string }> {
  if (!yandexIntegrationEnabled()) throw fixedYandexError('yandex_integration_disabled');
  const route = await loadActiveYandexRoute(siteId, orgId);
  if (!route) throw fixedYandexError('grant_reconnect_required');
  const bundle = decryptBundle(route.encryptedCredentials, route.ciphertextKeyId);
  const path = `/user/${encodeURIComponent(bundle.yandexUserId)}/hosts/${encodeURIComponent(route.yandexHostId)}/recrawl/quota`;
  try {
    const json = await yandexFetchJson(path, bundle.accessToken, { fetchImpl: opts.fetchImpl });
    return { ...parseYandexQuota(json), checkedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof YandexIntegrationError && error.code === 'grant_reconnect_required') {
      await markYandexConnectionReconnectRequired(
        route.connectionId,
        route.orgId,
        route.credentialVersion,
      );
    }
    throw error;
  }
}

export async function submitYandexRecrawlUrls(
  input: { siteId: number; orgId: string; urls: string[] },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<{
  accepted: true;
  submittedCount: number;
  failedUrls: string[];
  quota: YandexRecrawlQuota;
}> {
  if (!yandexIntegrationEnabled()) throw fixedYandexError('yandex_integration_disabled');
  const route = await loadActiveYandexRoute(input.siteId, input.orgId);
  if (!route) throw fixedYandexError('grant_reconnect_required');

  const uniqueUrls = [...new Set(input.urls.map((u) => u.trim()).filter(Boolean))];
  if (uniqueUrls.length === 0 || uniqueUrls.length > YANDEX_RECRAWL_BATCH_MAX) {
    throw fixedYandexError(
      'site_binding_invalid',
      `Submit between 1 and ${YANDEX_RECRAWL_BATCH_MAX} valid HTTPS URLs.`,
    );
  }
  const boundHost = normalizeYandexHost(route.yandexHostId);
  for (const rawUrl of uniqueUrls) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw fixedYandexError('site_binding_invalid');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !boundHost ||
      normalizeYandexHost(parsed.hostname) !== boundHost
    ) {
      throw fixedYandexError('site_binding_invalid');
    }
  }

  const bundle = decryptBundle(route.encryptedCredentials, route.ciphertextKeyId);
  const basePath = `/user/${encodeURIComponent(bundle.yandexUserId)}/hosts/${encodeURIComponent(route.yandexHostId)}/recrawl`;

  const quotaJson = await yandexFetchJson(`${basePath}/quota`, bundle.accessToken, {
    fetchImpl: opts.fetchImpl,
  });
  const quota = parseYandexQuota(quotaJson);
  if (quota.quotaRemainder < uniqueUrls.length) {
    throw fixedYandexError('yandex_quota_exceeded');
  }

  let submittedCount = 0;
  const failedUrls: string[] = [];
  for (const url of uniqueUrls) {
    try {
      await yandexFetchJson(`${basePath}/queue`, bundle.accessToken, {
        method: 'POST',
        body: { url },
        fetchImpl: opts.fetchImpl,
      });
      submittedCount += 1;
    } catch (err) {
      if (err instanceof YandexIntegrationError && err.code === 'grant_reconnect_required') {
        await markYandexConnectionReconnectRequired(
          route.connectionId,
          route.orgId,
          route.credentialVersion,
        );
        throw err;
      }
      failedUrls.push(url);
    }
  }

  return {
    accepted: true,
    submittedCount,
    failedUrls,
    quota: {
      dailyQuota: quota.dailyQuota,
      quotaRemainder: Math.max(0, quota.quotaRemainder - submittedCount),
    },
  };
}

export { OPS_ISSUE_ACTIVE_STATUSES };
