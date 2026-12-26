import { assertDeliveryUrlAllowed } from '@/lib/events/url-guard';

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
  const cleanDomain = rawDomain
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const primaryUrl = `https://${cleanDomain}`;
  const defaultBrand = preferredName?.trim() || fallbackBrandName(cleanDomain);
  const defaultLogo = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(cleanDomain)}&sz=128`;

  let html = '';
  try {
    let currentUrl = primaryUrl;
    for (let hop = 0; hop <= 3; hop += 1) {
      await assertDeliveryUrlAllowed(currentUrl, { allowOwnDomain: true });
      const res = await fetch(currentUrl, {
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; ArcopsMikaBot/1.0; +https://arcops.cc)',
          accept: 'text/html,application/xhtml+xml',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!location || hop === 3) break;
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      if (res.ok) {
        html = (await res.text()).slice(0, 120_000);
      }
      break;
    }
  } catch {
    // Unreachable, blocked by SSRF guard, or timed out; fall back to clean domain defaults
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
