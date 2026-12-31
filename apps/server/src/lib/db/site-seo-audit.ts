import type { LookupAddress, LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { siteProfiles } from '@/db/schema';
import {
  dataForSeoConfigured,
  inspectAuthorityDomainRating,
  inspectAuthoritySummary,
  readDataForSeoConfig,
  researchKeywordDemand,
  type DataForSeoConfig,
} from '@/lib/dataforseo/client';
import {
  resolveValidatedDeliveryUrl,
  type LookupFn,
  type ResolvedDeliveryAddress,
} from '@/lib/events/url-guard';
import { readMonidApiKey, runMonidEndpoint } from '@/lib/monid/client';
import {
  analyzeSitemapXmlHygiene,
  buildSitemapHygieneFindings,
  findRobotsBlockedSitemapUrls,
  inspectSampledSitemapUrls,
  type SitemapHygieneSummary,
  type SitemapXmlHygieneReport,
} from '@/lib/seo/sitemap-hygiene';
import { TenantError, type TenantScope } from './internal';

export type SeoAuditFinding = {
  id: string;
  severity: 'critical' | 'warning' | 'opportunity';
  title: string;
  detail: string;
  metric?: string;
  recommendation: string;
  pageUrl?: string | null;
};

export type SeoAuditRankedKeyword = {
  keyword: string;
  position: number;
  volume: number;
  cpc: number | null;
  url: string;
  title?: string | null;
};

export type SeoAuditDemandGap = {
  keyword: string;
  volume: number;
  cpc: number | null;
  competition: string | null;
  currentPage?: string | null;
};

export const AI_SEARCH_CRAWLER_BOTS = [
  'Googlebot',
  'OAI-SearchBot',
  'Claude-SearchBot',
  'Claude-User',
  'ShapBot',
] as const;

export type AiSearchCrawlerBot = (typeof AI_SEARCH_CRAWLER_BOTS)[number];

export type SeoAuditAiCrawlerStatus = {
  bot: AiSearchCrawlerBot;
  allowed: boolean;
  matchedRule?: string | null;
};

export type SeoAuditBraveSubmitCandidate = {
  url: string;
  reason: 'missing_from_brave' | 'stale_or_delist';
};

export type SeoAuditBraveSearch = {
  checkedAt: string;
  status: 'ok' | 'unconfigured' | 'error';
  indexedSampleCount: number | null;
  indexedSampleUrls: string[];
  safeSearchFiltered: boolean | null;
  safeSearchModerateCount?: number | null;
  safeSearchOffCount?: number | null;
  submitCandidates: SeoAuditBraveSubmitCandidate[];
};

export type SeoAuditTechnical = {
  url: string;
  httpStatus: number | null;
  rootRedirectStatus?: number | null;
  rootRedirectTarget?: string | null;
  title: string | null;
  titleLength: number;
  metaDescription: string | null;
  metaDescriptionLength: number;
  h1s: string[];
  canonical: string | null;
  robotsMeta: string | null;
  robotsTxtStatus: number | null;
  sitemapStatus: number | null;
  sitemapUrlCount: number | null;
  sitemapSampleUrls: string[];
  brokenLinks: Array<{ url: string; status: number | string }>;
  aiCrawlers?: SeoAuditAiCrawlerStatus[];
  braveSearch?: SeoAuditBraveSearch;
};

export type SiteSeoAuditSnapshot = {
  fetchedAt: string;
  rankedKeywordsTotal: number;
  referringDomains: number;
  backlinks: number;
  brokenBacklinks: number;
  domainRank: number | null;
  findings: SeoAuditFinding[];
  keywords: {
    ranked: SeoAuditRankedKeyword[];
    demandGaps: SeoAuditDemandGap[];
  };
  technical: SeoAuditTechnical;
};

export const seoAuditFindingSchema = z.object({
  id: z.string().trim().min(1).max(120),
  severity: z.enum(['critical', 'warning', 'opportunity']),
  title: z.string().trim().min(1).max(300),
  detail: z.string().trim().min(1).max(4000),
  metric: z.string().trim().max(120).optional(),
  recommendation: z.string().trim().min(1).max(4000),
  pageUrl: z.string().trim().max(2048).nullable().optional(),
});

export const seoAuditRankedKeywordSchema = z.object({
  keyword: z.string().trim().min(1).max(500),
  position: z.number().finite().min(0).max(10_000),
  volume: z.number().finite().min(0),
  cpc: z.number().finite().min(0).nullable(),
  url: z.string().trim().min(1).max(2048),
  title: z.string().trim().max(500).nullable().optional(),
});

export const seoAuditDemandGapSchema = z.object({
  keyword: z.string().trim().min(1).max(500),
  volume: z.number().finite().min(0),
  cpc: z.number().finite().min(0).nullable(),
  competition: z.string().trim().max(100).nullable(),
  currentPage: z.string().trim().max(2048).nullable().optional(),
});

export const seoAuditAiCrawlerStatusSchema = z.object({
  bot: z.enum(AI_SEARCH_CRAWLER_BOTS),
  allowed: z.boolean(),
  matchedRule: z.string().trim().max(500).nullable().optional(),
});

export const seoAuditBraveSubmitCandidateSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  reason: z.enum(['missing_from_brave', 'stale_or_delist']),
});

export const seoAuditBraveSearchSchema = z.object({
  checkedAt: z.string().trim().min(1).max(100),
  status: z.enum(['ok', 'unconfigured', 'error']),
  indexedSampleCount: z.number().int().min(0).nullable(),
  indexedSampleUrls: z.array(z.string().trim().max(2048)).max(20),
  safeSearchFiltered: z.boolean().nullable(),
  safeSearchModerateCount: z.number().int().min(0).nullable().optional(),
  safeSearchOffCount: z.number().int().min(0).nullable().optional(),
  submitCandidates: z.array(seoAuditBraveSubmitCandidateSchema).max(10),
});

export const seoAuditTechnicalSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  httpStatus: z.number().int().min(0).max(999).nullable(),
  rootRedirectStatus: z.number().int().min(0).max(999).nullable().optional(),
  rootRedirectTarget: z.string().trim().max(2048).nullable().optional(),
  title: z.string().trim().max(1000).nullable(),
  titleLength: z.number().int().min(0).max(10_000),
  metaDescription: z.string().trim().max(2000).nullable(),
  metaDescriptionLength: z.number().int().min(0).max(20_000),
  h1s: z.array(z.string().trim().max(1000)).max(100),
  canonical: z.string().trim().max(2048).nullable(),
  robotsMeta: z.string().trim().max(500).nullable(),
  robotsTxtStatus: z.number().int().min(0).max(999).nullable(),
  sitemapStatus: z.number().int().min(0).max(999).nullable(),
  sitemapUrlCount: z.number().int().min(0).nullable(),
  sitemapSampleUrls: z.array(z.string().trim().max(2048)).max(100),
  brokenLinks: z
    .array(
      z.object({
        url: z.string().trim().min(1).max(2048),
        status: z.union([z.number().int().min(0).max(999), z.string().trim().min(1).max(100)]),
      }),
    )
    .max(200),
  aiCrawlers: z.array(seoAuditAiCrawlerStatusSchema).max(20).optional(),
  braveSearch: seoAuditBraveSearchSchema.optional(),
});

export const siteSeoAuditSnapshotSchema = z.object({
  fetchedAt: z.string().trim().min(1).max(100),
  rankedKeywordsTotal: z.number().int().min(0),
  referringDomains: z.number().int().min(0),
  backlinks: z.number().int().min(0),
  brokenBacklinks: z.number().int().min(0),
  domainRank: z.number().finite().min(0).nullable(),
  findings: z.array(seoAuditFindingSchema).max(100),
  keywords: z.object({
    ranked: z.array(seoAuditRankedKeywordSchema).max(500),
    demandGaps: z.array(seoAuditDemandGapSchema).max(500),
  }),
  technical: seoAuditTechnicalSchema,
});

export function parseStoredSeoAuditSnapshot(rawSocial: unknown): {
  rawMap: Record<string, unknown>;
  snapshot: SiteSeoAuditSnapshot | null;
} {
  const rawMap =
    rawSocial && typeof rawSocial === 'object' && !Array.isArray(rawSocial)
      ? { ...(rawSocial as Record<string, unknown>) }
      : {};
  const rawAudit = rawMap._arcops_seo_audit;
  if (!rawAudit || typeof rawAudit !== 'object' || Array.isArray(rawAudit)) {
    return { rawMap, snapshot: null };
  }
  const parsed = siteSeoAuditSnapshotSchema.safeParse(rawAudit);
  return {
    rawMap,
    snapshot: parsed.success ? (parsed.data as SiteSeoAuditSnapshot) : null,
  };
}

