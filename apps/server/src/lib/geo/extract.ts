import { createHash } from 'node:crypto';
import type { GeoCitedUrlItem, GeoUrlClass } from '@/db/schema';

const MAX_EXCERPT_BYTES = 4096;

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'ref',
  'mc_cid',
  'mc_eid',
]);

export function hashNormalizedPrompt(promptText: string): string {
  const norm = promptText.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

export function normalizeHostnameLoose(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  let value = raw.trim().toLowerCase();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  return value
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

export function normalizeCitedUrl(rawUrl: string): {
  url: string;
  normalizedUrl: string;
  domain: string;
} | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const domain = normalizeHostnameLoose(parsed.hostname);
  if (!domain || !domain.includes('.')) return null;

  const clean = new URL(parsed.toString());
  clean.hash = '';
  for (const key of [...clean.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) {
      clean.searchParams.delete(key);
    }
  }
  clean.searchParams.sort();
  clean.hostname = clean.hostname.toLowerCase().replace(/^www\./, '');
  let normalizedUrl = clean.toString();
  if (clean.pathname === '/' && !clean.search) {
    normalizedUrl = `${clean.protocol}//${clean.hostname}/`;
  } else if (normalizedUrl.endsWith('/') && clean.pathname !== '/') {
    normalizedUrl = normalizedUrl.slice(0, -1);
  }
  return {
    url: parsed.toString().slice(0, 1000),
    normalizedUrl: normalizedUrl.slice(0, 1000),
    domain,
  };
}

export function classifyUrlClass(
  domain: string,
  url: string,
): {
  urlClass: GeoUrlClass;
  actionHint: string;
} {
  const d = domain.toLowerCase();
  const u = url.toLowerCase();

  if (
    d === 'github.com' ||
    d === 'raw.githubusercontent.com' ||
    d === 'npmjs.com' ||
    d === 'pypi.org' ||
    d === 'pkg.go.dev' ||
    d === 'crates.io' ||
    d === 'huggingface.co' ||
    d === 'zenodo.org' ||
    d === 'smithery.ai' ||
    d === 'glama.ai' ||
    d === 'pulsemcp.com' ||
    d === 'protogrid.dev' ||
    d === 'registry.modelcontextprotocol.io' ||
    d === 'chromewebstore.google.com' ||
    d === 'apps.apple.com' ||
    d === 'n8n.io'
  ) {
    return { urlClass: 'developer_registry', actionHint: 'registry_publish_or_pr' };
  }

  if (d === 'youtube.com' || d === 'youtu.be' || d === 'vimeo.com' || d === 'tiktok.com') {
    return { urlClass: 'video', actionHint: 'creator_demo_video' };
  }

  if (
    d === 'reddit.com' ||
    d === 'old.reddit.com' ||
    d === 'news.ycombinator.com' ||
    d === 'stackoverflow.com' ||
    d === 'quora.com' ||
    d === 'discord.com' ||
    d === 'community.openai.com'
  ) {
    return { urlClass: 'community', actionHint: 'transparent_community_reply' };
  }

  if (
    d === 'g2.com' ||
    d === 'capterra.com' ||
    d === 'getapp.com' ||
    d === 'softwareadvice.com' ||
    d === 'trustpilot.com' ||
    d === 'alternativeto.net' ||
    d === 'saashub.com' ||
    d === 'producthunt.com' ||
    d === 'toolify.ai' ||
    d === 'theresanaiforthat.com' ||
    d === 'sourceforge.net' ||
    d === 'slashdot.org' ||
    d === 'peerlist.io' ||
    d === 'stackshare.io' ||
    d === 'crozdesk.com' ||
    d === 'goodfirms.co'
  ) {
    return { urlClass: 'directory', actionHint: 'directory_submit_or_reviews' };
  }

  if (
    /\/(best|top|alternatives?|vs|compare|comparison|review|benchmark)/.test(u) ||
    d === 'dev.to' ||
    d === 'hashnode.com' ||
    d === 'medium.com' ||
    d === 'substack.com'
  ) {
    return { urlClass: 'comparison_editorial', actionHint: 'editorial_outreach' };
  }

  return { urlClass: 'other', actionHint: 'editorial_outreach' };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesToken(text: string, token: string): boolean {
  const clean = token.trim();
  if (!clean) return false;
  const rx = new RegExp(`(^|[^a-z0-9])${escapeRegex(clean)}([^a-z0-9]|$)`, 'i');
  return rx.test(text);
}

/**
 * Finds the 1-indexed list/paragraph position where any brand alias first appears.
 */
function findFirstListPosition(text: string, tokens: readonly string[]): number | null {
  const lines = text.split(/\r?\n/);
  let listIdx = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const isList = /^(\d+[.)]|[-*•]|#{2,4}\s)/.test(trimmed);
    if (isList) {
      listIdx += 1;
      if (tokens.some((t) => matchesToken(trimmed, t))) {
        return listIdx;
      }
    }
  }
  return null;
}

export function truncateExcerpt(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const buf = Buffer.from(trimmed, 'utf8');
  if (buf.length <= MAX_EXCERPT_BYTES) return trimmed;
  return buf.subarray(0, MAX_EXCERPT_BYTES).toString('utf8');
}

export interface RawProviderObservation {
  responseText: string;
  citations: Array<{
    url: string;
    title?: string | null;
    position?: number | null;
    authority?: number | null;
    rerankScore?: number | null;
  }>;
  fanoutQueries?: string[];
  rawCostMicros?: number;
}

export interface ExtractedGeoRun {
  brandMentioned: boolean;
  brandPosition: number | null;
  ownDomainCited: boolean;
  competitorsMentioned: string[];
  citedUrls: GeoCitedUrlItem[];
  fanoutQueries: string[];
  responseExcerpt: string | null;
  rawCostMicros: number;
}

/**
 * 100% deterministic TypeScript extraction of brand mentions, list position,
 * domain citations, competitors, and normalized third-party URLs.
 * Preserves Arcops's no-in-process-llm boundary.
 */
export function extractGeoObservation(input: {
  siteDomain: string;
  siteName?: string | null;
  brandAliases?: readonly string[];
  competitorDomains?: readonly string[];
  observation: RawProviderObservation;
}): ExtractedGeoRun {
  const ownDomain = normalizeHostnameLoose(input.siteDomain);
  const brandStem = ownDomain ? (ownDomain.split('.')[0] ?? '') : '';
  const brandTokens = Array.from(
    new Set(
      [
        ownDomain,
        brandStem.length >= 3 ? brandStem : '',
        input.siteName ?? '',
        ...(input.brandAliases ?? []),
      ]
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    ),
  );

  const compDomains = Array.from(
    new Set((input.competitorDomains ?? []).map(normalizeHostnameLoose).filter(Boolean)),
  );

  const dedupedUrls = new Map<string, GeoCitedUrlItem>();
  let ownDomainCited = false;
  const competitorsSet = new Set<string>();

  for (const [idx, c] of input.observation.citations.entries()) {
    const norm = normalizeCitedUrl(c.url);
    if (!norm) continue;
    if (ownDomain && (norm.domain === ownDomain || norm.domain.endsWith(`.${ownDomain}`))) {
      ownDomainCited = true;
    }
    for (const comp of compDomains) {
      if (norm.domain === comp || norm.domain.endsWith(`.${comp}`)) {
        competitorsSet.add(comp);
      }
    }
    if (!dedupedUrls.has(norm.normalizedUrl)) {
      dedupedUrls.set(norm.normalizedUrl, {
        url: norm.url,
        normalizedUrl: norm.normalizedUrl,
        domain: norm.domain,
        title: c.title ? String(c.title).slice(0, 240) : null,
        position: c.position ?? idx + 1,
        authority:
          typeof c.authority === 'number' && Number.isFinite(c.authority)
            ? Math.round(c.authority)
            : null,
        rerankScore: typeof c.rerankScore === 'number' ? c.rerankScore : null,
      });
    }
  }

  const text = input.observation.responseText || '';
  const combinedSearchText = [
    text,
    ...[...dedupedUrls.values()].map((u) => `${u.title ?? ''} ${u.domain}`),
  ].join('\n');

  const brandMentioned =
    ownDomainCited || brandTokens.some((token) => matchesToken(combinedSearchText, token));

  let brandPosition = findFirstListPosition(text, brandTokens);
  if (brandPosition === null && ownDomainCited) {
    const match = [...dedupedUrls.values()].find(
      (u) => ownDomain && (u.domain === ownDomain || u.domain.endsWith(`.${ownDomain}`)),
    );
    brandPosition = match?.position ?? null;
  }

  for (const comp of compDomains) {
    const stem = comp.split('.')[0] ?? '';
    if (matchesToken(text, comp) || (stem.length >= 3 && matchesToken(text, stem))) {
      competitorsSet.add(comp);
    }
  }

  const fanoutQueries = Array.from(
    new Set(
      (input.observation.fanoutQueries ?? [])
        .map((q) => String(q).trim().slice(0, 200))
        .filter(Boolean),
    ),
  ).slice(0, 20);

  return {
    brandMentioned,
    brandPosition,
    ownDomainCited,
    competitorsMentioned: [...competitorsSet],
    citedUrls: [...dedupedUrls.values()].slice(0, 50),
    fanoutQueries,
    responseExcerpt: truncateExcerpt(text),
    rawCostMicros: Math.max(0, Math.round(input.observation.rawCostMicros ?? 0)),
  };
}
