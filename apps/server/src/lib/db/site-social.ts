import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { siteProfiles } from '@/db/schema';
import { decrypt, encrypt } from '@/lib/crypto';
import { inferMediaKindFromUrl } from '@/lib/social/media-upload';
import { TenantError, type RawDb, type TenantScope } from './internal';

export type SiteSocialReplySettings =
  | 'everyone'
  | 'following'
  | 'mentionedUsers'
  | 'subscribers'
  | 'verified';

export type SiteSocialXConnection = {
  connected: boolean;
  userId?: string | undefined;
  handle: string;
  name: string;
  verified?: boolean | undefined;
  avatarUrl?: string | undefined;
  maxCharsPerPost?: number | undefined;
  mediaWriteGranted?: boolean | undefined;
  grantedScopes?: string[] | undefined;
  connectedAt: string;
};

function parseGrantedScopes(raw: unknown): string[] | undefined {
  const items: string[] = [];
  if (typeof raw === 'string') {
    for (const part of raw.split(/\s+/)) {
      const trimmed = part.trim();
      if (trimmed && trimmed.length <= 64 && !items.includes(trimmed)) {
        items.push(trimmed);
      }
      if (items.length >= 20) break;
    }
  } else if (Array.isArray(raw)) {
    for (const part of raw) {
      if (typeof part !== 'string') continue;
      const trimmed = part.trim();
      if (trimmed && trimmed.length <= 64 && !items.includes(trimmed)) {
        items.push(trimmed);
      }
      if (items.length >= 20) break;
    }
  }
  return items.length > 0 ? items : undefined;
}

function hasMediaWriteScope(scopes: string[] | undefined): boolean {
  return Boolean(scopes?.some((scope) => scope === 'media.write' || scope === 'media'));
}

function mergeRefreshedXConnection(
  x: SiteSocialXConnection | null,
  refreshed: { mediaWriteGranted?: boolean | undefined; grantedScopes?: string[] | undefined },
): SiteSocialXConnection | null {
  if (!x) return null;
  if (!refreshed.grantedScopes && refreshed.mediaWriteGranted !== true) return x;
  return {
    ...x,
    ...(refreshed.grantedScopes ? { grantedScopes: refreshed.grantedScopes } : {}),
    ...(refreshed.mediaWriteGranted === true ? { mediaWriteGranted: true } : {}),
  };
}

function throwIfXMediaForbidden(res: Response, isOAuth1: boolean, stage: string): void {
  if (res.status === 403 && !isOAuth1) {
    throw new TenantError(
      409,
      'x_oauth_reconnect_required',
      `X rejected media upload during ${stage} (HTTP 403). Reconnect the X account to grant media.write permission.`,
    );
  }
}

export type SiteSocialTweetMediaItem = {
  tweetIndex: number;
  mediaUrls: string[];
  mediaAltTexts?: string[] | undefined;
};

export type SiteSocialPostStatus = 'draft' | 'scheduled' | 'publishing' | 'published' | 'failed';
export type SiteSocialPostKind = 'post' | 'x_article';

export type SiteSocialArticle = {
  title: string;
  subtitle?: string | null | undefined;
  coverImageUrl?: string | null | undefined;
  markdown: string;
  canonicalUrl?: string | null | undefined;
};

export type SiteSocialAutoPlug = {
  text: string;
  delayMinutes: number;
  minLikes?: number | null | undefined;
  status: 'pending' | 'publishing' | 'published' | 'failed';
  publishedTweetId?: string | null | undefined;
  publishedAt?: string | null | undefined;
  errorCode?: string | null | undefined;
  errorMessage?: string | null | undefined;
  publishingToken?: string | null | undefined;
  publishingStartedAt?: string | null | undefined;
  publishingLeaseExpiresAt?: string | null | undefined;
};

export type SiteSocialAutoPlugInput = {
  text: string;
  delayMinutes: number;
  minLikes?: number | null | undefined;
};

export type SiteSocialMetrics = {
  views: number;
  likes: number;
  reposts: number;
  replies: number;
  bookmarks: number;
  syncedAt: string;
  source: 'fxtwitter' | 'x_api';
};

export type SiteSocialAttribution = {
  sessions: number;
  pageviews: number;
  campaignKey: string;
};

export type SiteSocialPostItem = {
  uid: string;
  platform: 'x' | 'youtube';
  status: SiteSocialPostStatus;
  kind?: SiteSocialPostKind | undefined;
  tweets: string[];
  article?: SiteSocialArticle | undefined;
  quoteTweetId?: string | null | undefined;
  campaignSlug?: string | null | undefined;
  autoPlug?: SiteSocialAutoPlug | undefined;
  metrics?: SiteSocialMetrics | undefined;
  attribution?: SiteSocialAttribution | undefined;
  lastErrorCode?: string | null | undefined;
  lastErrorMessage?: string | null | undefined;
  lastErrorAt?: string | null | undefined;
  mediaUrls?: string[] | undefined;
  mediaAltTexts?: string[] | undefined;
  tweetMedia?: SiteSocialTweetMediaItem[] | undefined;
  replySettings?: SiteSocialReplySettings | undefined;
  communityId?: string | null | undefined;
  scheduledFor?: string | null | undefined;
  targetXUserId?: string | null | undefined;
  publishedTweetIds?: string[] | undefined;
  publishUncertain?: boolean | undefined;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  publishedUrl: string | null;
  createdBy: 'mika' | 'user';
  publishingToken?: string | null | undefined;
  publishingStartedAt?: string | null | undefined;
  publishingLeaseExpiresAt?: string | null | undefined;
};

export type SiteSocialState = {
  x: SiteSocialXConnection | null;
  xOAuthAvailable?: boolean | undefined;
  posts: SiteSocialPostItem[];
};

type XPendingOAuthState = {
  state: string;
  encryptedCodeVerifier: string;
  redirectUri: string;
  expiresAt: string;
  status?: 'pending' | 'exchanging' | undefined;
};

type StoredSocialState = SiteSocialState & {
  xEncryptedToken?: string | null | undefined;
  xEncryptedRefreshToken?: string | null | undefined;
  xTokenExpiresAt?: string | null | undefined;
  xPendingOAuth?: XPendingOAuthState | null | undefined;
  lastMetricsSyncAt?: string | null | undefined;
};

// 12 tweets * 15s AbortSignal timeout = 180s max possible execution time;
// a 300s (5-minute) lease renewed after every tweet guarantees an in-flight
// publisher can never still be running when its lease expires.
const PUBLISHING_LEASE_MS = 300_000;

function sanitizePublicPost(post: SiteSocialPostItem): SiteSocialPostItem {
  const {
    publishingToken: _omitToken,
    publishingStartedAt: _omitStart,
    publishingLeaseExpiresAt: _omitLease,
    autoPlug,
    ...rest
  } = post;
  if (!autoPlug) return rest;
  const {
    publishingToken: _omitPlugToken,
    publishingStartedAt: _omitPlugStart,
    publishingLeaseExpiresAt: _omitPlugLease,
    ...publicPlug
  } = autoPlug;
  return { ...rest, autoPlug: publicPlug };
}

function hasXOAuth1AppCredentials(): boolean {
  return Boolean(process.env.X_API_KEY?.trim() && process.env.X_API_SECRET?.trim());
}

function sanitizePublicState(state: SiteSocialState): SiteSocialState {
  return {
    x: state.x,
    xOAuthAvailable: hasXOAuth1AppCredentials() || Boolean(process.env.X_CLIENT_ID?.trim()),
    posts: state.posts.map(sanitizePublicPost),
  };
}

export function normalizeXCommunityId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = /communities\/(\d{5,30})/i.exec(trimmed);
  if (urlMatch?.[1]) return urlMatch[1];
  if (/^\d{5,30}$/.test(trimmed)) return trimmed;
  return null;
}

function parseReplySettings(raw: unknown): SiteSocialReplySettings {
  if (
    raw === 'following' ||
    raw === 'mentionedUsers' ||
    raw === 'subscribers' ||
    raw === 'verified'
  ) {
    return raw;
  }
  return 'everyone';
}

export function normalizeAllowedSocialMediaUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_000) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'cdn.arcops.cc' || parsed.hostname === 'cdn.studio.example.com')
    ) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function parseMediaUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const normalized = normalizeAllowedSocialMediaUrl(item);
    if (normalized) out.push(normalized);
    if (out.length >= 4) break;
  }
  return out;
}

function validateDraftMediaUrls(raw: string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  for (const item of raw) {
    const normalized = normalizeAllowedSocialMediaUrl(item);
    if (!normalized) {
      throw new TenantError(
        422,
        'social_media_url_invalid',
        'Each attached media URL must be hosted on https://cdn.arcops.cc/ or https://cdn.studio.example.com/.',
      );
    }
    out.push(normalized);
  }
  const hasVideoOrGif = out.some((url) => inferMediaKindFromUrl(url) !== 'image');
  if (hasVideoOrGif && out.length > 1) {
    throw new TenantError(
      422,
      'social_media_limit_exceeded',
      'Attach either up to 4 images or 1 video/GIF per X post.',
    );
  }
  if (out.length > 4) {
    throw new TenantError(
      422,
      'social_media_limit_exceeded',
      'At most 4 images or 1 video/GIF can be attached to an X post.',
    );
  }
  return out;
}

const QUOTE_TWEET_ID_RE = /^\d{5,30}$/;
const CAMPAIGN_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const PUBLISHED_X_URL_RE = /^\/([A-Za-z0-9_]{1,15})\/(status|article)\/(\d{5,30})(?:\/.*)?$/;

export function normalizeQuoteTweetId(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!QUOTE_TWEET_ID_RE.test(trimmed)) {
    throw new TenantError(
      422,
      'social_quote_tweet_invalid',
      'quoteTweetId must be a numeric X post ID (5 to 30 digits).',
    );
  }
  return trimmed;
}

export function normalizeCampaignSlug(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (!CAMPAIGN_SLUG_RE.test(trimmed)) {
    throw new TenantError(
      422,
      'social_campaign_slug_invalid',
      'campaignSlug must start with a lowercase letter or digit and use only a-z, 0-9, _, - (2 to 64 chars).',
    );
  }
  return trimmed;
}

function normalizeArticleInput(raw: SiteSocialArticle | undefined): SiteSocialArticle | undefined {
  if (!raw) return undefined;
  const title = raw.title.trim();
  const markdown = raw.markdown.trim();
  if (!title || title.length > 200) {
    throw new TenantError(
      422,
      'social_article_invalid',
      'X Article title is required and must be at most 200 characters.',
    );
  }
  if (!markdown || markdown.length > 50_000) {
    throw new TenantError(
      422,
      'social_article_invalid',
      'X Article markdown body is required and must be at most 50,000 characters.',
    );
  }
  const subtitle = raw.subtitle?.trim() || null;
  if (subtitle && subtitle.length > 500) {
    throw new TenantError(
      422,
      'social_article_invalid',
      'X Article subtitle must be at most 500 characters.',
    );
  }
  let coverImageUrl: string | null = null;
  if (raw.coverImageUrl && raw.coverImageUrl.trim()) {
    coverImageUrl = normalizeAllowedSocialMediaUrl(raw.coverImageUrl);
    if (!coverImageUrl) {
      throw new TenantError(
        422,
        'social_media_url_invalid',
        'X Article coverImageUrl must be hosted on https://cdn.arcops.cc/ or https://cdn.studio.example.com/.',
      );
    }
  }
  let canonicalUrl: string | null = null;
  if (raw.canonicalUrl && raw.canonicalUrl.trim()) {
    try {
      const parsed = new URL(raw.canonicalUrl.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('protocol');
      }
      canonicalUrl = parsed.toString();
    } catch {
      throw new TenantError(
        422,
        'social_article_invalid',
        'X Article canonicalUrl must be a valid http(s) URL.',
      );
    }
  }
  return {
    title,
    subtitle,
    coverImageUrl,
    markdown,
    canonicalUrl,
  };
}

function normalizeAutoPlugInput(
  raw: SiteSocialAutoPlugInput | null | undefined,
): SiteSocialAutoPlug | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const text = raw.text.trim();
  if (!text || text.length > 4_000) {
    throw new TenantError(
      422,
      'social_auto_plug_invalid',
      'Auto-plug reply text must be between 1 and 4,000 characters.',
    );
  }
  const delayMinutes = Math.trunc(raw.delayMinutes);
  if (!Number.isFinite(delayMinutes) || delayMinutes < 1 || delayMinutes > 10_080) {
    throw new TenantError(
      422,
      'social_auto_plug_invalid',
      'Auto-plug delayMinutes must be an integer between 1 and 10,080.',
    );
  }
  let minLikes: number | null = null;
  if (raw.minLikes !== undefined && raw.minLikes !== null) {
    const parsedLikes = Math.trunc(raw.minLikes);
    if (!Number.isFinite(parsedLikes) || parsedLikes < 0 || parsedLikes > 1_000_000) {
      throw new TenantError(
        422,
        'social_auto_plug_invalid',
        'Auto-plug minLikes must be a non-negative integer.',
      );
    }
    minLikes = parsedLikes > 0 ? parsedLikes : null;
  }
  return {
    text,
    delayMinutes,
    minLikes,
    status: 'pending',
    publishedTweetId: null,
    publishedAt: null,
    errorCode: null,
    errorMessage: null,
  };
}

export function parsePublishedXUrl(raw: string): {
  handle: string;
  kind: 'status' | 'article';
  tweetId: string;
  normalizedUrl: string;
} {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TenantError(
      422,
      'social_published_url_invalid',
      'publishedUrl must be a valid https://x.com/<handle>/status/<id> or /article/<id> URL.',
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    (host !== 'x.com' &&
      host !== 'www.x.com' &&
      host !== 'twitter.com' &&
      host !== 'www.twitter.com')
  ) {
    throw new TenantError(
      422,
      'social_published_url_invalid',
      'publishedUrl must use https://x.com/<handle>/status/<id> or /article/<id>.',
    );
  }
  const match = PUBLISHED_X_URL_RE.exec(parsed.pathname);
  if (!match?.[1] || !match[2] || !match[3]) {
    throw new TenantError(
      422,
      'social_published_url_invalid',
      'publishedUrl path must match /<handle>/status/<id> or /<handle>/article/<id>.',
    );
  }
  const handle = match[1];
  const kind = match[2] === 'article' ? 'article' : 'status';
  const tweetId = match[3];
  return {
    handle,
    kind,
    tweetId,
    normalizedUrl: `https://x.com/${handle}/${kind}/${tweetId}`,
  };
}

function parseStoredArticle(raw: unknown): SiteSocialArticle | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.title !== 'string' || typeof obj.markdown !== 'string') return undefined;
  const coverImageUrl =
    typeof obj.coverImageUrl === 'string'
      ? normalizeAllowedSocialMediaUrl(obj.coverImageUrl)
      : null;
  return {
    title: obj.title,
    subtitle: typeof obj.subtitle === 'string' ? obj.subtitle : null,
    coverImageUrl,
    markdown: obj.markdown,
    canonicalUrl: typeof obj.canonicalUrl === 'string' ? obj.canonicalUrl : null,
  };
}

function parseStoredAutoPlug(raw: unknown): SiteSocialAutoPlug | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text !== 'string' || !obj.text.trim()) return undefined;
  const delayMinutes =
    typeof obj.delayMinutes === 'number' && Number.isFinite(obj.delayMinutes)
      ? Math.max(1, Math.trunc(obj.delayMinutes))
      : 15;
  const status =
    obj.status === 'publishing' || obj.status === 'published' || obj.status === 'failed'
      ? obj.status
      : 'pending';
  return {
    text: obj.text,
    delayMinutes,
    minLikes:
      typeof obj.minLikes === 'number' && Number.isFinite(obj.minLikes) && obj.minLikes > 0
        ? Math.trunc(obj.minLikes)
        : null,
    status,
    publishedTweetId: typeof obj.publishedTweetId === 'string' ? obj.publishedTweetId : null,
    publishedAt: typeof obj.publishedAt === 'string' ? obj.publishedAt : null,
    errorCode: typeof obj.errorCode === 'string' ? obj.errorCode : null,
    errorMessage: typeof obj.errorMessage === 'string' ? obj.errorMessage : null,
    publishingToken: typeof obj.publishingToken === 'string' ? obj.publishingToken : null,
    publishingStartedAt:
      typeof obj.publishingStartedAt === 'string' ? obj.publishingStartedAt : null,
    publishingLeaseExpiresAt:
      typeof obj.publishingLeaseExpiresAt === 'string' ? obj.publishingLeaseExpiresAt : null,
  };
}

function parseStoredMetrics(raw: unknown): SiteSocialMetrics | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.syncedAt !== 'string') return undefined;
  const toCount = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
  return {
    views: toCount(obj.views),
    likes: toCount(obj.likes),
    reposts: toCount(obj.reposts),
    replies: toCount(obj.replies),
    bookmarks: toCount(obj.bookmarks),
    syncedAt: obj.syncedAt,
    source: obj.source === 'x_api' ? 'x_api' : 'fxtwitter',
  };
}

function truncateErrorMessage(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function parseMediaAltTexts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 4)
    .map((item) => (typeof item === 'string' ? item.trim().slice(0, 1_000) : ''));
}

function parseTweetMedia(raw: unknown): SiteSocialTweetMediaItem[] {
  if (!Array.isArray(raw)) return [];
  const out: SiteSocialTweetMediaItem[] = [];
  const seen = new Set<number>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const idx =
      typeof item.tweetIndex === 'number' &&
      Number.isInteger(item.tweetIndex) &&
      item.tweetIndex >= 0 &&
      item.tweetIndex < 12
        ? item.tweetIndex
        : null;
    if (idx === null || seen.has(idx)) continue;
    const urls = parseMediaUrls(item.mediaUrls);
    if (urls.length === 0) continue;
    seen.add(idx);
    const alts = parseMediaAltTexts(item.mediaAltTexts);
    out.push({
      tweetIndex: idx,
      mediaUrls: urls,
      ...(alts.some(Boolean) ? { mediaAltTexts: alts } : {}),
    });
  }
  return out.sort((a, b) => a.tweetIndex - b.tweetIndex);
}