export async function getSiteSeoAuditSnapshot(
  scope: TenantScope,
  siteId: number,
): Promise<SiteSeoAuditSnapshot | null> {
  await scope.assertSiteInOrg(siteId);
  const [row] = await scope.db
    .select({ social: siteProfiles.social })
    .from(siteProfiles)
    .where(eq(siteProfiles.siteId, siteId));
  return parseStoredSeoAuditSnapshot(row?.social).snapshot;
}

export async function upsertSiteSeoAuditSnapshot(
  scope: TenantScope,
  siteId: number,
  snapshot: SiteSeoAuditSnapshot,
): Promise<SiteSeoAuditSnapshot> {
  const parsed = siteSeoAuditSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new TenantError(
      422,
      'seo_audit_snapshot_invalid',
      issue?.message ?? 'Invalid SEO audit snapshot.',
    );
  }
  const normalized = parsed.data as SiteSeoAuditSnapshot;

  await scope.assertSiteInOrg(siteId);
  return scope.db.transaction(async (tx) => {
    await scope.lockSiteInOrg(tx, siteId);
    const rows = (await tx.execute(
      sql`SELECT social FROM site_profiles WHERE site_id = ${siteId} FOR UPDATE`,
    )) as Array<{ social: unknown }>;
    const { rawMap } = parseStoredSeoAuditSnapshot(rows[0]?.social);
    const nextSocial: Record<string, unknown> = {
      ...rawMap,
      _arcops_seo_audit: normalized,
    };

    await tx
      .insert(siteProfiles)
      .values({
        siteId,
        social: nextSocial,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: siteProfiles.siteId,
        set: {
          social: nextSocial,
          updatedAt: new Date(),
        },
      });

    return normalized;
  });
}

// ── Live SEO & Technical Audit Runner ────────────────────────────────────────

const LIVE_AUDIT_USER_AGENT = 'Mozilla/5.0 (compatible; ArcopsAuditBot/1.0; +https://arcops.cc)';
const MAX_REDIRECT_HOPS = 4;
const MAX_HTML_CHARS = 512_000;
const MAX_XML_CHARS = 512_000;
const MAX_CHILD_SITEMAPS = 25;
const SITEMAP_FETCH_CONCURRENCY = 4;
const MAX_LINK_PROBES = 10;
const LINK_PROBE_CONCURRENCY = 4;
const STATIC_ASSET_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|cjs|map|woff2?|ttf|eot|otf|pdf|zip|gz|mp4|webm|mp3)(?:$|\?)/i;

const BLOCKED_URL_GUARD_ERRORS = new Set([
  'invalid_url',
  'url_must_be_https',
  'url_points_to_arcops',
  'url_points_to_internal_network',
]);

type GuardedFetchResult = {
  finalUrl: string;
  status: number | null;
  firstHopStatus?: number | null;
  firstHopLocation?: string | null;
  ok: boolean;
  body: string;
  xRobotsTag?: string | null;
  truncated?: boolean;
  contentLength?: number | null;
  blockedReason?: string;
  errorReason?: string;
};

export type PinnedRequestFn = (
  isHttps: boolean,
  options: https.RequestOptions,
  callback: (res: http.IncomingMessage) => void,
) => http.ClientRequest;

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

type PinnedLookupFunction = {
  (hostname: string, options: LookupOptions, callback: PinnedLookupCallback): void;
  (hostname: string, callback: PinnedLookupCallback): void;
};

function createPinnedLookup(address: ResolvedDeliveryAddress): PinnedLookupFunction {
  return ((
    _hostname: string,
    optionsOrCallback: LookupOptions | PinnedLookupCallback,
    maybeCallback?: PinnedLookupCallback,
  ) => {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
    if (!callback) return;
    if (options && typeof options === 'object' && options.all) {
      callback(null, [{ address: address.address, family: address.family }]);
      return;
    }
    callback(null, address.address, address.family);
  }) as PinnedLookupFunction;
}

const defaultPinnedRequest: PinnedRequestFn = (isHttps, options, callback) =>
  isHttps ? https.request(options, callback) : http.request(options, callback);

function parseContentLengthHeader(raw: string | string[] | null | undefined): number | null {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function readResponseStreamBounded(
  response: Response,
  maxBodyBytes: number,
): Promise<{ body: string; truncated: boolean }> {
  if (maxBodyBytes <= 0) {
    await Promise.resolve(response.body?.cancel()).catch(() => undefined);
    return { body: '', truncated: false };
  }
  if (!response.body) {
    if (typeof response.text === 'function') {
      const text = await response.text();
      return { body: text.slice(0, maxBodyBytes), truncated: text.length > maxBodyBytes };
    }
    return { body: '', truncated: false };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let result = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > maxBodyBytes) {
        const remaining = maxBodyBytes - totalBytes;
        result += decoder.decode(value.subarray(0, remaining), { stream: false });
        await reader.cancel().catch(() => undefined);
        return { body: result, truncated: true };
      }
      totalBytes += value.byteLength;
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
    return { body: result, truncated: false };
  } finally {
    reader.releaseLock();
  }
}

async function performPinnedNodeRequest(input: {
  url: URL;
  address: ResolvedDeliveryAddress | null;
  method: 'GET' | 'HEAD';
  timeoutMs: number;
  maxBodyBytes: number;
  accept: string;
  requestImpl: PinnedRequestFn;
}): Promise<{
  status: number;
  location: string | null;
  xRobotsTag: string | null;
  truncated: boolean;
  contentLength: number | null;
  body: string;
}> {
  const isHttps = input.url.protocol === 'https:';
  const bareHost = input.url.hostname.replace(/^\[|\]$/g, '');
  const port = input.url.port ? Number(input.url.port) : isHttps ? 443 : 80;
  const path = `${input.url.pathname}${input.url.search}` || '/';
  const isLiteralIp = net.isIP(bareHost) !== 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    let finishedReading = false;
    let activeStream: NodeJS.ReadableStream | null = null;
    let decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;

    const cleanup = () => {
      clearTimeout(deadline);
    };

    const resolveOnce = (value: {
      status: number;
      location: string | null;
      xRobotsTag: string | null;
      truncated: boolean;
      contentLength: number | null;
      body: string;
    }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const rejectOnce = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const requestOptions: https.RequestOptions = {
      protocol: input.url.protocol,
      hostname: bareHost,
      port,
      path,
      method: input.method,
      headers: {
        host: input.url.host,
        'user-agent': LIVE_AUDIT_USER_AGENT,
        accept: input.accept,
        'accept-encoding': 'gzip, deflate, br, identity',
      },
      timeout: input.timeoutMs,
      ...(input.address ? { lookup: createPinnedLookup(input.address) } : {}),
      ...(isHttps
        ? {
            rejectUnauthorized: true,
            ...(!isLiteralIp ? { servername: bareHost } : {}),
          }
        : {}),
    };

    const request = input.requestImpl(isHttps, requestOptions, (response) => {
      const status = response.statusCode ?? 0;
      const rawLocation = response.headers?.location;
      const location = (Array.isArray(rawLocation) ? rawLocation[0] : rawLocation)?.trim() || null;
      const rawRobotsTag = response.headers?.['x-robots-tag'];
      const xRobotsTag =
        (Array.isArray(rawRobotsTag) ? rawRobotsTag.join(', ') : rawRobotsTag)?.trim() || null;
      const contentLength = parseContentLengthHeader(response.headers?.['content-length']);

      if (input.method !== 'GET' || input.maxBodyBytes <= 0 || (status >= 300 && status < 400)) {
        finishedReading = true;
        response.destroy();
        request.destroy();
        resolveOnce({ status, location, xRobotsTag, truncated: false, contentLength, body: '' });
        return;
      }

      const chunks: Buffer[] = [];
      let decodedBytes = 0;
      let rawBytes = 0;
      let truncated = false;
      const maxCompressedBytes = Math.max(input.maxBodyBytes * 4, 2 * 1024 * 1024);

      const finishWithCaptured = () => {
        if (finishedReading) return;
        finishedReading = true;
        if (decompressor && !decompressor.destroyed) decompressor.destroy();
        if (!response.destroyed) response.destroy();
        if (!request.destroyed) request.destroy();
        resolveOnce({
          status,
          location,
          xRobotsTag,
          truncated,
          contentLength,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      };

      const appendBounded = (chunk: Buffer | string) => {
        if (finishedReading) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) return;
        const remaining = input.maxBodyBytes - decodedBytes;
        if (remaining <= 0) {
          truncated = true;
          finishWithCaptured();
          return;
        }
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          decodedBytes += remaining;
          truncated = true;
          finishWithCaptured();
          return;
        }
        chunks.push(buf);
        decodedBytes += buf.length;
      };

      const encoding = String(response.headers?.['content-encoding'] ?? '')
        .toLowerCase()
        .trim();
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        decompressor = zlib.createGunzip();
      } else if (encoding === 'deflate') {
        decompressor = zlib.createInflate();
      } else if (encoding === 'br') {
        decompressor = zlib.createBrotliDecompress();
      }

      if (decompressor) {
        activeStream = decompressor;
        decompressor.on('data', appendBounded);
        decompressor.on('end', finishWithCaptured);
        decompressor.on('error', () => {
          if (!finishedReading) finishWithCaptured();
        });
        decompressor.on('drain', () => {
          if (!finishedReading && !response.destroyed) response.resume();
        });
        response.on('data', (rawChunk: Buffer | string) => {
          if (finishedReading) return;
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          rawBytes += buf.length;
          if (rawBytes > maxCompressedBytes) {
            finishWithCaptured();
            return;
          }
          if (decompressor && !decompressor.destroyed && !decompressor.write(buf)) {
            response.pause();
          }
        });
        response.on('end', () => {
          if (!finishedReading && decompressor && !decompressor.destroyed) {
            decompressor.end();
          }
        });
        response.on('error', (err) => {
          if (!finishedReading) rejectOnce(err);
        });
      } else {
        activeStream = response;
        response.on('data', appendBounded);
        response.on('end', finishWithCaptured);
        response.on('error', (err) => {
          if (!finishedReading) rejectOnce(err);
        });
      }
    });

    const deadline = setTimeout(() => {
      const err = new Error('request_timeout');
      if (activeStream && 'destroy' in activeStream && typeof activeStream.destroy === 'function') {
        activeStream.destroy();
      }
      request.destroy(err);
      rejectOnce(err);
    }, input.timeoutMs);

    request.on('timeout', () => {
      const err = new Error('request_timeout');
      request.destroy(err);
      rejectOnce(err);
    });
    request.on('error', (err) => {
      if (!finishedReading) rejectOnce(err);
    });
    request.on('close', () => {
      cleanup();
    });
    request.end();
  });
}

