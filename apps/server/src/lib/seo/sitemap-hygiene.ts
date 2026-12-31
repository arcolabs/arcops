import type { SeoAuditFinding } from '@/lib/db/site-seo-audit';

export const SITEMAP_MAX_URLS = 50_000;
export const SITEMAP_MAX_BYTES = 50 * 1024 * 1024;
export const SITEMAP_LASTMOD_MIN_SAMPLE = 10;
export const SITEMAP_LASTMOD_TOLERANCE_MS = 24 * 60 * 60 * 1000;
export const SITEMAP_SAMPLE_PROBE_LIMIT = 8;
export const SITEMAP_SAMPLE_PROBE_CONCURRENCY = 4;

export type SitemapHreflangIssue = {
  loc: string;
  reason: 'missing_self' | 'non_absolute' | 'duplicate_hreflang';
  detail: string;
};

export type SitemapXmlHygieneReport = {
  urlCount: number;
  byteLength: number;
  truncated?: boolean;
  overLimit: boolean;
  overLimitReason: 'url_count' | 'byte_size' | 'both' | null;
  suspiciousLastmod: {
    kind: 'all_same_as_fetch' | 'future_date';
    count: number;
    sample: string;
  } | null;
  hreflangIssues: SitemapHreflangIssue[];
};

export type SitemapSampledProbeResult = {
  finalUrl: string;
  status: number | null;
  firstHopStatus?: number | null;
  ok: boolean;
  body: string;
  xRobotsTag?: string | null;
  blockedReason?: string;
};

export type SitemapUrlInspectionReport = {
  noindexUrls: Array<{ url: string; source: 'meta' | 'x-robots-tag'; directive: string }>;
  non200Urls: Array<{ url: string; status: number | string; redirectedTo?: string }>;
  canonicalMismatchUrls: Array<{ url: string; canonical: string }>;
};

export type SitemapHygieneSummary = {
  sitemapUrl: string;
  xmlReports: SitemapXmlHygieneReport[];
  robotsBlockedUrls: string[];
  inspection: SitemapUrlInspectionReport;
};

function decodeBasicXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .trim();
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const key = match[1]?.toLowerCase();
    if (!key) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeBasicXmlEntities(value);
  }
  return attrs;
}