function validateDraftTweetMedia(
  raw: SiteSocialTweetMediaItem[] | undefined,
  tweetCount: number,
): SiteSocialTweetMediaItem[] {
  if (!raw || raw.length === 0) return [];
  const out: SiteSocialTweetMediaItem[] = [];
  const seen = new Set<number>();
  for (const entry of raw) {
    if (
      !Number.isInteger(entry.tweetIndex) ||
      entry.tweetIndex < 0 ||
      entry.tweetIndex >= tweetCount
    ) {
      throw new TenantError(
        422,
        'social_tweet_media_index_invalid',
        `tweetMedia.tweetIndex (${entry.tweetIndex}) is out of range for ${tweetCount} tweet(s).`,
      );
    }
    if (seen.has(entry.tweetIndex)) continue;
    const urls = validateDraftMediaUrls(entry.mediaUrls);
    if (urls.length === 0) continue;
    seen.add(entry.tweetIndex);
    const alts = parseMediaAltTexts(entry.mediaAltTexts);
    out.push({
      tweetIndex: entry.tweetIndex,
      mediaUrls: urls,
      ...(alts.some(Boolean) ? { mediaAltTexts: alts } : {}),
    });
  }
  return out.sort((a, b) => a.tweetIndex - b.tweetIndex);
}

function parseSocialEnvelope(raw: unknown): {
  rawMap: Record<string, unknown>;
  state: SiteSocialState;
  xEncryptedToken: string | null;
  xEncryptedRefreshToken: string | null;
  xTokenExpiresAt: string | null;
  xPendingOAuth: XPendingOAuthState | null;
  lastMetricsSyncAt: string | null;
} {
  const rawMap =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  const inner =
    rawMap._arcops_social &&
    typeof rawMap._arcops_social === 'object' &&
    !Array.isArray(rawMap._arcops_social)
      ? (rawMap._arcops_social as Record<string, unknown>)
      : {};
  const rawX = inner.x && typeof inner.x === 'object' ? (inner.x as Record<string, unknown>) : null;
  const xEncryptedToken =
    typeof inner.xEncryptedToken === 'string' && inner.xEncryptedToken.length > 0
      ? inner.xEncryptedToken
      : null;
  const xEncryptedRefreshToken =
    typeof inner.xEncryptedRefreshToken === 'string' && inner.xEncryptedRefreshToken.length > 0
      ? inner.xEncryptedRefreshToken
      : null;
  const xTokenExpiresAt =
    typeof inner.xTokenExpiresAt === 'string' && inner.xTokenExpiresAt.length > 0
      ? inner.xTokenExpiresAt
      : null;
  const lastMetricsSyncAt =
    typeof inner.lastMetricsSyncAt === 'string' && inner.lastMetricsSyncAt.length > 0
      ? inner.lastMetricsSyncAt
      : null;
  const rawPending =
    inner.xPendingOAuth && typeof inner.xPendingOAuth === 'object'
      ? (inner.xPendingOAuth as Record<string, unknown>)
      : null;
  const xPendingOAuth: XPendingOAuthState | null =
    rawPending &&
    typeof rawPending.state === 'string' &&
    typeof rawPending.encryptedCodeVerifier === 'string' &&
    typeof rawPending.redirectUri === 'string' &&
    typeof rawPending.expiresAt === 'string'
      ? {
          state: rawPending.state,
          encryptedCodeVerifier: rawPending.encryptedCodeVerifier,
          redirectUri: rawPending.redirectUri,
          expiresAt: rawPending.expiresAt,
          status: rawPending.status === 'exchanging' ? 'exchanging' : 'pending',
        }
      : null;
  const x: SiteSocialXConnection | null =
    rawX &&
    rawX.connected === true &&
    typeof rawX.handle === 'string' &&
    typeof rawX.userId === 'string' &&
    rawX.userId.trim().length > 0 &&
    xEncryptedToken !== null
      ? {
          connected: true,
          userId: rawX.userId.trim(),
          handle: rawX.handle.replace(/^@+/, ''),
          name: typeof rawX.name === 'string' ? rawX.name : rawX.handle.replace(/^@+/, ''),
          verified: rawX.verified === true,
          ...(typeof rawX.avatarUrl === 'string' && rawX.avatarUrl
            ? { avatarUrl: rawX.avatarUrl }
            : {}),
          maxCharsPerPost: rawX.verified === true ? 4_000 : 280,
          ...(typeof rawX.mediaWriteGranted === 'boolean'
            ? { mediaWriteGranted: rawX.mediaWriteGranted }
            : {}),
          ...(() => {
            const scopes = parseGrantedScopes(rawX.grantedScopes);
            return scopes ? { grantedScopes: scopes } : {};
          })(),
          connectedAt:
            typeof rawX.connectedAt === 'string' ? rawX.connectedAt : new Date().toISOString(),
        }
      : null;
  const rawPosts = Array.isArray(inner.posts) ? inner.posts : [];
  const posts: SiteSocialPostItem[] = rawPosts
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const kind: SiteSocialPostKind = item.kind === 'x_article' ? 'x_article' : 'post';
      const article = parseStoredArticle(item.article);
      const autoPlug = parseStoredAutoPlug(item.autoPlug);
      const metrics = parseStoredMetrics(item.metrics);
      const quoteTweetId =
        typeof item.quoteTweetId === 'string' && QUOTE_TWEET_ID_RE.test(item.quoteTweetId)
          ? item.quoteTweetId
          : null;
      const campaignSlug =
        typeof item.campaignSlug === 'string' && CAMPAIGN_SLUG_RE.test(item.campaignSlug)
          ? item.campaignSlug
          : null;
      const status: SiteSocialPostStatus =
        item.status === 'published'
          ? 'published'
          : item.status === 'publishing'
            ? 'publishing'
            : item.status === 'scheduled'
              ? 'scheduled'
              : item.status === 'failed'
                ? 'failed'
                : 'draft';
      return {
        uid: typeof item.uid === 'string' ? item.uid : `xpost_${randomUUID().slice(0, 12)}`,
        platform: item.platform === 'youtube' ? ('youtube' as const) : ('x' as const),
        status,
        kind,
        tweets: Array.isArray(item.tweets)
          ? item.tweets.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : [],
        ...(article ? { article } : {}),
        quoteTweetId,
        campaignSlug,
        ...(autoPlug ? { autoPlug } : {}),
        ...(metrics ? { metrics } : {}),
        lastErrorCode: typeof item.lastErrorCode === 'string' ? item.lastErrorCode : null,
        lastErrorMessage: typeof item.lastErrorMessage === 'string' ? item.lastErrorMessage : null,
        lastErrorAt: typeof item.lastErrorAt === 'string' ? item.lastErrorAt : null,
        mediaUrls: parseMediaUrls(item.mediaUrls),
        mediaAltTexts: parseMediaAltTexts(item.mediaAltTexts),
        tweetMedia: parseTweetMedia(item.tweetMedia),
        replySettings: parseReplySettings(item.replySettings),
        communityId:
          typeof item.communityId === 'string' ? normalizeXCommunityId(item.communityId) : null,
        scheduledFor: typeof item.scheduledFor === 'string' ? item.scheduledFor : null,
        targetXUserId:
          typeof item.targetXUserId === 'string' && item.targetXUserId.trim().length > 0
            ? item.targetXUserId.trim()
            : null,
        publishedTweetIds: Array.isArray(item.publishedTweetIds)
          ? item.publishedTweetIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : [],
        publishUncertain: item.publishUncertain === true,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
        publishedAt: typeof item.publishedAt === 'string' ? item.publishedAt : null,
        publishedUrl: typeof item.publishedUrl === 'string' ? item.publishedUrl : null,
        createdBy: item.createdBy === 'user' ? ('user' as const) : ('mika' as const),
        publishingToken: typeof item.publishingToken === 'string' ? item.publishingToken : null,
        publishingStartedAt:
          typeof item.publishingStartedAt === 'string' ? item.publishingStartedAt : null,
        publishingLeaseExpiresAt:
          typeof item.publishingLeaseExpiresAt === 'string' ? item.publishingLeaseExpiresAt : null,
      };
    })
    .filter(
      (item) => item.tweets.length > 0 || (item.kind === 'x_article' && Boolean(item.article)),
    );
  return {
    rawMap,
    state: { x, posts },
    xEncryptedToken: x ? xEncryptedToken : null,
    xEncryptedRefreshToken: x ? xEncryptedRefreshToken : null,
    xTokenExpiresAt: x ? xTokenExpiresAt : null,
    xPendingOAuth,
    lastMetricsSyncAt,
  };
}

async function lockAndMutateSiteSocial<T>(
  ctx: TenantScope,
  siteId: number,
  mutator: (current: {
    site: { id: number; name: string; domain: string; archivedAt?: Date | string | null };
    state: SiteSocialState;
    xEncryptedToken: string | null;
    xEncryptedRefreshToken: string | null;
    xTokenExpiresAt: string | null;
    xPendingOAuth: XPendingOAuthState | null;
    lastMetricsSyncAt: string | null;
  }) => Promise<{
    nextState: SiteSocialState;
    nextEncryptedToken: string | null;
    nextEncryptedRefreshToken?: string | null | undefined;
    nextTokenExpiresAt?: string | null | undefined;
    nextPendingOAuth?: XPendingOAuthState | null | undefined;
    nextLastMetricsSyncAt?: string | null | undefined;
    result: T;
  }>,
): Promise<T> {
  return ctx.db.transaction(async (tx) => {
    const [site] = (await tx.execute(sql`
      SELECT id, name, domain, archived_at AS "archivedAt"
      FROM sites
      WHERE org_id = ${ctx.orgId} AND id = ${siteId}
      FOR UPDATE
    `)) as Array<{ id: number; name: string; domain: string; archivedAt?: Date | string | null }>;
    if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');

    const [profileRow] = (await tx.execute(sql`
      SELECT social
      FROM site_profiles
      WHERE site_id = ${siteId}
      FOR UPDATE
    `)) as Array<{ social: unknown }>;

    const {
      rawMap,
      state,
      xEncryptedToken,
      xEncryptedRefreshToken,
      xTokenExpiresAt,
      xPendingOAuth,
      lastMetricsSyncAt,
    } = parseSocialEnvelope(profileRow?.social);
    const {
      nextState,
      nextEncryptedToken,
      nextEncryptedRefreshToken,
      nextTokenExpiresAt,
      nextPendingOAuth,
      nextLastMetricsSyncAt,
      result,
    } = await mutator({
      site,
      state,
      xEncryptedToken,
      xEncryptedRefreshToken,
      xTokenExpiresAt,
      xPendingOAuth,
      lastMetricsSyncAt,
    });

    const stored: StoredSocialState = {
      ...nextState,
      xEncryptedToken: nextState.x ? nextEncryptedToken : null,
      xEncryptedRefreshToken: nextState.x
        ? nextEncryptedRefreshToken !== undefined
          ? nextEncryptedRefreshToken
          : xEncryptedRefreshToken
        : null,
      xTokenExpiresAt: nextState.x
        ? nextTokenExpiresAt !== undefined
          ? nextTokenExpiresAt
          : xTokenExpiresAt
        : null,
      xPendingOAuth: nextPendingOAuth !== undefined ? nextPendingOAuth : xPendingOAuth,
      lastMetricsSyncAt:
        nextLastMetricsSyncAt !== undefined ? nextLastMetricsSyncAt : lastMetricsSyncAt,
    };
    const nextSocial = {
      ...rawMap,
      _arcops_social: stored,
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

    return result;
  });
}

function pctEncodeOAuth(s: string): string {
  return encodeURIComponent(s)
    .replace(/!/g, '%21')
    .replace(/\*/g, '%2A')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

function signOAuth1Header(params: {
  method: string;
  url: string;
  consumerKey: string;
  consumerSecret: string;
  accessToken?: string | undefined;
  accessSecret?: string | undefined;
  extraOAuthParams?: Record<string, string> | undefined;
  extraFormParams?: Record<string, string> | undefined;
}): string {
  const parsedUrl = new URL(params.url);
  const baseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: params.consumerKey,
    oauth_nonce: randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...(params.accessToken ? { oauth_token: params.accessToken } : {}),
    ...(params.extraOAuthParams ?? {}),
  };

  const signingPairs: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(oauthParams)) {
    signingPairs.push([pctEncodeOAuth(k), pctEncodeOAuth(v)]);
  }
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    signingPairs.push([pctEncodeOAuth(k), pctEncodeOAuth(v)]);
  }
  if (params.extraFormParams) {
    for (const [k, v] of Object.entries(params.extraFormParams)) {
      signingPairs.push([pctEncodeOAuth(k), pctEncodeOAuth(v)]);
    }
  }
  signingPairs.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  const paramString = signingPairs.map(([k, v]) => `${k}=${v}`).join('&');
  const baseString = [
    params.method.toUpperCase(),
    pctEncodeOAuth(baseUrl),
    pctEncodeOAuth(paramString),
  ].join('&');
  const signingKey = `${pctEncodeOAuth(params.consumerSecret)}&${pctEncodeOAuth(params.accessSecret ?? '')}`;
  oauthParams.oauth_signature = createHmac('sha1', signingKey).update(baseString).digest('base64');

  return (
    'OAuth ' +
    Object.keys(oauthParams)
      .sort()
      .map((k) => `${pctEncodeOAuth(k)}="${pctEncodeOAuth(oauthParams[k]!)}"`)
      .join(', ')
  );
}

function xAuthHeaderForStoredCredential(
  storedCredential: string,
  method: string,
  url: string,
  extraFormParams?: Record<string, string> | undefined,
): string {
  const apiKey = process.env.X_API_KEY?.trim() || '';
  const apiSecret = process.env.X_API_SECRET?.trim() || '';
  const colonIdx = storedCredential.indexOf(':');
  if (colonIdx > 0 && apiKey && apiSecret) {
    const token = storedCredential.slice(0, colonIdx);
    const secret = storedCredential.slice(colonIdx + 1);
    return signOAuth1Header({
      method,
      url,
      consumerKey: apiKey,
      consumerSecret: apiSecret,
      accessToken: token,
      accessSecret: secret,
      extraFormParams,
    });
  }
  return `Bearer ${storedCredential}`;
}