export async function fetchWithUrlGuard(input: {
  url: string;
  method: 'GET' | 'HEAD';
  timeoutMs: number;
  maxBodyChars: number;
  accept: string;
  fetchImpl?: typeof fetch;
  requestImpl?: PinnedRequestFn;
  lookup?: LookupFn;
}): Promise<GuardedFetchResult> {
  let currentUrl = input.url;
  let firstHopStatus: number | null = null;
  let firstHopLocation: string | null = null;
  const deadlineMs = Date.now() + input.timeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let validatedUrl: URL;
    let addresses: ResolvedDeliveryAddress[];
    try {
      const validated = await resolveValidatedDeliveryUrl(currentUrl, {
        allowOwnDomain: true,
        allowHttp: true,
        lookup: input.lookup,
      });
      validatedUrl = validated.url;
      addresses = validated.addresses;
    } catch (err) {
      const code = err instanceof Error ? err.message : 'url_guard_failed';
      return {
        finalUrl: currentUrl,
        status: null,
        firstHopStatus,
        firstHopLocation,
        ok: false,
        body: '',
        blockedReason: BLOCKED_URL_GUARD_ERRORS.has(code) ? code : undefined,
        errorReason: code,
      };
    }

    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const bareHost = validatedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const selectedAddress = addresses.find((entry) => entry.family === 4) ?? addresses[0] ?? null;
    if (!selectedAddress && !(process.env.NODE_ENV !== 'production' && bareHost === 'localhost')) {
      return {
        finalUrl: currentUrl,
        status: null,
        firstHopStatus,
        firstHopLocation,
        ok: false,
        body: '',
        errorReason: 'url_dns_unresolvable',
      };
    }

    if (input.fetchImpl) {
      let response: Response;
      try {
        response = await input.fetchImpl(currentUrl, {
          method: input.method,
          redirect: 'manual',
          signal: AbortSignal.timeout(remainingMs),
          headers: {
            'user-agent': LIVE_AUDIT_USER_AGENT,
            accept: input.accept,
          },
        });
      } catch (err) {
        return {
          finalUrl: currentUrl,
          status: null,
          firstHopStatus,
          firstHopLocation,
          ok: false,
          body: '',
          errorReason: err instanceof Error ? err.message : 'fetch_failed',
        };
      }

      if (hop === 0) {
        firstHopStatus = response.status;
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.('location')?.trim();
        await Promise.resolve(response.body?.cancel()).catch(() => undefined);
        if (!location || hop === MAX_REDIRECT_HOPS) {
          if (hop === 0 && location) {
            try {
              firstHopLocation = new URL(location, currentUrl).toString();
            } catch {
              firstHopLocation = location;
            }
          }
          return {
            finalUrl: currentUrl,
            status: response.status,
            firstHopStatus,
            firstHopLocation,
            ok: false,
            body: '',
          };
        }
        try {
          const resolvedLocation = new URL(location, currentUrl).toString();
          if (hop === 0) firstHopLocation = resolvedLocation;
          currentUrl = resolvedLocation;
        } catch {
          if (hop === 0) firstHopLocation = location;
          return {
            finalUrl: currentUrl,
            status: response.status,
            firstHopStatus,
            firstHopLocation,
            ok: false,
            body: '',
            errorReason: 'invalid_redirect_url',
          };
        }
        continue;
      }

      let body = '';
      let truncated = false;
      if (input.method === 'GET') {
        try {
          const readRes = await readResponseStreamBounded(response, input.maxBodyChars);
          body = readRes.body;
          truncated = readRes.truncated;
        } catch {
          body = '';
        }
      } else {
        await Promise.resolve(response.body?.cancel()).catch(() => undefined);
      }

      const xRobotsTag = response.headers?.get?.('x-robots-tag')?.trim() || null;
      const contentLength = parseContentLengthHeader(response.headers?.get?.('content-length'));
      return {
        finalUrl: currentUrl,
        status: response.status,
        firstHopStatus,
        firstHopLocation,
        ok: response.ok,
        xRobotsTag,
        truncated,
        contentLength,
        body,
      };
    }

    let pinnedRes: {
      status: number;
      location: string | null;
      xRobotsTag: string | null;
      truncated: boolean;
      contentLength: number | null;
      body: string;
    };
    try {
      pinnedRes = await performPinnedNodeRequest({
        url: validatedUrl,
        address: selectedAddress,
        method: input.method,
        timeoutMs: remainingMs,
        maxBodyBytes: input.maxBodyChars,
        accept: input.accept,
        requestImpl: input.requestImpl ?? defaultPinnedRequest,
      });
    } catch (err) {
      return {
        finalUrl: currentUrl,
        status: null,
        firstHopStatus,
        firstHopLocation,
        ok: false,
        body: '',
        errorReason: err instanceof Error ? err.message : 'fetch_failed',
      };
    }

    if (hop === 0) {
      firstHopStatus = pinnedRes.status;
    }

    if (pinnedRes.status >= 300 && pinnedRes.status < 400) {
      if (!pinnedRes.location || hop === MAX_REDIRECT_HOPS) {
        if (hop === 0 && pinnedRes.location) {
          try {
            firstHopLocation = new URL(pinnedRes.location, currentUrl).toString();
          } catch {
            firstHopLocation = pinnedRes.location;
          }
        }
        return {
          finalUrl: currentUrl,
          status: pinnedRes.status,
          firstHopStatus,
          firstHopLocation,
          ok: false,
          body: '',
        };
      }
      try {
        const resolvedLocation = new URL(pinnedRes.location, currentUrl).toString();
        if (hop === 0) firstHopLocation = resolvedLocation;
        currentUrl = resolvedLocation;
      } catch {
        if (hop === 0) firstHopLocation = pinnedRes.location;
        return {
          finalUrl: currentUrl,
          status: pinnedRes.status,
          firstHopStatus,
          firstHopLocation,
          ok: false,
          body: '',
          errorReason: 'invalid_redirect_url',
        };
      }
      continue;
    }

    return {
      finalUrl: currentUrl,
      status: pinnedRes.status,
      firstHopStatus,
      firstHopLocation,
      ok: pinnedRes.status >= 200 && pinnedRes.status < 300,
      xRobotsTag: pinnedRes.xRobotsTag,
      truncated: pinnedRes.truncated,
      contentLength: pinnedRes.contentLength,
      body: pinnedRes.body,
    };
  }

  return {
    finalUrl: currentUrl,
    status: null,
    firstHopStatus,
    firstHopLocation,
    ok: false,
    body: '',
    errorReason: 'redirect_limit_exceeded',
  };
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&mdash;|&#8212;|\u2014/gi, ' - ')
    .replace(/&ndash;|&#8211;|\u2013/gi, ' - ')
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const key = match[1]?.toLowerCase();
    if (!key) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(value);
  }
  return attrs;
}

function extractTitleTag(html: string): string | null {
  const raw = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (!raw) return null;
  const cleaned = decodeHtmlEntities(raw);
  return cleaned ? cleaned.slice(0, 1000) : null;
}

