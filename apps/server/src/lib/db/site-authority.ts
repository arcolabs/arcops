import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import {
  campaigns,
  directories,
  inboxThreads,
  siteAuthorityPlacements,
  siteAuthoritySnapshots,
  siteDirectorySubmissions,
  sites,
  type AuthorityPlacementKind,
  type AuthorityPlacementLinkRel,
  type AuthorityPlacementStatus,
  type AuthorityPlacementVerifyStatus,
} from '@/db/schema';
import type { DBOrTx, Tx } from '@/db/types';
import type { ensureDirectoryCampaign } from '@/lib/directories';
import {
  assertDeliveryUrlAllowed,
  isNonPublicIpLiteral,
  type LookupFn,
} from '@/lib/events/url-guard';
import type { resolveDetectedOpsIssue, upsertDetectedOpsIssue } from '@/lib/ops-issues';
import { TenantError } from './internal';
import type { TenantScope } from './internal';

export type AuthoritySnapshotInput = Omit<
  typeof siteAuthoritySnapshots.$inferInsert,
  'id' | 'siteId' | 'orgId'
>;

export type AuthorityPlacementUpsertInput = {
  placementKey?: string | null;
  kind: AuthorityPlacementKind;
  sourceDomain: string;
  title: string;
  listingUrl?: string | null;
  targetUrls?: readonly string[];
  status?: AuthorityPlacementStatus;
  linkRel?: AuthorityPlacementLinkRel;
  directoryId?: number | null;
  utmCampaignId?: number | null;
  costCents?: number | null;
  badgeRequired?: boolean;
  followUpAt?: Date | string | null;
  ownerChannel?: string | null;
  inboxThreadId?: number | null;
  notes?: string | null;
  submittedAt?: Date | string | null;
  verifiedAt?: Date | string | null;
};

export type AuthorityPlacementRecord = {
  id: number | null;
  placementKey: string;
  kind: AuthorityPlacementKind;
  sourceDomain: string;
  title: string;
  listingUrl: string | null;
  targetUrls: string[];
  status: AuthorityPlacementStatus;
  linkRel: AuthorityPlacementLinkRel;
  directoryId: number | null;
  utmCampaignId: number | null;
  costCents: number | null;
  badgeRequired: boolean;
  followUpAt: string | null;
  ownerChannel: string | null;
  inboxThreadId: number | null;
  lastVerifyStatus: AuthorityPlacementVerifyStatus | null;
  lastVerifyHttpCode: number | null;
  consecutiveVerifyMisses: number;
  notes: string | null;
  submittedAt: string;
  verifiedAt: string | null;
  indexedInSnapshot: boolean;
  referralSessions28d: number;
  conversions28d: number;
  revenueCents28d: number;
};

export type AuthorityUnclaimedChannel = {
  kind: AuthorityPlacementKind;
  sourceDomain: string;
  name: string;
  submissionUrl: string | null;
  category: string | null;
  expectedLinkRel: AuthorityPlacementLinkRel;
  defaultCostCents: number | null;
  badgeRequired: boolean;
  drEstimate: number | null;
  claimedBySiteCount: number;
  liveOnSiteCount: number;
};

export type AuthorityPlacementsOverview = {
  siteDomain: string;
  placements: AuthorityPlacementRecord[];
  unclaimedChannels: AuthorityUnclaimedChannel[];
  summary: {
    total: number;
    planned: number;
    live: number;
    dofollowLive: number;
    submitted: number;
    needsVerification: number;
    lost: number;
    rejected: number;
    unclaimed: number;
    referralSessions28d: number;
    conversions28d: number;
    revenueCents28d: number;
  };
};

export type ActivePlacementMatch = {
  id: number;
  orgId: string;
  siteId: number;
  placementKey: string;
  kind: AuthorityPlacementKind;
  sourceDomain: string;
  title: string;
  listingUrl: string | null;
  status: AuthorityPlacementStatus;
  linkRel: AuthorityPlacementLinkRel;
  costCents: number | null;
  inboxThreadId: number | null;
  notes: string | null;
  matchedBy: 'sender_domain' | 'reply_to_domain' | 'text_mention';
};

export type FindActivePlacementsBySenderDomainInput = {
  siteId: number;
  orgId?: string | null;
  senderDomain?: string | null;
  replyToDomain?: string | null;
  /** Optional subject + body text for payment receipt / indirect mention matching. */
  receiptText?: string | null;
};

export type ApplyInboundPlacementTransitionInput = {
  siteId: number;
  orgId?: string | null;
  placementId: number;
  inboxThreadId: number;
  /** Deterministic non-live transitions only; promotion to 'live' must go through live HTML verification. */
  nextStatus?: 'needs_verification' | 'rejected';
  /** Candidate listing URL on sourceDomain; validated against SSRF rules before persisting. */
  candidateListingUrl?: string | null;
  /** Safe note line appended to notes if not already present. */
  appendNote?: string | null;
  /** USD cost in cents; written only when cost_cents IS NULL. */
  costCentsIfUnset?: number | null;
};

export type ApplyInboundPlacementTransitionResult = {
  updated: boolean;
  placement: {
    id: number;
    placementKey: string;
    sourceDomain: string;
    status: AuthorityPlacementStatus;
    listingUrl: string | null;
    costCents: number | null;
    inboxThreadId: number | null;
    notes: string | null;
  } | null;
};

export type ScheduledAuthorityVerifyResult = {
  sitesChecked: number;
  placementsVerified: number;
  liveCount: number;
  lostCount: number;
  sitesFailed: number;
};

const CURATED_NON_DIRECTORY_CHANNELS: ReadonlyArray<{
  kind: AuthorityPlacementKind;
  sourceDomain: string;
  name: string;
  submissionUrl: string;
  category: string;
  expectedLinkRel: AuthorityPlacementLinkRel;
}> = [
  {
    kind: 'registry',
    sourceDomain: 'pkg.go.dev',
    name: 'Go Package Registry (pkg.go.dev)',
    submissionUrl: 'https://pkg.go.dev',
    category: 'Registry',
    expectedLinkRel: 'dofollow',
  },
  {
    kind: 'article',
    sourceDomain: 'dev.to',
    name: 'DEV Community (dev.to)',
    submissionUrl: 'https://dev.to/new',
    category: 'Community',
    expectedLinkRel: 'dofollow',
  },
  {
    kind: 'registry',
    sourceDomain: 'npmjs.com',
    name: 'npm Registry (npmjs.com)',
    submissionUrl: 'https://www.npmjs.com',
    category: 'Registry',
    expectedLinkRel: 'nofollow',
  },
];

const CURATED_NO_BADGE_DIRECTORY_DOMAINS = new Set([
  'saashub.com',
  'toolverto.com',
  'aitoolbox.fyi',
  'poweredbyai.app',
  'toolifai.com',
  'bytaskai.com',
  'agentifact.com',
  'deepyard.dev',
]);

const GENERIC_MAIL_PROVIDER_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'stripe.com',
  'resend.dev',
  'resend.com',
  'sendgrid.net',
  'mailgun.org',
  'amazonses.com',
  'postmarkapp.com',
  'mailchimp.com',
  'substack.com',
]);

const ACTIVE_PLACEMENT_STATUSES: readonly AuthorityPlacementStatus[] = [
  'planned',
  'submitted',
  'needs_verification',
  'live',
];

const VERIFY_ELIGIBLE_STATUSES: readonly AuthorityPlacementStatus[] = [
  'submitted',
  'needs_verification',
  'live',
];

const EXPLICIT_VERIFY_ALLOWED_STATUSES: readonly AuthorityPlacementStatus[] = [
  'submitted',
  'needs_verification',
  'live',
  'lost',
];

const VERIFY_MISS_DOWNGRADE_THRESHOLD = 2;
const MAX_OUTBOUND_REDIRECT_CANDIDATES = 5;
const OUTBOUND_HEAD_TIMEOUT_MS = 4_000;
const OUTBOUND_REDIRECT_PATH_RE = /\/(visit|go|out)(\/|$)/i;

export function normalizeSourceDomain(raw: string): string {
  const trimmed = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return parsed.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return trimmed
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/.*$/, '')
      .toLowerCase();
  }
}

export function normalizePlacementUrlKey(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '') || '';
    return `${host}${path}${parsed.search}`.toLowerCase();
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  }
}

export function computeAuthorityPlacementKey(input: {
  placementKey?: string | null;
  kind: AuthorityPlacementKind;
  sourceDomain: string;
  title: string;
  listingUrl?: string | null;
}): string {
  const explicit = input.placementKey?.trim();
  if (explicit) return explicit.toLowerCase();
  const domain = normalizeSourceDomain(input.sourceDomain);
  if (input.kind === 'directory') {
    return `directory:${domain}`;
  }
  const urlKey = input.listingUrl ? normalizePlacementUrlKey(input.listingUrl) : '';
  if (urlKey) {
    return `${input.kind}:${urlKey}`;
  }
  return `${input.kind}:${domain}:${input.title.trim().toLowerCase()}`;
}

function parseAnchorLinkRel(attrs: string): 'dofollow' | 'nofollow' {
  const relRegex = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i;
  const relMatch = relRegex.exec(attrs);
  const relValue = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase();
  const relTokens = relValue.split(/\s+/).filter(Boolean);
  const isNofollow =
    relTokens.includes('nofollow') || relTokens.includes('sponsored') || relTokens.includes('ugc');
  return isNofollow ? 'nofollow' : 'dofollow';
}

function urlMatchesSiteOrTargets(
  resolvedUrl: URL,
  cleanSiteDomain: string,
  targetNormalizedSet: ReadonlySet<string>,
): boolean {
  const host = resolvedUrl.hostname.replace(/^www\./, '').toLowerCase();
  const normKey = normalizePlacementUrlKey(resolvedUrl.toString());
  const matchesDomain =
    Boolean(cleanSiteDomain) && (host === cleanSiteDomain || host.endsWith(`.${cleanSiteDomain}`));
  const matchesTarget = targetNormalizedSet.has(normKey);
  return matchesDomain || matchesTarget;
}

const EMBEDDED_JSON_SCRIPT_MAX_BLOCKS = 30;
const EMBEDDED_JSON_SCRIPT_MAX_CHARS = 1_500_000;
const EMBEDDED_JSON_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const SCRIPT_TYPE_JSON_RE =
  /\btype\s*=\s*(?:"application\/json"|'application\/json'|application\/json\b)/i;

function scanAnchorLinksIntoSet(
  htmlFragment: string,
  listingUrl: string,
  cleanSiteDomain: string,
  targetNormalizedSet: ReadonlySet<string>,
  matchedUrls: Set<string>,
): { foundDofollow: boolean; foundNofollow: boolean } {
  const anchorRegex = /<a\b([^>]*)>/gi;
  const hrefRegex = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i;
  let foundDofollow = false;
  let foundNofollow = false;

  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(htmlFragment)) !== null) {
    const attrs = match[1] ?? '';
    const hrefMatch = hrefRegex.exec(attrs);
    const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '')
      .trim()
      .replace(/&amp;/gi, '&');
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;

    let resolvedUrl: URL;
    try {
      resolvedUrl = new URL(rawHref, listingUrl);
    } catch {
      continue;
    }
    if (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') continue;
    if (!urlMatchesSiteOrTargets(resolvedUrl, cleanSiteDomain, targetNormalizedSet)) continue;

    matchedUrls.add(resolvedUrl.toString());
    if (parseAnchorLinkRel(attrs) === 'nofollow') {
      foundNofollow = true;
    } else {
      foundDofollow = true;
    }
  }
  return { foundDofollow, foundNofollow };
}

function extractLinksFromEmbeddedJsonScripts(
  html: string,
  listingUrl: string,
  cleanSiteDomain: string,
  targetNormalizedSet: ReadonlySet<string>,
  currentLinkRel: AuthorityPlacementLinkRel,
): { matchedUrls: string[]; linkRel: AuthorityPlacementLinkRel; incomplete: boolean } {
  const matchedUrls = new Set<string>();
  let foundDofollow = false;
  let foundNofollow = false;
  let blocksScanned = 0;
  let charsScanned = 0;
  let incomplete = false;

  EMBEDDED_JSON_SCRIPT_RE.lastIndex = 0;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = EMBEDDED_JSON_SCRIPT_RE.exec(html)) !== null) {
    const attrs = scriptMatch[1] ?? '';
    if (!SCRIPT_TYPE_JSON_RE.test(attrs)) continue;
    const rawJson = (scriptMatch[2] ?? '').trim();
    if (!rawJson) continue;
    if (blocksScanned >= EMBEDDED_JSON_SCRIPT_MAX_BLOCKS) {
      incomplete = true;
      break;
    }
    if (charsScanned + rawJson.length > EMBEDDED_JSON_SCRIPT_MAX_CHARS) {
      incomplete = true;
      break;
    }

    blocksScanned += 1;
    charsScanned += rawJson.length;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      continue;
    }

    const stack: Array<{ value: unknown; depth: number }> = [{ value: parsed, depth: 0 }];
    let visited = 0;
    while (stack.length > 0) {
      if (visited >= JSON_TRAVERSE_MAX_NODES) {
        incomplete = true;
        break;
      }
      const current = stack.pop();
      if (!current) continue;
      visited += 1;
      const { value, depth } = current;

      // Require parsed HTML anchor evidence (<a href=...>) inside embedded JSON strings;
      // never treat arbitrary logo/metadata URL strings as verified backlinks.
      if (typeof value === 'string') {
        if (value.includes('<a') && /href\s*=/i.test(value)) {
          const anchorScan = scanAnchorLinksIntoSet(
            value,
            listingUrl,
            cleanSiteDomain,
            targetNormalizedSet,
            matchedUrls,
          );
          if (anchorScan.foundDofollow) foundDofollow = true;
          if (anchorScan.foundNofollow) foundNofollow = true;
        }
        continue;
      }

      if (value === null || typeof value !== 'object') {
        continue;
      }

      if (depth >= JSON_TRAVERSE_MAX_DEPTH) {
        const hasChildren = Array.isArray(value)
          ? value.length > 0
          : Object.keys(value as Record<string, unknown>).length > 0;
        if (hasChildren) {
          incomplete = true;
        }
        continue;
      }

      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i -= 1) {
          if (visited + stack.length >= JSON_TRAVERSE_MAX_NODES) {
            incomplete = true;
            break;
          }
          stack.push({ value: value[i], depth: depth + 1 });
        }
      } else {
        const entries = Object.values(value as Record<string, unknown>);
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          if (visited + stack.length >= JSON_TRAVERSE_MAX_NODES) {
            incomplete = true;
            break;
          }
          stack.push({ value: entries[i], depth: depth + 1 });
        }
      }
    }
  }

  return {
    matchedUrls: Array.from(matchedUrls),
    linkRel: foundDofollow
      ? 'dofollow'
      : foundNofollow
        ? 'nofollow'
        : currentLinkRel !== 'unknown'
          ? currentLinkRel
          : 'unknown',
    incomplete,
  };
}

