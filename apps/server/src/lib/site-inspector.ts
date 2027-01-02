import https from 'node:https';
import net from 'node:net';
import { resolveValidatedDeliveryUrl } from '@/lib/events/url-guard';
import { createPinnedLookup } from '@/lib/indexnow';

const INSPECT_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const MAX_INSPECT_HTML_BYTES = 120_000;

export function normalizeInspectDomain(rawDomain: string): string | null {
  const trimmed = rawDomain
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 253) return null;
  if (/[/?#@:\s\\]/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (net.isIP(lower) || !INSPECT_HOSTNAME_RE.test(lower)) return null;
  return lower;
}

async function fetchPinnedHttpsHtml(
  url: URL,
  address: { address: string; family: number },
  timeoutMs = 4_000,
): Promise<{ status: number; location: string | null; html: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const clearDeadline = () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
    };
    const settleResolve = (value: { status: number; location: string | null; html: string }) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(value);
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(err);
    };

    const req = https.request(
      url,
      {
        method: 'GET',
        lookup: createPinnedLookup(address),
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; ArcopsMikaBot/1.0)',
          accept: 'text/html,application/xhtml+xml',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const locationHeader = res.headers.location;
        const location = Array.isArray(locationHeader)
          ? (locationHeader[0] ?? null)
          : (locationHeader ?? null);
        if (status >= 300 && status < 400) {
          res.destroy();
          settleResolve({ status, location, html: '' });
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          settleResolve({ status, location: null, html: '' });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const finish = () => {
          settleResolve({
            status,
            location: null,
            html: Buffer.concat(chunks).toString('utf8').slice(0, MAX_INSPECT_HTML_BYTES),
          });
        };
        res.on('data', (chunk: Buffer) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = MAX_INSPECT_HTML_BYTES - total;
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            total += Math.min(buf.length, remaining);
          }
          if (total >= MAX_INSPECT_HTML_BYTES) {
            res.destroy();
            finish();
          }
        });
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', settleReject);
      },
    );
    // Enforce an absolute wall-clock deadline covering connect + headers + body read.
    deadlineTimer = setTimeout(() => {
      req.destroy(new Error('inspect_timeout'));
    }, timeoutMs);
    req.on('timeout', () => {
      req.destroy(new Error('inspect_timeout'));
    });
    req.on('error', settleReject);
    req.end();
  });
}

export interface InspectedSiteProfile {
  domain: string;
  primary_url: string;
  detected_name: string;
  tagline: string | null;
  one_liner: string | null;
  description_short: string | null;
  logo_url: string;
  pricing_model: 'free' | 'freemium' | 'paid' | 'trial' | null;
  target_audience: string | null;
  key_features: string[];
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&mdash;|&#8212;/gi, ' - ')
    .replace(/&ndash;|&#8211;/gi, ' - ')
    .replace(/\u2014|\u2013/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
}

export function clampInspectedText(text: string | null | undefined, max: number): string | null {
  if (!text) return null;
  const cleaned = text
    .replace(/\u2014|\u2013/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string | null {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(
    `<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["']`,
    'i',
  );
  const raw = html.match(re1)?.[1] ?? html.match(re2)?.[1] ?? null;
  return raw ? decodeHtmlEntities(raw) : null;
}

function resolveIconUrl(html: string, baseUrl: string, cleanDomain: string): string {
  const fallback = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(cleanDomain)}&sz=128`;
  const iconMatches = [
    ...html.matchAll(/<link[^>]+rel=["'](?:apple-touch-icon|icon|shortcut icon)["'][^>]*>/gi),
  ].map((m) => m[0]);

  for (const tag of iconMatches) {
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1]?.trim();
    if (!href || href.startsWith('data:')) continue;
    try {
      const resolved = new URL(href, baseUrl).toString();
      if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
        return resolved;
      }
    } catch {
      // Ignore malformed icon href
    }
  }
  return fallback;
}

function fallbackBrandName(cleanDomain: string): string {
  const hostBase =
    cleanDomain
      .split('/')[0]
      ?.replace(/^www\./i, '')
      .split('.')[0] || cleanDomain;
  return hostBase.charAt(0).toUpperCase() + hostBase.slice(1);
}

/**
 * Performs a bounded 4s HTTP inspection of a product's landing page to extract
 * its brand name, logo, tagline, description, key features, and pricing model.
 * Never throws; returns deterministic fallback metadata if the origin is unreachable.
 */
export async function inspectProductWebsite(
  rawDomain: string,
  preferredName?: string,
): Promise<InspectedSiteProfile> {
  const validDomain = normalizeInspectDomain(rawDomain);
  const cleanDomain =
    validDomain ??
    rawDomain
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');
  const primaryUrl = `https://${cleanDomain}`;
  const defaultBrand = preferredName?.trim() || fallbackBrandName(cleanDomain);
  const defaultLogo = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(cleanDomain)}&sz=128`;

  let html = '';
  if (validDomain) {
    try {
      let currentUrl = `https://${validDomain}`;
      for (let hop = 0; hop <= 3; hop += 1) {
        // Resolve and pin the validated IP per hop (no own-domain bypass) to
        // prevent DNS-rebinding TOCTOU SSRF.
        const validated = await resolveValidatedDeliveryUrl(currentUrl);
        const pinnedAddress =
          validated.addresses.find((entry) => entry.family === 4) ?? validated.addresses[0];
        if (!pinnedAddress) break;
        const res = await fetchPinnedHttpsHtml(validated.url, pinnedAddress);
        if (res.status >= 300 && res.status < 400) {
          if (!res.location || hop === 3) break;
          currentUrl = new URL(res.location, currentUrl).toString();
          continue;
        }
        if (res.status >= 200 && res.status < 300) {
          html = res.html;
        }
        break;
      }
    } catch {
      // Unreachable, blocked by SSRF guard, or timed out; fall back to clean domain defaults
    }
  }