function extractMetaTag(html: string, targetName: string): string | null {
  const lowerTarget = targetName.toLowerCase();
  for (const match of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = parseTagAttributes(match[1] ?? '');
    if (attrs.name?.toLowerCase() === lowerTarget && attrs.content) {
      return attrs.content.slice(0, 2000);
    }
  }
  return null;
}

function extractCanonicalHref(html: string, baseUrl: string): string | null {
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseTagAttributes(match[1] ?? '');
    const relTokens = (attrs.rel ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.includes('canonical') && attrs.href) {
      try {
        return new URL(attrs.href, baseUrl).toString().slice(0, 2048);
      } catch {
        return attrs.href.slice(0, 2048);
      }
    }
  }
  return null;
}

function extractH1Tags(html: string): string[] {
  const h1s: string[] = [];
  for (const match of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)) {
    const text = stripHtmlTags(match[1] ?? '');
    if (text) h1s.push(text.slice(0, 1000));
    if (h1s.length >= 20) break;
  }
  return h1s;
}

function extractInternalLinks(html: string, baseUrl: string): string[] {
  let baseHost = '';
  let normalizedBase = baseUrl;
  try {
    const parsedBase = new URL(baseUrl);
    baseHost = parsedBase.hostname.toLowerCase();
    parsedBase.hash = '';
    normalizedBase = parsedBase.toString();
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of html.matchAll(/<a\b([^>]*)>/gi)) {
    const attrs = parseTagAttributes(match[1] ?? '');
    const href = attrs.href?.trim();
    if (
      !href ||
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:') ||
      href.startsWith('javascript:')
    ) {
      continue;
    }
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      if (resolved.hostname.toLowerCase() !== baseHost) continue;
      resolved.hash = '';
      const candidate = resolved.toString();
      if (candidate === normalizedBase || STATIC_ASSET_RE.test(resolved.pathname)) continue;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      out.push(candidate.slice(0, 2048));
      if (out.length >= MAX_LINK_PROBES) break;
    } catch {
      // Ignore malformed hrefs
    }
  }
  return out;
}

function extractRobotsSitemaps(robotsBody: string, baseOrigin: string): string[] {
  let baseHost = '';
  try {
    baseHost = new URL(baseOrigin).hostname.toLowerCase();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of robotsBody.split(/\r?\n/)) {
    const match = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
    if (!match?.[1]) continue;
    try {
      const parsed = new URL(match[1].trim(), baseOrigin);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if (parsed.hostname.toLowerCase() !== baseHost) continue;
      if (!out.includes(parsed.toString())) out.push(parsed.toString());
    } catch {
      // Ignore invalid sitemap directive
    }
  }
  return out;
}

function extractXmlLocUrls(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const raw = (match[1] ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1').trim();
    if (raw && (raw.startsWith('http://') || raw.startsWith('https://'))) {
      locs.push(decodeHtmlEntities(raw).slice(0, 2048));
    }
  }
  return locs;
}

type RobotsRule = {
  allow: boolean;
  pattern: string;
  length: number;
};

type RobotsGroup = {
  agents: string[];
  rules: RobotsRule[];
};

function parseRobotsGroups(robotsBody: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let sawRule = false;

  for (const rawLine of robotsBody.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('#');
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (!current || sawRule) {
        current = { agents: [], rules: [] };
        groups.push(current);
        sawRule = false;
      }
      const token = value.toLowerCase();
      if (token) current.agents.push(token);
      continue;
    }

    if (field === 'allow' || field === 'disallow') {
      if (!current) continue;
      sawRule = true;
      if (!value) continue;
      current.rules.push({
        allow: field === 'allow',
        pattern: value,
        length: Buffer.byteLength(value, 'utf8'),
      });
    }
  }

  return groups;
}

function robotsRuleMatchesPath(pattern: string, path: string): boolean {
  const endAnchored = pattern.endsWith('$');
  const rawBody = endAnchored ? pattern.slice(0, -1) : pattern;
  const parts = rawBody.split(/\*+/);
  let cursor = 0;

  for (let i = 0; i < parts.length; i += 1) {
    const segment = parts[i] ?? '';
    if (!segment) continue;
    if (i === 0) {
      if (!path.startsWith(segment)) return false;
      cursor = segment.length;
    } else {
      const idx = path.indexOf(segment, cursor);
      if (idx === -1) return false;
      cursor = idx + segment.length;
    }
  }

  if (endAnchored) {
    if (parts.length === 1) {
      return path === (parts[0] ?? '');
    }
    const lastSegment = parts[parts.length - 1] ?? '';
    if (!lastSegment) return true;
    return (
      path.endsWith(lastSegment) && path.length - lastSegment.length >= cursor - lastSegment.length
    );
  }

  return true;
}

export function isPathAllowedByRobotsTxt(
  robotsBody: string,
  path: string,
  botToken = 'googlebot',
): boolean {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const groups = parseRobotsGroups(robotsBody);
  const lowerBot = botToken.toLowerCase();
  const exactGroups = groups.filter((group) => group.agents.includes(lowerBot));
  const rules =
    exactGroups.length > 0
      ? exactGroups.flatMap((group) => group.rules)
      : groups.filter((group) => group.agents.includes('*')).flatMap((group) => group.rules);

  let best: RobotsRule | null = null;
  for (const rule of rules) {
    if (!robotsRuleMatchesPath(rule.pattern, normalizedPath)) continue;
    if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

export function evaluateAiCrawlersFromRobotsTxt(
  robotsBody: string,
  path = '/',
): SeoAuditAiCrawlerStatus[] {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const groups = parseRobotsGroups(robotsBody);

  return AI_SEARCH_CRAWLER_BOTS.map((bot) => {
    const botToken = bot.toLowerCase();
    const exactGroups = groups.filter((group) => group.agents.includes(botToken));
    const rules =
      exactGroups.length > 0
        ? exactGroups.flatMap((group) => group.rules)
        : groups.filter((group) => group.agents.includes('*')).flatMap((group) => group.rules);

    let best: RobotsRule | null = null;
    for (const rule of rules) {
      if (!robotsRuleMatchesPath(rule.pattern, normalizedPath)) continue;
      if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) {
        best = rule;
      }
    }

    if (!best) {
      return { bot, allowed: true, matchedRule: null };
    }
    return {
      bot,
      allowed: best.allow,
      matchedRule: `${best.allow ? 'Allow' : 'Disallow'}: ${best.pattern}`.slice(0, 500),
    };
  });
}

const BRAVE_EXCLUDED_PATH_RE = /\/(?:login|auth|admin|api)(?:\/|$)/i;
const BRAVE_MAX_SAMPLE_URLS = 20;
const BRAVE_MAX_SUBMIT_CANDIDATES = 10;

function normalizeCompareHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
}