export function verifyPlacementHtmlLinks(input: {
  html: string;
  listingUrl: string;
  siteDomain: string;
  targetUrls: readonly string[];
  currentStatus: AuthorityPlacementStatus;
  currentLinkRel: AuthorityPlacementLinkRel;
}): {
  matched: boolean;
  matchedUrls: string[];
  status: AuthorityPlacementStatus;
  linkRel: AuthorityPlacementLinkRel;
  incomplete?: boolean;
} {
  const cleanSiteDomain = normalizeSourceDomain(input.siteDomain);
  const targetNormalizedSet = new Set(
    input.targetUrls.map((u) => normalizePlacementUrlKey(u)).filter(Boolean),
  );
  const matchedUrls = new Set<string>();
  const topLevel = scanAnchorLinksIntoSet(
    input.html,
    input.listingUrl,
    cleanSiteDomain,
    targetNormalizedSet,
    matchedUrls,
  );

  if (matchedUrls.size > 0) {
    return {
      matched: true,
      matchedUrls: Array.from(matchedUrls),
      status: 'live',
      linkRel: topLevel.foundDofollow
        ? 'dofollow'
        : topLevel.foundNofollow
          ? 'nofollow'
          : 'dofollow',
    };
  }

  // Fallback for sites like GitHub that embed rendered README HTML inside
  // <script type="application/json" data-target="react-partial.embeddedData">.
  const embedded = extractLinksFromEmbeddedJsonScripts(
    input.html,
    input.listingUrl,
    cleanSiteDomain,
    targetNormalizedSet,
    input.currentLinkRel,
  );
  if (embedded.matchedUrls.length > 0) {
    return {
      matched: true,
      matchedUrls: embedded.matchedUrls,
      status: 'live',
      linkRel: embedded.linkRel,
    };
  }

  return {
    matched: false,
    matchedUrls: [],
    status: input.currentStatus === 'live' ? 'lost' : input.currentStatus,
    linkRel: input.currentLinkRel,
    ...(embedded.incomplete ? { incomplete: true } : {}),
  };
}

const JSON_CONTENT_TYPE_RE = /\b(?:application\/(?:[a-z0-9.+-]+\+)?json|text\/json)\b/i;
const JSON_URL_RE = /https?:\/\/[^\s"'<>\\]+/gi;
const JSON_TRAVERSE_MAX_NODES = 5000;
const JSON_TRAVERSE_MAX_DEPTH = 20;
const JS_REQUIRED_NOSCRIPT_RE =
  /<noscript\b[^>]*>[\s\S]{0,400}?(?:enable javascript|javascript must be enabled|javascript is required|requires javascript)/i;
const JS_REQUIRED_BODY_RE = /javascript must be enabled in order to use/i;
const SCRIPT_TAG_RE = /<script\b/i;
const ANCHOR_TAG_RE = /<a\b/gi;
const NON_VISIBLE_BLOCK_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_TAG_RE = /<[^>]+>/g;

export function isJsonContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  return JSON_CONTENT_TYPE_RE.test(contentType);
}

/**
 * Match target URLs inside JSON API/registry responses (e.g. Official MCP Registry
 * `websiteUrl` payloads) with bounded node and depth traversal.
 */
export function verifyPlacementJsonLinks(input: {
  body: string;
  siteDomain: string;
  targetUrls: readonly string[];
  currentLinkRel: AuthorityPlacementLinkRel;
}): {
  matched: boolean;
  matchedUrls: string[];
  linkRel: AuthorityPlacementLinkRel;
  incomplete: boolean;
} {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(input.body);
  } catch {
    return { matched: false, matchedUrls: [], linkRel: input.currentLinkRel, incomplete: true };
  }

  const cleanSiteDomain = normalizeSourceDomain(input.siteDomain);
  const targetNormalizedSet = new Set(
    input.targetUrls.map((u) => normalizePlacementUrlKey(u)).filter(Boolean),
  );
  const matchedUrls = new Set<string>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value: parsedJson, depth: 0 }];
  let visited = 0;
  let incomplete = false;

  while (stack.length > 0 && visited < JSON_TRAVERSE_MAX_NODES) {
    const current = stack.pop();
    if (!current) continue;
    visited += 1;

    const { value, depth } = current;
    if (typeof value === 'string') {
      JSON_URL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = JSON_URL_RE.exec(value)) !== null) {
        const cleaned = match[0].replace(/[.,);\]}]+$/, '');
        let url: URL;
        try {
          url = new URL(cleaned);
        } catch {
          continue;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
        if (!urlMatchesSiteOrTargets(url, cleanSiteDomain, targetNormalizedSet)) continue;
        matchedUrls.add(url.toString());
      }
      continue;
    }

    if (value === null || typeof value !== 'object') {
      continue;
    }

    if (depth >= JSON_TRAVERSE_MAX_DEPTH) {
      const hasChildren = Array.isArray(value)
        ? value.length > 0
        : Object.keys(value as Record<string, unknown>).length > 0;
      if (hasChildren) {
        incomplete = true;
      }
      continue;
    }

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        if (visited + stack.length >= JSON_TRAVERSE_MAX_NODES) {
          incomplete = true;
          break;
        }
        stack.push({ value: value[i], depth: depth + 1 });
      }
    } else {
      for (const child of Object.values(value as Record<string, unknown>)) {
        if (visited + stack.length >= JSON_TRAVERSE_MAX_NODES) {
          incomplete = true;
          break;
        }
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }

  if (stack.length > 0) {
    incomplete = true;
  }

  if (matchedUrls.size > 0) {
    return {
      matched: true,
      matchedUrls: Array.from(matchedUrls),
      linkRel: input.currentLinkRel,
      incomplete,
    };
  }

  return { matched: false, matchedUrls: [], linkRel: input.currentLinkRel, incomplete };
}

/**
 * Conservative detector for JS-rendered SPA/iframe shells whose raw SSR HTML cannot
 * confirm whether an outbound link is present. Returns false for normal SSR pages.
 */
export function isJsRenderedSpaShell(html: string, listingUrl: string): boolean {
  try {
    const parsed = new URL(listingUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (
      host === 'notion.site' ||
      host.endsWith('.notion.site') ||
      host === 'notion.so' ||
      host === 'www.notion.so' ||
      host === 'postman.com' ||
      host === 'www.postman.com' ||
      host === 'registry.comfy.org' ||
      ((host === 'huggingface.co' || host === 'www.huggingface.co') &&
        pathname.startsWith('/spaces/'))
    ) {
      return true;
    }
  } catch {
    // Fall through to HTML content checks.
  }

  if (JS_REQUIRED_NOSCRIPT_RE.test(html) || JS_REQUIRED_BODY_RE.test(html)) {
    return true;
  }

  if (!SCRIPT_TAG_RE.test(html)) {
    return false;
  }

  const anchorMatches = html.match(ANCHOR_TAG_RE);
  if ((anchorMatches?.length ?? 0) > 5) {
    return false;
  }

  const visibleText = html
    .replace(NON_VISIBLE_BLOCK_RE, ' ')
    .replace(HTML_TAG_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return visibleText.length < 200;
}

/**
 * Extract same-origin outbound redirect candidate anchors (e.g. /visit, /go, /out)
 * for bounded 1-hop HEAD verification when static <a href> matching misses.
 */
export function extractSameOriginRedirectCandidates(
  html: string,
  listingUrl: string,
  maxCandidates = MAX_OUTBOUND_REDIRECT_CANDIDATES,
): Array<{ url: string; linkRel: 'dofollow' | 'nofollow' }> {
  let listingParsed: URL;
  try {
    listingParsed = new URL(listingUrl);
  } catch {
    return [];
  }

  const anchorRegex = /<a\b([^>]*)>/gi;
  const hrefRegex = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i;
  const byUrl = new Map<string, 'dofollow' | 'nofollow'>();

  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const hrefMatch = hrefRegex.exec(attrs);
    const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '')
      .trim()
      .replace(/&amp;/gi, '&');
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;

    let resolvedUrl: URL;
    try {
      resolvedUrl = new URL(rawHref, listingParsed);
    } catch {
      continue;
    }
    if (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') continue;
    if (resolvedUrl.origin !== listingParsed.origin) continue;
    if (!OUTBOUND_REDIRECT_PATH_RE.test(resolvedUrl.pathname)) continue;

    const urlStr = resolvedUrl.toString();
    const rel = parseAnchorLinkRel(attrs);
    const prev = byUrl.get(urlStr);
    if (!prev) {
      if (byUrl.size >= maxCandidates) continue;
      byUrl.set(urlStr, rel);
    } else if (prev === 'nofollow' && rel === 'dofollow') {
      byUrl.set(urlStr, 'dofollow');
    }
  }

  return Array.from(byUrl.entries()).map(([url, linkRel]) => ({ url, linkRel }));
}

export type OutboundRedirectTransientFailure = {
  verifyStatus: 'cf_blocked' | 'http_error' | 'timeout';
  httpCode: number | null;
};

export async function verifyOutboundRedirectLinks(input: {
  html: string;
  listingUrl: string;
  siteDomain: string;
  targetUrls: readonly string[];
  fetchFn: typeof fetch;
  lookup?: LookupFn;
  maxCandidates?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  matched: boolean;
  matchedUrls: string[];
  linkRel: AuthorityPlacementLinkRel;
  transient?: OutboundRedirectTransientFailure;
}> {
  const candidates = extractSameOriginRedirectCandidates(
    input.html,
    input.listingUrl,
    input.maxCandidates ?? MAX_OUTBOUND_REDIRECT_CANDIDATES,
  );
  if (candidates.length === 0) {
    return { matched: false, matchedUrls: [], linkRel: 'unknown' };
  }

  const cleanSiteDomain = normalizeSourceDomain(input.siteDomain);
  const targetNormalizedSet = new Set(
    input.targetUrls.map((u) => normalizePlacementUrlKey(u)).filter(Boolean),
  );
  const timeoutMs = input.timeoutMs ?? OUTBOUND_HEAD_TIMEOUT_MS;
  const matchedUrls = new Set<string>();
  let foundDofollow = false;
  let foundNofollow = false;
  let transientFailure: OutboundRedirectTransientFailure | null = null;

  for (const candidate of candidates) {
    if (input.signal?.aborted) break;
    try {
      await assertDeliveryUrlAllowed(candidate.url, { lookup: input.lookup });
    } catch (err) {
      if (err instanceof Error && err.message === 'url_dns_unresolvable') {
        transientFailure ??= { verifyStatus: 'http_error', httpCode: null };
      }
      continue;
    }

    try {
      const reqSignal = input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      const response = await input.fetchFn(candidate.url, {
        method: 'HEAD',
        redirect: 'manual',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; ArcopsAuthorityVerifier/1.0; +https://arcops.cc)',
        },
        signal: reqSignal,
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 403 || response.status === 429 || response.status >= 500) {
        transientFailure ??= {
          verifyStatus: isCloudflareBlockResponse(response) ? 'cf_blocked' : 'http_error',
          httpCode: response.status,
        };
        continue;
      }
      if (response.status < 300 || response.status >= 400) continue;
      const location = response.headers.get('location')?.trim();
      if (!location) continue;
      const dest = new URL(location, candidate.url);
      if (dest.protocol !== 'http:' && dest.protocol !== 'https:') continue;
      if (!urlMatchesSiteOrTargets(dest, cleanSiteDomain, targetNormalizedSet)) continue;

      matchedUrls.add(dest.toString());
      if (candidate.linkRel === 'nofollow') {
        foundNofollow = true;
      } else {
        foundDofollow = true;
        break;
      }
    } catch (err) {
      if (input.signal?.aborted) break;
      transientFailure ??= {
        verifyStatus: isTimeoutError(err) ? 'timeout' : 'http_error',
        httpCode: null,
      };
    }
  }

  if (matchedUrls.size === 0) {
    return transientFailure
      ? { matched: false, matchedUrls: [], linkRel: 'unknown', transient: transientFailure }
      : { matched: false, matchedUrls: [], linkRel: 'unknown' };
  }

  return {
    matched: true,
    matchedUrls: Array.from(matchedUrls),
    linkRel: foundDofollow ? 'dofollow' : foundNofollow ? 'nofollow' : 'dofollow',
  };
}

export function extractIndexedSnapshotDomains(summary: unknown): Set<string> {
  const out = new Set<string>();
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return out;
  const raw = (summary as Record<string, unknown>).topReferringDomains;
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const dom = normalizeSourceDomain(entry);
      if (dom) out.add(dom);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const domainVal = (entry as Record<string, unknown>).domain;
      if (typeof domainVal === 'string') {
        const dom = normalizeSourceDomain(domainVal);
        if (dom) out.add(dom);
      }
    }
  }
  return out;
}

export type AttributionSessionBucket = {
  refDomain: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  sessions: number;
};

export type AttributionConversionBucket = {
  refDomain: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  conversions: number;
  revenueCents: number;
};

export type AttributionCampaign = {
  id: number;
  utmSource: string;
  utmMedium: string | null;
  utmCampaign: string | null;
};

function matchesCampaignBucket(
  bucket: { utmSource: string; utmMedium: string; utmCampaign: string },
  campaign: AttributionCampaign,
): boolean {
  const wantSource = campaign.utmSource.trim().toLowerCase();
  if (!wantSource || bucket.utmSource !== wantSource) return false;
  const wantMedium = campaign.utmMedium?.trim().toLowerCase() ?? '';
  if (wantMedium && bucket.utmMedium !== wantMedium) return false;
  const wantCampaign = campaign.utmCampaign?.trim().toLowerCase() ?? '';
  if (wantCampaign && bucket.utmCampaign !== wantCampaign) return false;
  return true;
}

function matchesDomainBucket(
  bucket: { refDomain: string; utmSource: string },
  domain: string,
  dirSlug: string | null,
): boolean {
  if (!domain) return false;
  if (bucket.refDomain === domain) return true;
  if (bucket.utmSource === domain) return true;
  if (dirSlug && bucket.utmSource === dirSlug) return true;
  return false;
}