async function verifyXAccessToken(accessToken: string): Promise<{
  id: string;
  username: string;
  name: string;
  verified: boolean;
  avatarUrl?: string | undefined;
}> {
  const meUrl =
    'https://api.x.com/2/users/me?user.fields=username,verified,verified_type,profile_image_url,name';
  let res: Response;
  try {
    res = await fetch(meUrl, {
      method: 'GET',
      headers: {
        authorization: xAuthHeaderForStoredCredential(accessToken, 'GET', meUrl),
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new TenantError(
      502,
      'x_api_unreachable',
      'Could not reach X API to verify the OAuth token.',
    );
  }
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      title?: string;
      detail?: string;
      reason?: string;
      errors?: Array<{ message?: string }>;
    } | null;
    const providerDetail =
      errBody?.detail?.trim() ||
      errBody?.errors?.[0]?.message?.trim() ||
      errBody?.title?.trim() ||
      '';
    const reasonTag = errBody?.reason ? ` [${errBody.reason}]` : '';
    console.error(
      `[x-oauth] GET /2/users/me failed status=${res.status}${reasonTag}${providerDetail ? ` detail=${providerDetail.slice(0, 200)}` : ''}`,
    );
    if (res.status === 402 || errBody?.reason === 'credits-depleted') {
      throw new TenantError(
        422,
        'x_oauth_token_invalid',
        `X API returned ${res.status}${reasonTag}: ${providerDetail || 'X Developer account has no remaining API credits or active tier.'}`,
      );
    }
    if (res.status === 403 && errBody?.reason === 'client-not-enrolled') {
      throw new TenantError(
        422,
        'x_oauth_token_invalid',
        'X API rejected the request (client-not-enrolled): attach the X App to a Project in the X Developer Portal.',
      );
    }
    if (res.status === 429) {
      throw new TenantError(
        429,
        'x_oauth_token_invalid',
        'X API rate-limited GET /2/users/me (HTTP 429). Wait a few minutes and try connecting again.',
      );
    }
    throw new TenantError(
      422,
      'x_oauth_token_invalid',
      providerDetail
        ? `X API rejected /2/users/me (HTTP ${res.status}${reasonTag}): ${providerDetail}`
        : 'X rejected the provided OAuth access token. Ensure it has users.read, tweet.read, and tweet.write scopes.',
    );
  }
  const payload = (await res.json().catch(() => null)) as {
    data?: {
      id?: string;
      username?: string;
      name?: string;
      verified?: boolean;
      verified_type?: string;
      profile_image_url?: string;
    };
  } | null;
  const userId = payload?.data?.id?.trim();
  const username = payload?.data?.username?.trim().replace(/^@+/, '');
  const name = payload?.data?.name?.trim() || username;
  if (!userId || !username) {
    throw new TenantError(
      422,
      'x_oauth_profile_invalid',
      'X API did not return a valid authorized account profile.',
    );
  }
  const verified =
    payload?.data?.verified === true ||
    Boolean(payload?.data?.verified_type && payload.data.verified_type !== 'none');
  const avatarUrl = payload?.data?.profile_image_url?.trim() || undefined;
  return { id: userId, username, name: name || username, verified, avatarUrl };
}

function isPostBusy(post: SiteSocialPostItem): boolean {
  return (
    post.status === 'publishing' ||
    Boolean(post.publishUncertain) ||
    post.autoPlug?.status === 'publishing'
  );
}

function hasActivePublishOrPlug(state: SiteSocialState): boolean {
  return state.posts.some(isPostBusy);
}

function isLeaseStillLive(post: SiteSocialPostItem): boolean {
  if (post.status !== 'publishing') return false;
  const expiresMs = post.publishingLeaseExpiresAt ? Date.parse(post.publishingLeaseExpiresAt) : NaN;
  if (!Number.isFinite(expiresMs)) return false;
  return Date.now() < expiresMs;
}

async function verifyTweetsOwnedByUser(params: {
  accessToken: string;
  userId: string;
  tweetIds: readonly string[];
  fetchImpl: typeof fetch;
}): Promise<boolean> {
  if (params.tweetIds.length === 0) return true;
  const idsParam = params.tweetIds.map((id) => id.trim()).filter(Boolean);
  if (idsParam.length === 0) return true;
  const lookupUrl = `https://api.x.com/2/tweets?ids=${encodeURIComponent(idsParam.join(','))}&tweet.fields=author_id`;
  let res: Response;
  try {
    res = await params.fetchImpl(lookupUrl, {
      method: 'GET',
      headers: {
        authorization: xAuthHeaderForStoredCredential(params.accessToken, 'GET', lookupUrl),
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new TenantError(
      502,
      'x_reconcile_unreachable',
      'Could not reach X API to verify ownership of prior published tweets.',
    );
  }
  if (!res.ok) {
    throw new TenantError(
      502,
      'x_reconcile_failed',
      `Could not verify ownership of prior published tweets with X API (HTTP ${res.status}).`,
    );
  }
  const payload = (await res.json().catch(() => null)) as {
    data?: Array<{ id?: string; author_id?: string }>;
  } | null;
  const returned = Array.isArray(payload?.data) ? payload.data : [];
  const byId = new Map<string, string>();
  for (const row of returned) {
    if (typeof row.id === 'string' && typeof row.author_id === 'string') {
      byId.set(row.id, row.author_id);
    }
  }
  return idsParam.every((id) => byId.get(id) === params.userId);
}

async function reconcileUncertainTweetOnX(params: {
  accessToken: string;
  userId: string;
  tweets: string[];
  existingPublishedIds: readonly string[];
  startedAtIso: string | null;
  fetchImpl?: typeof fetch | undefined;
}): Promise<{ reconciledIds: string[]; verifiedNextStep: boolean }> {
  const { accessToken, userId, tweets, existingPublishedIds, startedAtIso } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const nextIndex = existingPublishedIds.length;
  if (nextIndex >= tweets.length) {
    return { reconciledIds: [...existingPublishedIds], verifiedNextStep: true };
  }
  const startedMs = startedAtIso ? Date.parse(startedAtIso) : NaN;
  if (!Number.isFinite(startedMs)) {
    return { reconciledIds: [...existingPublishedIds], verifiedNextStep: false };
  }

  const timelineUrl = `https://api.x.com/2/users/${encodeURIComponent(userId)}/tweets?max_results=20&tweet.fields=created_at,referenced_tweets`;
  let res: Response;
  try {
    res = await fetchImpl(timelineUrl, {
      method: 'GET',
      headers: {
        authorization: xAuthHeaderForStoredCredential(accessToken, 'GET', timelineUrl),
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new TenantError(
      502,
      'x_reconcile_unreachable',
      'Could not reach X API to reconcile the prior uncertain publication attempt.',
    );
  }
  if (!res.ok) {
    throw new TenantError(
      502,
      'x_reconcile_failed',
      `Could not verify prior publication status with X API (HTTP ${res.status}).`,
    );
  }
  const payload = (await res.json().catch(() => null)) as {
    data?: Array<{
      id?: string;
      text?: string;
      created_at?: string;
      referenced_tweets?: Array<{ type?: string; id?: string }>;
    }>;
    meta?: {
      next_token?: string;
    };
  } | null;
  const timeline = Array.isArray(payload?.data) ? payload.data : [];
  const targetText = tweets[nextIndex]!.trim();
  const expectedParentId = nextIndex > 0 ? existingPublishedIds[nextIndex - 1]! : null;

  // Match only a tweet created within the attempt window and, for thread replies,
  // explicitly replying to the preceding tweet ID in this thread.
  const matches = timeline.filter((item) => {
    if (typeof item.id !== 'string' || typeof item.text !== 'string') return false;
    if (existingPublishedIds.includes(item.id)) return false;
    if (item.text.trim() !== targetText) return false;
    const createdMs = item.created_at ? Date.parse(item.created_at) : NaN;
    if (!Number.isFinite(createdMs) || createdMs < startedMs - 5_000) return false;
    if (expectedParentId) {
      const refs = Array.isArray(item.referenced_tweets) ? item.referenced_tweets : [];
      return refs.some((r) => r.type === 'replied_to' && r.id === expectedParentId);
    }
    return true;
  });

  if (matches.length === 1 && matches[0]?.id) {
    return {
      reconciledIds: [...existingPublishedIds, matches[0].id],
      verifiedNextStep: true,
    };
  }
  if (matches.length > 1) {
    // Ambiguous multiple candidates in the window
    return { reconciledIds: [...existingPublishedIds], verifiedNextStep: false };
  }
  // Absence is proven either when X returned the complete account history
  // (no pagination `next_token`) or when the oldest returned item precedes
  // the attempt start window.
  const hasMorePages =
    typeof payload?.meta?.next_token === 'string' && payload.meta.next_token.length > 0;
  const oldestItem = timeline[timeline.length - 1];
  const oldestMs = oldestItem?.created_at ? Date.parse(oldestItem.created_at) : NaN;
  const windowFullyCovered =
    !hasMorePages || (Number.isFinite(oldestMs) && oldestMs < startedMs - 5_000);
  return {
    reconciledIds: [...existingPublishedIds],
    verifiedNextStep: windowFullyCovered,
  };
}

async function loadPublishedPostAttribution(
  ctx: TenantScope,
  siteId: number,
  posts: readonly SiteSocialPostItem[],
): Promise<Map<string, SiteSocialAttribution>> {
  const result = new Map<string, SiteSocialAttribution>();
  const targets: Array<{ uid: string; campaignKey: string; publishedAtIso: string }> = [];
  let earliestMs = Infinity;
  for (const post of posts) {
    if (post.status !== 'published' || !post.publishedAt) continue;
    const publishedMs = Date.parse(post.publishedAt);
    if (!Number.isFinite(publishedMs)) continue;
    if (publishedMs < earliestMs) earliestMs = publishedMs;
    const campaignKey = (post.campaignSlug?.trim() || `x-${post.uid}`).toLowerCase();
    targets.push({
      uid: post.uid,
      campaignKey,
      publishedAtIso: new Date(publishedMs).toISOString(),
    });
  }
  if (targets.length === 0 || !Number.isFinite(earliestMs)) return result;

  const targetValues = sql.join(
    targets.map(
      (t) => sql`(${t.uid}::text, ${t.campaignKey}::text, ${t.publishedAtIso}::timestamptz)`,
    ),
    sql`, `,
  );

  // Single aggregated query over page_views (column `timestamp`) joined with
  // sessions for utm_campaign and querystring `via=` matching. Zero N+1.
  const rows = (await ctx.db.execute(sql`
    WITH targets(post_uid, campaign_key, published_at) AS (
      VALUES ${targetValues}
    ),
    pv_enriched AS (
      SELECT
        pv.session_id,
        pv.timestamp,
        LOWER(COALESCE(s.utm_campaign, '')) AS utm_campaign_lc,
        LOWER(COALESCE((regexp_match(COALESCE(pv.querystring, ''), '(?:^|[?&])via=([^&#]+)'))[1], '')) AS via_lc
      FROM page_views pv
      LEFT JOIN sessions s
        ON s.id = pv.session_id AND s.site_id = pv.site_id
      WHERE pv.site_id = ${siteId}
        AND pv.timestamp >= ${new Date(earliestMs).toISOString()}::timestamptz
    )
    SELECT
      t.post_uid,
      t.campaign_key,
      COUNT(DISTINCT pv_enriched.session_id)::int AS sessions,
      COUNT(pv_enriched.session_id)::int AS pageviews
    FROM targets t
    LEFT JOIN pv_enriched
      ON pv_enriched.timestamp >= t.published_at
      AND (
        pv_enriched.utm_campaign_lc = t.campaign_key
        OR pv_enriched.via_lc = t.campaign_key
      )
    GROUP BY t.post_uid, t.campaign_key
  `)) as Array<{
    post_uid?: string;
    campaign_key?: string;
    sessions?: number | string;
    pageviews?: number | string;
  }>;

  for (const row of rows) {
    if (typeof row.post_uid !== 'string' || typeof row.campaign_key !== 'string') continue;
    const sessionsCount = Number(row.sessions ?? 0);
    const pageviewsCount = Number(row.pageviews ?? 0);
    result.set(row.post_uid, {
      sessions: Number.isFinite(sessionsCount) ? sessionsCount : 0,
      pageviews: Number.isFinite(pageviewsCount) ? pageviewsCount : 0,
      campaignKey: row.campaign_key,
    });
  }
  return result;
}

export async function getSiteSocialState(
  ctx: TenantScope,
  siteId: number,
): Promise<SiteSocialState> {
  await ctx.assertSiteInOrg(siteId);
  const [row] = await ctx.db
    .select({ social: siteProfiles.social })
    .from(siteProfiles)
    .where(eq(siteProfiles.siteId, siteId))
    .limit(1);
  const base = sanitizePublicState(parseSocialEnvelope(row?.social).state);
  const attributionByUid = await loadPublishedPostAttribution(ctx, siteId, base.posts);
  if (attributionByUid.size === 0) return base;
  return {
    ...base,
    posts: base.posts.map((post) => {
      const attr = attributionByUid.get(post.uid);
      return attr ? { ...post, attribution: attr } : post;
    }),
  };
}

function xOAuthCredentials(): { clientId: string; clientSecret: string | null } | null {
  const clientId = process.env.X_CLIENT_ID?.trim() || '';
  if (!clientId) return null;
  const clientSecret = process.env.X_CLIENT_SECRET?.trim() || null;
  return { clientId, clientSecret };
}

async function requestXOAuthTokens(formParams: URLSearchParams): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresAtIso: string | null;
  mediaWriteGranted: true | undefined;
  grantedScopes: string[] | undefined;
}> {
  const creds = xOAuthCredentials();
  if (!creds) {
    throw new TenantError(
      409,
      'x_oauth_client_not_configured',
      'X OAuth 2.0 client credentials (X_CLIENT_ID) are not configured on this server.',
    );
  }
  formParams.set('client_id', creds.clientId);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (creds.clientSecret) {
    const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`, 'utf8').toString('base64');
    headers.authorization = `Basic ${basic}`;
  }
  let res: Response;
  try {
    res = await fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers,
      body: formParams.toString(),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new TenantError(502, 'x_api_unreachable', 'Could not reach X OAuth token endpoint.');
  }
  if (!res.ok) {
    throw new TenantError(
      422,
      'x_oauth_exchange_failed',
      'X OAuth token exchange or refresh failed. Please reauthorize the X account.',
    );
  }
  const payload = (await res.json().catch(() => null)) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  } | null;
  const accessToken = payload?.access_token?.trim();
  if (!accessToken) {
    throw new TenantError(
      422,
      'x_oauth_exchange_failed',
      'X OAuth token endpoint did not return an access token.',
    );
  }
  const refreshToken = payload?.refresh_token?.trim() || null;
  const expiresAtIso =
    typeof payload?.expires_in === 'number' && payload.expires_in > 0
      ? new Date(Date.now() + payload.expires_in * 1000).toISOString()
      : null;
  const grantedScopes = parseGrantedScopes(payload?.scope);
  const mediaWriteGranted: true | undefined = hasMediaWriteScope(grantedScopes) ? true : undefined;
  return { accessToken, refreshToken, expiresAtIso, mediaWriteGranted, grantedScopes };
}

export async function startSiteSocialXOAuth(
  ctx: TenantScope,
  siteId: number,
  input: { redirectUri: string },
): Promise<{ authorizationUrl: string; state: string }> {
  await ctx.assertSiteInOrg(siteId);
  const redirectUri = input.redirectUri.trim();
  if (!redirectUri.startsWith('http://') && !redirectUri.startsWith('https://')) {
    throw new TenantError(422, 'x_oauth_redirect_invalid', 'Invalid X OAuth redirect URI.');
  }

  // Prefer OAuth 1.0a (permanent non-expiring tokens + v1/v2 API support, Postiz-style)
  // when X_API_KEY + X_API_SECRET are configured.
  const oauth1Key = process.env.X_API_KEY?.trim() || '';
  const oauth1Secret = process.env.X_API_SECRET?.trim() || '';
  if (oauth1Key && oauth1Secret) {
    const callbackWithSite = new URL(redirectUri);
    callbackWithSite.searchParams.set('x_site', String(siteId));
    const callbackUrlStr = callbackWithSite.toString();
    const requestTokenUrl = 'https://api.twitter.com/oauth/request_token';
    let res: Response;
    try {
      res = await fetch(requestTokenUrl, {
        method: 'POST',
        headers: {
          authorization: signOAuth1Header({
            method: 'POST',
            url: requestTokenUrl,
            consumerKey: oauth1Key,
            consumerSecret: oauth1Secret,
            extraOAuthParams: { oauth_callback: callbackUrlStr },
          }),
        },
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new TenantError(502, 'x_api_unreachable', 'Could not reach X OAuth 1.0a endpoint.');
    }
    if (!res.ok) {
      throw new TenantError(
        422,
        'x_oauth_request_token_failed',
        'X rejected the OAuth 1.0a request token call. Check X_API_KEY, X_API_SECRET, and Callback URI settings.',
      );
    }
    const bodyText = await res.text();
    const parsed = new URLSearchParams(bodyText);
    const oauthToken = parsed.get('oauth_token')?.trim() || '';
    const oauthTokenSecret = parsed.get('oauth_token_secret')?.trim() || '';
    if (!oauthToken || !oauthTokenSecret) {
      throw new TenantError(
        422,
        'x_oauth_request_token_failed',
        'X did not return a valid OAuth 1.0a request token.',
      );
    }
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const encryptedSecret = encrypt(`oauth1:${oauthTokenSecret}`) ?? '';
    await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
      if (hasActivePublishOrPlug(state)) {
        throw new TenantError(
          409,
          'social_post_publish_in_progress',
          'Cannot replace the connected X account while a post is publishing or awaiting reconciliation.',
        );
      }
      return {
        nextState: state,
        nextEncryptedToken: xEncryptedToken,
        nextPendingOAuth: {
          state: oauthToken,
          encryptedCodeVerifier: encryptedSecret,
          redirectUri: callbackUrlStr,
          expiresAt,
        },
        result: undefined,
      };
    });
    const authorizeUrl = new URL('https://api.twitter.com/oauth/authenticate');
    authorizeUrl.searchParams.set('oauth_token', oauthToken);
    return { authorizationUrl: authorizeUrl.toString(), state: oauthToken };
  }

  const creds = xOAuthCredentials();
  if (!creds) {
    throw new TenantError(
      409,
      'x_oauth_client_not_configured',
      'X OAuth app credentials (X_API_KEY / X_CLIENT_ID) are not configured on this server.',
    );
  }
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const stateToken = `x_oauth_${siteId}_${randomBytes(16).toString('hex')}`;
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

  const encryptedVerifier = encrypt(codeVerifier) ?? '';
  await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
    if (hasActivePublishOrPlug(state)) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot replace the connected X account while a post is publishing or awaiting reconciliation.',
      );
    }
    return {
      nextState: state,
      nextEncryptedToken: xEncryptedToken,
      nextPendingOAuth: {
        state: stateToken,
        encryptedCodeVerifier: encryptedVerifier,
        redirectUri,
        expiresAt,
      },
      result: undefined,
    };
  });

  const authorizeUrl = new URL('https://twitter.com/i/oauth2/authorize');
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('client_id', creds.clientId);
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set(
    'scope',
    'tweet.read tweet.write users.read media.write offline.access',
  );
  authorizeUrl.searchParams.set('state', stateToken);
  authorizeUrl.searchParams.set('code_challenge', codeChallenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');

  return { authorizationUrl: authorizeUrl.toString(), state: stateToken };
}

export async function completeSiteSocialXOAuth(
  ctx: TenantScope,
  siteId: number,
  input: { code: string; state: string },
): Promise<SiteSocialState> {
  await ctx.assertSiteInOrg(siteId);
  const code = input.code.trim();
  const stateParam = input.state.trim();
  if (!code || !stateParam) {
    throw new TenantError(422, 'x_oauth_callback_invalid', 'Missing OAuth code or state.');
  }

  const pending = await lockAndMutateSiteSocial(
    ctx,
    siteId,
    async ({ state, xEncryptedToken, xPendingOAuth }) => {
      if (
        !xPendingOAuth ||
        xPendingOAuth.state !== stateParam ||
        xPendingOAuth.status === 'exchanging'
      ) {
        throw new TenantError(
          409,
          'x_oauth_state_mismatch',
          'X OAuth session state did not match or has already been consumed.',
        );
      }
      if (Date.parse(xPendingOAuth.expiresAt) < Date.now()) {
        throw new TenantError(409, 'x_oauth_state_expired', 'X OAuth session expired.');
      }
      let codeVerifier = '';
      try {
        codeVerifier = decrypt(xPendingOAuth.encryptedCodeVerifier) ?? '';
      } catch {
        throw new TenantError(409, 'x_oauth_state_invalid', 'Could not decrypt PKCE verifier.');
      }
      return {
        nextState: state,
        nextEncryptedToken: xEncryptedToken,
        nextPendingOAuth: {
          ...xPendingOAuth,
          status: 'exchanging',
        },
        result: { codeVerifier, redirectUri: xPendingOAuth.redirectUri },
      };
    },
  );

  let storedTokenValue = '';
  let refreshTokenValue: string | null = null;
  let expiresAtIso: string | null = null;
  let mediaWriteGranted: boolean | undefined = undefined;
  let grantedScopes: string[] | undefined = undefined;

  if (pending.codeVerifier.startsWith('oauth1:')) {
    const requestTokenSecret = pending.codeVerifier.slice('oauth1:'.length);
    const oauth1Key = process.env.X_API_KEY?.trim() || '';
    const oauth1Secret = process.env.X_API_SECRET?.trim() || '';
    const accessTokenUrl = 'https://api.twitter.com/oauth/access_token';
    let res: Response;
    try {
      res = await fetch(accessTokenUrl, {
        method: 'POST',
        headers: {
          authorization: signOAuth1Header({
            method: 'POST',
            url: accessTokenUrl,
            consumerKey: oauth1Key,
            consumerSecret: oauth1Secret,
            accessToken: stateParam,
            accessSecret: requestTokenSecret,
            extraOAuthParams: { oauth_verifier: code },
          }),
        },
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new TenantError(
        502,
        'x_api_unreachable',
        'Could not reach X OAuth 1.0a token endpoint.',
      );
    }
    if (!res.ok) {
      throw new TenantError(
        422,
        'x_oauth_exchange_failed',
        'X OAuth 1.0a token exchange failed. Please reauthorize the X account.',
      );
    }
    const bodyText = await res.text();
    const parsed = new URLSearchParams(bodyText);
    const accessToken = parsed.get('oauth_token')?.trim() || '';
    const accessSecret = parsed.get('oauth_token_secret')?.trim() || '';
    if (!accessToken || !accessSecret) {
      throw new TenantError(
        422,
        'x_oauth_exchange_failed',
        'X OAuth 1.0a endpoint did not return an access token pair.',
      );
    }
    storedTokenValue = `${accessToken}:${accessSecret}`;
    mediaWriteGranted = true;
  } else {
    const tokens = await requestXOAuthTokens(
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.codeVerifier,
      }),
    );
    storedTokenValue = tokens.accessToken;
    refreshTokenValue = tokens.refreshToken;
    expiresAtIso = tokens.expiresAtIso;
    mediaWriteGranted = tokens.mediaWriteGranted;
    grantedScopes = tokens.grantedScopes;
  }

  const verifiedUser = await verifyXAccessToken(storedTokenValue);
  const encryptedToken = encrypt(storedTokenValue);
  const encryptedRefresh = refreshTokenValue ? encrypt(refreshTokenValue) : null;

  return lockAndMutateSiteSocial(ctx, siteId, async ({ state, xPendingOAuth }) => {
    if (
      !xPendingOAuth ||
      xPendingOAuth.state !== stateParam ||
      xPendingOAuth.status !== 'exchanging'
    ) {
      throw new TenantError(
        409,
        'x_oauth_state_superseded',
        'X OAuth session was superseded or disconnected while completing authorization.',
      );
    }
    if (hasActivePublishOrPlug(state)) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot replace the connected X account while a post is publishing or awaiting reconciliation.',
      );
    }
    const nextState: SiteSocialState = {
      ...state,
      x: {
        connected: true,
        userId: verifiedUser.id,
        handle: verifiedUser.username,
        name: verifiedUser.name,
        verified: verifiedUser.verified,
        ...(verifiedUser.avatarUrl ? { avatarUrl: verifiedUser.avatarUrl } : {}),
        maxCharsPerPost: verifiedUser.verified ? 4_000 : 280,
        ...(mediaWriteGranted !== undefined ? { mediaWriteGranted } : {}),
        ...(grantedScopes ? { grantedScopes } : {}),
        connectedAt: new Date().toISOString(),
      },
    };
    return {
      nextState,
      nextEncryptedToken: encryptedToken,
      nextEncryptedRefreshToken: encryptedRefresh,
      nextTokenExpiresAt: expiresAtIso,
      nextPendingOAuth: null,
      result: sanitizePublicState(nextState),
    };
  });
}

export async function connectSiteSocialX(
  ctx: TenantScope,
  siteId: number,
  input?: { accessToken?: string | undefined },
): Promise<SiteSocialState> {
  await ctx.assertSiteInOrg(siteId);
  const rawToken = input?.accessToken?.trim() || process.env.X_OAUTH_ACCESS_TOKEN?.trim() || '';
  if (!rawToken) {
    throw new TenantError(
      409,
      'x_oauth_token_required',
      'Provide a valid X OAuth 2.0 access token (with tweet.read, tweet.write, and users.read scopes) to connect this product’s X account.',
    );
  }
  const verifiedUser = await verifyXAccessToken(rawToken);
  const encryptedToken = encrypt(rawToken);

  return lockAndMutateSiteSocial(ctx, siteId, async ({ state }) => {
    if (hasActivePublishOrPlug(state)) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot replace the connected X account while a post is publishing or awaiting reconciliation.',
      );
    }
    const nextState: SiteSocialState = {
      ...state,
      x: {
        connected: true,
        userId: verifiedUser.id,
        handle: verifiedUser.username,
        name: verifiedUser.name,
        verified: verifiedUser.verified,
        ...(verifiedUser.avatarUrl ? { avatarUrl: verifiedUser.avatarUrl } : {}),
        maxCharsPerPost: verifiedUser.verified ? 4_000 : 280,
        connectedAt: new Date().toISOString(),
      },
    };
    return {
      nextState,
      nextEncryptedToken: encryptedToken,
      nextEncryptedRefreshToken: null,
      nextTokenExpiresAt: null,
      nextPendingOAuth: null,
      result: sanitizePublicState(nextState),
    };
  });
}

export async function disconnectSiteSocialX(
  ctx: TenantScope,
  siteId: number,
): Promise<SiteSocialState> {
  await ctx.assertSiteInOrg(siteId);
  return lockAndMutateSiteSocial(ctx, siteId, async ({ state }) => {
    if (hasActivePublishOrPlug(state)) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot disconnect the X account while a post is publishing or awaiting reconciliation.',
      );
    }
    const nextState: SiteSocialState = {
      ...state,
      x: null,
    };
    return {
      nextState,
      nextEncryptedToken: null,
      nextEncryptedRefreshToken: null,
      nextTokenExpiresAt: null,
      nextPendingOAuth: null,
      result: sanitizePublicState(nextState),
    };
  });
}

export async function createSiteSocialDraft(
  ctx: TenantScope,
  siteId: number,
  input: {
    tweets: string[];
    mediaUrls?: string[] | undefined;
    mediaAltTexts?: string[] | undefined;
    tweetMedia?: SiteSocialTweetMediaItem[] | undefined;
    platform?: 'x' | 'youtube' | undefined;
    createdBy?: 'mika' | 'user' | undefined;
    replySettings?: SiteSocialReplySettings | undefined;
    communityId?: string | null | undefined;
    scheduledFor?: string | null | undefined;
    kind?: SiteSocialPostKind | undefined;
    article?: SiteSocialArticle | undefined;
    quoteTweetId?: string | null | undefined;
    campaignSlug?: string | null | undefined;
    autoPlug?: SiteSocialAutoPlugInput | null | undefined;
    callerCanSend?: boolean | undefined;
  },
): Promise<{ state: SiteSocialState; post: SiteSocialPostItem }> {
  await ctx.assertSiteInOrg(siteId);
  const kind: SiteSocialPostKind = input.kind === 'x_article' ? 'x_article' : 'post';
  const normalizedArticle = normalizeArticleInput(input.article);
  if (kind === 'x_article' && !normalizedArticle) {
    throw new TenantError(
      422,
      'social_article_invalid',
      'X Article drafts require an article payload with title and markdown.',
    );
  }
  const rawCleaned = input.tweets
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
  const cleaned =
    rawCleaned.length > 0
      ? rawCleaned
      : kind === 'x_article' && normalizedArticle
        ? [normalizedArticle.title]
        : [];
  if (cleaned.length === 0) {
    throw new TenantError(422, 'social_draft_empty', 'At least one post text is required.');
  }
  const cleanedMediaUrls = validateDraftMediaUrls(input.mediaUrls);
  const cleanedMediaAltTexts = parseMediaAltTexts(input.mediaAltTexts);
  const cleanedTweetMedia = validateDraftTweetMedia(input.tweetMedia, cleaned.length);
  const normalizedCommunity = normalizeXCommunityId(input.communityId);
  const normalizedQuoteTweetId = normalizeQuoteTweetId(input.quoteTweetId);
  const normalizedCampaignSlug = normalizeCampaignSlug(input.campaignSlug);
  const normalizedAutoPlug = normalizeAutoPlugInput(input.autoPlug);
  const platform = input.platform ?? 'x';
  if (platform !== 'x' && (Boolean(input.scheduledFor) || normalizedAutoPlug)) {
    throw new TenantError(
      422,
      'social_platform_publish_unsupported',
      'Scheduled publishing and auto-plug replies are only supported for X posts.',
    );
  }
  const scheduledMs = input.scheduledFor ? Date.parse(input.scheduledFor) : NaN;
  const scheduledIso =
    kind !== 'x_article' && Number.isFinite(scheduledMs) && scheduledMs > Date.now()
      ? new Date(scheduledMs).toISOString()
      : null;

  return lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
    if (state.posts.length >= 200) {
      throw new TenantError(
        409,
        'social_post_limit_reached',
        'Maximum of 200 social posts reached for this product. Delete an unused draft before creating a new one.',
      );
    }
    const needsTargetAccount = Boolean(scheduledIso || normalizedAutoPlug);
    if (needsTargetAccount && !state.x?.userId) {
      throw new TenantError(
        409,
        'x_account_not_connected',
        'Connect an X account before scheduling posts or configuring auto-plug replies.',
      );
    }
    const targetXUserId = needsTargetAccount ? state.x!.userId! : null;
    const nowIso = new Date().toISOString();
    const post: SiteSocialPostItem = {
      uid: `xpost_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      platform: input.platform ?? 'x',
      status: scheduledIso ? 'scheduled' : 'draft',
      kind,
      tweets: cleaned,
      ...(normalizedArticle ? { article: normalizedArticle } : {}),
      quoteTweetId: normalizedQuoteTweetId,
      campaignSlug: normalizedCampaignSlug,
      ...(normalizedAutoPlug ? { autoPlug: normalizedAutoPlug } : {}),
      lastErrorCode: null,
      lastErrorMessage: null,
      lastErrorAt: null,
      ...(cleanedMediaUrls.length > 0 ? { mediaUrls: cleanedMediaUrls } : {}),
      ...(cleanedMediaAltTexts.some(Boolean) ? { mediaAltTexts: cleanedMediaAltTexts } : {}),
      ...(cleanedTweetMedia.length > 0 ? { tweetMedia: cleanedTweetMedia } : {}),
      replySettings: parseReplySettings(input.replySettings),
      communityId: normalizedCommunity,
      scheduledFor: scheduledIso,
      targetXUserId,
      publishedTweetIds: [],
      publishUncertain: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      publishedAt: null,
      publishedUrl: null,
      createdBy: input.createdBy ?? 'user',
      publishingToken: null,
      publishingStartedAt: null,
      publishingLeaseExpiresAt: null,
    };
    const nextState: SiteSocialState = {
      ...state,
      posts: [post, ...state.posts],
    };
    return {
      nextState,
      nextEncryptedToken: xEncryptedToken,
      result: { state: sanitizePublicState(nextState), post: sanitizePublicPost(post) },
    };
  });
}

export async function updateSiteSocialDraft(
  ctx: TenantScope,
  siteId: number,
  postUid: string,
  tweets: string[],
  options?: {
    mediaUrls?: string[] | undefined;
    mediaAltTexts?: string[] | undefined;
    tweetMedia?: SiteSocialTweetMediaItem[] | undefined;
    replySettings?: SiteSocialReplySettings | undefined;
    communityId?: string | null | undefined;
    scheduledFor?: string | null | undefined;
    kind?: SiteSocialPostKind | undefined;
    article?: SiteSocialArticle | undefined;
    quoteTweetId?: string | null | undefined;
    campaignSlug?: string | null | undefined;
    autoPlug?: SiteSocialAutoPlugInput | null | undefined;
    callerCanSend?: boolean | undefined;
    expectedUpdatedAt?: string | undefined;
  },
): Promise<{ state: SiteSocialState; post: SiteSocialPostItem }> {
  await ctx.assertSiteInOrg(siteId);
  const normalizedArticle =
    options?.article !== undefined ? normalizeArticleInput(options.article) : undefined;
  const validatedQuoteTweetId =
    options?.quoteTweetId !== undefined ? normalizeQuoteTweetId(options.quoteTweetId) : undefined;
  const validatedCampaignSlug =
    options?.campaignSlug !== undefined ? normalizeCampaignSlug(options.campaignSlug) : undefined;
  const validatedAutoPlug =
    options?.autoPlug !== undefined ? normalizeAutoPlugInput(options.autoPlug) : undefined;
  const rawCleaned = tweets
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
  const validatedMediaUrls =
    options?.mediaUrls !== undefined ? validateDraftMediaUrls(options.mediaUrls) : undefined;
  return lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
    const idx = state.posts.findIndex((p) => p.uid === postUid);
    if (idx === -1) throw new TenantError(404, 'social_post_not_found', 'Social post not found.');
    const existing = state.posts[idx]!;
    if (
      options?.expectedUpdatedAt !== undefined &&
      existing.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new TenantError(
        409,
        'social_post_conflict',
        'Social post was modified concurrently; refresh and retry.',
      );
    }
    if (existing.status === 'publishing' || existing.publishUncertain) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot edit a post while publication is in progress or awaiting reconciliation.',
      );
    }
    if (existing.status === 'published' || (existing.publishedTweetIds?.length ?? 0) > 0) {
      throw new TenantError(
        409,
        'social_post_already_published',
        'Published or partially published posts cannot be edited.',
      );
    }
    if (
      options?.callerCanSend === false &&
      (existing.status === 'scheduled' ||
        Boolean(existing.scheduledFor) ||
        existing.autoPlug?.status === 'pending' ||
        options.scheduledFor != null ||
        options.autoPlug != null)
    ) {
      throw new TenantError(
        403,
        'insufficient_scope',
        "API key scope lacks 'send' permission required to schedule, configure auto-plug, or modify scheduled posts.",
      );
    }
    const nextKind: SiteSocialPostKind =
      options?.kind !== undefined ? options.kind : (existing.kind ?? 'post');
    const nextArticle = normalizedArticle !== undefined ? normalizedArticle : existing.article;
    if (nextKind === 'x_article' && !nextArticle) {
      throw new TenantError(
        422,
        'social_article_invalid',
        'X Article drafts require an article payload with title and markdown.',
      );
    }
    const cleaned =
      rawCleaned.length > 0
        ? rawCleaned
        : nextKind === 'x_article' && nextArticle
          ? [nextArticle.title]
          : [];
    if (cleaned.length === 0) {
      throw new TenantError(422, 'social_draft_empty', 'At least one post text is required.');
    }
    const validatedTweetMedia =
      options?.tweetMedia !== undefined
        ? validateDraftTweetMedia(options.tweetMedia, cleaned.length)
        : undefined;
    let nextScheduledFor = existing.status === 'scheduled' ? (existing.scheduledFor ?? null) : null;
    if (nextKind === 'x_article') {
      nextScheduledFor = null;
    } else if (options?.scheduledFor !== undefined) {
      if (options.scheduledFor === null || options.scheduledFor === '') {
        nextScheduledFor = null;
      } else {
        const ms = Date.parse(options.scheduledFor);
        nextScheduledFor =
          Number.isFinite(ms) && ms > Date.now() ? new Date(ms).toISOString() : null;
      }
    }
    const nextCommunityId =
      options?.communityId !== undefined
        ? normalizeXCommunityId(options.communityId)
        : (existing.communityId ?? null);
    const nextReplySettings =
      options?.replySettings !== undefined
        ? parseReplySettings(options.replySettings)
        : (existing.replySettings ?? 'everyone');
    const nextMediaUrls =
      validatedMediaUrls !== undefined ? validatedMediaUrls : (existing.mediaUrls ?? []);
    const nextMediaAltTexts =
      options?.mediaAltTexts !== undefined
        ? parseMediaAltTexts(options.mediaAltTexts)
        : (existing.mediaAltTexts ?? []);
    const nextTweetMedia =
      validatedTweetMedia !== undefined
        ? validatedTweetMedia
        : (existing.tweetMedia ?? []).filter((tm) => tm.tweetIndex < cleaned.length);
    const nextQuoteTweetId =
      validatedQuoteTweetId !== undefined ? validatedQuoteTweetId : (existing.quoteTweetId ?? null);
    const nextCampaignSlug =
      validatedCampaignSlug !== undefined ? validatedCampaignSlug : (existing.campaignSlug ?? null);
    const nextAutoPlug =
      validatedAutoPlug === null
        ? undefined
        : validatedAutoPlug !== undefined
          ? validatedAutoPlug
          : existing.autoPlug;

    const needsTargetAccount = Boolean(nextScheduledFor || nextAutoPlug);
    if (existing.platform !== 'x' && (needsTargetAccount || Boolean(options?.scheduledFor))) {
      throw new TenantError(
        422,
        'social_platform_publish_unsupported',
        'Scheduled publishing and auto-plug replies are only supported for X posts.',
      );
    }
    const isReconfirming =
      (nextScheduledFor !== null && existing.scheduledFor === null) ||
      (options?.autoPlug !== undefined && options.autoPlug !== null);
    const isPausedForAccountChange = existing.lastErrorCode === 'x_account_changed';
    let nextTargetXUserId: string | null;
    if (!needsTargetAccount) {
      nextTargetXUserId = null;
    } else if (isPausedForAccountChange && !isReconfirming) {
      // Ordinary text edit on a paused draft (even with pending auto-plug) must
      // NOT silently bind the current account; wait for explicit reschedule/auto-plug edit.
      nextTargetXUserId = null;
    } else if (isReconfirming && existing.scheduledFor === null) {
      nextTargetXUserId = state.x?.userId ?? null;
    } else {
      // Preserve existing targetXUserId across ordinary edits of already-bound posts.
      nextTargetXUserId =
        existing.targetXUserId ?? (isReconfirming ? (state.x?.userId ?? null) : null);
    }
    const keepAccountChangeNotice = isPausedForAccountChange && !isReconfirming;
    if (needsTargetAccount && !nextTargetXUserId && !keepAccountChangeNotice) {
      throw new TenantError(
        409,
        'x_account_not_connected',
        'Connect an X account before scheduling posts or configuring auto-plug replies.',
      );
    }

    const updated: SiteSocialPostItem = {
      ...existing,
      kind: nextKind,
      tweets: cleaned,
      ...(nextArticle ? { article: nextArticle } : {}),
      quoteTweetId: nextQuoteTweetId,
      campaignSlug: nextCampaignSlug,
      ...(nextAutoPlug ? { autoPlug: nextAutoPlug } : {}),
      mediaUrls: nextMediaUrls,
      mediaAltTexts: nextMediaAltTexts,
      tweetMedia: nextTweetMedia,
      status: nextScheduledFor ? 'scheduled' : 'draft',
      scheduledFor: nextScheduledFor,
      targetXUserId: nextTargetXUserId,
      communityId: nextCommunityId,
      replySettings: nextReplySettings,
      lastErrorCode: keepAccountChangeNotice ? existing.lastErrorCode : null,
      lastErrorMessage: keepAccountChangeNotice ? existing.lastErrorMessage : null,
      lastErrorAt: keepAccountChangeNotice ? existing.lastErrorAt : null,
      updatedAt: new Date().toISOString(),
    };
    if (!nextArticle) delete updated.article;
    if (!nextAutoPlug) delete updated.autoPlug;
    const nextPosts = [...state.posts];
    nextPosts[idx] = updated;
    const nextState: SiteSocialState = { ...state, posts: nextPosts };
    return {
      nextState,
      nextEncryptedToken: xEncryptedToken,
      result: { state: sanitizePublicState(nextState), post: sanitizePublicPost(updated) },
    };
  });
}