export function normalizeSitemapCompareUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    const hostname = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname || '/';
    const port =
      (parsed.protocol === 'https:' && parsed.port === '443') ||
      (parsed.protocol === 'http:' && parsed.port === '80')
        ? ''
        : parsed.port;
    return `${parsed.protocol}//${hostname}${port ? `:${port}` : ''}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function analyzeSitemapXmlHygiene(
  xml: string,
  fetchedAt: Date | string = new Date(),
  options: { truncated?: boolean; contentLength?: number | null } = {},
): SitemapXmlHygieneReport {
  const fetchedMs = fetchedAt instanceof Date ? fetchedAt.getTime() : Date.parse(fetchedAt);
  const referenceMs = Number.isFinite(fetchedMs) ? fetchedMs : Date.now();
  const byteLength = Buffer.byteLength(xml, 'utf8');
  const declaredBytes =
    typeof options.contentLength === 'number' &&
    Number.isFinite(options.contentLength) &&
    options.contentLength > byteLength
      ? options.contentLength
      : byteLength;
  const truncated = options.truncated === true;

  const locMatches = [...xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)].map((m) =>
    decodeBasicXmlEntities(m[1] ?? ''),
  );
  const urlCount = locMatches.length;

  const overCount = urlCount > SITEMAP_MAX_URLS;
  const overBytes = declaredBytes > SITEMAP_MAX_BYTES;
  const overLimit = overCount || overBytes;
  const overLimitReason =
    overCount && overBytes ? 'both' : overCount ? 'url_count' : overBytes ? 'byte_size' : null;

  const lastmods = [...xml.matchAll(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/gi)]
    .map((m) => decodeBasicXmlEntities(m[1] ?? ''))
    .filter(Boolean);

  let suspiciousLastmod: SitemapXmlHygieneReport['suspiciousLastmod'] = null;
  if (lastmods.length > 0) {
    const futureEntry = lastmods.find((value) => {
      const ms = Date.parse(value);
      return Number.isFinite(ms) && ms - referenceMs > SITEMAP_LASTMOD_TOLERANCE_MS;
    });
    if (futureEntry) {
      suspiciousLastmod = {
        kind: 'future_date',
        count: lastmods.filter((value) => {
          const ms = Date.parse(value);
          return Number.isFinite(ms) && ms - referenceMs > SITEMAP_LASTMOD_TOLERANCE_MS;
        }).length,
        sample: futureEntry,
      };
    } else if (!truncated && lastmods.length >= SITEMAP_LASTMOD_MIN_SAMPLE) {
      const normalizedDates = new Set(lastmods.map((v) => v.slice(0, 10)));
      if (normalizedDates.size === 1) {
        const sample = lastmods[0]!;
        const sampleMs = Date.parse(sample);
        if (
          Number.isFinite(sampleMs) &&
          Math.abs(referenceMs - sampleMs) <= SITEMAP_LASTMOD_TOLERANCE_MS
        ) {
          suspiciousLastmod = {
            kind: 'all_same_as_fetch',
            count: lastmods.length,
            sample,
          };
        }
      }
    }
  }

  const hreflangIssues: SitemapHreflangIssue[] = [];
  for (const blockMatch of xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const block = blockMatch[1] ?? '';
    const locRaw = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i)?.[1];
    const loc = locRaw ? decodeBasicXmlEntities(locRaw) : '';
    const normalizedLoc = loc ? normalizeSitemapCompareUrl(loc) : null;

    const alternates: Array<{ hreflang: string; href: string }> = [];
    for (const linkMatch of block.matchAll(/<xhtml:link\b([^>]*)\/?\s*>/gi)) {
      const attrs = parseXmlAttributes(linkMatch[1] ?? '');
      const rel = (attrs.rel ?? '').toLowerCase();
      if (rel !== 'alternate' || !attrs.hreflang) continue;
      alternates.push({
        hreflang: attrs.hreflang.trim().toLowerCase(),
        href: (attrs.href ?? '').trim(),
      });
    }
    if (alternates.length === 0) continue;

    const seenCodes = new Set<string>();
    let hasSelf = false;
    for (const alt of alternates) {
      if (!/^https?:\/\//i.test(alt.href)) {
        hreflangIssues.push({
          loc,
          reason: 'non_absolute',
          detail: `${alt.hreflang} -> ${alt.href || '(empty)'}`,
        });
      }
      if (seenCodes.has(alt.hreflang)) {
        hreflangIssues.push({
          loc,
          reason: 'duplicate_hreflang',
          detail: alt.hreflang,
        });
      }
      seenCodes.add(alt.hreflang);
      const normalizedHref = normalizeSitemapCompareUrl(alt.href);
      if (normalizedLoc && normalizedHref && normalizedHref === normalizedLoc) {
        hasSelf = true;
      }
    }

    if (normalizedLoc && !hasSelf) {
      hreflangIssues.push({
        loc,
        reason: 'missing_self',
        detail: `No alternate matches ${loc}`,
      });
    }

    if (hreflangIssues.length >= 20) break;
  }

  return {
    urlCount,
    byteLength: declaredBytes,
    truncated,
    overLimit,
    overLimitReason,
    suspiciousLastmod,
    hreflangIssues,
  };
}

export function findRobotsBlockedSitemapUrls(
  urls: string[],
  robotsBody: string,
  isAllowed: (robotsTxt: string, path: string, botToken: string) => boolean,
): string[] {
  if (!robotsBody.trim() || urls.length === 0) return [];
  const blocked: string[] = [];
  for (const rawUrl of urls) {
    let path: string;
    try {
      const parsed = new URL(rawUrl);
      path = `${parsed.pathname}${parsed.search}`;
    } catch {
      continue;
    }
    if (!isAllowed(robotsBody, path, 'googlebot')) {
      blocked.push(rawUrl);
      if (blocked.length >= 20) break;
    }
  }
  return blocked;
}

export function selectStratifiedSitemapSample(
  urls: string[],
  limit = SITEMAP_SAMPLE_PROBE_LIMIT,
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const key = normalizeSitemapCompareUrl(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(raw);
  }
  if (unique.length <= limit) return unique;
  const picked: string[] = [];
  const step = (unique.length - 1) / (limit - 1);
  for (let i = 0; i < limit; i += 1) {
    const candidate = unique[Math.round(i * step)];
    if (candidate && !picked.includes(candidate)) picked.push(candidate);
  }
  return picked;
}

function extractApplicableXRobotsNoindex(headerValue: string): string | null {
  for (const part of headerValue.split(',')) {
    const segment = part.trim();
    if (!segment) continue;
    const colonIdx = segment.indexOf(':');
    if (colonIdx === -1) {
      if (/\bnoindex\b/i.test(segment)) return segment.slice(0, 120);
      continue;
    }
    const bot = segment.slice(0, colonIdx).trim().toLowerCase();
    const directive = segment.slice(colonIdx + 1).trim();
    if ((bot === 'googlebot' || bot === '*') && /\bnoindex\b/i.test(directive)) {
      return segment.slice(0, 120);
    }
  }
  return null;
}

function clampDetail(raw: string): string {
  return raw.length > 3900 ? `${raw.slice(0, 3897)}...` : raw;
}

function clampPageUrl(raw: string, fallback: string): string {
  const candidate = raw || fallback;
  return candidate.length > 2048 ? fallback.slice(0, 2048) : candidate;
}

function extractRobotsMetaContent(html: string): string | null {
  for (const match of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = parseXmlAttributes(match[1] ?? '');
    const name = (attrs.name ?? '').toLowerCase();
    if ((name === 'robots' || name === 'googlebot') && attrs.content) {
      if (/\bnoindex\b/i.test(attrs.content)) {
        return `${name}: ${attrs.content.slice(0, 120)}`;
      }
    }
  }
  return null;
}

function extractHtmlCanonical(html: string, baseUrl: string): string | null {
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseXmlAttributes(match[1] ?? '');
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

export async function inspectSampledSitemapUrls(
  urls: string[],
  fetchUrl: (url: string) => Promise<SitemapSampledProbeResult>,
  options: { limit?: number; concurrency?: number } = {},
): Promise<SitemapUrlInspectionReport> {
  const sample = selectStratifiedSitemapSample(urls, options.limit ?? SITEMAP_SAMPLE_PROBE_LIMIT);
  const report: SitemapUrlInspectionReport = {
    noindexUrls: [],
    non200Urls: [],
    canonicalMismatchUrls: [],
  };
  if (sample.length === 0) return report;

  const workers = Math.min(options.concurrency ?? SITEMAP_SAMPLE_PROBE_CONCURRENCY, sample.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < sample.length) {
        const idx = cursor;
        cursor += 1;
        const url = sample[idx];
        if (!url) continue;

        const res = await fetchUrl(url);
        if (res.blockedReason) continue;

        const requestedNorm = normalizeSitemapCompareUrl(url);
        const finalNorm = normalizeSitemapCompareUrl(res.finalUrl);
        const redirected =
          (res.firstHopStatus !== undefined &&
            res.firstHopStatus !== null &&
            res.firstHopStatus >= 300 &&
            res.firstHopStatus < 400) ||
          Boolean(requestedNorm && finalNorm && requestedNorm !== finalNorm);

        if (res.status === null) {
          report.non200Urls.push({ url, status: 'unreachable' });
          continue;
        }
        if (redirected) {
          report.non200Urls.push({
            url,
            status: res.firstHopStatus ?? res.status,
            redirectedTo: res.finalUrl,
          });
          continue;
        }
        if (res.status !== 200) {
          report.non200Urls.push({ url, status: res.status });
          continue;
        }

        if (res.xRobotsTag) {
          const headerNoindex = extractApplicableXRobotsNoindex(res.xRobotsTag);
          if (headerNoindex) {
            report.noindexUrls.push({
              url,
              source: 'x-robots-tag',
              directive: headerNoindex,
            });
            continue;
          }
        }

        if (res.body) {
          const metaNoindex = extractRobotsMetaContent(res.body);
          if (metaNoindex) {
            report.noindexUrls.push({ url, source: 'meta', directive: metaNoindex });
            continue;
          }

          const canonical = extractHtmlCanonical(res.body, res.finalUrl);
          const canonicalNorm = canonical ? normalizeSitemapCompareUrl(canonical) : null;
          if (canonical && requestedNorm && canonicalNorm && canonicalNorm !== requestedNorm) {
            report.canonicalMismatchUrls.push({ url, canonical });
          }
        }
      }
    }),
  );

  return report;
}

export function buildSitemapHygieneFindings(summary: SitemapHygieneSummary): SeoAuditFinding[] {
  const findings: SeoAuditFinding[] = [];
  const { sitemapUrl, xmlReports, robotsBlockedUrls, inspection } = summary;

  const overLimit = xmlReports.find((r) => r.overLimit);
  if (overLimit) {
    findings.push({
      id: 'sitemap-over-limit',
      severity: 'critical',
      title: 'XML sitemap exceeds Google protocol limits',
      detail: clampDetail(
        `Sitemap contains ${overLimit.urlCount.toLocaleString()} URLs (${Math.round(overLimit.byteLength / (1024 * 1024))} MB uncompressed). Limits are 50,000 URLs and 50 MB.`,
      ),
      metric:
        overLimit.overLimitReason === 'byte_size'
          ? `${Math.round(overLimit.byteLength / (1024 * 1024))} MB`
          : `${overLimit.urlCount.toLocaleString()} URLs`,
      recommendation:
        'Split large sitemaps into smaller child files referenced from a sitemap index.',
      pageUrl: clampPageUrl(sitemapUrl, sitemapUrl),
    });
  } else {
    const truncatedReport = xmlReports.find((r) => r.truncated);
    if (truncatedReport) {
      findings.push({
        id: 'sitemap-truncated',
        severity: 'warning',
        title: 'XML sitemap exceeded the live audit fetch window',
        detail: clampDetail(
          `Only the first ${Math.round(truncatedReport.byteLength / 1024)} KB of the sitemap was read (${truncatedReport.urlCount.toLocaleString()} URLs seen before truncation), so full protocol limits and lastmod consistency could not be verified.`,
        ),
        metric: `${truncatedReport.urlCount.toLocaleString()}+ URLs`,
        recommendation:
          'Shard large sitemaps into smaller child files inside a sitemap index so crawlers and audits can process each section completely.',
        pageUrl: clampPageUrl(sitemapUrl, sitemapUrl),
      });
    }
  }

  if (robotsBlockedUrls.length > 0) {
    findings.push({
      id: 'sitemap-robots-blocked',
      severity: 'critical',
      title: 'Sitemap lists URLs blocked by robots.txt',
      detail: clampDetail(
        `${robotsBlockedUrls.length} sampled URL(s) in the sitemap are disallowed for Googlebot (e.g., ${robotsBlockedUrls.slice(0, 3).join(', ')}).`,
      ),
      metric: `${robotsBlockedUrls.length} blocked`,
      recommendation:
        'Remove disallowed routes from the XML sitemap or update robots.txt if those pages should be indexed.',
      pageUrl: clampPageUrl(robotsBlockedUrls[0] ?? sitemapUrl, sitemapUrl),
    });
  }

  if (inspection.noindexUrls.length > 0) {
    findings.push({
      id: 'sitemap-url-noindex',
      severity: 'critical',
      title: 'Sitemap contains noindex URLs',
      detail: clampDetail(
        `${inspection.noindexUrls.length} sampled sitemap URL(s) emit a noindex directive (${inspection.noindexUrls
          .slice(0, 3)
          .map((u) => `${u.url} [${u.source}]`)
          .join(', ')}).`,
      ),
      metric: `${inspection.noindexUrls.length} noindex`,
      recommendation:
        'Remove all noindex URLs (and any hreflang links targeting them) from XML sitemaps and re-submit in Google Search Console.',
      pageUrl: clampPageUrl(inspection.noindexUrls[0]?.url ?? sitemapUrl, sitemapUrl),
    });
  }

  if (inspection.non200Urls.length > 0) {
    findings.push({
      id: 'sitemap-url-non-200',
      severity: 'warning',
      title: 'Sitemap contains redirecting or non-200 URLs',
      detail: clampDetail(
        `${inspection.non200Urls.length} sampled sitemap URL(s) did not return a direct 200 OK (${inspection.non200Urls
          .slice(0, 3)
          .map((u) => `${u.url} (${u.status}${u.redirectedTo ? ` -> ${u.redirectedTo}` : ''})`)
          .join(', ')}).`,
      ),
      metric: `${inspection.non200Urls.length} non-200`,
      recommendation:
        'List only final canonical URLs that return a direct HTTP 200 OK response without redirects or errors.',
      pageUrl: clampPageUrl(inspection.non200Urls[0]?.url ?? sitemapUrl, sitemapUrl),
    });
  }

  if (inspection.canonicalMismatchUrls.length > 0) {
    findings.push({
      id: 'sitemap-url-canonical-mismatch',
      severity: 'warning',
      title: 'Sitemap URLs point to a different canonical URL',
      detail: clampDetail(
        `${inspection.canonicalMismatchUrls.length} sampled sitemap URL(s) declare a non-self canonical (${inspection.canonicalMismatchUrls
          .slice(0, 3)
          .map((u) => `${u.url} -> ${u.canonical}`)
          .join(', ')}).`,
      ),
      metric: `${inspection.canonicalMismatchUrls.length} mismatch`,
      recommendation:
        'Ensure every sitemap <loc> matches the page self-referencing <link rel="canonical"> URL (protocol, host, and trailing slash).',
      pageUrl: clampPageUrl(inspection.canonicalMismatchUrls[0]?.url ?? sitemapUrl, sitemapUrl),
    });
  }

  const fakeLastmod = xmlReports.find((r) => r.suspiciousLastmod !== null)?.suspiciousLastmod;
  if (fakeLastmod) {
    findings.push({
      id: 'sitemap-fake-lastmod',
      severity: 'opportunity',
      title: 'Sitemap <lastmod> values look inaccurate or synthetic',
      detail: clampDetail(
        fakeLastmod.kind === 'future_date'
          ? `${fakeLastmod.count} <lastmod> entry(ies) are in the future (sample: ${fakeLastmod.sample}).`
          : `All ${fakeLastmod.count} <lastmod> entries share today's date (${fakeLastmod.sample}), which causes Google to ignore <lastmod>.`,
      ),
      metric: fakeLastmod.kind === 'future_date' ? 'Future date' : 'Identical today',
      recommendation:
        'Emit <lastmod> only from verifiable per-page content modification timestamps; omit it if unknown.',
      pageUrl: clampPageUrl(sitemapUrl, sitemapUrl),
    });
  }

  const hreflangIssues = xmlReports.flatMap((r) => r.hreflangIssues);
  if (hreflangIssues.length > 0) {
    findings.push({
      id: 'sitemap-hreflang-issues',
      severity: 'warning',
      title: 'Sitemap hreflang annotations have structural issues',
      detail: clampDetail(
        `${hreflangIssues.length} hreflang issue(s) found (${hreflangIssues
          .slice(0, 3)
          .map((i) => `${i.loc}: ${i.reason}`)
          .join(', ')}).`,
      ),
      metric: `${hreflangIssues.length} issue(s)`,
      recommendation:
        'Ensure each localized <url> lists absolute alternate URLs including a self-reference and unique hreflang codes.',
      pageUrl: clampPageUrl(hreflangIssues[0]?.loc || sitemapUrl, sitemapUrl),
    });
  }

  return findings;
}