/**
 * Compute per-placement and deduplicated site totals for 28d referral sessions,
 * conversions, and revenue. Attributes each session/conversion bucket to at most
 * one placement (preferring the most specific matching utmCampaignId, then
 * deterministic domain fallback) so overlapping campaigns or shared domains
 * never double-count per-placement totals above site totals.
 */
export function computePlacementAttributionMetrics<K extends number | string = number>(input: {
  placements: ReadonlyArray<{
    id: K;
    sourceDomain: string;
    utmCampaignId: number | null;
    directorySlug: string | null;
  }>;
  campaignsById: ReadonlyMap<number, AttributionCampaign>;
  sessionBuckets: readonly AttributionSessionBucket[];
  conversionBuckets: readonly AttributionConversionBucket[];
}): {
  byPlacementId: Map<
    K,
    { referralSessions28d: number; conversions28d: number; revenueCents28d: number }
  >;
  totals: {
    referralSessions28d: number;
    conversions28d: number;
    revenueCents28d: number;
  };
} {
  const domainCounts = new Map<string, number>();
  for (const p of input.placements) {
    const dom = normalizeSourceDomain(p.sourceDomain);
    if (!dom) continue;
    domainCounts.set(dom, (domainCounts.get(dom) ?? 0) + 1);
  }

  const normalizedPlacements = input.placements.map((p) => {
    const dom = normalizeSourceDomain(p.sourceDomain);
    const slug = p.directorySlug ? p.directorySlug.trim().toLowerCase() : null;
    const camp = p.utmCampaignId != null ? input.campaignsById.get(p.utmCampaignId) : undefined;
    const isSharedDomain = Boolean(dom && (domainCounts.get(dom) ?? 0) > 1);
    return { id: p.id, dom, slug, camp, isSharedDomain };
  });

  const byPlacementId = new Map<
    K,
    { referralSessions28d: number; conversions28d: number; revenueCents28d: number }
  >();
  for (const p of normalizedPlacements) {
    byPlacementId.set(p.id, { referralSessions28d: 0, conversions28d: 0, revenueCents28d: 0 });
  }

  const pickWinner = (bucket: {
    refDomain: string;
    utmSource: string;
    utmMedium: string;
    utmCampaign: string;
  }): K | null => {
    // Pass 1: Prefer the most specific matching UTM campaign; ties break deterministically by placement order.
    let bestCampaignId: K | null = null;
    let bestCampaignScore = -1;
    for (const p of normalizedPlacements) {
      if (!p.camp || !matchesCampaignBucket(bucket, p.camp)) continue;
      const score =
        (p.camp.utmCampaign?.trim() ? 4 : 0) +
        (p.camp.utmMedium?.trim() ? 2 : 0) +
        (p.dom && bucket.refDomain === p.dom ? 1 : 0);
      if (score > bestCampaignScore) {
        bestCampaignScore = score;
        bestCampaignId = p.id;
      }
    }
    if (bestCampaignId !== null) return bestCampaignId;

    // Pass 2: Domain / directory-slug fallback. On shared domains, only uncampaigned
    // placements accept residual domain traffic; ties break deterministically by placement order.
    let bestDomainId: K | null = null;
    let bestDomainScore = -1;
    for (const p of normalizedPlacements) {
      if (p.isSharedDomain && p.camp) continue;
      if (!matchesDomainBucket(bucket, p.dom, p.slug)) continue;
      const score = bucket.refDomain === p.dom ? 2 : bucket.utmSource === p.dom ? 1 : 0;
      if (score > bestDomainScore) {
        bestDomainScore = score;
        bestDomainId = p.id;
      }
    }
    return bestDomainId;
  };

  let totalSessions = 0;
  for (const b of input.sessionBuckets) {
    const winnerId = pickWinner(b);
    if (winnerId === null) continue;
    const entry = byPlacementId.get(winnerId);
    if (entry) {
      entry.referralSessions28d += b.sessions;
      totalSessions += b.sessions;
    }
  }

  let totalConversions = 0;
  let totalRevenueCents = 0;
  for (const b of input.conversionBuckets) {
    const winnerId = pickWinner(b);
    if (winnerId === null) continue;
    const entry = byPlacementId.get(winnerId);
    if (entry) {
      entry.conversions28d += b.conversions;
      entry.revenueCents28d += b.revenueCents;
      totalConversions += b.conversions;
      totalRevenueCents += b.revenueCents;
    }
  }

  return {
    byPlacementId,
    totals: {
      referralSessions28d: totalSessions,
      conversions28d: totalConversions,
      revenueCents28d: totalRevenueCents,
    },
  };
}

export function evaluatePlacementVerificationOutcome(input: {
  currentStatus: AuthorityPlacementStatus;
  currentLinkRel: AuthorityPlacementLinkRel;
  currentConsecutiveMisses: number;
  outcome:
    | { kind: 'matched'; linkRel: AuthorityPlacementLinkRel; httpCode: number }
    | { kind: 'miss'; verifyStatus: 'missing_link' | 'http_error'; httpCode: number }
    | {
        kind: 'transient';
        verifyStatus: 'cf_blocked' | 'http_error' | 'timeout';
        httpCode: number | null;
      };
}): {
  nextStatus: AuthorityPlacementStatus;
  nextLinkRel: AuthorityPlacementLinkRel;
  nextConsecutiveMisses: number;
  lastVerifyStatus: AuthorityPlacementVerifyStatus;
  lastVerifyHttpCode: number | null;
  downgradedToLost: boolean;
  relDriftedToNofollow: boolean;
} {
  if (input.currentStatus === 'rejected') {
    return {
      nextStatus: 'rejected',
      nextLinkRel: input.currentLinkRel,
      nextConsecutiveMisses: input.currentConsecutiveMisses,
      lastVerifyStatus: input.outcome.kind === 'matched' ? 'verified' : input.outcome.verifyStatus,
      lastVerifyHttpCode: input.outcome.httpCode,
      downgradedToLost: false,
      relDriftedToNofollow: false,
    };
  }

  if (input.outcome.kind === 'matched') {
    const relDriftedToNofollow =
      input.currentStatus === 'live' &&
      input.currentLinkRel === 'dofollow' &&
      input.outcome.linkRel === 'nofollow';
    return {
      nextStatus: 'live',
      nextLinkRel: input.outcome.linkRel,
      nextConsecutiveMisses: 0,
      lastVerifyStatus: 'verified',
      lastVerifyHttpCode: input.outcome.httpCode,
      downgradedToLost: false,
      relDriftedToNofollow,
    };
  }

  if (input.outcome.kind === 'transient') {
    return {
      nextStatus: input.currentStatus,
      nextLinkRel: input.currentLinkRel,
      nextConsecutiveMisses: input.currentConsecutiveMisses,
      lastVerifyStatus: input.outcome.verifyStatus,
      lastVerifyHttpCode: input.outcome.httpCode,
      downgradedToLost: false,
      relDriftedToNofollow: false,
    };
  }

  const nextMisses = Math.max(0, input.currentConsecutiveMisses) + 1;
  const downgradedToLost =
    input.currentStatus === 'live' && nextMisses >= VERIFY_MISS_DOWNGRADE_THRESHOLD;
  return {
    nextStatus: downgradedToLost ? 'lost' : input.currentStatus,
    nextLinkRel: input.currentLinkRel,
    nextConsecutiveMisses: nextMisses,
    lastVerifyStatus: input.outcome.verifyStatus,
    lastVerifyHttpCode: input.outcome.httpCode,
    downgradedToLost,
    relDriftedToNofollow: false,
  };
}

const OWN_CONTROL_DOMAIN_SUFFIXES = ['arcops.cc', 'legacy-alias.example.invalid', 'ops.arco.video'];

function validateListingUrlSyntax(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TenantError(422, 'invalid_listing_url', 'listingUrl must be a valid https:// URL.');
  }
  const bareHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/g, '');
  const devLocalhost = process.env.NODE_ENV !== 'production' && bareHost === 'localhost';
  if (parsed.protocol !== 'https:' && !(devLocalhost && parsed.protocol === 'http:')) {
    throw new TenantError(422, 'invalid_listing_url', 'listingUrl must use https://.');
  }
  if (!bareHost || (bareHost === 'localhost' && !devLocalhost)) {
    throw new TenantError(422, 'invalid_listing_url', 'listingUrl must point to a public host.');
  }
  if (
    OWN_CONTROL_DOMAIN_SUFFIXES.some((d) => bareHost === d || bareHost.endsWith(`.${d}`)) ||
    isNonPublicIpLiteral(bareHost)
  ) {
    throw new TenantError(
      422,
      'invalid_listing_url',
      'listingUrl cannot point to internal or control-plane addresses.',
    );
  }
  return parsed.toString();
}

const MAX_VERIFY_REDIRECT_HOPS = 3;
const MAX_VERIFY_HTML_BYTES = 2 * 1024 * 1024;

async function readHtmlBounded(
  response: Response,
  maxBytes = MAX_VERIFY_HTML_BYTES,
): Promise<{ html: string; truncated: boolean }> {
  if (!response.body) {
    const text = await response.text();
    return {
      html: text.slice(0, maxBytes),
      truncated: text.length > maxBytes,
    };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let result = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        result += decoder.decode(value.subarray(0, maxBytes - total), { stream: false });
        await reader.cancel().catch(() => undefined);
        return { html: result, truncated: true };
      }
      total += value.byteLength;
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
    return { html: result, truncated: false };
  } finally {
    reader.releaseLock();
  }
}

async function fetchListingUrlSafely(
  initialUrl: string,
  fetchFn: typeof fetch,
  lookup?: LookupFn,
  signal?: AbortSignal,
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_VERIFY_REDIRECT_HOPS; hop += 1) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error('site_verify_aborted');
    }
    await assertDeliveryUrlAllowed(currentUrl, { lookup });
    if (signal?.aborted) {
      throw signal.reason ?? new Error('site_verify_aborted');
    }
    const hopSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000);
    const response = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; ArcopsAuthorityVerifier/1.0; +https://arcops.cc)',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: hopSignal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')?.trim();
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_VERIFY_REDIRECT_HOPS) {
        throw new Error('redirect_limit_or_missing_location');
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return { response, finalUrl: currentUrl };
  }
  throw new Error('redirect_limit_exceeded');
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string };
  return (
    e.name === 'TimeoutError' ||
    e.name === 'AbortError' ||
    e.code === 'ETIMEDOUT' ||
    /timeout|timed out|aborted/i.test(String(e.message ?? ''))
  );
}

function isCloudflareBlockResponse(response: Response): boolean {
  const cfMitigated = (response.headers.get('cf-mitigated') ?? '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  if (response.status === 403 || response.status === 429 || response.status === 503) {
    const server = (response.headers.get('server') ?? '').toLowerCase();
    const cfRay = response.headers.get('cf-ray');
    if (server.includes('cloudflare') || Boolean(cfRay)) return true;
  }
  return false;
}

function isCloudflareChallengeHtml(html: string): boolean {
  return (
    html.includes('cf-browser-verification') ||
    html.includes('Just a moment...') ||
    html.includes('challenge-platform')
  );
}

export async function readLatestAuthoritySnapshotInRun(tx: Tx, orgId: string, siteId: number) {
  const [row] = await tx
    .select({ snapshot: siteAuthoritySnapshots })
    .from(siteAuthoritySnapshots)
    .innerJoin(sites, eq(siteAuthoritySnapshots.siteId, sites.id))
    .where(
      and(eq(sites.orgId, orgId), eq(sites.id, siteId), eq(siteAuthoritySnapshots.orgId, orgId)),
    )
    .orderBy(desc(siteAuthoritySnapshots.weekStart))
    .limit(1);
  return row?.snapshot ?? null;
}

export async function upsertAuthoritySnapshotInRun(
  tx: Tx,
  orgId: string,
  siteId: number,
  input: AuthoritySnapshotInput,
) {
  // Serialize with site moves, which update the same parent row.
  const [site] = await tx
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
    .for('update')
    .limit(1);
  if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');
  const [row] = await tx
    .insert(siteAuthoritySnapshots)
    .values({ ...input, siteId, orgId })
    .onConflictDoUpdate({
      target: [siteAuthoritySnapshots.siteId, siteAuthoritySnapshots.weekStart],
      set: { ...input, orgId },
      setWhere: eq(siteAuthoritySnapshots.orgId, orgId),
    })
    .returning();
  if (!row)
    throw new TenantError(409, 'authority_snapshot_org_conflict', 'Snapshot ownership changed.');
  return row;
}

export async function updateAuthoritySnapshotBrokenVerificationInRun(
  tx: Tx,
  orgId: string,
  siteId: number,
  snapshotId: number,
  input: {
    brokenBacklinks: number;
    summary: Record<string, unknown>;
    fetchedAt: Date;
  },
) {
  const [row] = await tx
    .update(siteAuthoritySnapshots)
    .set({
      brokenBacklinks: input.brokenBacklinks,
      summary: input.summary,
      fetchedAt: input.fetchedAt,
    })
    .where(
      and(
        eq(siteAuthoritySnapshots.id, snapshotId),
        eq(siteAuthoritySnapshots.orgId, orgId),
        eq(siteAuthoritySnapshots.siteId, siteId),
      ),
    )
    .returning();
  return row ?? null;
}

export async function upsertAuthoritySnapshot(
  ctx: TenantScope,
  siteId: number,
  input: AuthoritySnapshotInput,
) {
  await ctx.assertSiteInOrg(siteId);
  return ctx.db.transaction((tx) => upsertAuthoritySnapshotInRun(tx, ctx.orgId, siteId, input));
}

export async function listAuthoritySnapshots(ctx: TenantScope, siteId: number, limit = 52) {
  await ctx.assertSiteInOrg(siteId);
  return ctx.db
    .select({ snapshot: siteAuthoritySnapshots })
    .from(siteAuthoritySnapshots)
    .innerJoin(sites, eq(siteAuthoritySnapshots.siteId, sites.id))
    .where(
      and(
        eq(siteAuthoritySnapshots.orgId, ctx.orgId),
        eq(sites.orgId, ctx.orgId),
        eq(sites.id, siteId),
      ),
    )
    .orderBy(desc(siteAuthoritySnapshots.weekStart))
    .limit(Math.max(1, Math.min(104, Math.trunc(limit))))
    .then((rows) => rows.map(({ snapshot }) => snapshot));
}

export async function latestAuthoritySnapshot(ctx: TenantScope, siteId: number) {
  const rows = await listAuthoritySnapshots(ctx, siteId, 1);
  return rows[0] ?? null;
}

