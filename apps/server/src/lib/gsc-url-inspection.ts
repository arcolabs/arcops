import {
  getDecryptedRefreshToken,
  getSiteConnection,
  getSiteLink,
  refreshAccessToken,
} from './gsc';
import { GscProviderError } from './gsc-reauthorization';

export type UrlInspectionResult = {
  verdict: string | null;
  coverageState: string | null;
  indexingState: string | null;
  pageFetchState: string | null;
  lastCrawlTime: string | null;
  googleCanonical: string | null;
};

// Google Search Console URL Inspection (read-only scope), used only for Work
// milestones (docs/design/value-loop.md section 4.5).
//
// The webmasters.readonly grant covers the URL Inspection API; no extra
// consent is needed. Google documents a quota of 2,000 inspections per day
// per property, so index checks stay on the sparse INDEX_CHECK_DAYS schedule.

const INSPECTION_URL = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';
// Same outbound budget as GSC_FETCH_TIMEOUT_MS in gsc.ts: a silently-hung
// Google endpoint must not stall a milestone cron tick.
const INSPECTION_FETCH_TIMEOUT_MS = 30_000;
// Provider strings are stored in milestone rows and rendered on the Work card,
// so they stay bounded no matter what Google returns.
const PROVIDER_STRING_MAX_CHARS = 300;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type SiteInspectionAccess = { accessToken: string; siteUrl: string };

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, PROVIDER_STRING_MAX_CHARS)
    : null;
}

function providerTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 100 || Number.isNaN(Date.parse(value)))
    return null;
  return new Date(value).toISOString();
}

// Inspects one URL of a verified property. Throws GscProviderError
// ('credential_invalid' on 401/403, 'provider_request_failed' otherwise).
export async function inspectGscUrl(
  input: { accessToken: string; siteUrl: string; inspectionUrl: string },
  options: { fetchImpl?: FetchLike } = {},
): Promise<UrlInspectionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(INSPECTION_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ inspectionUrl: input.inspectionUrl, siteUrl: input.siteUrl }),
    signal: AbortSignal.timeout(INSPECTION_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    // Provider bodies can carry account and property detail; only the stable
    // classification code may leave this boundary.
    throw new GscProviderError(
      response.status === 401 || response.status === 403
        ? 'credential_invalid'
        : 'provider_request_failed',
    );
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new GscProviderError('provider_request_failed');
  }
  // A 200 without indexStatusResult is a valid "unknown" result (all nulls),
  // but a body that is not a JSON object at all is a malformed response.
  const body = objectRecord(data);
  if (!body) throw new GscProviderError('provider_request_failed');
  const inspectionResult = objectRecord(body.inspectionResult);
  const indexStatus = inspectionResult ? objectRecord(inspectionResult.indexStatusResult) : null;
  if (!indexStatus) {
    return {
      verdict: null,
      coverageState: null,
      indexingState: null,
      pageFetchState: null,
      lastCrawlTime: null,
      googleCanonical: null,
    };
  }
  return {
    verdict: boundedString(indexStatus.verdict),
    coverageState: boundedString(indexStatus.coverageState),
    indexingState: boundedString(indexStatus.indexingState),
    pageFetchState: boundedString(indexStatus.pageFetchState),
    lastCrawlTime: providerTimestamp(indexStatus.lastCrawlTime),
    googleCanonical: boundedString(indexStatus.googleCanonical),
  };
}

// The access token and GSC property for a Site's active binding, or null when
// the Site has no usable GSC connection.
export async function getSiteInspectionAccess(
  siteId: number,
): Promise<SiteInspectionAccess | null> {
  const [connection, link] = await Promise.all([getSiteConnection(siteId), getSiteLink(siteId)]);
  if (!connection || !link || link.status !== 'active') return null;
  const refreshToken = getDecryptedRefreshToken(connection);
  if (!refreshToken) return null;
  // A refresh failure propagates, exactly as it does in getGscSitemapHealth.
  const accessToken = await refreshAccessToken(refreshToken);
  return { accessToken, siteUrl: link.gscProperty };
}