function normalizeUrlForComparison(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = normalizeCompareHost(parsed.hostname);
    let pathname = parsed.pathname || '/';
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }
    return `${host}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function extractBraveOrganicUrls(output: unknown, hostname: string): string[] {
  if (!output || typeof output !== 'object') return [];
  const record = output as Record<string, unknown>;
  const rawItems = Array.isArray(record.organic_results) ? record.organic_results : [];
  const targetHost = normalizeCompareHost(hostname);
  const seen = new Set<string>();
  const urls: string[] = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const link = (item as Record<string, unknown>).link;
    if (typeof link !== 'string') continue;
    const trimmed = link.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (normalizeCompareHost(parsed.hostname) !== targetHost) continue;
      const key = normalizeUrlForComparison(parsed.toString());
      if (!key || seen.has(key)) continue;
      seen.add(key);
      urls.push(parsed.toString().slice(0, 2048));
      if (urls.length >= BRAVE_MAX_SAMPLE_URLS) break;
    } catch {
      // Ignore malformed result URLs
    }
  }

  return urls;
}

function buildBraveSubmitCandidates(
  hostname: string,
  sitemapSampleUrls: string[],
  indexedSampleUrls: string[],
): SeoAuditBraveSubmitCandidate[] {
  const targetHost = normalizeCompareHost(hostname);
  const indexedSet = new Set<string>();
  for (const url of indexedSampleUrls) {
    const key = normalizeUrlForComparison(url);
    if (key) indexedSet.add(key);
  }

  const seen = new Set<string>();
  const candidates: SeoAuditBraveSubmitCandidate[] = [];
  for (const rawUrl of sitemapSampleUrls) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    if (normalizeCompareHost(parsed.hostname) !== targetHost) continue;
    if (parsed.search || parsed.hash) continue;
    if (BRAVE_EXCLUDED_PATH_RE.test(parsed.pathname)) continue;
    if (/\.xml$/i.test(parsed.pathname)) continue;
    const key = normalizeUrlForComparison(parsed.toString());
    if (!key || indexedSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    candidates.push({ url: parsed.toString().slice(0, 2048), reason: 'missing_from_brave' });
    if (candidates.length >= BRAVE_MAX_SUBMIT_CANDIDATES) break;
  }

  return candidates;
}

export async function probeBraveSearchCoverage(input: {
  hostname: string;
  sitemapSampleUrls: string[];
  monidApiKey: string | null;
  runMonidImpl?: typeof runMonidEndpoint;
  fetchImpl?: typeof fetch;
}): Promise<SeoAuditBraveSearch> {
  const checkedAt = new Date().toISOString();
  const apiKey = input.monidApiKey?.trim() || null;
  if (!apiKey) {
    return {
      checkedAt,
      status: 'unconfigured',
      indexedSampleCount: null,
      indexedSampleUrls: [],
      safeSearchFiltered: null,
      submitCandidates: [],
    };
  }

  const runMonid = input.runMonidImpl ?? runMonidEndpoint;
  try {
    const moderateRun = await runMonid({
      apiKey,
      provider: 'litescrape',
      endpoint: '/brave/search',
      input: {},
      query: { q: `site:${input.hostname}`, country: 'us', safesearch: 'moderate' },
      timeoutMs: 30_000,
      fetchImpl: input.fetchImpl,
    });
    const moderateUrls = extractBraveOrganicUrls(moderateRun.output, input.hostname);
    const moderateCount = moderateUrls.length;

    let offUrls: string[] = [];
    let offCount: number | null = null;
    if (moderateCount <= 2) {
      const offRun = await runMonid({
        apiKey,
        provider: 'litescrape',
        endpoint: '/brave/search',
        input: {},
        query: { q: `site:${input.hostname}`, country: 'us', safesearch: 'off' },
        timeoutMs: 30_000,
        fetchImpl: input.fetchImpl,
      });
      offUrls = extractBraveOrganicUrls(offRun.output, input.hostname);
      offCount = offUrls.length;
    }

    const safeSearchFiltered = offCount !== null ? moderateCount === 0 && offCount >= 1 : false;
    const knownIndexedUrls = offUrls.length > 0 ? [...moderateUrls, ...offUrls] : moderateUrls;

    return {
      checkedAt,
      status: 'ok',
      indexedSampleCount: moderateCount,
      indexedSampleUrls: moderateUrls,
      safeSearchFiltered,
      safeSearchModerateCount: moderateCount,
      ...(offCount !== null ? { safeSearchOffCount: offCount } : {}),
      submitCandidates: buildBraveSubmitCandidates(
        input.hostname,
        input.sitemapSampleUrls,
        knownIndexedUrls,
      ),
    };
  } catch {
    return {
      checkedAt,
      status: 'error',
      indexedSampleCount: null,
      indexedSampleUrls: [],
      safeSearchFiltered: null,
      submitCandidates: [],
    };
  }
}

function competitionLabel(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value >= 0.67) return 'HIGH';
  if (value >= 0.34) return 'MEDIUM';
  return 'LOW';
}

function buildSeoAuditFindings(input: {
  technical: SeoAuditTechnical;
  ranked: SeoAuditRankedKeyword[];
  demandGaps: SeoAuditDemandGap[];
  brokenBacklinks: number;
  sitemapHygiene?: SitemapHygieneSummary;
}): SeoAuditFinding[] {
  const { technical, ranked, demandGaps, brokenBacklinks, sitemapHygiene } = input;
  const findings: SeoAuditFinding[] = [];

  if (technical.httpStatus === null || technical.httpStatus >= 400) {
    findings.push({
      id: 'homepage-http-error',
      severity: 'critical',
      title: 'Homepage is unreachable or returned an HTTP error',
      detail:
        technical.httpStatus === null
          ? `Could not fetch ${technical.url} over HTTPS/HTTP.`
          : `${technical.url} responded with HTTP ${technical.httpStatus}.`,
      metric: technical.httpStatus === null ? 'Unreachable' : `HTTP ${technical.httpStatus}`,
      recommendation:
        'Restore a 200 OK HTML response on the canonical homepage URL so search crawlers and visitors can load the site.',
      pageUrl: technical.url,
    });
  }

  if (!technical.title) {
    findings.push({
      id: 'missing-title',
      severity: 'critical',
      title: 'Missing homepage <title> tag',
      detail: 'No non-empty <title> element was detected in the homepage HTML.',
      metric: '0 chars',
      recommendation:
        'Add a unique, keyword-focused <title> tag between 45 and 60 characters describing the core value proposition.',
      pageUrl: technical.url,
    });
  } else if (technical.titleLength < 25 || technical.titleLength > 65) {
    findings.push({
      id: 'title-length',
      severity: 'warning',
      title: 'Homepage <title> length is outside the ideal SERP window',
      detail: `Current title is ${technical.titleLength} characters ("${technical.title.slice(0, 80)}").`,
      metric: `${technical.titleLength} chars`,
      recommendation:
        'Target 45-60 characters so search engines display the full headline without truncation or wasted keyword space.',
      pageUrl: technical.url,
    });
  }

  if (!technical.metaDescription) {
    findings.push({
      id: 'missing-meta-description',
      severity: 'warning',
      title: 'Missing meta description on homepage',
      detail: 'Search snippets will fall back to auto-extracted page text instead of curated copy.',
      metric: 'Missing',
      recommendation:
        'Add a compelling <meta name="description"> between 110 and 155 characters with primary intent keywords and a clear CTA.',
      pageUrl: technical.url,
    });
  } else if (technical.metaDescriptionLength < 70 || technical.metaDescriptionLength > 165) {
    findings.push({
      id: 'meta-description-length',
      severity: 'opportunity',
      title: 'Meta description length can be tightened for SERP CTR',
      detail: `Meta description is currently ${technical.metaDescriptionLength} characters.`,
      metric: `${technical.metaDescriptionLength} chars`,
      recommendation:
        'Keep the meta description within 110-155 characters so the primary hook and call-to-action render intact in search results.',
      pageUrl: technical.url,
    });
  }

  if (technical.h1s.length === 0) {
    findings.push({
      id: 'missing-h1',
      severity: 'critical',
      title: 'No <h1> heading found on homepage',
      detail: 'The homepage HTML contains zero visible <h1> headings.',
      metric: '0 H1s',
      recommendation:
        'Add one clear <h1> above the fold summarizing what the product does and matching target search intent.',
      pageUrl: technical.url,
    });
  } else if (technical.h1s.length > 1) {
    findings.push({
      id: 'multiple-h1',
      severity: 'warning',
      title: 'Multiple <h1> headings on homepage',
      detail: `Detected ${technical.h1s.length} <h1> headings (${technical.h1s.slice(0, 2).join(' | ')}).`,
      metric: `${technical.h1s.length} H1s`,
      recommendation:
        'Use a single primary <h1> for the main page topic and demote secondary section headings to <h2>.',
      pageUrl: technical.url,
    });
  }

  if (!technical.canonical) {
    findings.push({
      id: 'missing-canonical',
      severity: 'warning',
      title: 'Missing canonical link tag',
      detail: 'No <link rel="canonical"> tag was found on the homepage.',
      metric: 'Missing',
      recommendation:
        'Set an explicit self-referencing <link rel="canonical"> URL to consolidate www/non-www and query-parameter variants.',
      pageUrl: technical.url,
    });
  }

  if (technical.robotsMeta && /\bnoindex\b/i.test(technical.robotsMeta)) {
    findings.push({
      id: 'homepage-noindex',
      severity: 'critical',
      title: 'Homepage carries a noindex directive',
      detail: `Found <meta name="robots" content="${technical.robotsMeta}"> blocking search indexing.`,
      metric: 'noindex',
      recommendation:
        'Remove noindex from production HTML immediately unless this site is intentionally hidden from search.',
      pageUrl: technical.url,
    });
  }

  if (technical.robotsTxtStatus === null || technical.robotsTxtStatus >= 400) {
    findings.push({
      id: 'robots-txt-missing',
      severity: 'warning',
      title: 'robots.txt is missing or inaccessible',
      detail:
        technical.robotsTxtStatus === null
          ? 'Could not retrieve /robots.txt.'
          : `/robots.txt returned HTTP ${technical.robotsTxtStatus}.`,
      metric: technical.robotsTxtStatus ? `HTTP ${technical.robotsTxtStatus}` : 'Unreachable',
      recommendation:
        'Serve a valid /robots.txt returning HTTP 200 with a Sitemap directive pointing to your XML sitemap.',
      pageUrl: `${new URL(technical.url).origin}/robots.txt`,
    });
  }

  if (technical.sitemapStatus === null || technical.sitemapStatus >= 400) {
    findings.push({
      id: 'sitemap-missing',
      severity: 'warning',
      title: 'XML sitemap is missing or returning an error',
      detail:
        technical.sitemapStatus === null
          ? 'No reachable XML sitemap was detected via robots.txt or /sitemap.xml.'
          : `Sitemap probe returned HTTP ${technical.sitemapStatus}.`,
      metric: technical.sitemapStatus ? `HTTP ${technical.sitemapStatus}` : 'Missing',
      recommendation:
        'Publish an up-to-date XML sitemap at /sitemap.xml and declare its URL inside /robots.txt.',
      pageUrl: `${new URL(technical.url).origin}/sitemap.xml`,
    });
  } else if (technical.sitemapUrlCount === 0) {
    findings.push({
      id: 'sitemap-empty',
      severity: 'warning',
      title: 'XML sitemap lists zero indexable URLs',
      detail: 'The XML sitemap responded 200 OK but contained no <loc> URLs.',
      metric: '0 URLs',
      recommendation:
        'Include canonical product, landing, and programmatic SEO pages in your XML sitemap.',
      pageUrl: `${new URL(technical.url).origin}/sitemap.xml`,
    });
  }

  if (sitemapHygiene) {
    findings.push(...buildSitemapHygieneFindings(sitemapHygiene));
  }

  if (technical.brokenLinks.length > 0) {
    findings.push({
      id: 'broken-internal-links',
      severity: 'critical',
      title: 'Broken internal links detected from homepage',
      detail: `${technical.brokenLinks.length} sampled internal link(s) failed (${technical.brokenLinks
        .slice(0, 3)
        .map((b) => `${b.url} (${b.status})`)
        .join(', ')}).`,
      metric: `${technical.brokenLinks.length} broken`,
      recommendation:
        'Fix or redirect broken internal navigation links so link equity and user sessions do not terminate in 404 errors.',
      pageUrl: technical.brokenLinks[0]?.url ?? technical.url,
    });
  }

  if (technical.rootRedirectStatus === 302 || technical.rootRedirectStatus === 307) {
    const targetSuffix = technical.rootRedirectTarget ? ` to ${technical.rootRedirectTarget}` : '';
    findings.push({
      id: 'homepage-temp-redirect',
      severity: 'warning',
      title: 'Homepage uses a temporary redirect',
      detail: `Root URL responded with HTTP ${technical.rootRedirectStatus}${targetSuffix}. Temporary redirects can split ranking signals and slow canonical indexing.`,
      metric: `HTTP ${technical.rootRedirectStatus}`,
      recommendation:
        'Use a permanent HTTP 301/308 redirect for unconditional canonical moves, or keep 302/307 only for dynamic locale negotiation with Vary: Accept-Language.',
      pageUrl: technical.url,
    });
  }

  if (technical.aiCrawlers && technical.aiCrawlers.length > 0) {
    const googlebot = technical.aiCrawlers.find((entry) => entry.bot === 'Googlebot');
    if (googlebot && !googlebot.allowed) {
      findings.push({
        id: 'ai-crawler-googlebot-blocked',
        severity: 'critical',
        title: 'Googlebot is blocked in robots.txt',
        detail: `Googlebot is disallowed on "/" (${googlebot.matchedRule ?? 'Disallow'}). Blocking Googlebot prevents indexing across Google Search, Brave fallback signals, and Claude search coverage.`,
        metric: 'Googlebot blocked',
        recommendation:
          'Allow Googlebot on public canonical routes in /robots.txt while keeping private or auth-only paths disallowed.',
        pageUrl: `${new URL(technical.url).origin}/robots.txt`,
      });
    }

    const blockedAiBots = technical.aiCrawlers.filter(
      (entry) => entry.bot !== 'Googlebot' && !entry.allowed,
    );
    if (blockedAiBots.length > 0) {
      const names = blockedAiBots.map((entry) => entry.bot).join(', ');
      findings.push({
        id: 'ai-crawler-search-blocked',
        severity: 'warning',
        title: 'AI search crawler(s) blocked in robots.txt',
        detail: `The following search/retrieval bots are disallowed on "/": ${names}.`,
        metric: `${blockedAiBots.length} blocked`,
        recommendation:
          'Allow search-retrieval bots (OAI-SearchBot, Claude-SearchBot, Claude-User, ShapBot) if you want citations in AI answers; training crawlers can remain blocked separately.',
        pageUrl: `${new URL(technical.url).origin}/robots.txt`,
      });
    }
  }

  if (technical.braveSearch?.safeSearchFiltered === true) {
    const offCount = technical.braveSearch.safeSearchOffCount ?? 0;
    findings.push({
      id: 'brave-safesearch-filtered',
      severity: 'critical',
      title: 'Domain is filtered by Brave SafeSearch',
      detail: `Brave Search returned 0 results for site: with safesearch=moderate, versus ${offCount} result(s) with safesearch=off.`,
      metric: `0 mod / ${offCount} off`,
      recommendation:
        'Audit cached Brave titles/meta tags and live HTML for unintended adult terms, ensure clean canonicals, and request re-crawling via Brave submit-url.',
      pageUrl: technical.url,
    });
  } else if (
    technical.braveSearch?.status === 'ok' &&
    (technical.sitemapUrlCount ?? 0) >= 5 &&
    (technical.braveSearch.indexedSampleCount ?? 0) <= 2 &&
    !technical.braveSearch.safeSearchFiltered
  ) {
    const sitemapCount = technical.sitemapUrlCount ?? 0;
    const braveCount = technical.braveSearch.indexedSampleCount ?? 0;
    findings.push({
      id: 'brave-low-coverage',
      severity: sitemapCount >= 10 ? 'warning' : 'opportunity',
      title: 'Low page coverage in Brave Search index',
      detail: `Brave Search returned ${braveCount} sampled URL(s) while sitemap.xml lists ${sitemapCount} URL(s).`,
      metric: `${braveCount} / ${sitemapCount} URLs`,
      recommendation:
        'Submit missing canonical money pages manually at https://search.brave.com/submit-url and verify clean HTTP 200 canonical responses.',
      pageUrl: technical.url,
    });
  }

  if (brokenBacklinks > 0) {
    findings.push({
      id: 'broken-backlinks',
      severity: 'warning',
      title: 'Broken inbound backlinks need 301 redirects',
      detail: `${brokenBacklinks} external backlinks point to broken or missing destination URLs.`,
      metric: `${brokenBacklinks} backlinks`,
      recommendation:
        'Map legacy or mistyped backlink target paths to their active canonical equivalents using 301 redirects.',
      pageUrl: technical.url,
    });
  }

  if (demandGaps.length > 0) {
    const topGap = demandGaps[0]!;
    findings.push({
      id: 'keyword-demand-gaps',
      severity: 'opportunity',
      title: 'High-intent keyword demand gaps available to capture',
      detail: `${demandGaps.length} researched keyword opportunities led by "${topGap.keyword}" (${topGap.volume.toLocaleString()}/mo).`,
      metric: `${demandGaps.length} gaps`,
      recommendation:
        'Build dedicated landing or comparison pages targeting top unranked commercial keywords with clear product proof.',
      pageUrl: technical.url,
    });
  } else if (ranked.length === 0) {
    findings.push({
      id: 'organic-footprint-expansion',
      severity: 'opportunity',
      title: 'Expand indexable landing pages for non-brand search demand',
      detail: 'No US ranked keyword sample is currently captured for this domain.',
      ...(technical.sitemapUrlCount !== null
        ? { metric: `${technical.sitemapUrlCount} sitemap URLs` }
        : {}),
      recommendation:
        'Publish use-case, comparison, and template pages aligned with high-intent customer search queries.',
      pageUrl: technical.url,
    });
  }

  return findings;
}

function parseRankedKeywordsResult(result: Record<string, unknown>): {
  total: number;
  ranked: SeoAuditRankedKeyword[];
} {
  const items = Array.isArray(result.items) ? result.items : [];
  const ranked: SeoAuditRankedKeyword[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemRecord = item as Record<string, unknown>;
    const kwData =
      itemRecord.keyword_data && typeof itemRecord.keyword_data === 'object'
        ? (itemRecord.keyword_data as Record<string, unknown>)
        : {};
    const kwInfo =
      kwData.keyword_info && typeof kwData.keyword_info === 'object'
        ? (kwData.keyword_info as Record<string, unknown>)
        : {};
    const rankedElem =
      itemRecord.ranked_serp_element && typeof itemRecord.ranked_serp_element === 'object'
        ? (itemRecord.ranked_serp_element as Record<string, unknown>)
        : {};
    const serpItem =
      rankedElem.serp_item && typeof rankedElem.serp_item === 'object'
        ? (rankedElem.serp_item as Record<string, unknown>)
        : {};

    const keyword = typeof kwData.keyword === 'string' ? kwData.keyword.trim() : '';
    const position = Number(serpItem.rank_absolute ?? serpItem.rank_group ?? 0);
    const url = typeof serpItem.url === 'string' ? serpItem.url.trim() : '';
    if (!keyword || !url || !Number.isFinite(position) || position <= 0) continue;

    const rawVolume = Number(kwInfo.search_volume ?? 0);
    const rawCpc = kwInfo.cpc;
    ranked.push({
      keyword: keyword.slice(0, 500),
      position: Math.round(position),
      volume: Number.isFinite(rawVolume) && rawVolume >= 0 ? Math.round(rawVolume) : 0,
      cpc:
        typeof rawCpc === 'number' && Number.isFinite(rawCpc) && rawCpc >= 0
          ? Math.round(rawCpc * 100) / 100
          : null,
      url: url.slice(0, 2048),
      title:
        typeof serpItem.title === 'string' && serpItem.title.trim()
          ? serpItem.title.trim().slice(0, 500)
          : null,
    });
  }

  const rawTotal = Number(result.total_count ?? ranked.length);
  return {
    total: Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.round(rawTotal) : ranked.length,
    ranked: ranked.slice(0, 25),
  };
}

function extractMonidRankedKeywordsResult(output: unknown): Record<string, unknown> | null {
  if (!output) return null;
  if (Array.isArray(output)) {
    const first = output[0];
    if (!first || typeof first !== 'object' || Array.isArray(first)) return null;
    const record = first as Record<string, unknown>;
    if (record.status_code != null && Number(record.status_code) !== 20_000) return null;
    if (record.error != null) return null;
    if (!('total_count' in record) && !('items' in record)) return null;
    return record;
  }
  if (typeof output === 'object') {
    const envelope = output as {
      status_code?: number;
      error?: unknown;
      tasks?: Array<{
        status_code?: number;
        result?: Array<Record<string, unknown>>;
      }>;
      total_count?: unknown;
      items?: unknown;
    };
    if (envelope.error != null) return null;
    if (envelope.status_code != null && Number(envelope.status_code) !== 20_000) return null;
    if (Array.isArray(envelope.tasks)) {
      const task = envelope.tasks[0];
      if (!task || Number(task.status_code) !== 20_000) return null;
      const result = task.result?.[0];
      if (!result || typeof result !== 'object') return null;
      if (result.status_code != null && Number(result.status_code) !== 20_000) return null;
      return result;
    }
    if ('total_count' in envelope || 'items' in envelope) {
      return envelope as Record<string, unknown>;
    }
  }
  return null;
}

async function fetchDirectRankedKeywords(input: {
  hostname: string;
  config: DataForSeoConfig;
  fetchImpl: typeof fetch;
}): Promise<{ total: number; ranked: SeoAuditRankedKeyword[] } | null> {
  if (!input.config.enabled) return null;

  if (input.config.gateway === 'monid') {
    if (!input.config.monidApiKey) return null;
    try {
      const run = await runMonidEndpoint({
        apiKey: input.config.monidApiKey,
        provider: 'dataforseo',
        endpoint: '/labs/ranked-keywords',
        input: {
          target: input.hostname,
          location_name: 'United States',
          language_name: 'English',
          limit: 25,
        },
        timeoutMs: 25_000,
        fetchImpl: input.fetchImpl,
      });
      const result = extractMonidRankedKeywordsResult(run.output);
      return result ? parseRankedKeywordsResult(result) : null;
    } catch {
      return null;
    }
  }

  if (!input.config.login || !input.config.password) return null;

  try {
    const res = await input.fetchImpl(
      'https://api.dataforseo.com/v3/dataforseo_labs/google/ranked_keywords/live',
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${input.config.login}:${input.config.password}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify([
          {
            target: input.hostname,
            location_name: 'United States',
            language_name: 'English',
            limit: 25,
          },
        ]),
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      status_code?: number;
      tasks?: Array<{
        status_code?: number;
        result?: Array<{
          total_count?: number;
          items?: Array<Record<string, unknown>>;
        }>;
      }>;
    };
    if (Number(json?.status_code) !== 20_000) return null;
    const task = json.tasks?.[0];
    if (!task || Number(task.status_code) !== 20_000) return null;
    const result = task.result?.[0];
    if (!result) return null;

    return parseRankedKeywordsResult(result as Record<string, unknown>);
  } catch {
    return null;
  }
}

export type RunLiveSeoAuditInput = {
  domain: string;
  demandKeywords?: string[];
  fetchImpl?: typeof fetch;
  requestImpl?: PinnedRequestFn;
  lookup?: LookupFn;
  dataForSeoConfig?: DataForSeoConfig;
  monidApiKey?: string | null;
  runMonidImpl?: typeof runMonidEndpoint;
};

export async function runLiveSiteSeoAudit(
  input: RunLiveSeoAuditInput,
): Promise<SiteSeoAuditSnapshot> {
  const rawDomain = input.domain.trim();
  if (!rawDomain) {
    throw new TenantError(422, 'seo_audit_domain_invalid', 'Site domain is required.');
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(/^https?:\/\//i.test(rawDomain) ? rawDomain : `https://${rawDomain}`);
  } catch {
    throw new TenantError(422, 'seo_audit_domain_invalid', 'Invalid site domain for SEO audit.');
  }

  const baseOrigin = targetUrl.origin;
  const hostname = targetUrl.hostname.toLowerCase();
  const homepageUrl = targetUrl.pathname === '/' ? `${baseOrigin}/` : targetUrl.toString();
  const dfsFetchImpl = input.fetchImpl ?? globalThis.fetch;

  const homepage = await fetchWithUrlGuard({
    url: homepageUrl,
    method: 'GET',
    timeoutMs: 8_000,
    maxBodyChars: MAX_HTML_CHARS,
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    fetchImpl: input.fetchImpl,
    requestImpl: input.requestImpl,
    lookup: input.lookup,
  });

  if (homepage.blockedReason) {
    throw new TenantError(
      422,
      'seo_audit_url_blocked',
      `Live SEO audit blocked for domain (${homepage.blockedReason}).`,
    );
  }

  const html = homepage.body;
  const title = html ? extractTitleTag(html) : null;
  const metaDescription = html ? extractMetaTag(html, 'description') : null;
  const h1s = html ? extractH1Tags(html) : [];
  const canonical = html ? extractCanonicalHref(html, homepage.finalUrl) : null;
  const robotsMeta = html ? extractMetaTag(html, 'robots') : null;
  const internalLinks = html ? extractInternalLinks(html, homepage.finalUrl) : [];

  const [robotsRes, brokenLinks] = await Promise.all([
    fetchWithUrlGuard({
      url: `${baseOrigin}/robots.txt`,
      method: 'GET',
      timeoutMs: 5_000,
      maxBodyChars: 128_000,
      accept: 'text/plain,*/*;q=0.8',
      fetchImpl: input.fetchImpl,
      requestImpl: input.requestImpl,
      lookup: input.lookup,
    }),
    (async (): Promise<Array<{ url: string; status: number | string }>> => {
      if (internalLinks.length === 0) return [];
      const broken: Array<{ url: string; status: number | string }> = [];
      let cursor = 0;
      const workers = Math.min(LINK_PROBE_CONCURRENCY, internalLinks.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (cursor < internalLinks.length) {
            const idx = cursor;
            cursor += 1;
            const linkUrl = internalLinks[idx];
            if (!linkUrl) continue;

            let probe = await fetchWithUrlGuard({
              url: linkUrl,
              method: 'HEAD',
              timeoutMs: 4_000,
              maxBodyChars: 0,
              accept: 'text/html,*/*;q=0.8',
              fetchImpl: input.fetchImpl,
              requestImpl: input.requestImpl,
              lookup: input.lookup,
            });
            if (probe.status === 405 || probe.status === 403 || probe.status === 501) {
              probe = await fetchWithUrlGuard({
                url: linkUrl,
                method: 'GET',
                timeoutMs: 4_000,
                maxBodyChars: 1_024,
                accept: 'text/html,*/*;q=0.8',
                fetchImpl: input.fetchImpl,
                requestImpl: input.requestImpl,
                lookup: input.lookup,
              });
            }
            if (probe.blockedReason) continue;
            if (probe.status === null) {
              broken.push({ url: linkUrl, status: probe.errorReason ?? 'unreachable' });
            } else if (probe.status >= 400) {
              broken.push({ url: linkUrl, status: probe.status });
            }
          }
        }),
      );
      return broken;
    })(),
  ]);

  const declaredSitemaps = robotsRes.ok ? extractRobotsSitemaps(robotsRes.body, baseOrigin) : [];
  const primarySitemapUrl = declaredSitemaps[0] ?? `${baseOrigin}/sitemap.xml`;

  const sitemapRes = await fetchWithUrlGuard({
    url: primarySitemapUrl,
    method: 'GET',
    timeoutMs: 5_000,
    maxBodyChars: MAX_XML_CHARS,
    accept: 'application/xml,text/xml,*/*;q=0.8',
    fetchImpl: input.fetchImpl,
    requestImpl: input.requestImpl,
    lookup: input.lookup,
  });

  let sitemapUrlCount: number | null = null;
  let sitemapSampleUrls: string[] = [];
  const sitemapXmlReports: SitemapXmlHygieneReport[] = [];
  let sitemapAllLocsForHygiene: string[] = [];
  const auditStartedAt = new Date();
  if (sitemapRes.ok && sitemapRes.body) {
    const locs = extractXmlLocUrls(sitemapRes.body);
    if (/<sitemapindex\b/i.test(sitemapRes.body)) {
      if (locs.length === 0) {
        sitemapUrlCount = 0;
      } else {
        const withinBound = locs.length <= MAX_CHILD_SITEMAPS;
        const targets = locs.slice(0, MAX_CHILD_SITEMAPS);
        const childResults: Array<{
          ok: boolean;
          locs: string[];
          body: string;
          truncated: boolean;
          contentLength: number | null;
        }> = new Array(targets.length);
        let cursor = 0;
        const workers = Math.min(SITEMAP_FETCH_CONCURRENCY, targets.length);
        await Promise.all(
          Array.from({ length: workers }, async () => {
            while (cursor < targets.length) {
              const idx = cursor;
              cursor += 1;
              const childUrl = targets[idx];
              if (!childUrl) continue;
              const childRes = await fetchWithUrlGuard({
                url: childUrl,
                method: 'GET',
                timeoutMs: 4_000,
                maxBodyChars: MAX_XML_CHARS,
                accept: 'application/xml,text/xml,*/*;q=0.8',
                fetchImpl: input.fetchImpl,
                requestImpl: input.requestImpl,
                lookup: input.lookup,
              });
              childResults[idx] = {
                ok: childRes.ok,
                locs: childRes.ok && childRes.body ? extractXmlLocUrls(childRes.body) : [],
                body: childRes.ok && childRes.body ? childRes.body : '',
                truncated: Boolean(childRes.truncated),
                contentLength: childRes.contentLength ?? null,
              };
            }
          }),
        );

        let childTotal = 0;
        let allChildrenOk = withinBound;
        const childSamples: string[] = [];
        for (const child of childResults) {
          if (!child || !child.ok) {
            allChildrenOk = false;
            continue;
          }
          if (child.truncated) {
            allChildrenOk = false;
          }
          childTotal += child.locs.length;
          if (child.body) {
            sitemapXmlReports.push(
              analyzeSitemapXmlHygiene(child.body, auditStartedAt, {
                truncated: child.truncated,
                contentLength: child.contentLength,
              }),
            );
          }
          for (const sample of child.locs) {
            if (childSamples.length < 10 && !childSamples.includes(sample)) {
              childSamples.push(sample);
            }
            if (sitemapAllLocsForHygiene.length < 200) {
              sitemapAllLocsForHygiene.push(sample);
            }
          }
        }
        // Only report an exact total when every child sitemap was fetched within the bound.
        sitemapUrlCount = allChildrenOk ? childTotal : null;
        sitemapSampleUrls = childSamples.length > 0 ? childSamples : locs.slice(0, 10);
      }
    } else if (locs.length > 0 || /<urlset\b/i.test(sitemapRes.body)) {
      sitemapUrlCount = sitemapRes.truncated ? null : locs.length;
      sitemapSampleUrls = locs.slice(0, 10);
      sitemapAllLocsForHygiene = locs.slice(0, 200);
      sitemapXmlReports.push(
        analyzeSitemapXmlHygiene(sitemapRes.body, auditStartedAt, {
          truncated: Boolean(sitemapRes.truncated),
          contentLength: sitemapRes.contentLength ?? null,
        }),
      );
    }
  }

  const robotsBlockedUrls =
    robotsRes.ok && robotsRes.body && sitemapAllLocsForHygiene.length > 0
      ? findRobotsBlockedSitemapUrls(
          sitemapAllLocsForHygiene,
          robotsRes.body,
          isPathAllowedByRobotsTxt,
        )
      : [];

  const sitemapInspectionPromise =
    sitemapAllLocsForHygiene.length > 0
      ? inspectSampledSitemapUrls(sitemapAllLocsForHygiene, (url) =>
          fetchWithUrlGuard({
            url,
            method: 'GET',
            timeoutMs: 4_000,
            maxBodyChars: 64_000,
            accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            fetchImpl: input.fetchImpl,
            requestImpl: input.requestImpl,
            lookup: input.lookup,
          }),
        )
      : Promise.resolve({ noindexUrls: [], non200Urls: [], canonicalMismatchUrls: [] });

  const aiCrawlers =
    robotsRes.status !== null && robotsRes.status < 500
      ? evaluateAiCrawlersFromRobotsTxt(robotsRes.ok ? robotsRes.body : '', '/')
      : undefined;

  const technical: SeoAuditTechnical = {
    url: homepage.finalUrl,
    httpStatus: homepage.status,
    rootRedirectStatus: homepage.firstHopStatus ?? homepage.status,
    rootRedirectTarget: homepage.firstHopLocation ?? null,
    title,
    titleLength: title ? title.length : 0,
    metaDescription,
    metaDescriptionLength: metaDescription ? metaDescription.length : 0,
    h1s,
    canonical,
    robotsMeta,
    robotsTxtStatus: robotsRes.status,
    sitemapStatus: sitemapRes.status,
    sitemapUrlCount,
    sitemapSampleUrls,
    brokenLinks,
    ...(aiCrawlers ? { aiCrawlers } : {}),
  };

  let referringDomains = 0;
  let backlinks = 0;
  let brokenBacklinks = 0;
  let domainRank: number | null = null;
  let rankedKeywordsTotal = 0;
  let ranked: SeoAuditRankedKeyword[] = [];
  let demandGaps: SeoAuditDemandGap[] = [];

  const monidApiKey = input.monidApiKey !== undefined ? input.monidApiKey : readMonidApiKey();
  const bravePromise = probeBraveSearchCoverage({
    hostname,
    sitemapSampleUrls,
    monidApiKey,
    runMonidImpl: input.runMonidImpl,
    fetchImpl: input.fetchImpl,
  });

  const dfsConfig = input.dataForSeoConfig ?? readDataForSeoConfig();
  if (dataForSeoConfigured(dfsConfig)) {
    const [authoritySummary, domainRating, rankedResult, demandResult] = await Promise.all([
      inspectAuthoritySummary({
        domain: hostname,
        config: dfsConfig,
        fetchImpl: dfsFetchImpl,
      }).catch(() => null),
      dfsConfig.gateway === 'monid'
        ? inspectAuthorityDomainRating({
            domain: hostname,
            config: dfsConfig,
            fetchImpl: dfsFetchImpl,
          }).catch(() => null)
        : Promise.resolve(null),
      fetchDirectRankedKeywords({
        hostname,
        config: dfsConfig,
        fetchImpl: dfsFetchImpl,
      }),
      input.demandKeywords && input.demandKeywords.length > 0
        ? researchKeywordDemand({
            seeds: input.demandKeywords.slice(0, 10),
            locationName: 'United States',
            languageName: 'English',
            limit: 20,
            config: dfsConfig,
            fetchImpl: dfsFetchImpl,
          }).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (authoritySummary) {
      referringDomains = Math.max(0, Math.round(authoritySummary.referringDomains ?? 0));
      backlinks = Math.max(0, Math.round(authoritySummary.backlinks ?? 0));
      brokenBacklinks = Math.max(0, Math.round(authoritySummary.brokenBacklinks ?? 0));
      domainRank = authoritySummary.rank ?? null;
    }
    if (domainRating?.domainRating != null) {
      domainRank = domainRating.domainRating;
    }
    if (rankedResult) {
      rankedKeywordsTotal = rankedResult.total;
      ranked = rankedResult.ranked;
    }
    if (demandResult) {
      const rankedSet = new Set(ranked.map((r) => r.keyword.toLowerCase()));
      demandGaps = demandResult.rows
        .filter((row) => !rankedSet.has(row.keyword.toLowerCase()))
        .slice(0, 20)
        .map((row) => ({
          keyword: row.keyword,
          volume: Math.max(0, Math.round(row.searchVolume)),
          cpc: Number.isFinite(row.cpcUsd) ? Math.round(row.cpcUsd * 100) / 100 : null,
          competition: competitionLabel(row.competition),
          currentPage: null,
        }));
    }
  }

  technical.braveSearch = await bravePromise;
  const sitemapInspection = await sitemapInspectionPromise;

  const findings = buildSeoAuditFindings({
    technical,
    ranked,
    demandGaps,
    brokenBacklinks,
    sitemapHygiene:
      sitemapXmlReports.length > 0
        ? {
            sitemapUrl: primarySitemapUrl,
            xmlReports: sitemapXmlReports,
            robotsBlockedUrls,
            inspection: sitemapInspection,
          }
        : undefined,
  });

  const snapshot: SiteSeoAuditSnapshot = {
    fetchedAt: new Date().toISOString(),
    rankedKeywordsTotal,
    referringDomains,
    backlinks,
    brokenBacklinks,
    domainRank,
    findings,
    keywords: {
      ranked,
      demandGaps,
    },
    technical,
  };

  return siteSeoAuditSnapshotSchema.parse(snapshot) as SiteSeoAuditSnapshot;
}