async function retireSiteAuthorityPlacementsInTx(
  tx: Tx,
  orgId: string,
  siteId: number,
  placementKeys: readonly string[],
): Promise<{ retiredCount: number; retiredKeys: string[] }> {
  const keys = Array.from(
    new Set(
      placementKeys
        .map((k) =>
          String(k ?? '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  );
  if (keys.length === 0) return { retiredCount: 0, retiredKeys: [] };

  const deleted = await tx
    .delete(siteAuthorityPlacements)
    .where(
      and(
        eq(siteAuthorityPlacements.orgId, orgId),
        eq(siteAuthorityPlacements.siteId, siteId),
        inArray(siteAuthorityPlacements.placementKey, keys),
      ),
    )
    .returning({
      placementKey: siteAuthorityPlacements.placementKey,
      kind: siteAuthorityPlacements.kind,
      directoryId: siteAuthorityPlacements.directoryId,
    });

  const deletedKeySet = new Set(deleted.map((row) => row.placementKey));
  const retiredDirectoryIds = new Set<number>(
    deleted
      .filter((row) => row.kind === 'directory' && row.directoryId != null)
      .map((row) => row.directoryId as number),
  );

  // Also retire legacy-only site_directory_submissions matching `directory:<domain>` keys
  // even when no canonical site_authority_placements row exists yet.
  const legacyDirectoryDomainKeys = new Map<string, string>();
  for (const key of keys) {
    if (deletedKeySet.has(key) || !key.startsWith('directory:')) continue;
    const dom = normalizeSourceDomain(key.slice('directory:'.length));
    if (dom) legacyDirectoryDomainKeys.set(dom, key);
  }
  const legacyKeyByDirectoryId = new Map<number, string>();
  if (legacyDirectoryDomainKeys.size > 0) {
    const legacyRows = await tx
      .select({
        directoryId: siteDirectorySubmissions.directoryId,
        homepageUrl: directories.homepageUrl,
      })
      .from(siteDirectorySubmissions)
      .innerJoin(directories, eq(siteDirectorySubmissions.directoryId, directories.id))
      .where(eq(siteDirectorySubmissions.siteId, siteId));
    for (const row of legacyRows) {
      const dom = normalizeSourceDomain(row.homepageUrl);
      const matchedKey = dom ? legacyDirectoryDomainKeys.get(dom) : undefined;
      if (!matchedKey) continue;
      retiredDirectoryIds.add(row.directoryId);
      legacyKeyByDirectoryId.set(row.directoryId, matchedKey);
    }
  }

  const retiredKeys = deleted.map((row) => row.placementKey);
  const candidateDirectoryIds = Array.from(retiredDirectoryIds);
  if (candidateDirectoryIds.length > 0) {
    // Keep site_directory_submissions intact while any remaining placement references that directory.
    const remaining = await tx
      .selectDistinct({ directoryId: siteAuthorityPlacements.directoryId })
      .from(siteAuthorityPlacements)
      .where(
        and(
          eq(siteAuthorityPlacements.orgId, orgId),
          eq(siteAuthorityPlacements.siteId, siteId),
          inArray(siteAuthorityPlacements.directoryId, candidateDirectoryIds),
        ),
      );
    const stillReferenced = new Set(
      remaining.map((r) => r.directoryId).filter((id): id is number => id != null),
    );
    const orphanedDirectoryIds = candidateDirectoryIds.filter((id) => !stillReferenced.has(id));
    if (orphanedDirectoryIds.length > 0) {
      await tx
        .delete(siteDirectorySubmissions)
        .where(
          and(
            eq(siteDirectorySubmissions.siteId, siteId),
            inArray(siteDirectorySubmissions.directoryId, orphanedDirectoryIds),
          ),
        );
      for (const dirId of orphanedDirectoryIds) {
        const legacyKey = legacyKeyByDirectoryId.get(dirId);
        if (legacyKey && !deletedKeySet.has(legacyKey)) {
          deletedKeySet.add(legacyKey);
          retiredKeys.push(legacyKey);
        }
      }
    }
  }

  return {
    retiredCount: retiredKeys.length,
    retiredKeys,
  };
}

function slugFromDomain(sourceDomain: string): string {
  const cleaned = sourceDomain
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'directory';
}

export async function upsertSiteAuthorityPlacements(
  ctx: TenantScope,
  siteId: number,
  inputs: readonly AuthorityPlacementUpsertInput[],
  options: {
    retirePlacementKeys?: readonly string[];
    ensureDirectoryCampaignFn?: typeof ensureDirectoryCampaign;
  } = {},
) {
  await ctx.assertSiteInOrg(siteId);
  const retireKeys = Array.from(
    new Set(
      (options.retirePlacementKeys ?? [])
        .map((k) =>
          String(k ?? '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  );
  if (inputs.length === 0 && retireKeys.length === 0) {
    return {
      upsertedCount: 0,
      retiredCount: 0,
      placementIds: [] as number[],
      retiredKeys: [] as string[],
    };
  }

  // Validate syntax & resolve directory catalog + auto-provision directory UTM campaigns
  // BEFORE opening the site row-lock transaction to avoid pool-inside-tx contention.
  let ensureCampaignFn = options.ensureDirectoryCampaignFn;
  const allDirsPreload = inputs.length > 0 ? await ctx.db.select().from(directories) : [];
  const preloadDirByDomain = new Map<string, typeof directories.$inferSelect>();
  const preloadDirById = new Map<number, typeof directories.$inferSelect>();
  for (const d of allDirsPreload) {
    preloadDirById.set(d.id, d);
    const dom = normalizeSourceDomain(d.homepageUrl);
    if (dom) preloadDirByDomain.set(dom, d);
  }

  const autoCampaignByIndex = new Map<number, number>();
  for (let i = 0; i < inputs.length; i += 1) {
    const raw = inputs[i]!;
    if (raw.costCents !== undefined && raw.costCents !== null) {
      if (!Number.isInteger(raw.costCents) || raw.costCents < 0) {
        throw new TenantError(
          422,
          'invalid_cost_cents',
          'costCents must be a non-negative integer.',
        );
      }
    }
    if (raw.kind !== 'directory') continue;
    if (raw.utmCampaignId !== undefined) continue;
    const status = raw.status ?? 'submitted';
    if (status === 'rejected') continue;
    const sourceDomain = normalizeSourceDomain(raw.sourceDomain);
    if (!sourceDomain) continue;
    const matchedDir =
      (raw.directoryId ? preloadDirById.get(raw.directoryId) : undefined) ??
      preloadDirByDomain.get(sourceDomain) ??
      null;
    const dirRef = matchedDir
      ? { slug: matchedDir.slug, name: matchedDir.name }
      : {
          slug: slugFromDomain(sourceDomain),
          name: String(raw.title ?? '').trim() || sourceDomain,
        };
    try {
      if (!ensureCampaignFn) {
        ensureCampaignFn = (await import('@/lib/directories')).ensureDirectoryCampaign;
      }
      const campaignId = await ensureCampaignFn(siteId, dirRef);
      if (Number.isInteger(campaignId) && campaignId > 0) {
        autoCampaignByIndex.set(i, campaignId);
      }
    } catch {
      // Never block placement persistence if a site lacks primary_url/domain for campaign creation.
    }
  }

  return ctx.db.transaction(async (tx) => {
    const [site] = await tx
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, ctx.orgId)))
      .for('update')
      .limit(1);
    if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');

    const requestedCampaignIds = new Set<number>();
    const requestedThreadIds = new Set<number>();
    for (const raw of inputs) {
      if (raw.utmCampaignId !== undefined && raw.utmCampaignId !== null) {
        if (!Number.isInteger(raw.utmCampaignId) || raw.utmCampaignId <= 0) {
          throw new TenantError(
            422,
            'invalid_utm_campaign',
            'utmCampaignId must be a positive integer.',
          );
        }
        requestedCampaignIds.add(raw.utmCampaignId);
      }
      if (raw.inboxThreadId !== undefined && raw.inboxThreadId !== null) {
        if (!Number.isInteger(raw.inboxThreadId) || raw.inboxThreadId <= 0) {
          throw new TenantError(
            422,
            'invalid_inbox_thread',
            'inboxThreadId must be a positive integer.',
          );
        }
        requestedThreadIds.add(raw.inboxThreadId);
      }
    }
    if (requestedCampaignIds.size > 0) {
      const validCampaigns = await tx
        .select({ id: campaigns.id })
        .from(campaigns)
        .where(and(eq(campaigns.siteId, siteId), inArray(campaigns.id, [...requestedCampaignIds])));
      const validCampaignIdSet = new Set(validCampaigns.map((c) => c.id));
      for (const cid of requestedCampaignIds) {
        if (!validCampaignIdSet.has(cid)) {
          throw new TenantError(
            422,
            'invalid_utm_campaign',
            'utmCampaignId does not belong to this site.',
          );
        }
      }
    }
    if (requestedThreadIds.size > 0) {
      const validThreads = await tx
        .select({ id: inboxThreads.id })
        .from(inboxThreads)
        .where(
          and(eq(inboxThreads.siteId, siteId), inArray(inboxThreads.id, [...requestedThreadIds])),
        );
      const validThreadIdSet = new Set(validThreads.map((t) => t.id));
      for (const tid of requestedThreadIds) {
        if (!validThreadIdSet.has(tid)) {
          throw new TenantError(
            422,
            'invalid_inbox_thread',
            'inboxThreadId does not belong to this site.',
          );
        }
      }
    }

    let upsertedCount = 0;
    const placementIds: number[] = [];
    const upsertedKeys = new Set<string>();
    for (let i = 0; i < inputs.length; i += 1) {
      const raw = inputs[i]!;
      const sourceDomain = normalizeSourceDomain(raw.sourceDomain);
      if (!sourceDomain) {
        throw new TenantError(422, 'placement_source_domain_required', 'sourceDomain is required.');
      }
      const title = String(raw.title ?? '').trim() || sourceDomain;
      const rawListingUrl = raw.listingUrl ? String(raw.listingUrl).trim() : '';
      const listingUrl = rawListingUrl ? validateListingUrlSyntax(rawListingUrl) : null;
      const placementKey = computeAuthorityPlacementKey({
        placementKey: raw.placementKey,
        kind: raw.kind,
        sourceDomain,
        title,
        listingUrl,
      });
      upsertedKeys.add(placementKey);
      const defaultTarget = `https://${site.domain}`;
      const targetUrls = Array.from(
        new Set((raw.targetUrls ?? []).map((u) => String(u ?? '').trim()).filter(Boolean)),
      );
      if (targetUrls.length === 0) {
        targetUrls.push(defaultTarget);
      }

      const status: AuthorityPlacementStatus = raw.status ?? 'submitted';
      const linkRel: AuthorityPlacementLinkRel = raw.linkRel ?? 'unknown';
      const matchedDir =
        (raw.directoryId ? preloadDirById.get(raw.directoryId) : undefined) ??
        (raw.kind === 'directory' ? preloadDirByDomain.get(sourceDomain) : undefined) ??
        null;
      const directoryId = matchedDir?.id ?? raw.directoryId ?? null;
      const autoCampaignId = autoCampaignByIndex.get(i) ?? null;
      const effectiveInsertCampaignId =
        raw.utmCampaignId !== undefined ? raw.utmCampaignId : autoCampaignId;
      const costCents = raw.costCents ?? null;
      const badgeRequired = raw.badgeRequired ?? matchedDir?.badgeRequired ?? false;
      const followUpAt = parseOptionalDate(raw.followUpAt);
      const ownerChannel =
        raw.ownerChannel !== undefined
          ? raw.ownerChannel
            ? String(raw.ownerChannel).trim() || null
            : null
          : null;
      const inboxThreadId = raw.inboxThreadId ?? null;
      const submittedAt = parseOptionalDate(raw.submittedAt) ?? new Date();
      const verifiedAt = parseOptionalDate(raw.verifiedAt);
      const initialLiveAt = status === 'live' ? (verifiedAt ?? new Date()) : null;
      const notes = raw.notes ? String(raw.notes).trim() : null;

      const [row] = await tx
        .insert(siteAuthorityPlacements)
        .values({
          orgId: ctx.orgId,
          siteId,
          placementKey,
          kind: raw.kind,
          sourceDomain,
          title,
          listingUrl,
          targetUrls,
          status,
          linkRel,
          directoryId,
          utmCampaignId: effectiveInsertCampaignId,
          costCents,
          badgeRequired,
          followUpAt,
          ownerChannel,
          inboxThreadId,
          notes,
          submittedAt,
          verifiedAt,
          liveAt: initialLiveAt,
          updatedAt: sql`now()`,
        })
        .onConflictDoUpdate({
          target: [siteAuthorityPlacements.siteId, siteAuthorityPlacements.placementKey],
          set: {
            orgId: ctx.orgId,
            kind: raw.kind,
            sourceDomain,
            title,
            listingUrl:
              raw.listingUrl !== undefined
                ? listingUrl
                : sql`${siteAuthorityPlacements.listingUrl}`,
            targetUrls:
              raw.targetUrls !== undefined
                ? targetUrls
                : sql`${siteAuthorityPlacements.targetUrls}`,
            status,
            linkRel: raw.linkRel !== undefined ? linkRel : sql`${siteAuthorityPlacements.linkRel}`,
            directoryId:
              directoryId !== null ? directoryId : sql`${siteAuthorityPlacements.directoryId}`,
            utmCampaignId:
              raw.utmCampaignId !== undefined
                ? raw.utmCampaignId
                : autoCampaignId !== null
                  ? sql`COALESCE(${siteAuthorityPlacements.utmCampaignId}, ${autoCampaignId})`
                  : sql`${siteAuthorityPlacements.utmCampaignId}`,
            costCents:
              raw.costCents !== undefined ? costCents : sql`${siteAuthorityPlacements.costCents}`,
            badgeRequired:
              raw.badgeRequired !== undefined
                ? raw.badgeRequired
                : sql`${siteAuthorityPlacements.badgeRequired}`,
            followUpAt:
              raw.followUpAt !== undefined
                ? followUpAt
                : sql`${siteAuthorityPlacements.followUpAt}`,
            ownerChannel:
              raw.ownerChannel !== undefined
                ? ownerChannel
                : sql`${siteAuthorityPlacements.ownerChannel}`,
            inboxThreadId:
              raw.inboxThreadId !== undefined
                ? inboxThreadId
                : sql`${siteAuthorityPlacements.inboxThreadId}`,
            notes: raw.notes !== undefined ? notes : sql`${siteAuthorityPlacements.notes}`,
            submittedAt:
              raw.submittedAt !== undefined
                ? submittedAt
                : sql`${siteAuthorityPlacements.submittedAt}`,
            verifiedAt:
              raw.verifiedAt !== undefined
                ? verifiedAt
                : status === 'submitted' || status === 'planned'
                  ? null
                  : sql`${siteAuthorityPlacements.verifiedAt}`,
            liveAt:
              status === 'live'
                ? sql`COALESCE(${siteAuthorityPlacements.liveAt}, now())`
                : status === 'submitted' || status === 'planned'
                  ? null
                  : sql`${siteAuthorityPlacements.liveAt}`,
            consecutiveVerifyMisses:
              status === 'live' || status === 'submitted' || status === 'planned'
                ? 0
                : sql`${siteAuthorityPlacements.consecutiveVerifyMisses}`,
            updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
          },
          setWhere: eq(siteAuthorityPlacements.orgId, ctx.orgId),
        })
        .returning({ id: siteAuthorityPlacements.id });

      if (!row) {
        throw new TenantError(
          409,
          'authority_placement_org_conflict',
          'Placement ownership changed.',
        );
      }

      if (raw.kind === 'directory' && directoryId) {
        // Mirror only statuses supported by site_directory_submissions without lossily
        // collapsing 'lost' or 'needs_verification' back to 'submitted'.
        const isMirrorableStatus =
          status === 'planned' ||
          status === 'submitted' ||
          status === 'live' ||
          status === 'rejected';
        if (isMirrorableStatus) {
          await tx
            .insert(siteDirectorySubmissions)
            .values({
              siteId,
              directoryId,
              status,
              submittedAt,
              listingUrl,
              utmCampaignId: effectiveInsertCampaignId,
              notes,
              updatedAt: sql`now()`,
            })
            .onConflictDoUpdate({
              target: [siteDirectorySubmissions.siteId, siteDirectorySubmissions.directoryId],
              set: {
                status,
                submittedAt:
                  raw.submittedAt !== undefined
                    ? submittedAt
                    : sql`COALESCE(${siteDirectorySubmissions.submittedAt}, EXCLUDED.submitted_at)`,
                listingUrl:
                  raw.listingUrl !== undefined
                    ? listingUrl
                    : sql`${siteDirectorySubmissions.listingUrl}`,
                utmCampaignId:
                  raw.utmCampaignId !== undefined
                    ? raw.utmCampaignId
                    : sql`COALESCE(${siteDirectorySubmissions.utmCampaignId}, EXCLUDED.utm_campaign_id)`,
                notes: raw.notes !== undefined ? notes : sql`${siteDirectorySubmissions.notes}`,
                updatedAt: sql`now()`,
              },
            });
        }
      }

      placementIds.push(row.id);
      upsertedCount += 1;
    }

    const keysToRetire = retireKeys.filter((k) => !upsertedKeys.has(k));
    const retired = await retireSiteAuthorityPlacementsInTx(tx, ctx.orgId, siteId, keysToRetire);

    return {
      upsertedCount,
      retiredCount: retired.retiredCount,
      placementIds,
      retiredKeys: retired.retiredKeys,
    };
  });
}

/** Retire explicitly superseded authority placement keys for a site within its org boundary. */
export async function retireSiteAuthorityPlacements(
  ctx: TenantScope,
  siteId: number,
  placementKeys: readonly string[],
) {
  const result = await upsertSiteAuthorityPlacements(ctx, siteId, [], {
    retirePlacementKeys: placementKeys,
  });
  return {
    retiredCount: result.retiredCount,
    retiredKeys: result.retiredKeys,
  };
}

export type VerifySiteAuthorityPlacementsOptions = {
  placementIds?: readonly number[];
  allowedStatuses?: readonly AuthorityPlacementStatus[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
  concurrency?: number;
  maxPlacements?: number;
  upsertIssueFn?: typeof upsertDetectedOpsIssue;
  resolveIssueFn?: typeof resolveDetectedOpsIssue;
  now?: Date;
};

async function reportPlacementRegressionIssue(input: {
  db: DBOrTx;
  orgId: string;
  siteId: number;
  siteDomain: string;
  row: typeof siteAuthorityPlacements.$inferSelect;
  regression: 'live_to_lost' | 'dofollow_to_nofollow';
  nextStatus: AuthorityPlacementStatus;
  nextLinkRel: AuthorityPlacementLinkRel;
  lastVerifyStatus: AuthorityPlacementVerifyStatus;
  lastVerifyHttpCode: number | null;
  consecutiveVerifyMisses: number;
  upsertIssueFn: typeof upsertDetectedOpsIssue;
  now: Date;
}) {
  const fingerprint =
    input.regression === 'live_to_lost'
      ? `authority_placement_regression:${input.row.placementKey}:lost`
      : `authority_placement_regression:${input.row.placementKey}:rel_drift`;
  const title =
    input.regression === 'live_to_lost'
      ? `Placement lost on ${input.row.sourceDomain} (${input.row.title})`
      : `Link downgraded to nofollow on ${input.row.sourceDomain} (${input.row.title})`;
  const summary =
    input.regression === 'live_to_lost'
      ? `Previously live placement on ${input.row.sourceDomain} (${input.row.listingUrl ?? input.row.placementKey}) failed ${input.consecutiveVerifyMisses} consecutive live checks (${input.lastVerifyStatus}${input.lastVerifyHttpCode ? `, HTTP ${input.lastVerifyHttpCode}` : ''}) and transitioned to lost.`
      : `Live placement on ${input.row.sourceDomain} (${input.row.listingUrl ?? input.row.placementKey}) for ${input.siteDomain} drifted from dofollow to nofollow.`;

  try {
    await input.upsertIssueFn(
      {
        orgId: input.orgId,
        siteId: input.siteId,
        kind: 'authority_placement_regression',
        severity: 'warning',
        fingerprint,
        title,
        summary,
        evidenceJson: {
          placement_id: input.row.id,
          placement_key: input.row.placementKey,
          source_domain: input.row.sourceDomain,
          listing_url: input.row.listingUrl,
          regression: input.regression,
          previous_status: input.row.status,
          next_status: input.nextStatus,
          previous_link_rel: input.row.linkRel,
          next_link_rel: input.nextLinkRel,
          last_verify_status: input.lastVerifyStatus,
          last_verify_http_code: input.lastVerifyHttpCode,
          consecutive_verify_misses: input.consecutiveVerifyMisses,
        },
        verificationMode: 'manual',
        now: input.now,
      },
      input.db,
    );
  } catch (err) {
    console.error(
      `[site-authority] failed to upsert regression ops_issue site=${input.siteId} placement=${input.row.id}: ${(err as Error).message}`,
    );
  }
}

/**
 * Idempotently materialize any legacy-only `site_directory_submissions` rows for a site
 * into canonical `site_authority_placements` rows (with real positive IDs) before live
 * verification runs. Never overwrites existing canonical rows.
 */
export async function materializeLegacyDirectorySubmissionsForSite(
  db: DBOrTx,
  orgId: string,
  siteId: number,
  siteDomain: string,
): Promise<void> {
  if (typeof (db as { execute?: unknown }).execute !== 'function') return;
  const targetUrlsJson = JSON.stringify(siteDomain ? [`https://${siteDomain}`] : []);
  await db.execute(sql`
    INSERT INTO site_authority_placements (
      org_id,
      site_id,
      placement_key,
      kind,
      source_domain,
      title,
      listing_url,
      target_urls,
      status,
      link_rel,
      directory_id,
      utm_campaign_id,
      badge_required,
      notes,
      submitted_at,
      live_at,
      created_at,
      updated_at
    )
    SELECT
      ${orgId}::text,
      sds.site_id,
      'directory:' || regexp_replace(lower(regexp_replace(d.homepage_url, '^https?://(www\.)?', '')), '/.*$', ''),
      CASE WHEN d.kind IN ('registry', 'article', 'directory') THEN d.kind ELSE 'directory' END,
      regexp_replace(lower(regexp_replace(d.homepage_url, '^https?://(www\.)?', '')), '/.*$', ''),
      d.name,
      sds.listing_url,
      ${targetUrlsJson}::jsonb,
      CASE
        WHEN sds.status IN ('submitted', 'live', 'rejected') THEN sds.status
        ELSE 'submitted'
      END,
      'unknown',
      sds.directory_id,
      sds.utm_campaign_id,
      COALESCE(d.badge_required, false),
      sds.notes,
      COALESCE(sds.submitted_at, sds.created_at, now()),
      CASE
        WHEN sds.status = 'live' THEN COALESCE(sds.updated_at, sds.submitted_at, sds.created_at, now())
        ELSE NULL
      END,
      COALESCE(sds.created_at, now()),
      COALESCE(sds.updated_at, now())
    FROM site_directory_submissions sds
    INNER JOIN directories d ON d.id = sds.directory_id
    WHERE sds.site_id = ${siteId}
      AND sds.status IN ('submitted', 'live', 'rejected')
      AND NOT EXISTS (
        SELECT 1 FROM site_authority_placements sap
        WHERE sap.site_id = sds.site_id
          AND sap.directory_id = sds.directory_id
      )
    ON CONFLICT (site_id, placement_key) DO NOTHING
  `);
}

/**
 * Run bounded live HTML + 1-hop redirect verification on placements for a site
 * using an explicit DB handle and verified orgId. Safe for inbound webhook tails
 * and scheduled cron runs without requiring a request-bound TenantDB.
 */
export async function verifySiteAuthorityPlacementsLiveWithDb(
  db: DBOrTx,
  orgId: string,
  siteId: number,
  options: VerifySiteAuthorityPlacementsOptions = {},
): Promise<{ verifiedCount: number; liveCount: number; lostCount: number }> {
  const [site] = await db
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
    .limit(1);
  if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');

  const hasExplicitIds = options.placementIds !== undefined;
  const validPlacementIds = hasExplicitIds
    ? options.placementIds!.filter((id) => Number.isInteger(id) && id > 0)
    : [];
  if (hasExplicitIds && validPlacementIds.length === 0) {
    return { verifiedCount: 0, liveCount: 0, lostCount: 0 };
  }

  const eligibleStatuses: readonly AuthorityPlacementStatus[] =
    options.allowedStatuses && options.allowedStatuses.length > 0
      ? options.allowedStatuses.filter((s) => s !== 'rejected' && s !== 'planned')
      : hasExplicitIds
        ? EXPLICIT_VERIFY_ALLOWED_STATUSES
        : VERIFY_ELIGIBLE_STATUSES;
  if (eligibleStatuses.length === 0) {
    return { verifiedCount: 0, liveCount: 0, lostCount: 0 };
  }
  const eligibleStatusSet = new Set<AuthorityPlacementStatus>(eligibleStatuses);

  // Materialize any legacy-only site_directory_submissions rows before site-wide verify
  // so legacy records receive canonical positive IDs and participate in verification.
  if (!hasExplicitIds) {
    await materializeLegacyDirectorySubmissionsForSite(db, orgId, siteId, site.domain);
  }

  const makeVerifyWriteGuard = (placementId: number) =>
    and(
      eq(siteAuthorityPlacements.id, placementId),
      eq(siteAuthorityPlacements.orgId, orgId),
      eq(siteAuthorityPlacements.siteId, siteId),
      inArray(siteAuthorityPlacements.status, [...eligibleStatuses]),
    );

  const conditions = [
    eq(siteAuthorityPlacements.orgId, orgId),
    eq(siteAuthorityPlacements.siteId, siteId),
    isNotNull(siteAuthorityPlacements.listingUrl),
    inArray(siteAuthorityPlacements.status, [...eligibleStatuses]),
  ];
  if (hasExplicitIds) {
    conditions.push(inArray(siteAuthorityPlacements.id, validPlacementIds));
  }

  const rows = await db
    .select()
    .from(siteAuthorityPlacements)
    .where(and(...conditions))
    .orderBy(
      sql`GREATEST(${siteAuthorityPlacements.verifiedAt}, ${siteAuthorityPlacements.updatedAt}) ASC NULLS FIRST`,
      asc(siteAuthorityPlacements.id),
    );

  let verifyTargets = rows.filter(
    (row) =>
      row.id > 0 &&
      Boolean(row.listingUrl?.trim()) &&
      eligibleStatusSet.has(row.status as AuthorityPlacementStatus),
  );
  if (options.maxPlacements != null && options.maxPlacements > 0) {
    verifyTargets = verifyTargets.slice(0, Math.trunc(options.maxPlacements));
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const upsertIssueFn: typeof upsertDetectedOpsIssue =
    options.upsertIssueFn ??
    (async (input, conn) => (await import('@/lib/ops-issues')).upsertDetectedOpsIssue(input, conn));
  const resolveIssueFn: typeof resolveDetectedOpsIssue =
    options.resolveIssueFn ??
    (async (oId, sId, fp, res, conn, at) =>
      (await import('@/lib/ops-issues')).resolveDetectedOpsIssue(oId, sId, fp, res, conn, at));
  const now = options.now ?? new Date();
  const concurrency = Math.max(1, Math.min(4, Math.trunc(options.concurrency ?? 4)));

  let verifiedCount = 0;
  let liveCount = 0;
  let lostCount = 0;

  const queue = [...verifyTargets];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      if (options.signal?.aborted) break;
      const row = queue.shift();
      if (!row || !row.listingUrl) continue;

      const currentStatus = row.status as AuthorityPlacementStatus;
      if (currentStatus === 'rejected') continue;
      const currentLinkRel = row.linkRel as AuthorityPlacementLinkRel;
      const currentMisses = Number(row.consecutiveVerifyMisses ?? 0);

      try {
        const { response, finalUrl } = await fetchListingUrlSafely(
          row.listingUrl,
          fetchFn,
          options.lookup,
          options.signal,
        );
        if (options.signal?.aborted) {
          await response.body?.cancel().catch(() => undefined);
          break;
        }

        if (response.status === 404 || response.status === 410) {
          await response.body?.cancel().catch(() => undefined);
          const evaluated = evaluatePlacementVerificationOutcome({
            currentStatus,
            currentLinkRel,
            currentConsecutiveMisses: currentMisses,
            outcome: { kind: 'miss', verifyStatus: 'http_error', httpCode: response.status },
          });
          const updatedRows = await db
            .update(siteAuthorityPlacements)
            .set({
              status: evaluated.nextStatus,
              lastVerifyStatus: evaluated.lastVerifyStatus,
              lastVerifyHttpCode: evaluated.lastVerifyHttpCode,
              consecutiveVerifyMisses: evaluated.nextConsecutiveMisses,
              verifiedAt: sql`GREATEST(COALESCE(${siteAuthorityPlacements.verifiedAt}, now()), ${siteAuthorityPlacements.updatedAt}, now())`,
              updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
            })
            .where(makeVerifyWriteGuard(row.id))
            .returning({ id: siteAuthorityPlacements.id });

          if (updatedRows.length === 0) {
            continue;
          }

          if (evaluated.downgradedToLost) {
            await reportPlacementRegressionIssue({
              db,
              orgId,
              siteId,
              siteDomain: site.domain,
              row,
              regression: 'live_to_lost',
              nextStatus: evaluated.nextStatus,
              nextLinkRel: evaluated.nextLinkRel,
              lastVerifyStatus: evaluated.lastVerifyStatus,
              lastVerifyHttpCode: evaluated.lastVerifyHttpCode,
              consecutiveVerifyMisses: evaluated.nextConsecutiveMisses,
              upsertIssueFn,
              now,
            });
          }

          verifiedCount += 1;
          if (evaluated.nextStatus === 'lost') lostCount += 1;
          continue;
        }

        if (!response.ok) {
          const cfBlocked = isCloudflareBlockResponse(response);
          let bodyChallenge = false;
          if (!cfBlocked && (response.status === 403 || response.status === 503)) {
            const { html } = await readHtmlBounded(response, 32 * 1024);
            bodyChallenge = isCloudflareChallengeHtml(html);
          } else {
            await response.body?.cancel().catch(() => undefined);
          }
          const transientStatus: AuthorityPlacementVerifyStatus =
            cfBlocked || bodyChallenge ? 'cf_blocked' : 'http_error';
          await db
            .update(siteAuthorityPlacements)
            .set({
              lastVerifyStatus: transientStatus,
              lastVerifyHttpCode: response.status,
              updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
            })
            .where(makeVerifyWriteGuard(row.id))
            .returning({ id: siteAuthorityPlacements.id });
          continue;
        }

        const { html, truncated } = await readHtmlBounded(response);
        if (options.signal?.aborted) break;

        const targetUrls = Array.isArray(row.targetUrls)
          ? row.targetUrls.filter((u): u is string => typeof u === 'string')
          : [`https://${site.domain}`];

        let matched = false;
        let resolvedLinkRel: AuthorityPlacementLinkRel = currentLinkRel;
        let redirectTransient: OutboundRedirectTransientFailure | null = null;
        const contentType = response.headers.get('content-type');

        if (isJsonContentType(contentType)) {
          const jsonCheck = verifyPlacementJsonLinks({
            body: html,
            siteDomain: site.domain,
            targetUrls,
            currentLinkRel,
          });
          if (jsonCheck.matched) {
            matched = true;
            resolvedLinkRel = jsonCheck.linkRel;
          } else if (truncated || jsonCheck.incomplete) {
            // Partial, malformed, or budget-limited JSON cannot prove the link is absent;
            // advance updatedAt so scheduling rotates without incrementing misses or downgrading.
            await db
              .update(siteAuthorityPlacements)
              .set({
                updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, ${now.toISOString()}::timestamptz)`,
              })
              .where(makeVerifyWriteGuard(row.id))
              .returning({ id: siteAuthorityPlacements.id });
            continue;
          }
        } else {
          if (isCloudflareChallengeHtml(html)) {
            await db
              .update(siteAuthorityPlacements)
              .set({
                lastVerifyStatus: 'cf_blocked',
                lastVerifyHttpCode: response.status,
                updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
              })
              .where(makeVerifyWriteGuard(row.id))
              .returning({ id: siteAuthorityPlacements.id });
            continue;
          }

          const staticCheck = verifyPlacementHtmlLinks({
            html,
            listingUrl: finalUrl,
            siteDomain: site.domain,
            targetUrls,
            currentStatus,
            currentLinkRel,
          });

          if (staticCheck.matched) {
            matched = true;
            resolvedLinkRel = staticCheck.linkRel;
          } else if (!truncated) {
            const redirectCheck = await verifyOutboundRedirectLinks({
              html,
              listingUrl: finalUrl,
              siteDomain: site.domain,
              targetUrls,
              fetchFn,
              lookup: options.lookup,
              signal: options.signal,
            });
            if (options.signal?.aborted) break;
            if (redirectCheck.matched) {
              matched = true;
              resolvedLinkRel = redirectCheck.linkRel;
            } else if (redirectCheck.transient) {
              redirectTransient = redirectCheck.transient;
            }
          }

          if (!matched && (truncated || staticCheck.incomplete)) {
            // Partial HTML beyond 2 MiB or budget-exhausted embedded JSON cannot prove
            // the link is absent; keep existing state untouched and rotate scheduling.
            if (staticCheck.incomplete) {
              await db
                .update(siteAuthorityPlacements)
                .set({
                  updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, ${now.toISOString()}::timestamptz)`,
                })
                .where(makeVerifyWriteGuard(row.id))
                .returning({ id: siteAuthorityPlacements.id });
            }
            continue;
          }

          if (!matched && redirectTransient) {
            // Transient failure on 1-hop outbound redirect probe (timeout, network error, 403/429, 5xx):
            // record telemetry without incrementing consecutiveVerifyMisses or downgrading live -> lost.
            await db
              .update(siteAuthorityPlacements)
              .set({
                lastVerifyStatus: redirectTransient.verifyStatus,
                lastVerifyHttpCode: redirectTransient.httpCode,
                updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
              })
              .where(makeVerifyWriteGuard(row.id))
              .returning({ id: siteAuthorityPlacements.id });
            continue;
          }

          if (!matched && isJsRenderedSpaShell(html, finalUrl)) {
            // Client-rendered SPA or iframe shell cannot prove the link is absent from raw HTML:
            // record non-fatal telemetry and advance updatedAt so scheduling rotates without
            // incrementing misses or downgrading live -> lost.
            await db
              .update(siteAuthorityPlacements)
              .set({
                lastVerifyStatus: 'js_rendered',
                lastVerifyHttpCode: response.status,
                updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, ${now.toISOString()}::timestamptz)`,
              })
              .where(makeVerifyWriteGuard(row.id))
              .returning({ id: siteAuthorityPlacements.id });
            continue;
          }
        }

        const evaluated = evaluatePlacementVerificationOutcome({
          currentStatus,
          currentLinkRel,
          currentConsecutiveMisses: currentMisses,
          outcome: matched
            ? { kind: 'matched', linkRel: resolvedLinkRel, httpCode: response.status }
            : { kind: 'miss', verifyStatus: 'missing_link', httpCode: response.status },
        });

        const updatedRows = await db
          .update(siteAuthorityPlacements)
          .set({
            status: evaluated.nextStatus,
            linkRel: evaluated.nextLinkRel,
            lastVerifyStatus: evaluated.lastVerifyStatus,
            lastVerifyHttpCode: evaluated.lastVerifyHttpCode,
            consecutiveVerifyMisses: evaluated.nextConsecutiveMisses,
            ...(evaluated.nextStatus === 'live'
              ? {
                  liveAt: sql`COALESCE(${siteAuthorityPlacements.liveAt}, ${now.toISOString()}::timestamptz)`,
                }
              : {}),
            verifiedAt: sql`GREATEST(COALESCE(${siteAuthorityPlacements.verifiedAt}, now()), ${siteAuthorityPlacements.updatedAt}, now())`,
            updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
          })
          .where(makeVerifyWriteGuard(row.id))
          .returning({ id: siteAuthorityPlacements.id });

        if (updatedRows.length === 0) {
          continue;
        }

        if (row.kind === 'directory' && row.directoryId && evaluated.nextStatus === 'live') {
          await db
            .update(siteDirectorySubmissions)
            .set({
              status: 'live',
              updatedAt: sql`GREATEST(${siteDirectorySubmissions.updatedAt}, now())`,
            })
            .where(
              and(
                eq(siteDirectorySubmissions.siteId, siteId),
                eq(siteDirectorySubmissions.directoryId, row.directoryId),
                ne(siteDirectorySubmissions.status, 'rejected'),
              ),
            );
        }

        if (evaluated.downgradedToLost) {
          await reportPlacementRegressionIssue({
            db,
            orgId,
            siteId,
            siteDomain: site.domain,
            row,
            regression: 'live_to_lost',
            nextStatus: evaluated.nextStatus,
            nextLinkRel: evaluated.nextLinkRel,
            lastVerifyStatus: evaluated.lastVerifyStatus,
            lastVerifyHttpCode: evaluated.lastVerifyHttpCode,
            consecutiveVerifyMisses: evaluated.nextConsecutiveMisses,
            upsertIssueFn,
            now,
          });
        } else if (evaluated.relDriftedToNofollow) {
          await reportPlacementRegressionIssue({
            db,
            orgId,
            siteId,
            siteDomain: site.domain,
            row,
            regression: 'dofollow_to_nofollow',
            nextStatus: evaluated.nextStatus,
            nextLinkRel: evaluated.nextLinkRel,
            lastVerifyStatus: evaluated.lastVerifyStatus,
            lastVerifyHttpCode: evaluated.lastVerifyHttpCode,
            consecutiveVerifyMisses: evaluated.nextConsecutiveMisses,
            upsertIssueFn,
            now,
          });
        } else if (matched) {
          // Best-effort auto-resolve if a previously regressed placement recovered.
          await resolveIssueFn(
            orgId,
            siteId,
            `authority_placement_regression:${row.placementKey}:lost`,
            {
              passed: true,
              checked_at: now.toISOString(),
              detail: `Placement verified live on ${row.sourceDomain}.`,
            },
            db,
            now,
          ).catch(() => undefined);
          if (evaluated.nextLinkRel === 'dofollow') {
            await resolveIssueFn(
              orgId,
              siteId,
              `authority_placement_regression:${row.placementKey}:rel_drift`,
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: `Placement verified live with dofollow on ${row.sourceDomain}.`,
              },
              db,
              now,
            ).catch(() => undefined);
          }
        }

        verifiedCount += 1;
        if (matched) liveCount += 1;
        if (evaluated.nextStatus === 'lost') lostCount += 1;
      } catch (err) {
        if (options.signal?.aborted) break;
        // SSRF block, invalid redirect, or network timeout: record telemetry without downgrading.
        const transientStatus: AuthorityPlacementVerifyStatus = isTimeoutError(err)
          ? 'timeout'
          : 'http_error';
        await db
          .update(siteAuthorityPlacements)
          .set({
            lastVerifyStatus: transientStatus,
            lastVerifyHttpCode: null,
            updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
          })
          .where(makeVerifyWriteGuard(row.id))
          .returning({ id: siteAuthorityPlacements.id })
          .catch(() => undefined);
      }
    }
  });

  await Promise.all(workers);
  return { verifiedCount, liveCount, lostCount };
}

export async function verifySiteAuthorityPlacementsLive(
  ctx: TenantScope,
  siteId: number,
  options: VerifySiteAuthorityPlacementsOptions = {},
) {
  await ctx.assertSiteInOrg(siteId);
  return verifySiteAuthorityPlacementsLiveWithDb(ctx.db, ctx.orgId, siteId, options);
}

/**
 * Staggered, bounded daily cron sweep across active sites that hold verifiable
 * authority placements (listing_url IS NOT NULL and status IN ('submitted','needs_verification','live')).
 */
export async function runScheduledAuthorityPlacementsVerify(
  db: DBOrTx,
  options: {
    maxSites?: number;
    maxPlacementsPerSite?: number;
    siteDelayMs?: number;
    siteTimeoutMs?: number;
    fetchImpl?: typeof fetch;
    lookup?: LookupFn;
  } = {},
): Promise<ScheduledAuthorityVerifyResult> {
  const maxSites = Math.max(1, Math.min(200, Math.trunc(options.maxSites ?? 50)));
  const maxPlacementsPerSite = Math.max(
    1,
    Math.min(100, Math.trunc(options.maxPlacementsPerSite ?? 40)),
  );
  const siteDelayMs = Math.max(0, Math.trunc(options.siteDelayMs ?? 500));
  const siteTimeoutMs = Math.max(50, Math.trunc(options.siteTimeoutMs ?? 45_000));

  const targetSites = await db
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      oldestVerifiedAt: sql<Date | null>`MIN(GREATEST(${siteAuthorityPlacements.verifiedAt}, ${siteAuthorityPlacements.updatedAt}))`,
    })
    .from(siteAuthorityPlacements)
    .innerJoin(
      sites,
      and(
        eq(sites.id, siteAuthorityPlacements.siteId),
        eq(sites.orgId, siteAuthorityPlacements.orgId),
      ),
    )
    .where(
      and(
        isNull(sites.archivedAt),
        isNotNull(sites.orgId),
        isNotNull(siteAuthorityPlacements.listingUrl),
        inArray(siteAuthorityPlacements.status, ['submitted', 'needs_verification', 'live']),
      ),
    )
    .groupBy(sites.id, sites.orgId)
    .orderBy(
      sql`MIN(GREATEST(${siteAuthorityPlacements.verifiedAt}, ${siteAuthorityPlacements.updatedAt})) ASC NULLS FIRST`,
      asc(sites.id),
    )
    .limit(maxSites);

  const result: ScheduledAuthorityVerifyResult = {
    sitesChecked: 0,
    placementsVerified: 0,
    liveCount: 0,
    lostCount: 0,
    sitesFailed: 0,
  };

  for (let i = 0; i < targetSites.length; i += 1) {
    const target = targetSites[i]!;
    if (!target.orgId) continue;
    if (i > 0 && siteDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, siteDelayMs));
    }

    result.sitesChecked += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const siteController = new AbortController();
    try {
      const stats = await Promise.race([
        verifySiteAuthorityPlacementsLiveWithDb(db, target.orgId, target.siteId, {
          concurrency: 2,
          maxPlacements: maxPlacementsPerSite,
          allowedStatuses: VERIFY_ELIGIBLE_STATUSES,
          signal: siteController.signal,
          fetchImpl: options.fetchImpl,
          lookup: options.lookup,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error('site_verify_timeout');
            siteController.abort(timeoutErr);
            reject(timeoutErr);
          }, siteTimeoutMs);
        }),
      ]);
      result.placementsVerified += stats.verifiedCount;
      result.liveCount += stats.liveCount;
      result.lostCount += stats.lostCount;
    } catch {
      result.sitesFailed += 1;
    } finally {
      if (timer) clearTimeout(timer);
      if (!siteController.signal.aborted) {
        siteController.abort();
      }
    }
  }

  return result;
}

function statusSortRank(status: string): number {
  switch (status) {
    case 'live':
      return 0;
    case 'needs_verification':
      return 1;
    case 'submitted':
      return 2;
    case 'planned':
      return 3;
    case 'lost':
      return 4;
    default:
      return 5;
  }
}

function asDirectoryKind(raw: string | null | undefined): AuthorityPlacementKind {
  if (raw === 'registry' || raw === 'article' || raw === 'directory') return raw;
  return 'directory';
}

function asExpectedLinkRel(raw: string | null | undefined): AuthorityPlacementLinkRel | null {
  if (raw === 'dofollow' || raw === 'nofollow' || raw === 'unknown') return raw;
  return null;
}

export async function listSiteAuthorityPlacements(
  ctx: TenantScope,
  siteId: number,
  options: {
    readOnly?: boolean;
    shareLink?: boolean;
    includeSiblingChannels?: boolean;
    includeRevenue?: boolean;
    includeInternalNotes?: boolean;
  } = {},
): Promise<AuthorityPlacementsOverview> {
  await ctx.assertSiteInOrg(siteId);

  const isShareLink = Boolean(options.shareLink);
  const includeRevenue = options.includeRevenue ?? !isShareLink;
  const includeInternalNotes = options.includeInternalNotes ?? !isShareLink;

  const [site] = await ctx.db
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, ctx.orgId)))
    .limit(1);
  if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');

  // Pure read-only GET: never mutate Postgres on read.
  const [storedRows, legacySubs, latestSnapRows] = await Promise.all([
    ctx.db
      .select()
      .from(siteAuthorityPlacements)
      .where(
        and(
          eq(siteAuthorityPlacements.orgId, ctx.orgId),
          eq(siteAuthorityPlacements.siteId, siteId),
        ),
      ),
    ctx.db
      .select({
        submission: siteDirectorySubmissions,
        directory: directories,
      })
      .from(siteDirectorySubmissions)
      .innerJoin(directories, eq(siteDirectorySubmissions.directoryId, directories.id))
      .where(
        and(
          eq(siteDirectorySubmissions.siteId, siteId),
          inArray(siteDirectorySubmissions.status, ['planned', 'submitted', 'live', 'rejected']),
        ),
      )
      .orderBy(desc(siteDirectorySubmissions.updatedAt), desc(siteDirectorySubmissions.id)),
    ctx.db
      .select({ summary: siteAuthoritySnapshots.summary })
      .from(siteAuthoritySnapshots)
      .where(
        and(eq(siteAuthoritySnapshots.orgId, ctx.orgId), eq(siteAuthoritySnapshots.siteId, siteId)),
      )
      .orderBy(desc(siteAuthoritySnapshots.weekStart))
      .limit(1),
  ]);

  // Read-only in-memory merge of legacy site_directory_submissions without mutating DB.
  type MergedPlacementRow = Omit<typeof siteAuthorityPlacements.$inferSelect, 'id'> & {
    id: number | null;
  };
  const byKey = new Map<string, MergedPlacementRow>(
    storedRows.map((r) => [r.placementKey, { ...r }]),
  );
  const keysByDirectoryId = new Map<number, Set<string>>();
  for (const r of storedRows) {
    if (r.directoryId == null) continue;
    let keys = keysByDirectoryId.get(r.directoryId);
    if (!keys) {
      keys = new Set<string>();
      keysByDirectoryId.set(r.directoryId, keys);
    }
    keys.add(r.placementKey);
  }

  const seenLegacyKeys = new Set<string>();
  for (const { submission: sds, directory: d } of legacySubs) {
    const sourceDomain = normalizeSourceDomain(d.homepageUrl);
    if (!sourceDomain) continue;
    const placementKey = `directory:${sourceDomain}`;
    if (seenLegacyKeys.has(placementKey)) continue;
    seenLegacyKeys.add(placementKey);

    const sdsStatus: AuthorityPlacementStatus =
      sds.status === 'live' || sds.status === 'rejected' || sds.status === 'planned'
        ? sds.status
        : 'submitted';
    const sdsUpdatedAt = sds.updatedAt ?? sds.createdAt ?? new Date();
    const sdsCreatedAt = sds.createdAt ?? sdsUpdatedAt;
    const sdsSubmittedAt = sds.submittedAt ?? sdsCreatedAt;

    const existing = byKey.get(placementKey);
    if (!existing) {
      if (sdsStatus === 'planned') continue;
      const otherKeys = keysByDirectoryId.get(sds.directoryId);
      if (otherKeys && [...otherKeys].some((k) => k !== placementKey)) continue;
      byKey.set(placementKey, {
        id: null,
        orgId: ctx.orgId,
        siteId,
        placementKey,
        kind: asDirectoryKind(d.kind),
        sourceDomain,
        title: d.name,
        listingUrl: sds.listingUrl ?? null,
        targetUrls: [`https://${site.domain}`],
        status: sdsStatus,
        linkRel: 'unknown',
        directoryId: sds.directoryId,
        utmCampaignId: sds.utmCampaignId ?? null,
        costCents: null,
        badgeRequired: Boolean(d.badgeRequired),
        followUpAt: null,
        ownerChannel: null,
        inboxThreadId: null,
        lastVerifyStatus: null,
        lastVerifyHttpCode: null,
        consecutiveVerifyMisses: 0,
        notes: sds.notes ?? null,
        submittedAt: sdsSubmittedAt,
        verifiedAt: null,
        liveAt: sdsStatus === 'live' ? sdsUpdatedAt : null,
        createdAt: sdsCreatedAt,
        updatedAt: sdsUpdatedAt,
      });
    } else {
      existing.directoryId = existing.directoryId ?? sds.directoryId;
      existing.utmCampaignId = existing.utmCampaignId ?? sds.utmCampaignId ?? null;
      if (existing.updatedAt.getTime() < sdsUpdatedAt.getTime()) {
        existing.listingUrl = sds.listingUrl ?? existing.listingUrl;
        existing.notes = sds.notes ?? existing.notes;
        const verifiedBound = existing.verifiedAt ?? existing.updatedAt;
        // Never lossily collapse a verified 'lost' or 'needs_verification' status back to 'submitted'.
        const wouldCollapseLost =
          (existing.status === 'lost' || existing.status === 'needs_verification') &&
          sdsStatus === 'submitted';
        if (!wouldCollapseLost && sdsUpdatedAt.getTime() > verifiedBound.getTime()) {
          existing.status = sdsStatus;
        }
        existing.updatedAt = sdsUpdatedAt;
      }
    }
  }

  const rows = Array.from(byKey.values()).sort(
    (a, b) =>
      statusSortRank(a.status) - statusSortRank(b.status) ||
      b.submittedAt.getTime() - a.submittedAt.getTime() ||
      (b.id ?? 0) - (a.id ?? 0) ||
      a.placementKey.localeCompare(b.placementKey),
  );

  const indexedDomains = extractIndexedSnapshotDomains(latestSnapRows[0]?.summary);

  const referencedCampaignIds = Array.from(
    new Set(rows.map((r) => r.utmCampaignId).filter((id): id is number => id != null)),
  );

  const [referralRows, conversionRows, allDirs, campaignRows] = await Promise.all([
    ctx.exec<{
      ref_domain: string | null;
      utm_source: string | null;
      utm_medium: string | null;
      utm_campaign: string | null;
      sessions: number;
    }>(sql`
      SELECT
        regexp_replace(lower(COALESCE(referrer_domain, '')), '^www\\.', '') AS ref_domain,
        lower(COALESCE(utm_source, '')) AS utm_source,
        lower(COALESCE(utm_medium, '')) AS utm_medium,
        lower(COALESCE(utm_campaign, '')) AS utm_campaign,
        COUNT(*)::int AS sessions
      FROM sessions
      WHERE site_id = ${siteId}
        AND started_at >= now() - interval '28 days'
        AND (referrer_domain IS NOT NULL OR utm_source IS NOT NULL)
      GROUP BY 1, 2, 3, 4
    `),
    includeRevenue
      ? ctx.exec<{
          ref_domain: string | null;
          utm_source: string | null;
          utm_medium: string | null;
          utm_campaign: string | null;
          conversions: number;
          revenue_cents: number | string;
        }>(sql`
          SELECT
            regexp_replace(lower(COALESCE(sc.first_referrer_domain, '')), '^www\\.', '') AS ref_domain,
            lower(COALESCE(sc.first_utm_source, '')) AS utm_source,
            lower(COALESCE(sc.first_utm_medium, '')) AS utm_medium,
            lower(COALESCE(sc.first_utm_campaign, '')) AS utm_campaign,
            COUNT(*)::int AS conversions,
            COALESCE(SUM(ch.amount_cents), 0)::bigint AS revenue_cents
          FROM stripe_charges ch
          INNER JOIN sites s
            ON s.id = ch.site_id AND s.org_id = ${ctx.orgId}
          INNER JOIN stripe_customers sc
            ON sc.site_id = ch.site_id
           AND sc.stripe_customer_id = ch.stripe_customer_id
          WHERE ch.site_id = ${siteId}
            AND ch.status = 'succeeded'
            AND ch.captured_at >= now() - interval '28 days'
            AND (sc.first_referrer_domain IS NOT NULL OR sc.first_utm_source IS NOT NULL)
          GROUP BY 1, 2, 3, 4
        `)
      : Promise.resolve([]),
    ctx.db.select().from(directories),
    referencedCampaignIds.length > 0
      ? ctx.db
          .select({
            id: campaigns.id,
            utmSource: campaigns.utmSource,
            utmMedium: campaigns.utmMedium,
            utmCampaign: campaigns.utmCampaign,
          })
          .from(campaigns)
          .where(and(eq(campaigns.siteId, siteId), inArray(campaigns.id, referencedCampaignIds)))
      : Promise.resolve([]),
  ]);

  const activeDirs = allDirs.filter((d) => d.isActive);
  const inactiveDirDomains = new Set<string>();
  const dirByDomain = new Map<string, typeof directories.$inferSelect>();
  const dirById = new Map<number, typeof directories.$inferSelect>();
  for (const d of allDirs) {
    const dom = normalizeSourceDomain(d.homepageUrl);
    if (!dom) continue;
    if (d.isActive) {
      dirByDomain.set(dom, d);
      dirById.set(d.id, d);
    } else {
      inactiveDirDomains.add(dom);
    }
  }

  const campaignsById = new Map<number, AttributionCampaign>(
    campaignRows.map((c): [number, AttributionCampaign] => [c.id, c]),
  );

  const sessionBuckets: AttributionSessionBucket[] = referralRows
    .map((r) => ({
      refDomain: (r.ref_domain ?? '').trim().toLowerCase(),
      utmSource: (r.utm_source ?? '').trim().toLowerCase(),
      utmMedium: (r.utm_medium ?? '').trim().toLowerCase(),
      utmCampaign: (r.utm_campaign ?? '').trim().toLowerCase(),
      sessions: Number(r.sessions ?? 0),
    }))
    .filter((b) => b.sessions > 0);

  const conversionBuckets: AttributionConversionBucket[] = conversionRows
    .map((r) => ({
      refDomain: (r.ref_domain ?? '').trim().toLowerCase(),
      utmSource: (r.utm_source ?? '').trim().toLowerCase(),
      utmMedium: (r.utm_medium ?? '').trim().toLowerCase(),
      utmCampaign: (r.utm_campaign ?? '').trim().toLowerCase(),
      conversions: Number(r.conversions ?? 0),
      revenueCents: Number(r.revenue_cents ?? 0),
    }))
    .filter((b) => b.conversions > 0 || b.revenueCents > 0);

  const attribution = computePlacementAttributionMetrics({
    placements: rows.map((r) => {
      const dom = normalizeSourceDomain(r.sourceDomain);
      const dir = r.directoryId ? dirById.get(r.directoryId) : dirByDomain.get(dom);
      return {
        id: r.placementKey,
        sourceDomain: dom,
        utmCampaignId: r.utmCampaignId ?? null,
        directorySlug: dir?.slug ?? null,
      };
    }),
    campaignsById,
    sessionBuckets,
    conversionBuckets,
  });

  // Sibling site placement coverage across this workspace + curated catalog for Unclaimed view.
  // Share-link and site-constrained callers only see the public curated catalog, never sibling-site state.
  const includeSiblings = options.includeSiblingChannels ?? !options.readOnly;
  const siblingAggRows = includeSiblings
    ? await ctx.exec<{
        source_domain: string;
        kind: AuthorityPlacementKind;
        title: string;
        claimed_sites: number;
        live_sites: number;
        any_dofollow: boolean;
      }>(sql`
        SELECT
          source_domain,
          (ARRAY_AGG(kind ORDER BY id DESC))[1] AS kind,
          (ARRAY_AGG(title ORDER BY id DESC))[1] AS title,
          COUNT(DISTINCT site_id) FILTER (WHERE status IN ('submitted', 'needs_verification', 'live'))::int AS claimed_sites,
          COUNT(DISTINCT site_id) FILTER (WHERE status = 'live')::int AS live_sites,
          BOOL_OR(link_rel = 'dofollow') AS any_dofollow
        FROM site_authority_placements
        WHERE org_id = ${ctx.orgId}
          AND site_id <> ${siteId}
        GROUP BY source_domain
      `)
    : [];
  const siblingByDomain = new Map(siblingAggRows.map((r) => [r.source_domain, r]));

  const claimedDomainsOnThisSite = new Set(
    rows.map((r) => normalizeSourceDomain(r.sourceDomain)).filter(Boolean),
  );

  const candidateMap = new Map<string, AuthorityUnclaimedChannel>();
  for (const ch of CURATED_NON_DIRECTORY_CHANNELS) {
    const sibling = siblingByDomain.get(ch.sourceDomain);
    candidateMap.set(ch.sourceDomain, {
      kind: ch.kind,
      sourceDomain: ch.sourceDomain,
      name: ch.name,
      submissionUrl: ch.submissionUrl,
      category: ch.category,
      expectedLinkRel: ch.expectedLinkRel,
      defaultCostCents: null,
      badgeRequired: false,
      drEstimate: null,
      claimedBySiteCount: Number(sibling?.claimed_sites ?? 0),
      liveOnSiteCount: Number(sibling?.live_sites ?? 0),
    });
  }

  for (const [dom, d] of dirByDomain.entries()) {
    const sibling = siblingByDomain.get(dom);
    const catalogExpectedRel = asExpectedLinkRel(d.expectedLinkRel);
    const isCurated =
      CURATED_NO_BADGE_DIRECTORY_DOMAINS.has(dom) ||
      (catalogExpectedRel !== null && !d.badgeRequired);
    if (!isCurated && !sibling) continue;

    // Prefer directories catalog columns over hardcoded TS maps; verified dofollow persists cleanly.
    const expectedLinkRel: AuthorityPlacementLinkRel =
      catalogExpectedRel ??
      (sibling?.any_dofollow ? 'dofollow' : isCurated ? 'dofollow' : 'unknown');

    candidateMap.set(dom, {
      kind: asDirectoryKind(d.kind),
      sourceDomain: dom,
      name: d.name,
      submissionUrl: d.submissionUrl ?? d.homepageUrl,
      category: d.category ?? 'Directory',
      expectedLinkRel,
      defaultCostCents: d.defaultCostCents ?? null,
      badgeRequired: Boolean(d.badgeRequired),
      drEstimate: d.drEstimate ?? null,
      claimedBySiteCount: Number(sibling?.claimed_sites ?? 0),
      liveOnSiteCount: Number(sibling?.live_sites ?? 0),
    });
  }

  for (const [dom, sibling] of siblingByDomain.entries()) {
    if (candidateMap.has(dom) || inactiveDirDomains.has(dom)) continue;
    if (Number(sibling.claimed_sites ?? 0) <= 0) continue;
    candidateMap.set(dom, {
      kind: sibling.kind ?? 'directory',
      sourceDomain: dom,
      name: sibling.title || dom,
      submissionUrl: `https://${dom}`,
      category:
        sibling.kind === 'registry'
          ? 'Registry'
          : sibling.kind === 'article'
            ? 'Community'
            : 'Directory',
      expectedLinkRel: sibling.any_dofollow ? 'dofollow' : 'unknown',
      defaultCostCents: null,
      badgeRequired: false,
      drEstimate: null,
      claimedBySiteCount: Number(sibling.claimed_sites ?? 0),
      liveOnSiteCount: Number(sibling.live_sites ?? 0),
    });
  }

  const unclaimedChannels = Array.from(candidateMap.values())
    .filter((ch) => !claimedDomainsOnThisSite.has(ch.sourceDomain))
    .sort(
      (a, b) =>
        b.claimedBySiteCount - a.claimedBySiteCount ||
        b.liveOnSiteCount - a.liveOnSiteCount ||
        a.name.localeCompare(b.name),
    );

  const placements: AuthorityPlacementRecord[] = rows.map((r) => {
    const domain = normalizeSourceDomain(r.sourceDomain);
    const metrics = attribution.byPlacementId.get(r.placementKey) ?? {
      referralSessions28d: 0,
      conversions28d: 0,
      revenueCents28d: 0,
    };
    const targetUrls = Array.isArray(r.targetUrls)
      ? r.targetUrls.filter((u): u is string => typeof u === 'string')
      : [];
    return {
      id: r.id,
      placementKey: r.placementKey,
      kind: r.kind as AuthorityPlacementKind,
      sourceDomain: domain,
      title: r.title,
      listingUrl: r.listingUrl ?? null,
      targetUrls,
      status: r.status as AuthorityPlacementStatus,
      linkRel: r.linkRel as AuthorityPlacementLinkRel,
      directoryId: r.directoryId ?? null,
      utmCampaignId: r.utmCampaignId ?? null,
      costCents: includeRevenue ? (r.costCents ?? null) : null,
      badgeRequired: Boolean(r.badgeRequired),
      followUpAt: r.followUpAt ? r.followUpAt.toISOString() : null,
      ownerChannel: r.ownerChannel ?? null,
      inboxThreadId: includeInternalNotes ? (r.inboxThreadId ?? null) : null,
      lastVerifyStatus: (r.lastVerifyStatus as AuthorityPlacementVerifyStatus | null) ?? null,
      lastVerifyHttpCode: r.lastVerifyHttpCode ?? null,
      consecutiveVerifyMisses: Number(r.consecutiveVerifyMisses ?? 0),
      notes: includeInternalNotes ? (r.notes ?? null) : null,
      submittedAt: r.submittedAt.toISOString(),
      verifiedAt: r.verifiedAt ? r.verifiedAt.toISOString() : null,
      indexedInSnapshot: indexedDomains.has(domain),
      referralSessions28d: metrics.referralSessions28d,
      conversions28d: includeRevenue ? metrics.conversions28d : 0,
      revenueCents28d: includeRevenue ? metrics.revenueCents28d : 0,
    };
  });

  const planned = placements.filter((p) => p.status === 'planned').length;
  const live = placements.filter((p) => p.status === 'live').length;
  const dofollowLive = placements.filter(
    (p) => p.status === 'live' && p.linkRel === 'dofollow',
  ).length;
  const submitted = placements.filter((p) => p.status === 'submitted').length;
  const needsVerification = placements.filter((p) => p.status === 'needs_verification').length;
  const lost = placements.filter((p) => p.status === 'lost').length;
  const rejected = placements.filter((p) => p.status === 'rejected').length;

  return {
    siteDomain: site.domain,
    placements,
    unclaimedChannels,
    summary: {
      total: placements.length,
      planned,
      live,
      dofollowLive,
      submitted,
      needsVerification,
      lost,
      rejected,
      unclaimed: unclaimedChannels.length,
      referralSessions28d: attribution.totals.referralSessions28d,
      conversions28d: includeRevenue ? attribution.totals.conversions28d : 0,
      revenueCents28d: includeRevenue ? attribution.totals.revenueCents28d : 0,
    },
  };
}

// ── Inbound Email Auto-Sync Contract Helpers (consumed by inbox.ts) ──────

function emailDomainMatchesPlacement(emailDomain: string, placementDomain: string): boolean {
  if (!emailDomain || !placementDomain) return false;
  if (GENERIC_MAIL_PROVIDER_DOMAINS.has(emailDomain)) return false;
  return emailDomain === placementDomain || emailDomain.endsWith(`.${placementDomain}`);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsPlacement(
  lowerText: string,
  placement: { sourceDomain: string; title: string },
): boolean {
  if (!lowerText) return false;
  const domain = normalizeSourceDomain(placement.sourceDomain);
  if (domain && lowerText.includes(domain)) return true;
  const title = placement.title.trim().toLowerCase();
  if (title.length >= 4) {
    const re = new RegExp(`\\b${escapeRegExp(title)}\\b`, 'i');
    if (re.test(lowerText)) return true;
  }
  return false;
}

/**
 * Pure read-only lookup matching an inbound email (by sender domain, Reply-To domain,
 * or payment receipt body text) against active authority placements for a site.
 */
export async function findActivePlacementsBySenderDomain(
  db: DBOrTx,
  input: FindActivePlacementsBySenderDomainInput,
): Promise<ActivePlacementMatch[]> {
  const senderDom = input.senderDomain ? normalizeSourceDomain(input.senderDomain) : '';
  const replyToDom = input.replyToDomain ? normalizeSourceDomain(input.replyToDomain) : '';
  const receiptTextLower = (input.receiptText ?? '').trim().toLowerCase();

  if (!senderDom && !replyToDom && !receiptTextLower) return [];

  let orgId = input.orgId ?? null;
  if (!orgId) {
    const [siteRow] = await db
      .select({ orgId: sites.orgId })
      .from(sites)
      .where(eq(sites.id, input.siteId))
      .limit(1);
    orgId = siteRow?.orgId ?? null;
  }
  if (!orgId) return [];

  const activeRows = await db
    .select()
    .from(siteAuthorityPlacements)
    .where(
      and(
        eq(siteAuthorityPlacements.orgId, orgId),
        eq(siteAuthorityPlacements.siteId, input.siteId),
        inArray(siteAuthorityPlacements.status, [...ACTIVE_PLACEMENT_STATUSES]),
      ),
    )
    .orderBy(desc(siteAuthorityPlacements.updatedAt), desc(siteAuthorityPlacements.id));

  const matches: ActivePlacementMatch[] = [];
  for (const row of activeRows) {
    const placementDom = normalizeSourceDomain(row.sourceDomain);
    if (!placementDom) continue;

    let matchedBy: ActivePlacementMatch['matchedBy'] | null = null;
    if (emailDomainMatchesPlacement(senderDom, placementDom)) {
      matchedBy = 'sender_domain';
    } else if (emailDomainMatchesPlacement(replyToDom, placementDom)) {
      matchedBy = 'reply_to_domain';
    } else if (receiptTextLower && textMentionsPlacement(receiptTextLower, row)) {
      matchedBy = 'text_mention';
    }

    if (!matchedBy) continue;
    matches.push({
      id: row.id,
      orgId: row.orgId,
      siteId: row.siteId,
      placementKey: row.placementKey,
      kind: row.kind as AuthorityPlacementKind,
      sourceDomain: placementDom,
      title: row.title,
      listingUrl: row.listingUrl ?? null,
      status: row.status as AuthorityPlacementStatus,
      linkRel: row.linkRel as AuthorityPlacementLinkRel,
      costCents: row.costCents ?? null,
      inboxThreadId: row.inboxThreadId ?? null,
      notes: row.notes ?? null,
      matchedBy,
    });
  }

  return matches;
}

/**
 * Apply deterministic inbound email transitions to a matched placement:
 * - Always stamps `inbox_thread_id`.
 * - Optionally transitions status (`needs_verification` from planned/submitted, or `rejected`).
 * - Optionally stores a validated same-domain `candidateListingUrl`.
 * - Optionally fills `cost_cents` ONLY if currently unset (never overwrites).
 * - Optionally appends a deduplicated note line.
 */
export async function applyInboundPlacementTransition(
  db: DBOrTx,
  input: ApplyInboundPlacementTransitionInput,
): Promise<ApplyInboundPlacementTransitionResult> {
  let orgId = input.orgId ?? null;
  if (!orgId) {
    const [siteRow] = await db
      .select({ orgId: sites.orgId })
      .from(sites)
      .where(eq(sites.id, input.siteId))
      .limit(1);
    orgId = siteRow?.orgId ?? null;
  }
  if (!orgId) return { updated: false, placement: null };

  const [existing] = await db
    .select()
    .from(siteAuthorityPlacements)
    .where(
      and(
        eq(siteAuthorityPlacements.id, input.placementId),
        eq(siteAuthorityPlacements.orgId, orgId),
        eq(siteAuthorityPlacements.siteId, input.siteId),
      ),
    )
    .limit(1);
  if (!existing) return { updated: false, placement: null };

  const currentStatus = existing.status as AuthorityPlacementStatus;
  let nextStatus: AuthorityPlacementStatus = currentStatus;
  if (input.nextStatus === 'needs_verification') {
    if (currentStatus === 'planned' || currentStatus === 'submitted') {
      nextStatus = 'needs_verification';
    }
  } else if (input.nextStatus === 'rejected') {
    nextStatus = 'rejected';
  }

  let nextListingUrl = existing.listingUrl ?? null;
  if (input.candidateListingUrl) {
    try {
      const validated = validateListingUrlSyntax(input.candidateListingUrl.trim());
      const candidateDom = normalizeSourceDomain(validated);
      const placementDom = normalizeSourceDomain(existing.sourceDomain);
      if (
        candidateDom &&
        placementDom &&
        (candidateDom === placementDom || candidateDom.endsWith(`.${placementDom}`))
      ) {
        nextListingUrl = validated;
      }
    } catch {
      // Invalid or internal URL from untrusted email body: ignore safely.
    }
  }

  const validCostCents =
    input.costCentsIfUnset != null &&
    Number.isInteger(input.costCentsIfUnset) &&
    input.costCentsIfUnset > 0
      ? input.costCentsIfUnset
      : null;

  let nextNotes = existing.notes ?? null;
  const noteAddition = input.appendNote?.trim();
  if (noteAddition) {
    if (!nextNotes) {
      nextNotes = noteAddition.slice(0, 2000);
    } else if (!nextNotes.includes(noteAddition)) {
      nextNotes = `${nextNotes}\n${noteAddition}`.slice(0, 2000);
    }
  }

  // Omit costCents from the primary update so concurrent manual cost edits are never overwritten.
  const [updated] = await db
    .update(siteAuthorityPlacements)
    .set({
      status: nextStatus,
      listingUrl: nextListingUrl,
      inboxThreadId: input.inboxThreadId,
      notes: nextNotes,
      updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
    })
    .where(
      and(
        eq(siteAuthorityPlacements.id, existing.id),
        eq(siteAuthorityPlacements.orgId, orgId),
        eq(siteAuthorityPlacements.siteId, input.siteId),
      ),
    )
    .returning();

  if (!updated) return { updated: false, placement: null };

  // Atomically fill cost_cents only while cost_cents IS NULL so concurrent edits win cleanly.
  let finalRow = updated;
  if (existing.costCents === null && validCostCents !== null) {
    const [costUpdated] = await db
      .update(siteAuthorityPlacements)
      .set({
        costCents: validCostCents,
        updatedAt: sql`GREATEST(${siteAuthorityPlacements.updatedAt}, now())`,
      })
      .where(
        and(
          eq(siteAuthorityPlacements.id, existing.id),
          eq(siteAuthorityPlacements.orgId, orgId),
          eq(siteAuthorityPlacements.siteId, input.siteId),
          isNull(siteAuthorityPlacements.costCents),
        ),
      )
      .returning();
    if (costUpdated) {
      finalRow = costUpdated;
    }
  }

  if (finalRow.kind === 'directory' && finalRow.directoryId && nextStatus === 'rejected') {
    await db
      .update(siteDirectorySubmissions)
      .set({ status: 'rejected', updatedAt: sql`now()` })
      .where(
        and(
          eq(siteDirectorySubmissions.siteId, input.siteId),
          eq(siteDirectorySubmissions.directoryId, finalRow.directoryId),
        ),
      )
      .catch(() => undefined);
  }

  return {
    updated: true,
    placement: {
      id: finalRow.id,
      placementKey: finalRow.placementKey,
      sourceDomain: normalizeSourceDomain(finalRow.sourceDomain),
      status: finalRow.status as AuthorityPlacementStatus,
      listingUrl: finalRow.listingUrl ?? null,
      costCents: finalRow.costCents ?? null,
      inboxThreadId: finalRow.inboxThreadId ?? null,
      notes: finalRow.notes ?? null,
    },
  };
}

function parseOptionalDate(raw: Date | string | null | undefined): Date | null {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw : null;
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}