export const X_MEDIA_RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
const X_MEDIA_STATUS_MAX_WAIT_MS = 120_000;
const DEFAULT_THREAD_DELAY_MS = 2_000;

export type SocialUploadMediaDeps = {
  fetchImpl?: typeof fetch | undefined;
  sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  nowImpl?: (() => number) | undefined;
  onLeaseRenew?: (() => Promise<void>) | undefined;
};

type XProcessingInfo = {
  state?: string | undefined;
  check_after_secs?: number | undefined;
  error?: { code?: number; name?: string; message?: string } | undefined;
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeCdnContentType(raw: string | null, fallbackUrl: string): string {
  const base = raw?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (
    base === 'video/mp4' ||
    base === 'image/gif' ||
    base === 'image/jpeg' ||
    base === 'image/png' ||
    base === 'image/webp'
  ) {
    return base;
  }
  const kind = inferMediaKindFromUrl(fallbackUrl);
  if (kind === 'video') return 'video/mp4';
  if (kind === 'gif') return 'image/gif';
  return 'image/jpeg';
}

function extractProcessingInfo(payload: unknown): XProcessingInfo | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const obj = payload as { processing_info?: unknown; data?: { processing_info?: unknown } };
  const raw = obj.data?.processing_info ?? obj.processing_info;
  if (!raw || typeof raw !== 'object') return undefined;
  return raw as XProcessingInfo;
}