  if (!html) {
    return {
      domain: cleanDomain,
      primary_url: primaryUrl,
      detected_name: defaultBrand,
      tagline: null,
      one_liner: null,
      description_short: null,
      logo_url: defaultLogo,
      pricing_model: null,
      target_audience: null,
      key_features: [],
    };
  }

  const rawTitle = decodeHtmlEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const ogSiteName = extractMetaContent(html, 'property', 'og:site_name');
  const metaDesc =
    extractMetaContent(html, 'name', 'description') ??
    extractMetaContent(html, 'property', 'og:description');

  const titleParts = rawTitle
    .split(/\s+(?:-\s+|\|\s+|:\s+|·\s+)/)
    .map((p) => p.trim())
    .filter(Boolean);

  let detectedName = defaultBrand;
  if (ogSiteName && ogSiteName.length <= 40) {
    detectedName = ogSiteName;
  } else if (titleParts[0] && titleParts[0].length <= 32) {
    detectedName = titleParts[0];
  }

  const h1List = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)]
    .map((m) => stripTags(m[1]))
    .filter((t) => t.length >= 4 && t.length <= 140);
  const h2List = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)]
    .map((m) => stripTags(m[1]))
    .filter(
      (t) =>
        t.length >= 6 &&
        t.length <= 90 &&
        !/^(faq|frequently asked|pricing|contact|footer|resources|navigation|menu)$/i.test(t),
    );

  const rawTagline =
    h1List[0] ?? (titleParts.length > 1 ? titleParts.slice(1).join(' - ') : rawTitle);
  const tagline = clampInspectedText(rawTagline, 80);
  const oneLiner = clampInspectedText(
    titleParts.length > 1
      ? `${h1List[0] ? `${h1List[0]} (${titleParts.slice(1).join(' - ')})` : titleParts.slice(1).join(' - ')}`
      : h1List[0] || metaDesc,
    160,
  );
  const descriptionShort = clampInspectedText(metaDesc || h1List[0] || rawTitle, 300);

  const uniqueFeatures: string[] = [];
  for (const heading of h2List) {
    const normalized = clampInspectedText(heading, 120);
    if (
      normalized &&
      normalized.toLowerCase() !== (tagline ?? '').toLowerCase() &&
      !uniqueFeatures.some((f) => f.toLowerCase() === normalized.toLowerCase())
    ) {
      uniqueFeatures.push(normalized);
    }
    if (uniqueFeatures.length >= 4) break;
  }

  const lowerBody = stripTags(html).toLowerCase();
  let pricingModel: InspectedSiteProfile['pricing_model'] = null;
  if (/\b(free daily|free scans|free plan|free tier|freemium|start for free)\b/.test(lowerBody)) {
    pricingModel = 'freemium';
  } else if (/\b(free trial|14-day trial|7-day trial|try for free)\b/.test(lowerBody)) {
    pricingModel = 'trial';
  } else if (/\b(100% free|completely free|open source)\b/.test(lowerBody)) {
    pricingModel = 'free';
  } else if (/\$[0-9]+\s*\/\s*(mo|month|yr|year)|\bpricing\b/.test(lowerBody)) {
    pricingModel = 'paid';
  }

  const logoUrl = resolveIconUrl(html, primaryUrl, cleanDomain);

  return {
    domain: cleanDomain,
    primary_url: primaryUrl,
    detected_name: detectedName,
    tagline,
    one_liner: oneLiner,
    description_short: descriptionShort,
    logo_url: logoUrl,
    pricing_model: pricingModel,
    target_audience: null,
    key_features: uniqueFeatures,
  };
}