async function attachXMediaAltText(params: {
  accessToken: string;
  isOAuth1: boolean;
  mediaId: string;
  altText?: string | undefined;
  fetchImpl: typeof fetch;
}): Promise<void> {
  const cleanAlt = params.altText?.trim().slice(0, 1_000);
  if (!cleanAlt) return;
  const metaUrl = params.isOAuth1
    ? 'https://upload.twitter.com/1.1/media/metadata/create.json'
    : 'https://api.x.com/2/media/metadata';
  const metaBody = params.isOAuth1
    ? { media_id: params.mediaId, alt_text: { text: cleanAlt } }
    : { id: params.mediaId, metadata: { alt_text: { text: cleanAlt } } };
  let metaRes: Response;
  try {
    metaRes = await params.fetchImpl(metaUrl, {
      method: 'POST',
      headers: {
        authorization: xAuthHeaderForStoredCredential(params.accessToken, 'POST', metaUrl),
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(metaBody),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new TenantError(
      502,
      'x_media_alt_text_unreachable',
      'Connection to X Media Metadata API timed out while setting alt text.',
    );
  }
  if (!metaRes.ok) {
    throw new TenantError(
      502,
      'x_media_alt_text_failed',
      `X Media Metadata API rejected the media alt text (HTTP ${metaRes.status}).`,
    );
  }
}

async function uploadChunkedMediaToX(params: {
  accessToken: string;
  isOAuth1: boolean;
  safeUrl: string;
  mediaType: 'video/mp4' | 'image/gif';
  mediaCategory: 'tweet_video' | 'tweet_gif';
  maxBytes: number;
  altText?: string | undefined;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  nowImpl: () => number;
  onLeaseRenew?: (() => Promise<void>) | undefined;
}): Promise<string> {
  const {
    accessToken,
    isOAuth1,
    safeUrl,
    mediaType,
    mediaCategory,
    maxBytes,
    fetchImpl,
    sleepImpl,
    nowImpl,
    onLeaseRenew,
  } = params;

  // 1. HEAD allowlisted CDN URL to inspect total length & content type without buffering
  let headRes: Response;
  try {
    headRes = await fetchImpl(safeUrl, {
      method: 'HEAD',
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new TenantError(
      502,
      'x_media_download_failed',
      'Failed to inspect attached media on CDN before publishing to X.',
    );
  }
  if (!headRes.ok) {
    throw new TenantError(
      422,
      'x_media_download_failed',
      `Attached media returned HTTP ${headRes.status} from CDN.`,
    );
  }
  const contentLengthHeader = headRes.headers.get('content-length');
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  if (!Number.isInteger(totalBytes) || totalBytes <= 0 || totalBytes > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw new TenantError(
      422,
      'x_media_size_invalid',
      `Attached ${mediaCategory === 'tweet_video' ? 'video' : 'GIF'} must have a valid Content-Length up to ${maxMb} MB.`,
    );
  }

  // 2. INIT
  const initUrl = isOAuth1
    ? 'https://upload.twitter.com/1.1/media/upload.json'
    : 'https://api.x.com/2/media/upload/initialize';
  let initRes: Response;
  try {
    if (isOAuth1) {
      const formParams: Record<string, string> = {
        command: 'INIT',
        total_bytes: String(totalBytes),
        media_type: mediaType,
        media_category: mediaCategory,
      };
      const form = new URLSearchParams(formParams);
      initRes = await fetchImpl(initUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(accessToken, 'POST', initUrl, formParams),
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
    } else {
      initRes = await fetchImpl(initUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(accessToken, 'POST', initUrl),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          media_type: mediaType,
          total_bytes: totalBytes,
          media_category: mediaCategory,
        }),
        signal: AbortSignal.timeout(20_000),
      });
    }
  } catch {
    throw new TenantError(
      502,
      'x_media_upload_unreachable',
      'Connection to X Media Upload API timed out during INIT.',
    );
  }
  if (!initRes.ok) {
    throwIfXMediaForbidden(initRes, isOAuth1, 'INIT');
    throw new TenantError(
      502,
      'x_media_upload_failed',
      `X Media Upload API rejected INIT (HTTP ${initRes.status}).`,
    );
  }
  const initPayload = (await initRes.json().catch(() => null)) as {
    media_id_string?: string;
    data?: { id?: string };
  } | null;
  const mediaId = (initPayload?.media_id_string ?? initPayload?.data?.id)?.trim();
  if (!mediaId) {
    throw new TenantError(
      502,
      'x_media_upload_failed',
      'X Media Upload API INIT did not return a media ID.',
    );
  }

  // 3. APPEND in strict 2MB HTTP Range (206) slices — never buffer whole file in RAM
  const appendUrl = isOAuth1
    ? 'https://upload.twitter.com/1.1/media/upload.json'
    : `https://api.x.com/2/media/upload/${encodeURIComponent(mediaId)}/append`;
  let segmentIndex = 0;
  for (let start = 0; start < totalBytes; start += X_MEDIA_RANGE_CHUNK_BYTES) {
    const end = Math.min(start + X_MEDIA_RANGE_CHUNK_BYTES - 1, totalBytes - 1);
    const expectedLength = end - start + 1;
    let rangeRes: Response;
    try {
      rangeRes = await fetchImpl(safeUrl, {
        method: 'GET',
        headers: { Range: `bytes=${start}-${end}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new TenantError(
        502,
        'x_media_download_failed',
        `Failed to fetch media chunk ${segmentIndex} from CDN.`,
      );
    }
    if (rangeRes.status !== 206) {
      await rangeRes.body?.cancel().catch(() => undefined);
      throw new TenantError(
        502,
        'x_media_range_unsupported',
        `CDN origin returned HTTP ${rangeRes.status} instead of 206 Partial Content for Range request.`,
      );
    }
    const contentRange = rangeRes.headers.get('content-range');
    if (contentRange) {
      const expectedRange = `bytes ${start}-${end}/${totalBytes}`;
      if (contentRange.trim() !== expectedRange) {
        await rangeRes.body?.cancel().catch(() => undefined);
        throw new TenantError(
          502,
          'x_media_range_unsupported',
          `CDN origin returned unexpected Content-Range '${contentRange}' (expected '${expectedRange}').`,
        );
      }
    }
    const chunkBuf = Buffer.from(await rangeRes.arrayBuffer());
    if (chunkBuf.length !== expectedLength || chunkBuf.length > X_MEDIA_RANGE_CHUNK_BYTES) {
      throw new TenantError(
        502,
        'x_media_download_failed',
        `CDN returned unexpected chunk size (${chunkBuf.length} bytes, expected ${expectedLength}).`,
      );
    }

    const form = new FormData();
    if (isOAuth1) {
      form.set('command', 'APPEND');
      form.set('media_id', mediaId);
    }
    form.set('segment_index', String(segmentIndex));
    form.set('media', new Blob([chunkBuf], { type: mediaType }), `chunk-${segmentIndex}`);

    let appendRes: Response;
    try {
      appendRes = await fetchImpl(appendUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(accessToken, 'POST', appendUrl),
          accept: 'application/json',
        },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new TenantError(
        502,
        'x_media_upload_unreachable',
        `Connection to X Media Upload API timed out during APPEND segment ${segmentIndex}.`,
      );
    }
    if (!appendRes.ok) {
      throwIfXMediaForbidden(appendRes, isOAuth1, `APPEND segment ${segmentIndex}`);
      throw new TenantError(
        502,
        'x_media_upload_failed',
        `X Media Upload API rejected APPEND segment ${segmentIndex} (HTTP ${appendRes.status}).`,
      );
    }
    segmentIndex += 1;
    if (onLeaseRenew) await onLeaseRenew();
  }

  // 4. FINALIZE
  const finalizeUrl = isOAuth1
    ? 'https://upload.twitter.com/1.1/media/upload.json'
    : `https://api.x.com/2/media/upload/${encodeURIComponent(mediaId)}/finalize`;
  let finalizeRes: Response;
  try {
    if (isOAuth1) {
      const formParams: Record<string, string> = { command: 'FINALIZE', media_id: mediaId };
      const form = new URLSearchParams(formParams);
      finalizeRes = await fetchImpl(finalizeUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(
            accessToken,
            'POST',
            finalizeUrl,
            formParams,
          ),
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
    } else {
      finalizeRes = await fetchImpl(finalizeUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(accessToken, 'POST', finalizeUrl),
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(20_000),
      });
    }
  } catch {
    throw new TenantError(
      502,
      'x_media_upload_unreachable',
      'Connection to X Media Upload API timed out during FINALIZE.',
    );
  }
  if (!finalizeRes.ok) {
    throwIfXMediaForbidden(finalizeRes, isOAuth1, 'FINALIZE');
    throw new TenantError(
      502,
      'x_media_upload_failed',
      `X Media Upload API rejected FINALIZE (HTTP ${finalizeRes.status}).`,
    );
  }
  const finalizePayload = await finalizeRes.json().catch(() => null);
  let processingInfo = extractProcessingInfo(finalizePayload);

  // 5. Poll STATUS while pending or in_progress (clamped 1-15s, total wait <= 120s)
  const pollStartedAt = nowImpl();
  while (
    processingInfo &&
    (processingInfo.state === 'pending' || processingInfo.state === 'in_progress')
  ) {
    const rawWaitSecs =
      typeof processingInfo.check_after_secs === 'number' &&
      Number.isFinite(processingInfo.check_after_secs)
        ? processingInfo.check_after_secs
        : 2;
    const waitMs = Math.max(1, Math.min(15, Math.ceil(rawWaitSecs))) * 1_000;
    if (nowImpl() - pollStartedAt + waitMs > X_MEDIA_STATUS_MAX_WAIT_MS) {
      throw new TenantError(
        504,
        'x_media_processing_timeout',
        'X media processing did not complete within 120 seconds.',
      );
    }
    await sleepImpl(waitMs);
    if (onLeaseRenew) await onLeaseRenew();

    const statusUrl = isOAuth1
      ? `https://upload.twitter.com/1.1/media/upload.json?command=STATUS&media_id=${encodeURIComponent(mediaId)}`
      : `https://api.x.com/2/media/upload?command=STATUS&media_id=${encodeURIComponent(mediaId)}`;
    let statusRes: Response;
    try {
      statusRes = await fetchImpl(statusUrl, {
        method: 'GET',
        headers: {
          authorization: xAuthHeaderForStoredCredential(accessToken, 'GET', statusUrl),
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new TenantError(
        502,
        'x_media_upload_unreachable',
        'Connection to X Media Upload API timed out while polling STATUS.',
      );
    }
    if (!statusRes.ok) {
      throwIfXMediaForbidden(statusRes, isOAuth1, 'STATUS poll');
      throw new TenantError(
        502,
        'x_media_upload_failed',
        `X Media Upload API rejected STATUS poll (HTTP ${statusRes.status}).`,
      );
    }
    const statusPayload = await statusRes.json().catch(() => null);
    processingInfo = extractProcessingInfo(statusPayload);
  }

  if (processingInfo?.state === 'failed') {
    const detail =
      processingInfo.error?.message ||
      processingInfo.error?.name ||
      'X rejected the media during processing.';
    throw new TenantError(422, 'x_media_processing_failed', truncateErrorMessage(detail));
  }

  if (mediaCategory === 'tweet_gif') {
    await attachXMediaAltText({
      accessToken,
      isOAuth1,
      mediaId,
      altText: params.altText,
      fetchImpl,
    });
  }

  return mediaId;
}

export async function uploadMediaToX(
  params: {
    accessToken: string;
    imageUrl: string;
    altText?: string | undefined;
  } & SocialUploadMediaDeps,
): Promise<string> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const sleepImpl = params.sleepImpl ?? defaultSleep;
  const nowImpl = params.nowImpl ?? Date.now;
  const safeUrl = normalizeAllowedSocialMediaUrl(params.imageUrl);
  if (!safeUrl) {
    throw new TenantError(
      422,
      'x_media_url_invalid',
      'Only media hosted on the Arcops CDN can be attached to X posts.',
    );
  }
  const isOAuth1 = params.accessToken.indexOf(':') > 0 && hasXOAuth1AppCredentials();
  const urlKind = inferMediaKindFromUrl(safeUrl);
  if (urlKind === 'video' || urlKind === 'gif') {
    return uploadChunkedMediaToX({
      accessToken: params.accessToken,
      isOAuth1,
      safeUrl,
      mediaType: urlKind === 'video' ? 'video/mp4' : 'image/gif',
      mediaCategory: urlKind === 'video' ? 'tweet_video' : 'tweet_gif',
      maxBytes: urlKind === 'video' ? 128 * 1024 * 1024 : 15 * 1024 * 1024,
      altText: params.altText,
      fetchImpl,
      sleepImpl,
      nowImpl,
      onLeaseRenew: params.onLeaseRenew,
    });
  }

  let imgRes: Response;
  try {
    imgRes = await fetchImpl(safeUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new TenantError(
      502,
      'x_media_download_failed',
      'Failed to download the attached media from CDN before publishing to X.',
    );
  }
  if (!imgRes.ok) {
    throw new TenantError(
      422,
      'x_media_download_failed',
      `Attached media returned HTTP ${imgRes.status} from CDN.`,
    );
  }
  const detectedType = normalizeCdnContentType(imgRes.headers.get('content-type'), safeUrl);
  if (detectedType === 'video/mp4' || detectedType === 'image/gif') {
    await imgRes.body?.cancel().catch(() => undefined);
    return uploadChunkedMediaToX({
      accessToken: params.accessToken,
      isOAuth1,
      safeUrl,
      mediaType: detectedType,
      mediaCategory: detectedType === 'video/mp4' ? 'tweet_video' : 'tweet_gif',
      maxBytes: detectedType === 'video/mp4' ? 128 * 1024 * 1024 : 15 * 1024 * 1024,
      altText: params.altText,
      fetchImpl,
      sleepImpl,
      nowImpl,
      onLeaseRenew: params.onLeaseRenew,
    });
  }
  const contentLengthHeader = imgRes.headers.get('content-length');
  const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > 5 * 1024 * 1024) {
    await imgRes.body?.cancel().catch(() => undefined);
    throw new TenantError(
      422,
      'x_media_size_invalid',
      'Attached image must be non-empty and at most 5 MB for X.',
    );
  }
  const bytes = Buffer.from(await imgRes.arrayBuffer());
  if (bytes.length === 0 || bytes.length > 5 * 1024 * 1024) {
    throw new TenantError(
      422,
      'x_media_size_invalid',
      'Attached image must be non-empty and at most 5 MB for X.',
    );
  }

  const uploadUrl = isOAuth1
    ? 'https://upload.twitter.com/1.1/media/upload.json'
    : 'https://api.x.com/2/media/upload';
  let uploadRes: Response;
  try {
    if (isOAuth1) {
      const form = new FormData();
      form.set('media_data', bytes.toString('base64'));
      uploadRes = await fetchImpl(uploadUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(params.accessToken, 'POST', uploadUrl),
          accept: 'application/json',
        },
        body: form,
        signal: AbortSignal.timeout(20_000),
      });
    } else {
      uploadRes = await fetchImpl(uploadUrl, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(params.accessToken, 'POST', uploadUrl),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          media: bytes.toString('base64'),
          media_category: 'tweet_image',
        }),
        signal: AbortSignal.timeout(20_000),
      });
    }
  } catch {
    throw new TenantError(
      502,
      'x_media_upload_unreachable',
      'Connection to X Media Upload API timed out.',
    );
  }
  if (!uploadRes.ok) {
    throwIfXMediaForbidden(uploadRes, isOAuth1, 'image upload');
    throw new TenantError(
      502,
      'x_media_upload_failed',
      `X Media Upload API rejected the image (HTTP ${uploadRes.status}).`,
    );
  }
  const payload = (await uploadRes.json().catch(() => null)) as {
    media_id_string?: string;
    data?: { id?: string };
  } | null;
  const mediaId = (payload?.media_id_string ?? payload?.data?.id)?.trim();
  if (!mediaId) {
    throw new TenantError(
      502,
      'x_media_upload_failed',
      'X Media Upload API did not return a media ID.',
    );
  }

  await attachXMediaAltText({
    accessToken: params.accessToken,
    isOAuth1,
    mediaId,
    altText: params.altText,
    fetchImpl,
  });

  return mediaId;
}

export type SocialPublishDeps = {
  fetchImpl?: typeof fetch | undefined;
  sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  nowImpl?: (() => number) | undefined;
  threadDelayMs?: number | undefined;
  expectedScheduledFor?: string | undefined;
  expectedUpdatedAt?: string | undefined;
  eligibilityNowMs?: number | undefined;
};

export async function publishSiteSocialPost(
  ctx: TenantScope,
  siteId: number,
  postUid: string,
  deps?: SocialPublishDeps,
): Promise<{ state: SiteSocialState; post: SiteSocialPostItem; skippedStale?: boolean }> {
  await ctx.assertSiteInOrg(siteId);
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const sleepImpl = deps?.sleepImpl ?? defaultSleep;
  const nowImpl = deps?.nowImpl ?? Date.now;
  const eligibilityNowMs = deps?.eligibilityNowMs ?? nowImpl();
  const threadDelayMs =
    deps?.threadDelayMs !== undefined ? Math.max(0, deps.threadDelayMs) : DEFAULT_THREAD_DELAY_MS;

  // Reserve the draft under row lock so concurrent publishes and edits are rejected.
  const reservation = await lockAndMutateSiteSocial<{
    alreadyPublished: boolean;
    skippedStale: boolean;
    needsReconcile: boolean;
    legacyNeedsOwnerCheck?: boolean | undefined;
    priorStartedAt: string | null;
    priorStatus?: SiteSocialPostStatus | undefined;
    state: SiteSocialState;
    post: SiteSocialPostItem;
    accessToken: string;
    userId: string;
    handle: string;
    mediaWriteGranted?: boolean | undefined;
    tweets: string[];
    existingPublishedIds: string[];
    reservationToken: string;
  }>(
    ctx,
    siteId,
    async ({ site, state, xEncryptedToken, xEncryptedRefreshToken, xTokenExpiresAt }) => {
      const idx = state.posts.findIndex((p) => p.uid === postUid);
      if (idx === -1) throw new TenantError(404, 'social_post_not_found', 'Social post not found.');
      const post = state.posts[idx]!;
      if (deps?.expectedScheduledFor !== undefined && site.archivedAt != null) {
        return {
          nextState: state,
          nextEncryptedToken: xEncryptedToken,
          result: {
            alreadyPublished: false,
            skippedStale: true,
            needsReconcile: false,
            priorStartedAt: null,
            state: sanitizePublicState(state),
            post: sanitizePublicPost(post),
            accessToken: '',
            userId: '',
            handle: '',
            tweets: [],
            existingPublishedIds: [],
            reservationToken: '',
          },
        };
      }
      if (deps?.expectedUpdatedAt !== undefined && post.updatedAt !== deps.expectedUpdatedAt) {
        throw new TenantError(
          409,
          'social_post_conflict',
          'Social post was modified concurrently; refresh and retry.',
        );
      }
      if (deps?.expectedScheduledFor !== undefined) {
        const currentScheduledMs = post.scheduledFor ? Date.parse(post.scheduledFor) : NaN;
        if (
          post.status !== 'scheduled' ||
          post.scheduledFor !== deps.expectedScheduledFor ||
          !Number.isFinite(currentScheduledMs) ||
          currentScheduledMs > eligibilityNowMs
        ) {
          return {
            nextState: state,
            nextEncryptedToken: xEncryptedToken,
            result: {
              alreadyPublished: false,
              skippedStale: true,
              needsReconcile: false,
              priorStartedAt: null,
              state: sanitizePublicState(state),
              post: sanitizePublicPost(post),
              accessToken: '',
              userId: '',
              handle: '',
              tweets: [],
              existingPublishedIds: [],
              reservationToken: '',
            },
          };
        }
      }
      if (post.platform !== 'x') {
        throw new TenantError(
          409,
          'social_platform_publish_unsupported',
          'Only X posts can be published directly right now.',
        );
      }
      if (post.kind === 'x_article') {
        throw new TenantError(
          422,
          'x_article_manual_publish_required',
          'X Articles must be published manually on x.com, then recorded with Mark Published.',
        );
      }
      if (post.status === 'published') {
        return {
          nextState: state,
          nextEncryptedToken: xEncryptedToken,
          result: {
            alreadyPublished: true,
            skippedStale: false,
            needsReconcile: false,
            priorStartedAt: null,
            state: sanitizePublicState(state),
            post: sanitizePublicPost(post),
            accessToken: '',
            userId: '',
            handle: '',
            tweets: [],
            existingPublishedIds: [],
            reservationToken: '',
          },
        };
      }
      if (isLeaseStillLive(post)) {
        throw new TenantError(
          409,
          'social_post_publish_in_progress',
          'This post is currently being published.',
        );
      }
      const needsReconcile = post.status === 'publishing' || Boolean(post.publishUncertain);
      if (!state.x?.connected || !state.x.userId || !xEncryptedToken) {
        throw new TenantError(
          409,
          'x_account_not_connected',
          'Connect an authorized X account for this product before publishing.',
        );
      }
      if (
        deps?.expectedScheduledFor !== undefined &&
        (!post.targetXUserId || post.targetXUserId !== state.x.userId)
      ) {
        const errAt = new Date(nowImpl()).toISOString();
        const paused: SiteSocialPostItem = {
          ...post,
          status: 'draft',
          scheduledFor: null,
          targetXUserId: null,
          lastErrorCode: 'x_account_changed',
          lastErrorMessage:
            'Target X account is missing or changed since this post was scheduled. Re-confirm and reschedule before publishing.',
          lastErrorAt: errAt,
          updatedAt: errAt,
        };
        const nextPosts = [...state.posts];
        nextPosts[idx] = paused;
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: {
            alreadyPublished: false,
            skippedStale: true,
            needsReconcile: false,
            priorStartedAt: null,
            state: sanitizePublicState({ ...state, posts: nextPosts }),
            post: sanitizePublicPost(paused),
            accessToken: '',
            userId: '',
            handle: '',
            tweets: [],
            existingPublishedIds: [],
            reservationToken: '',
          },
        };
      }
      let accessToken: string | null = null;
      let nextEncToken: string | null = xEncryptedToken;
      let nextEncRefresh: string | null | undefined = undefined;
      let nextExpiresAt: string | null | undefined = undefined;
      let nextXConnection: SiteSocialXConnection = state.x;
      try {
        accessToken = decrypt(xEncryptedToken);
      } catch {
        accessToken = null;
      }
      const expiresMs = xTokenExpiresAt ? Date.parse(xTokenExpiresAt) : NaN;
      if (
        xEncryptedRefreshToken &&
        Number.isFinite(expiresMs) &&
        expiresMs - Date.now() < 5 * 60_000
      ) {
        let refreshPlain = '';
        try {
          refreshPlain = decrypt(xEncryptedRefreshToken) ?? '';
        } catch {
          refreshPlain = '';
        }
        if (refreshPlain) {
          const refreshed = await requestXOAuthTokens(
            new URLSearchParams({
              grant_type: 'refresh_token',
              refresh_token: refreshPlain,
            }),
          );
          accessToken = refreshed.accessToken;
          nextEncToken = encrypt(refreshed.accessToken);
          if (refreshed.refreshToken) {
            nextEncRefresh = encrypt(refreshed.refreshToken);
          }
          nextExpiresAt = refreshed.expiresAtIso;
          nextXConnection =
            mergeRefreshedXConnection(nextXConnection, refreshed) ?? nextXConnection;
        }
      }
      if (!accessToken) {
        throw new TenantError(
          409,
          'x_oauth_reconnect_required',
          'Stored X OAuth credential could not be decrypted. Reconnect the X account.',
        );
      }
      const mediaWriteGrantedAtReserve = nextXConnection.mediaWriteGranted;

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const leaseExpiresIso = new Date(nowMs + PUBLISHING_LEASE_MS).toISOString();
      const reservationToken = randomUUID();
      const frozenTweets = [...post.tweets];
      const existingPublishedIds = [...(post.publishedTweetIds ?? [])];
      if (post.lastErrorCode === 'x_account_changed') {
        throw new TenantError(
          409,
          'x_account_changed',
          'This post was paused because the connected X account changed. Edit or reschedule to confirm the current account before publishing.',
        );
      }
      let legacyNeedsOwnerCheck = false;
      if (existingPublishedIds.length > 0 || needsReconcile) {
        if (post.targetXUserId && post.targetXUserId !== state.x.userId) {
          throw new TenantError(
            409,
            'x_account_changed',
            'Cannot continue or reconcile a partially published thread under a different X account.',
          );
        }
        if (!post.targetXUserId) {
          // Allow read-only ownership verification on the connected account for
          // legacy pre-upgrade partial or uncertain records before binding/continuing.
          legacyNeedsOwnerCheck = true;
        }
      } else if (post.targetXUserId && post.targetXUserId !== state.x.userId) {
        throw new TenantError(
          409,
          'x_account_changed',
          'This post is bound to a different X account. Edit or reschedule to confirm the current account before publishing.',
        );
      }
      const priorStartedAt = post.publishingStartedAt ?? post.updatedAt ?? nowIso;
      const priorStatus = post.status;
      const reservedPost: SiteSocialPostItem = {
        ...post,
        status: 'publishing',
        targetXUserId: legacyNeedsOwnerCheck ? null : state.x.userId,
        publishUncertain: needsReconcile,
        publishingToken: reservationToken,
        publishingStartedAt: needsReconcile ? priorStartedAt : nowIso,
        publishingLeaseExpiresAt: leaseExpiresIso,
        updatedAt: nowIso,
      };
      const nextPosts = [...state.posts];
      nextPosts[idx] = reservedPost;
      const nextState: SiteSocialState = {
        ...state,
        x: nextXConnection,
        posts: nextPosts,
      };

      return {
        nextState,
        nextEncryptedToken: nextEncToken,
        nextEncryptedRefreshToken: nextEncRefresh,
        nextTokenExpiresAt: nextExpiresAt,
        result: {
          alreadyPublished: false,
          skippedStale: false,
          needsReconcile,
          legacyNeedsOwnerCheck,
          priorStartedAt,
          priorStatus,
          state: sanitizePublicState(nextState),
          post: sanitizePublicPost(reservedPost),
          accessToken,
          userId: state.x.userId,
          handle: nextXConnection.handle,
          mediaWriteGranted: mediaWriteGrantedAtReserve,
          tweets: frozenTweets,
          existingPublishedIds,
          reservationToken,
        },
      };
    },
  );

  if (reservation.alreadyPublished) {
    return { state: reservation.state, post: reservation.post };
  }
  if (reservation.skippedStale) {
    return { state: reservation.state, post: reservation.post, skippedStale: true };
  }

  let publishedIds = [...reservation.existingPublishedIds];

  if (reservation.legacyNeedsOwnerCheck && publishedIds.length > 0) {
    let ownedByConnected = false;
    try {
      ownedByConnected = await verifyTweetsOwnedByUser({
        accessToken: reservation.accessToken,
        userId: reservation.userId,
        tweetIds: publishedIds,
        fetchImpl,
      });
    } catch (err) {
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          status: reservation.needsReconcile ? 'publishing' : (reservation.priorStatus ?? 'draft'),
          publishUncertain: reservation.needsReconcile,
          targetXUserId: null,
          publishingToken: reservation.needsReconcile ? reservation.reservationToken : null,
          publishingStartedAt: reservation.needsReconcile ? reservation.priorStartedAt : null,
          publishingLeaseExpiresAt: null,
          updatedAt: new Date().toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw err;
    }
    if (!ownedByConnected) {
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          status: reservation.needsReconcile
            ? 'publishing'
            : reservation.priorStatus === 'failed'
              ? 'failed'
              : 'draft',
          scheduledFor:
            !reservation.needsReconcile && reservation.priorStatus === 'scheduled'
              ? null
              : state.posts[idx]!.scheduledFor,
          publishUncertain: reservation.needsReconcile,
          targetXUserId: null,
          publishingToken: reservation.needsReconcile ? reservation.reservationToken : null,
          publishingStartedAt: reservation.needsReconcile ? reservation.priorStartedAt : null,
          publishingLeaseExpiresAt: null,
          updatedAt: new Date().toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw new TenantError(
        409,
        'x_account_changed',
        'Prior published tweet(s) on this legacy post do not belong to the currently connected X account.',
      );
    }
    if (!reservation.needsReconcile) {
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          targetXUserId: reservation.userId,
          updatedAt: new Date().toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
    }
  }

  if (reservation.needsReconcile) {
    let reconciled: { reconciledIds: string[]; verifiedNextStep: boolean };
    try {
      reconciled = await reconcileUncertainTweetOnX({
        accessToken: reservation.accessToken,
        userId: reservation.userId,
        tweets: reservation.tweets,
        existingPublishedIds: publishedIds,
        startedAtIso: reservation.priorStartedAt,
        fetchImpl,
      });
    } catch (err) {
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          status: 'publishing',
          publishUncertain: true,
          publishingLeaseExpiresAt: null,
          updatedAt: new Date().toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw err;
    }
    publishedIds = reconciled.reconciledIds;
    if (!reconciled.verifiedNextStep) {
      // Keep the draft in uncertain state so we never guess or double-post
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const held: SiteSocialPostItem = {
          ...state.posts[idx]!,
          status: 'publishing',
          publishUncertain: true,
          publishedTweetIds: publishedIds,
          publishingLeaseExpiresAt: null,
          updatedAt: new Date().toISOString(),
        };
        const nextPosts = [...state.posts];
        nextPosts[idx] = held;
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw new TenantError(
        409,
        'x_publish_outcome_uncertain',
        'A prior publish attempt had an ambiguous outcome on X. Check the X account timeline before retrying.',
      );
    }
    if (reservation.legacyNeedsOwnerCheck) {
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          targetXUserId: reservation.userId,
          updatedAt: new Date().toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
    }
  }

  const renewPublishLease = async () => {
    await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
      const idx = state.posts.findIndex(
        (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
      );
      if (idx === -1) {
        throw new TenantError(
          409,
          'social_post_lease_lost',
          'Publication lease was lost during media upload.',
        );
      }
      const nextPosts = [...state.posts];
      nextPosts[idx] = {
        ...state.posts[idx]!,
        publishingLeaseExpiresAt: new Date(nowImpl() + PUBLISHING_LEASE_MS).toISOString(),
        updatedAt: new Date(nowImpl()).toISOString(),
      };
      return {
        nextState: { ...state, posts: nextPosts },
        nextEncryptedToken: xEncryptedToken,
        result: null,
      };
    });
  };

  const firstStepIndex = publishedIds.length;
  for (let i = firstStepIndex; i < reservation.tweets.length; i++) {
    if (i > firstStepIndex && threadDelayMs > 0) {
      await sleepImpl(threadDelayMs);
    }
    const text = reservation.tweets[i]!;
    const previousTweetId = i > 0 ? publishedIds[i - 1]! : null;
    const body: Record<string, unknown> = { text };
    if (previousTweetId) {
      body.reply = { in_reply_to_tweet_id: previousTweetId };
    } else {
      if (reservation.post.replySettings && reservation.post.replySettings !== 'everyone') {
        body.reply_settings = reservation.post.replySettings;
      }
      if (reservation.post.communityId) {
        body.community_id = reservation.post.communityId;
        body.share_with_followers = true;
      }
      if (reservation.post.quoteTweetId) {
        body.quote_tweet_id = reservation.post.quoteTweetId;
      }
    }

    const explicitTweetMedia = reservation.post.tweetMedia?.find((tm) => tm.tweetIndex === i);
    const stepMediaUrls = explicitTweetMedia
      ? explicitTweetMedia.mediaUrls.slice(0, 4)
      : i === 0
        ? (reservation.post.mediaUrls ?? []).slice(0, 4)
        : [];
    const stepMediaAltTexts = explicitTweetMedia
      ? (explicitTweetMedia.mediaAltTexts ?? [])
      : i === 0
        ? (reservation.post.mediaAltTexts ?? [])
        : [];
    if (stepMediaUrls.length > 0) {
      const mediaIds: string[] = [];
      try {
        for (let m = 0; m < stepMediaUrls.length; m++) {
          const mediaId = await uploadMediaToX({
            accessToken: reservation.accessToken,
            imageUrl: stepMediaUrls[m]!,
            altText: stepMediaAltTexts[m],
            fetchImpl,
            sleepImpl,
            nowImpl,
            onLeaseRenew: renewPublishLease,
          });
          mediaIds.push(mediaId);
        }
      } catch (err) {
        const errCode = err instanceof TenantError ? err.code : 'x_media_upload_failed';
        const errMessage = truncateErrorMessage(
          err instanceof Error ? err.message : 'Media upload failed.',
        );
        const errAt = new Date(nowImpl()).toISOString();
        await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
          const idx = state.posts.findIndex(
            (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
          );
          if (idx === -1) {
            return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
          }
          const nextPosts = [...state.posts];
          nextPosts[idx] = {
            ...state.posts[idx]!,
            status: 'failed',
            publishUncertain: false,
            publishedTweetIds: publishedIds,
            lastErrorCode: errCode,
            lastErrorMessage: errMessage,
            lastErrorAt: errAt,
            publishingToken: null,
            publishingStartedAt: null,
            publishingLeaseExpiresAt: null,
            updatedAt: errAt,
          };
          return {
            nextState: {
              ...state,
              ...(errCode === 'x_oauth_reconnect_required' &&
              state.x &&
              state.x.userId === reservation.userId
                ? { x: { ...state.x, mediaWriteGranted: false } }
                : {}),
              posts: nextPosts,
            },
            nextEncryptedToken: xEncryptedToken,
            result: null,
          };
        });
        throw err;
      }
      if (mediaIds.length > 0) {
        if (!reservation.mediaWriteGranted) {
          await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
            if (!state.x || state.x.userId !== reservation.userId) {
              return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
            }
            if (state.x.mediaWriteGranted === true) {
              return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
            }
            return {
              nextState: { ...state, x: { ...state.x, mediaWriteGranted: true } },
              nextEncryptedToken: xEncryptedToken,
              result: null,
            };
          });
          reservation.mediaWriteGranted = true;
        }
        body.media = { media_ids: mediaIds };
      }
    }

    const stepStartIso = new Date(nowImpl()).toISOString();
    const tweetEndpoint = 'https://api.x.com/2/tweets';
    let res: Response;
    try {
      res = await fetchImpl(tweetEndpoint, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(
            reservation.accessToken,
            'POST',
            tweetEndpoint,
          ),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // Transport timeout or network drop: outcome on X is uncertain. Keep status='publishing'
      // and publishUncertain=true so the next retry reconciles before posting.
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const held: SiteSocialPostItem = {
          ...state.posts[idx]!,
          status: 'publishing',
          publishUncertain: true,
          publishedTweetIds: publishedIds,
          publishingStartedAt: stepStartIso,
          publishingLeaseExpiresAt: null,
          updatedAt: new Date(nowImpl()).toISOString(),
        };
        const nextPosts = [...state.posts];
        nextPosts[idx] = held;
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw new TenantError(
        502,
        'x_api_unreachable',
        'Connection to X timed out during publication. Retry to reconcile delivery status.',
      );
    }

    if (!res.ok) {
      const isDefinitePrePublishRejection =
        res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      const errBody = (await res.json().catch(() => null)) as {
        detail?: string;
        title?: string;
        errors?: Array<{ message?: string }>;
      } | null;
      const detail =
        errBody?.detail?.trim() ||
        errBody?.errors?.[0]?.message?.trim() ||
        errBody?.title?.trim() ||
        `X API rejected the publish request (HTTP ${res.status}).`;
      const errAt = new Date(nowImpl()).toISOString();
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const updatedPost: SiteSocialPostItem = isDefinitePrePublishRejection
          ? {
              ...state.posts[idx]!,
              status: 'failed',
              publishUncertain: false,
              publishedTweetIds: publishedIds,
              lastErrorCode: 'x_publish_rejected',
              lastErrorMessage: truncateErrorMessage(`HTTP ${res.status}: ${detail}`),
              lastErrorAt: errAt,
              publishingToken: null,
              publishingStartedAt: null,
              publishingLeaseExpiresAt: null,
              updatedAt: errAt,
            }
          : {
              ...state.posts[idx]!,
              status: 'publishing',
              publishUncertain: true,
              publishedTweetIds: publishedIds,
              publishingStartedAt: stepStartIso,
              publishingLeaseExpiresAt: null,
              updatedAt: errAt,
            };
        const nextPosts = [...state.posts];
        nextPosts[idx] = updatedPost;
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw new TenantError(
        502,
        isDefinitePrePublishRejection ? 'x_publish_rejected' : 'x_publish_failed',
        `X API rejected the publish request (HTTP ${res.status}).`,
      );
    }

    const payload = (await res.json().catch(() => null)) as {
      data?: { id?: string };
    } | null;
    const tweetId = payload?.data?.id?.trim();
    if (!tweetId) {
      await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
        );
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
        const held: SiteSocialPostItem = {
          ...state.posts[idx]!,
          status: 'publishing',
          publishUncertain: true,
          publishedTweetIds: publishedIds,
          publishingStartedAt: stepStartIso,
          publishingLeaseExpiresAt: null,
          updatedAt: new Date().toISOString(),
        };
        const nextPosts = [...state.posts];
        nextPosts[idx] = held;
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      throw new TenantError(
        502,
        'x_publish_invalid_response',
        'X API did not return a published post ID.',
      );
    }

    publishedIds.push(tweetId);

    // Checkpoint the published tweet ID and renew the lease under the row lock
    await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
      const idx = state.posts.findIndex(
        (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
      );
      if (idx === -1) {
        throw new TenantError(
          409,
          'social_post_lease_lost',
          'Publication lease was lost during thread posting.',
        );
      }
      const checkpointed: SiteSocialPostItem = {
        ...state.posts[idx]!,
        publishedTweetIds: [...publishedIds],
        publishUncertain: false,
        publishingLeaseExpiresAt: new Date(Date.now() + PUBLISHING_LEASE_MS).toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const nextPosts = [...state.posts];
      nextPosts[idx] = checkpointed;
      return {
        nextState: { ...state, posts: nextPosts },
        nextEncryptedToken: xEncryptedToken,
        result: null,
      };
    });
  }

  const firstTweetId = publishedIds[0]!;
  const publishedUrl = `https://x.com/${encodeURIComponent(reservation.handle)}/status/${encodeURIComponent(firstTweetId)}`;

  const finalized = await lockAndMutateSiteSocial(
    ctx,
    siteId,
    async ({ state, xEncryptedToken }) => {
      const idx = state.posts.findIndex(
        (p) => p.uid === postUid && p.publishingToken === reservation.reservationToken,
      );
      if (idx === -1) throw new TenantError(404, 'social_post_not_found', 'Social post not found.');
      const existing = state.posts[idx]!;
      const nowIso = new Date().toISOString();
      const updated: SiteSocialPostItem = {
        ...existing,
        status: 'published',
        tweets: reservation.tweets,
        publishedTweetIds: publishedIds,
        publishUncertain: false,
        lastErrorCode: null,
        lastErrorMessage: null,
        lastErrorAt: null,
        publishingToken: null,
        publishingStartedAt: null,
        publishingLeaseExpiresAt: null,
        updatedAt: nowIso,
        publishedAt: nowIso,
        publishedUrl,
      };
      const nextPosts = [...state.posts];
      nextPosts[idx] = updated;
      const nextState: SiteSocialState = {
        ...state,
        posts: nextPosts,
      };
      return {
        nextState,
        nextEncryptedToken: xEncryptedToken,
        result: { state: sanitizePublicState(nextState), post: sanitizePublicPost(updated) },
      };
    },
  );
  return finalized;
}

export async function markSiteSocialPostPublished(
  ctx: TenantScope,
  siteId: number,
  postUid: string,
  input: { publishedUrl: string; callerCanSend?: boolean | undefined },
): Promise<{ state: SiteSocialState; post: SiteSocialPostItem }> {
  await ctx.assertSiteInOrg(siteId);
  const parsed = parsePublishedXUrl(input.publishedUrl);
  return lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
    const idx = state.posts.findIndex((p) => p.uid === postUid);
    if (idx === -1) throw new TenantError(404, 'social_post_not_found', 'Social post not found.');
    const existing = state.posts[idx]!;
    if (existing.status === 'publishing' || existing.publishUncertain) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot mark a post as published while publication is in progress or awaiting reconciliation.',
      );
    }
    if (existing.status === 'published') {
      if (existing.publishedUrl === parsed.normalizedUrl) {
        return {
          nextState: state,
          nextEncryptedToken: xEncryptedToken,
          result: { state: sanitizePublicState(state), post: sanitizePublicPost(existing) },
        };
      }
      throw new TenantError(
        409,
        'social_post_already_published',
        'Published posts cannot be overwritten with a different X URL.',
      );
    }
    if ((existing.publishedTweetIds?.length ?? 0) > 0) {
      throw new TenantError(
        409,
        'social_post_already_published',
        'Partially published threads cannot be overwritten with mark_published.',
      );
    }
    if (
      input.callerCanSend === false &&
      (existing.status === 'scheduled' ||
        Boolean(existing.scheduledFor) ||
        existing.autoPlug?.status === 'pending')
    ) {
      throw new TenantError(
        403,
        'insufficient_scope',
        "API key scope lacks 'send' permission required to mark a scheduled post or pending auto-plug as published.",
      );
    }
    if (
      existing.autoPlug?.status === 'pending' &&
      (existing.lastErrorCode === 'x_account_changed' ||
        !existing.targetXUserId ||
        (state.x?.userId && existing.targetXUserId !== state.x.userId))
    ) {
      throw new TenantError(
        409,
        'x_account_changed',
        'Pending auto-plug is unbound or paused due to X account change. Re-confirm or remove the auto-plug before marking published.',
      );
    }
    const nowIso = new Date().toISOString();
    const updated: SiteSocialPostItem = {
      ...existing,
      status: 'published',
      publishedAt: nowIso,
      publishedUrl: parsed.normalizedUrl,
      publishedTweetIds: [parsed.tweetId],
      targetXUserId: existing.targetXUserId ?? null,
      publishUncertain: false,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastErrorAt: null,
      publishingToken: null,
      publishingStartedAt: null,
      publishingLeaseExpiresAt: null,
      updatedAt: nowIso,
    };
    const nextPosts = [...state.posts];
    nextPosts[idx] = updated;
    const nextState: SiteSocialState = { ...state, posts: nextPosts };
    return {
      nextState,
      nextEncryptedToken: xEncryptedToken,
      result: { state: sanitizePublicState(nextState), post: sanitizePublicPost(updated) },
    };
  });
}

function createSystemTenantScope(db: RawDb, orgId: string): TenantScope {
  const scope: TenantScope = {
    orgId,
    self: null as unknown as TenantScope['self'],
    db,
    exec: async (query) => (await db.execute(query)) as any[],
    lockSiteInOrg: async (tx, siteId) => {
      const [row] = (await tx.execute(sql`
        SELECT id FROM sites WHERE org_id = ${orgId} AND id = ${siteId} FOR UPDATE
      `)) as Array<{ id: number }>;
      if (!row) throw new TenantError(404, 'site_not_found', 'Site not found.');
    },
    assertSiteInOrg: async (siteId) => {
      const [row] = (await db.execute(sql`
        SELECT id FROM sites WHERE org_id = ${orgId} AND id = ${siteId} LIMIT 1
      `)) as Array<{ id: number }>;
      if (!row) throw new TenantError(404, 'site_not_found', 'Site not found.');
    },
  };
  return scope;
}

async function resolveUsableXAccessToken(params: {
  xEncryptedToken: string | null;
  xEncryptedRefreshToken: string | null;
  xTokenExpiresAt: string | null;
  nowMs: number;
}): Promise<{
  accessToken: string | null;
  nextEncToken: string | null;
  nextEncRefresh: string | null | undefined;
  nextExpiresAt: string | null | undefined;
  mediaWriteGranted?: boolean | undefined;
  grantedScopes?: string[] | undefined;
}> {
  const { xEncryptedToken, xEncryptedRefreshToken, xTokenExpiresAt, nowMs } = params;
  if (!xEncryptedToken) {
    return {
      accessToken: null,
      nextEncToken: null,
      nextEncRefresh: undefined,
      nextExpiresAt: undefined,
    };
  }
  let accessToken: string | null = null;
  let nextEncToken: string | null = xEncryptedToken;
  let nextEncRefresh: string | null | undefined = undefined;
  let nextExpiresAt: string | null | undefined = undefined;
  let mediaWriteGranted: boolean | undefined = undefined;
  let grantedScopes: string[] | undefined = undefined;
  try {
    accessToken = decrypt(xEncryptedToken);
  } catch {
    accessToken = null;
  }
  const expiresMs = xTokenExpiresAt ? Date.parse(xTokenExpiresAt) : NaN;
  if (xEncryptedRefreshToken && Number.isFinite(expiresMs) && expiresMs - nowMs < 5 * 60_000) {
    let refreshPlain = '';
    try {
      refreshPlain = decrypt(xEncryptedRefreshToken) ?? '';
    } catch {
      refreshPlain = '';
    }
    if (refreshPlain) {
      const refreshed = await requestXOAuthTokens(
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshPlain,
        }),
      );
      accessToken = refreshed.accessToken;
      nextEncToken = encrypt(refreshed.accessToken);
      if (refreshed.refreshToken) {
        nextEncRefresh = encrypt(refreshed.refreshToken);
      }
      nextExpiresAt = refreshed.expiresAtIso;
      mediaWriteGranted = refreshed.mediaWriteGranted;
      grantedScopes = refreshed.grantedScopes;
    }
  }
  return {
    accessToken,
    nextEncToken,
    nextEncRefresh,
    nextExpiresAt,
    mediaWriteGranted,
    grantedScopes,
  };
}

export type CapabilityCheckFn = (
  orgId: string,
  capability: 'x_api_publish',
) => Promise<
  { allowed: true } | { allowed: false; code: string; message: string; httpStatus: number }
>;

async function defaultCapabilityCheck(orgId: string, capability: 'x_api_publish') {
  const { assertWorkspaceCapability } = await import('@/lib/platform-billing/service');
  return assertWorkspaceCapability(orgId, capability);
}

export type ScheduledSocialPublishResult = {
  sitesScanned: number;
  postsAttempted: number;
  postsPublished: number;
  postsFailed: number;
  plugsAttempted: number;
  plugsPublished: number;
  plugsFailed: number;
};

export async function runScheduledSocialPosts(
  db: RawDb,
  opts?: {
    nowMs?: number | undefined;
    maxPosts?: number | undefined;
    maxPlugs?: number | undefined;
    fetchImpl?: typeof fetch | undefined;
    sleepImpl?: ((ms: number) => Promise<void>) | undefined;
    threadDelayMs?: number | undefined;
    nowImpl?: (() => number) | undefined;
    capabilityCheck?: CapabilityCheckFn | undefined;
  },
): Promise<ScheduledSocialPublishResult> {
  const nowMs = opts?.nowMs ?? Date.now();
  const liveNowMs = opts?.nowImpl ?? Date.now;
  const maxPosts = Math.max(1, Math.min(50, Math.trunc(opts?.maxPosts ?? 10)));
  const maxPlugs = Math.max(1, Math.min(50, Math.trunc(opts?.maxPlugs ?? 10)));
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const capabilityCheck = opts?.capabilityCheck ?? defaultCapabilityCheck;

  const rows = (await db.execute(sql`
    SELECT s.id AS site_id, s.org_id, sp.social
    FROM site_profiles sp
    INNER JOIN sites s ON s.id = sp.site_id
    WHERE s.archived_at IS NULL
      AND s.org_id IS NOT NULL
      AND sp.social ? '_arcops_social'
    ORDER BY s.id ASC
  `)) as Array<{ site_id: number; org_id: string; social: unknown }>;

  const duePosts: Array<{
    siteId: number;
    orgId: string;
    postUid: string;
    scheduledFor: string;
    scheduledMs: number;
  }> = [];
  const duePlugs: Array<{ siteId: number; orgId: string; postUid: string; dueMs: number }> = [];

  for (const row of rows) {
    if (!row.org_id) continue;
    const { state } = parseSocialEnvelope(row.social);
    for (const post of state.posts) {
      if (post.platform !== 'x') continue;
      if (post.kind !== 'x_article' && post.status === 'scheduled' && post.scheduledFor) {
        const scheduledMs = Date.parse(post.scheduledFor);
        if (Number.isFinite(scheduledMs) && scheduledMs <= nowMs) {
          duePosts.push({
            siteId: row.site_id,
            orgId: row.org_id,
            postUid: post.uid,
            scheduledFor: post.scheduledFor,
            scheduledMs,
          });
        }
      }
      if (
        post.status === 'published' &&
        post.autoPlug &&
        post.publishedAt &&
        (post.publishedTweetIds?.length ?? 0) > 0
      ) {
        const plugLeaseExpMs = post.autoPlug.publishingLeaseExpiresAt
          ? Date.parse(post.autoPlug.publishingLeaseExpiresAt)
          : NaN;
        const isExpiredPublishingPlug =
          post.autoPlug.status === 'publishing' &&
          (!Number.isFinite(plugLeaseExpMs) || nowMs >= plugLeaseExpMs);
        if (post.autoPlug.status === 'pending' || isExpiredPublishingPlug) {
          const publishedMs = Date.parse(post.publishedAt);
          const dueMs = publishedMs + post.autoPlug.delayMinutes * 60_000;
          const minLikes = post.autoPlug.minLikes ?? 0;
          const likesOk = minLikes <= 0 || (post.metrics?.likes ?? 0) >= minLikes;
          if (
            isExpiredPublishingPlug ||
            (Number.isFinite(publishedMs) && nowMs >= dueMs && likesOk)
          ) {
            duePlugs.push({
              siteId: row.site_id,
              orgId: row.org_id,
              postUid: post.uid,
              dueMs: Number.isFinite(dueMs) ? dueMs : nowMs,
            });
          }
        }
      }
    }
  }

  duePosts.sort((a, b) => a.scheduledMs - b.scheduledMs);
  duePlugs.sort((a, b) => a.dueMs - b.dueMs);

  const result: ScheduledSocialPublishResult = {
    sitesScanned: rows.length,
    postsAttempted: 0,
    postsPublished: 0,
    postsFailed: 0,
    plugsAttempted: 0,
    plugsPublished: 0,
    plugsFailed: 0,
  };

  for (const item of duePosts.slice(0, maxPosts)) {
    result.postsAttempted += 1;
    const scope = createSystemTenantScope(db, item.orgId);
    const cap = await capabilityCheck(item.orgId, 'x_api_publish');
    if (!cap.allowed) {
      const errAt = new Date(nowMs).toISOString();
      await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) =>
            p.uid === item.postUid &&
            p.status === 'scheduled' &&
            p.scheduledFor === item.scheduledFor,
        );
        if (idx === -1)
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          status: 'failed',
          lastErrorCode: cap.code,
          lastErrorMessage: truncateErrorMessage(cap.message),
          lastErrorAt: errAt,
          publishingToken: null,
          publishingStartedAt: null,
          publishingLeaseExpiresAt: null,
          updatedAt: errAt,
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      result.postsFailed += 1;
      continue;
    }

    try {
      const pubResult = await publishSiteSocialPost(scope, item.siteId, item.postUid, {
        fetchImpl,
        sleepImpl: opts?.sleepImpl,
        threadDelayMs: opts?.threadDelayMs,
        expectedScheduledFor: item.scheduledFor,
        eligibilityNowMs: nowMs,
      });
      if (!pubResult.skippedStale) {
        result.postsPublished += 1;
      }
    } catch (err) {
      // Ensure non-publish failures (e.g., x_account_not_connected) still leave
      // a structured failed state so the cron does not spin on this post forever.
      const errCode = err instanceof TenantError ? err.code : 'social_scheduled_publish_failed';
      const errMessage = truncateErrorMessage(
        err instanceof Error ? err.message : 'Scheduled publish failed.',
      );
      const errAt = new Date(nowMs).toISOString();
      await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) =>
            p.uid === item.postUid &&
            p.status === 'scheduled' &&
            p.scheduledFor === item.scheduledFor,
        );
        if (idx === -1)
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          status: 'failed',
          lastErrorCode: errCode,
          lastErrorMessage: errMessage,
          lastErrorAt: errAt,
          publishingToken: null,
          publishingStartedAt: null,
          publishingLeaseExpiresAt: null,
          updatedAt: errAt,
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      }).catch(() => undefined);
      result.postsFailed += 1;
    }
  }

  for (const item of duePlugs.slice(0, maxPlugs)) {
    const scope = createSystemTenantScope(db, item.orgId);
    // 1. Settle expired 'publishing' auto-plug leases under row lock BEFORE checking
    // workspace capability so non-entitled workspaces cannot starve expired leases.
    const expiredCheck = await lockAndMutateSiteSocial<'settled_expired' | 'archived' | 'continue'>(
      scope,
      item.siteId,
      async ({ site, state, xEncryptedToken }) => {
        if (site.archivedAt != null) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: 'archived' };
        }
        const idx = state.posts.findIndex((p) => p.uid === item.postUid);
        if (idx === -1) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: 'continue' };
        }
        const post = state.posts[idx]!;
        if (post.autoPlug?.status !== 'publishing') {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: 'continue' };
        }
        const checkNow = liveNowMs();
        const leaseExpMs = post.autoPlug.publishingLeaseExpiresAt
          ? Date.parse(post.autoPlug.publishingLeaseExpiresAt)
          : NaN;
        if (Number.isFinite(leaseExpMs) && checkNow < leaseExpMs) {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: 'continue' };
        }
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...post,
          autoPlug: {
            ...post.autoPlug,
            status: 'failed',
            errorCode: 'x_plug_outcome_uncertain',
            errorMessage:
              'Previous auto-plug attempt was interrupted. Check X replies before retrying.',
            publishingToken: null,
            publishingStartedAt: null,
            publishingLeaseExpiresAt: null,
          },
          updatedAt: new Date(checkNow).toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: 'settled_expired',
        };
      },
    );
    if (expiredCheck === 'archived') {
      continue;
    }
    if (expiredCheck === 'settled_expired') {
      result.plugsAttempted += 1;
      result.plugsFailed += 1;
      continue;
    }

    result.plugsAttempted += 1;
    const cap = await capabilityCheck(item.orgId, 'x_api_publish');
    if (!cap.allowed) {
      await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) => p.uid === item.postUid && p.autoPlug?.status === 'pending',
        );
        if (idx === -1)
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        const existing = state.posts[idx]!;
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...existing,
          autoPlug: {
            ...existing.autoPlug!,
            status: 'failed',
            errorCode: cap.code,
            errorMessage: truncateErrorMessage(cap.message),
          },
          updatedAt: new Date(liveNowMs()).toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      result.plugsFailed += 1;
      continue;
    }

    const plugReservationToken = randomUUID();
    const reserved = await lockAndMutateSiteSocial<
      | {
          status: 'reserved';
          accessToken: string;
          replyToTweetId: string;
          text: string;
          reservationToken: string;
        }
      | { status: 'skipped' }
      | { status: 'failed' }
    >(
      scope,
      item.siteId,
      async ({ site, state, xEncryptedToken, xEncryptedRefreshToken, xTokenExpiresAt }) => {
        if (site.archivedAt != null) {
          return {
            nextState: state,
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'skipped' },
          };
        }
        const idx = state.posts.findIndex((p) => p.uid === item.postUid);
        if (idx === -1)
          return {
            nextState: state,
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'skipped' },
          };
        const post = state.posts[idx]!;
        if (
          post.status !== 'published' ||
          !post.autoPlug ||
          !post.publishedAt ||
          (post.publishedTweetIds?.length ?? 0) === 0
        ) {
          return {
            nextState: state,
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'skipped' },
          };
        }
        const plugNow = liveNowMs();
        if (post.autoPlug.status === 'publishing') {
          const leaseExpMs = post.autoPlug.publishingLeaseExpiresAt
            ? Date.parse(post.autoPlug.publishingLeaseExpiresAt)
            : NaN;
          if (Number.isFinite(leaseExpMs) && plugNow < leaseExpMs) {
            return {
              nextState: state,
              nextEncryptedToken: xEncryptedToken,
              result: { status: 'skipped' },
            };
          }
          const nextPosts = [...state.posts];
          nextPosts[idx] = {
            ...post,
            autoPlug: {
              ...post.autoPlug,
              status: 'failed',
              errorCode: 'x_plug_outcome_uncertain',
              errorMessage:
                'Previous auto-plug attempt was interrupted. Check X replies before retrying.',
              publishingToken: null,
              publishingStartedAt: null,
              publishingLeaseExpiresAt: null,
            },
            updatedAt: new Date(plugNow).toISOString(),
          };
          return {
            nextState: { ...state, posts: nextPosts },
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'failed' },
          };
        }
        if (post.autoPlug.status !== 'pending') {
          return {
            nextState: state,
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'skipped' },
          };
        }
        const dueMs = Date.parse(post.publishedAt) + post.autoPlug.delayMinutes * 60_000;
        const minLikes = post.autoPlug.minLikes ?? 0;
        if (
          !Number.isFinite(dueMs) ||
          nowMs < dueMs ||
          (minLikes > 0 && (post.metrics?.likes ?? 0) < minLikes)
        ) {
          return {
            nextState: state,
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'skipped' },
          };
        }
        if (!post.targetXUserId || !state.x?.userId || post.targetXUserId !== state.x.userId) {
          const nextPosts = [...state.posts];
          nextPosts[idx] = {
            ...post,
            autoPlug: {
              ...post.autoPlug,
              status: 'failed',
              errorCode: 'x_account_changed',
              errorMessage:
                'Target X account is missing or changed since this auto-plug was scheduled.',
              publishingToken: null,
              publishingStartedAt: null,
              publishingLeaseExpiresAt: null,
            },
            updatedAt: new Date(plugNow).toISOString(),
          };
          return {
            nextState: { ...state, posts: nextPosts },
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'failed' },
          };
        }
        const resolved = await resolveUsableXAccessToken({
          xEncryptedToken,
          xEncryptedRefreshToken,
          xTokenExpiresAt,
          nowMs: plugNow,
        }).catch(() => null);
        if (!resolved?.accessToken) {
          const nextPosts = [...state.posts];
          nextPosts[idx] = {
            ...post,
            autoPlug: {
              ...post.autoPlug,
              status: 'failed',
              errorCode: 'x_oauth_reconnect_required',
              errorMessage: 'X account credential is unavailable or expired.',
              publishingToken: null,
              publishingStartedAt: null,
              publishingLeaseExpiresAt: null,
            },
            updatedAt: new Date(plugNow).toISOString(),
          };
          return {
            nextState: { ...state, posts: nextPosts },
            nextEncryptedToken: xEncryptedToken,
            result: { status: 'failed' },
          };
        }
        const replyToTweetId = post.publishedTweetIds![post.publishedTweetIds!.length - 1]!;
        const startedIso = new Date(plugNow).toISOString();
        const leaseExpiresIso = new Date(plugNow + PUBLISHING_LEASE_MS).toISOString();
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...post,
          autoPlug: {
            ...post.autoPlug,
            status: 'publishing',
            errorCode: null,
            errorMessage: null,
            publishingToken: plugReservationToken,
            publishingStartedAt: startedIso,
            publishingLeaseExpiresAt: leaseExpiresIso,
          },
          updatedAt: startedIso,
        };
        return {
          nextState: {
            ...state,
            x: mergeRefreshedXConnection(state.x, resolved),
            posts: nextPosts,
          },
          nextEncryptedToken: resolved.nextEncToken,
          nextEncryptedRefreshToken: resolved.nextEncRefresh,
          nextTokenExpiresAt: resolved.nextExpiresAt,
          result: {
            status: 'reserved',
            accessToken: resolved.accessToken,
            replyToTweetId,
            text: post.autoPlug.text,
            reservationToken: plugReservationToken,
          },
        };
      },
    );

    if (reserved.status === 'skipped') {
      continue;
    }
    if (reserved.status === 'failed') {
      result.plugsFailed += 1;
      continue;
    }

    const tweetEndpoint = 'https://api.x.com/2/tweets';
    try {
      const res = await fetchImpl(tweetEndpoint, {
        method: 'POST',
        headers: {
          authorization: xAuthHeaderForStoredCredential(
            reserved.accessToken,
            'POST',
            tweetEndpoint,
          ),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          text: reserved.text,
          reply: { in_reply_to_tweet_id: reserved.replyToTweetId },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const errCode = `x_plug_http_${res.status}`;
        const errMsg = `X API rejected auto-plug reply (HTTP ${res.status}).`;
        await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
          const idx = state.posts.findIndex(
            (p) =>
              p.uid === item.postUid && p.autoPlug?.publishingToken === reserved.reservationToken,
          );
          if (idx === -1)
            return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
          const nextPosts = [...state.posts];
          nextPosts[idx] = {
            ...state.posts[idx]!,
            autoPlug: {
              ...state.posts[idx]!.autoPlug!,
              status: 'failed',
              errorCode: errCode,
              errorMessage: errMsg,
              publishingToken: null,
              publishingStartedAt: null,
              publishingLeaseExpiresAt: null,
            },
            updatedAt: new Date(nowMs).toISOString(),
          };
          return {
            nextState: { ...state, posts: nextPosts },
            nextEncryptedToken: xEncryptedToken,
            result: null,
          };
        });
        result.plugsFailed += 1;
        continue;
      }
      const payload = (await res.json().catch(() => null)) as { data?: { id?: string } } | null;
      const plugTweetId = payload?.data?.id?.trim() || null;
      if (!plugTweetId) {
        await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
          const idx = state.posts.findIndex(
            (p) =>
              p.uid === item.postUid && p.autoPlug?.publishingToken === reserved.reservationToken,
          );
          if (idx === -1)
            return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
          const nextPosts = [...state.posts];
          nextPosts[idx] = {
            ...state.posts[idx]!,
            autoPlug: {
              ...state.posts[idx]!.autoPlug!,
              status: 'failed',
              errorCode: 'x_plug_outcome_uncertain',
              errorMessage:
                'X API did not return a reply tweet ID. Check X replies before retrying.',
              publishingToken: null,
              publishingStartedAt: null,
              publishingLeaseExpiresAt: null,
            },
            updatedAt: new Date(nowMs).toISOString(),
          };
          return {
            nextState: { ...state, posts: nextPosts },
            nextEncryptedToken: xEncryptedToken,
            result: null,
          };
        });
        result.plugsFailed += 1;
        continue;
      }
      const publishedAtIso = new Date(nowMs).toISOString();
      await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) =>
            p.uid === item.postUid && p.autoPlug?.publishingToken === reserved.reservationToken,
        );
        if (idx === -1)
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          autoPlug: {
            ...state.posts[idx]!.autoPlug!,
            status: 'published',
            publishedTweetId: plugTweetId,
            publishedAt: publishedAtIso,
            errorCode: null,
            errorMessage: null,
            publishingToken: null,
            publishingStartedAt: null,
            publishingLeaseExpiresAt: null,
          },
          updatedAt: publishedAtIso,
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      result.plugsPublished += 1;
    } catch (err) {
      await lockAndMutateSiteSocial(scope, item.siteId, async ({ state, xEncryptedToken }) => {
        const idx = state.posts.findIndex(
          (p) =>
            p.uid === item.postUid && p.autoPlug?.publishingToken === reserved.reservationToken,
        );
        if (idx === -1)
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        const nextPosts = [...state.posts];
        nextPosts[idx] = {
          ...state.posts[idx]!,
          autoPlug: {
            ...state.posts[idx]!.autoPlug!,
            status: 'failed',
            errorCode: 'x_plug_outcome_uncertain',
            errorMessage: truncateErrorMessage(
              err instanceof Error ? err.message : 'Auto-plug network failure.',
            ),
            publishingToken: null,
            publishingStartedAt: null,
            publishingLeaseExpiresAt: null,
          },
          updatedAt: new Date(nowMs).toISOString(),
        };
        return {
          nextState: { ...state, posts: nextPosts },
          nextEncryptedToken: xEncryptedToken,
          result: null,
        };
      });
      result.plugsFailed += 1;
    }
  }

  return result;
}

function toMetricCount(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

async function fetchTweetMetrics(params: {
  tweetId: string;
  handle: string | null;
  accessToken: string | null;
  fetchImpl: typeof fetch;
  syncedAtIso: string;
}): Promise<SiteSocialMetrics | null> {
  const { tweetId, handle, accessToken, fetchImpl, syncedAtIso } = params;
  // Primary zero-cost source: fxtwitter public status JSON
  if (handle) {
    const fxUrl = `https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(tweetId)}`;
    try {
      const fxRes = await fetchImpl(fxUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (fxRes.ok) {
        const fxJson = (await fxRes.json().catch(() => null)) as {
          tweet?: {
            views?: number;
            likes?: number;
            retweets?: number;
            reposts?: number;
            replies?: number;
            bookmarks?: number;
          };
        } | null;
        if (fxJson?.tweet && typeof fxJson.tweet === 'object') {
          return {
            views: toMetricCount(fxJson.tweet.views),
            likes: toMetricCount(fxJson.tweet.likes),
            reposts: toMetricCount(fxJson.tweet.retweets ?? fxJson.tweet.reposts),
            replies: toMetricCount(fxJson.tweet.replies),
            bookmarks: toMetricCount(fxJson.tweet.bookmarks),
            syncedAt: syncedAtIso,
            source: 'fxtwitter',
          };
        }
      }
    } catch {
      // Non-fatal: fall through to X API v2 if token is available
    }
  }

  if (accessToken) {
    const xUrl = `https://api.x.com/2/tweets/${encodeURIComponent(tweetId)}?tweet.fields=public_metrics`;
    try {
      const xRes = await fetchImpl(xUrl, {
        method: 'GET',
        headers: {
          authorization: xAuthHeaderForStoredCredential(accessToken, 'GET', xUrl),
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (xRes.ok) {
        const xJson = (await xRes.json().catch(() => null)) as {
          data?: {
            public_metrics?: {
              impression_count?: number;
              like_count?: number;
              retweet_count?: number;
              reply_count?: number;
              bookmark_count?: number;
            };
          };
        } | null;
        const pm = xJson?.data?.public_metrics;
        if (pm && typeof pm === 'object') {
          return {
            views: toMetricCount(pm.impression_count),
            likes: toMetricCount(pm.like_count),
            reposts: toMetricCount(pm.retweet_count),
            replies: toMetricCount(pm.reply_count),
            bookmarks: toMetricCount(pm.bookmark_count),
            syncedAt: syncedAtIso,
            source: 'x_api',
          };
        }
      }
    } catch {
      // Non-fatal per tweet
    }
  }

  return null;
}

export async function syncSiteSocialMetrics(
  ctx: TenantScope,
  siteId: number,
  opts?: {
    maxAgeDays?: number | undefined;
    concurrency?: number | undefined;
    nowMs?: number | undefined;
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<{
  state: SiteSocialState;
  syncedCount: number;
  failedCount: number;
  skippedCount: number;
}> {
  await ctx.assertSiteInOrg(siteId);
  const nowMs = opts?.nowMs ?? Date.now();
  const maxAgeDays = Math.max(1, Math.min(365, Math.trunc(opts?.maxAgeDays ?? 30)));
  const concurrency = Math.max(1, Math.min(6, Math.trunc(opts?.concurrency ?? 3)));
  const cutoffMs = nowMs - maxAgeDays * 86_400_000;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const syncedAtIso = new Date(nowMs).toISOString();

  const [row] = await ctx.db
    .select({ social: siteProfiles.social })
    .from(siteProfiles)
    .where(eq(siteProfiles.siteId, siteId))
    .limit(1);
  const envelope = parseSocialEnvelope(row?.social);

  const targets: Array<{ uid: string; tweetId: string; handle: string | null }> = [];
  let skippedCount = 0;
  for (const post of envelope.state.posts) {
    if (post.status !== 'published' || !post.publishedAt) continue;
    const publishedMs = Date.parse(post.publishedAt);
    const tweetId = post.publishedTweetIds?.[0];
    if (!Number.isFinite(publishedMs) || publishedMs < cutoffMs || !tweetId) {
      skippedCount += 1;
      continue;
    }
    let postHandle: string | null = envelope.state.x?.handle ?? null;
    if (post.publishedUrl) {
      try {
        const parsed = parsePublishedXUrl(post.publishedUrl);
        postHandle = parsed.handle;
      } catch {
        // Keep connection handle fallback
      }
    }
    targets.push({ uid: post.uid, tweetId, handle: postHandle });
  }

  // First pass: zero-cost fxtwitter without touching or refreshing OAuth tokens.
  const updates = new Map<string, SiteSocialMetrics>();
  const needsXApiFallback: Array<{ uid: string; tweetId: string; handle: string | null }> = [];
  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (target) => ({
        target,
        metrics: await fetchTweetMetrics({
          tweetId: target.tweetId,
          handle: target.handle,
          accessToken: null,
          fetchImpl,
          syncedAtIso,
        }),
      })),
    );
    for (const item of batchResults) {
      if (item.metrics) updates.set(item.target.uid, item.metrics);
      else needsXApiFallback.push(item.target);
    }
  }

  // Second pass: only refresh & persist OAuth2 tokens under row lock when X API fallback is needed.
  let failedCount = 0;
  if (needsXApiFallback.length > 0 && envelope.xEncryptedToken) {
    const accessToken = await lockAndMutateSiteSocial(
      ctx,
      siteId,
      async ({ state, xEncryptedToken, xEncryptedRefreshToken, xTokenExpiresAt }) => {
        if (!xEncryptedToken) {
          return { nextState: state, nextEncryptedToken: null, result: null };
        }
        try {
          const resolved = await resolveUsableXAccessToken({
            xEncryptedToken,
            xEncryptedRefreshToken,
            xTokenExpiresAt,
            nowMs,
          });
          return {
            nextState: {
              ...state,
              x: mergeRefreshedXConnection(state.x, resolved),
            },
            nextEncryptedToken: resolved.nextEncToken,
            nextEncryptedRefreshToken: resolved.nextEncRefresh,
            nextTokenExpiresAt: resolved.nextExpiresAt,
            result: resolved.accessToken,
          };
        } catch {
          return { nextState: state, nextEncryptedToken: xEncryptedToken, result: null };
        }
      },
    );
    for (let i = 0; i < needsXApiFallback.length; i += concurrency) {
      const batch = needsXApiFallback.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (target) => ({
          uid: target.uid,
          metrics: accessToken
            ? await fetchTweetMetrics({
                tweetId: target.tweetId,
                handle: null,
                accessToken,
                fetchImpl,
                syncedAtIso,
              })
            : null,
        })),
      );
      for (const item of batchResults) {
        if (item.metrics) updates.set(item.uid, item.metrics);
        else failedCount += 1;
      }
    }
  } else {
    failedCount = needsXApiFallback.length;
  }

  await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
    const nextPosts =
      updates.size > 0
        ? state.posts.map((post) => {
            const metrics = updates.get(post.uid);
            return metrics ? { ...post, metrics } : post;
          })
        : state.posts;
    return {
      nextState: { ...state, posts: nextPosts },
      nextEncryptedToken: xEncryptedToken,
      nextLastMetricsSyncAt: syncedAtIso,
      result: null,
    };
  });

  const freshState = await getSiteSocialState(ctx, siteId);
  return {
    state: freshState,
    syncedCount: updates.size,
    failedCount,
    skippedCount,
  };
}

export async function runScheduledSocialMetricsSync(
  db: RawDb,
  opts?: {
    maxSites?: number | undefined;
    maxAgeDays?: number | undefined;
    nowMs?: number | undefined;
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<{ sitesChecked: number; syncedCount: number; failedCount: number }> {
  const maxSites = Math.max(1, Math.min(100, Math.trunc(opts?.maxSites ?? 25)));
  const rows = (await db.execute(sql`
    SELECT s.id AS site_id, s.org_id, sp.social->'_arcops_social'->>'lastMetricsSyncAt' AS last_metrics_sync_at
    FROM site_profiles sp
    INNER JOIN sites s ON s.id = sp.site_id
    WHERE s.archived_at IS NULL
      AND s.org_id IS NOT NULL
      AND sp.social ? '_arcops_social'
    ORDER BY COALESCE(sp.social->'_arcops_social'->>'lastMetricsSyncAt', '') ASC, s.id ASC
    LIMIT ${maxSites}
  `)) as Array<{ site_id: number; org_id: string }>;

  let sitesChecked = 0;
  let syncedCount = 0;
  let failedCount = 0;
  for (const row of rows) {
    if (!row.org_id) continue;
    sitesChecked += 1;
    try {
      const scope = createSystemTenantScope(db, row.org_id);
      const res = await syncSiteSocialMetrics(scope, row.site_id, {
        maxAgeDays: opts?.maxAgeDays ?? 30,
        nowMs: opts?.nowMs,
        fetchImpl: opts?.fetchImpl,
      });
      syncedCount += res.syncedCount;
      failedCount += res.failedCount;
    } catch {
      failedCount += 1;
    }
  }
  return { sitesChecked, syncedCount, failedCount };
}

export async function deleteSiteSocialPost(
  ctx: TenantScope,
  siteId: number,
  postUid: string,
  options?: { draftsOnly?: boolean | undefined },
): Promise<SiteSocialState> {
  await ctx.assertSiteInOrg(siteId);
  return await lockAndMutateSiteSocial(ctx, siteId, async ({ state, xEncryptedToken }) => {
    const existing = state.posts.find((p) => p.uid === postUid);
    if (!existing && options?.draftsOnly) {
      throw new TenantError(404, 'social_post_not_found', 'Social draft not found.');
    }
    if (existing && isPostBusy(existing)) {
      throw new TenantError(
        409,
        'social_post_publish_in_progress',
        'Cannot delete a post while publication or auto-plug is in progress or awaiting reconciliation.',
      );
    }
    if (
      options?.draftsOnly &&
      (existing?.status === 'published' || (existing?.publishedTweetIds?.length ?? 0) > 0)
    ) {
      throw new TenantError(
        409,
        'social_post_already_published',
        'Published or partially published posts cannot be deleted.',
      );
    }
    const nextPosts = state.posts.filter((p) => p.uid !== postUid);
    const updatedState: SiteSocialState = { ...state, posts: nextPosts };
    return {
      nextState: updatedState,
      nextEncryptedToken: xEncryptedToken,
      result: sanitizePublicState(updatedState),
    };
  });
}
