import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { apiGet, apiGetBytes, apiPost, ApiError } from '../api';
import { CliUsageError, resolveAuth } from '../config';
import { splitList } from '../dispatch';
import { confirmByTyping } from '../lib/confirm';
import { resolveSiteOrExit } from '../lib/site-resolve';
import {
  detectOutputFormat,
  error,
  info,
  printJson,
  printKV,
  printTable,
  success,
  warn,
  type OutputFormat,
} from '../output';

const SOCIAL_STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'failed'] as const;
const SOCIAL_LS_STATUSES = ['all', ...SOCIAL_STATUSES] as const;
const SOCIAL_KINDS = ['post', 'x_article'] as const;
const SOCIAL_LS_KINDS = ['all', ...SOCIAL_KINDS] as const;
const PREVIEW_THEMES = ['light', 'dark'] as const;

const QUOTE_TWEET_ID_RE = /^\d{5,30}$/;
const CAMPAIGN_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const PUBLISHED_X_URL_RE = /^https:\/\/(x|twitter)\.com\/[A-Za-z0-9_]{1,50}\/(status|article)\/\d{5,30}(?:[/?#].*)?$/i;

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type SocialPostStatus = (typeof SOCIAL_STATUSES)[number];
export type SocialPostKind = (typeof SOCIAL_KINDS)[number];

export interface SocialXConnectionDto {
  connected: boolean;
  userId?: string;
  handle: string;
  name: string;
  verified?: boolean;
  avatarUrl?: string;
  maxCharsPerPost?: number;
  mediaWriteGranted?: boolean;
  connectedAt: string;
}

export interface SocialArticleDto {
  title: string;
  subtitle?: string | null;
  coverImageUrl?: string | null;
  markdown: string;
  canonicalUrl?: string | null;
}

export interface SocialAutoPlugDto {
  text: string;
  delayMinutes: number;
  minLikes?: number | null;
  status?: 'pending' | 'publishing' | 'published' | 'failed';
  publishedTweetId?: string | null;
  publishedAt?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface SocialMetricsDto {
  views: number;
  likes: number;
  reposts: number;
  replies: number;
  bookmarks: number;
  syncedAt: string;
  source: 'fxtwitter' | 'x_api';
}

export interface SocialAttributionDto {
  sessions: number;
  pageviews: number;
  campaignKey: string;
}

export interface SocialTweetMediaDto {
  tweetIndex: number;
  mediaUrls: string[];
  mediaAltTexts?: string[];
}

export interface SocialPostDto {
  uid: string;
  platform: 'x' | 'youtube';
  kind?: SocialPostKind;
  status: SocialPostStatus;
  tweets: string[];
  mediaUrls?: string[];
  mediaAltTexts?: string[];
  tweetMedia?: SocialTweetMediaDto[];
  replySettings?: string;
  communityId?: string | null;
  scheduledFor?: string | null;
  publishedTweetIds?: string[];
  publishUncertain?: boolean;
  article?: SocialArticleDto | null;
  quoteTweetId?: string | null;
  campaignSlug?: string | null;
  autoPlug?: SocialAutoPlugDto | null;
  metrics?: SocialMetricsDto | null;
  attribution?: SocialAttributionDto | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastErrorAt?: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  publishedUrl: string | null;
  createdBy?: string;
}

export interface SocialStateResponse {
  x: SocialXConnectionDto | null;
  xOAuthAvailable?: boolean;
  posts: SocialPostDto[];
  post?: SocialPostDto;
}

export interface SocialMediaUploadResponse {
  url: string;
  key: string;
  contentType: string;
  bytes: number;
  mediaKind: 'image' | 'gif' | 'video';
}

export interface SocialSyncMetricsResponse {
  state?: SocialStateResponse;
  x?: SocialXConnectionDto | null;
  xOAuthAvailable?: boolean;
  posts?: SocialPostDto[];
  syncedCount?: number;
  failedCount?: number;
  skippedCount?: number;
}

const LONG_MEDIA_TIMEOUT_MS =
  process.env.ARCOPS_TIMEOUT_MS || process.env.QUAY_TIMEOUT_MS ? undefined : 180_000;

const PLUG_DELAY_MIN = 1;
const PLUG_DELAY_MAX = 10_080;
const PLUG_MIN_LIKES_MIN = 0;
const PLUG_MIN_LIKES_MAX = 1_000_000;

type BaseArgs = {
  site?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
};

function outputFormat(flag?: string): OutputFormat {
  return detectOutputFormat(flag === 'table' ? 'text' : flag);
}

function assertOneOf<T extends string>(value: string, allowed: readonly T[], flagName: string): T {
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new CliUsageError(
    `Invalid ${flagName} "${value}". Expected one of: ${allowed.join(', ')}.`,
    'invalid_flag',
    2,
  );
}

function requirePostUid(args: { 'post-uid'?: string; post_uid?: string }): string {
  const uid = (args['post-uid'] ?? args.post_uid ?? '').trim();
  if (!uid) {
    throw new CliUsageError('post-uid argument is required.', 'missing_argument', 2);
  }
  return uid;
}

function parseIntInRange(
  raw: string,
  flagName: string,
  opts: { min: number; max?: number },
): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected an integer.`,
      'invalid_flag',
      2,
    );
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < opts.min || (opts.max !== undefined && n > opts.max)) {
    const rangeDesc = opts.max !== undefined ? `between ${opts.min} and ${opts.max}` : `>= ${opts.min}`;
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected an integer ${rangeDesc}.`,
      'invalid_flag',
      2,
    );
  }
  return n;
}

const ISO_8601_WITH_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestamp(raw: string, flagName: string): string {
  const trimmed = raw.trim();
  const match = ISO_8601_WITH_TZ_RE.exec(trimmed);
  if (!match) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected an ISO 8601 timestamp with timezone (e.g. 2026-12-27T14:00:00Z).`,
      'invalid_flag',
      2,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  // Validate calendar date/time without silent rollover (e.g. Feb 30 -> Mar 2).
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Date/time component out of range.`,
      'invalid_flag',
      2,
    );
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Calendar date does not exist.`,
      'invalid_flag',
      2,
    );
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected a valid ISO 8601 timestamp with timezone (e.g. 2026-12-27T14:00:00Z).`,
      'invalid_flag',
      2,
    );
  }
  return new Date(parsed).toISOString();
}

function assertHttpUrl(raw: string, flagName: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      throw new Error('unsupported protocol');
    }
    return trimmed;
  } catch {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected an http:// or https:// URL.`,
      'invalid_flag',
      2,
    );
  }
}

export function inferSocialMediaMime(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] ?? null;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toISOString().slice(0, 16).replace('T', ' ');
}

function formatPostSnippet(post: SocialPostDto, maxLen = 52): string {
  const raw = post.kind === 'x_article' && post.article?.title
    ? post.article.title
    : (post.tweets?.[0] ?? '');
  const single = raw.replace(/\s+/g, ' ').trim();
  if (!single) return '—';
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function countByStatus(posts: readonly SocialPostDto[]): Record<SocialPostStatus, number> {
  const counts: Record<SocialPostStatus, number> = {
    draft: 0,
    scheduled: 0,
    publishing: 0,
    published: 0,
    failed: 0,
  };
  for (const p of posts) {
    if (p.status in counts) counts[p.status] += 1;
  }
  return counts;
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function sanitizeFilename(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_') || 'preview';
}

function extractLeadingHeading(markdown: string): string | undefined {
  const match = /^\s*#\s+(.+?)\s*$/m.exec(markdown);
  return match?.[1]?.trim() || undefined;
}

function splitMarkdownTweets(markdown: string): string[] {
  return markdown
    .split(/\r?\n---\r?\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
}

function printSocialPostsTable(posts: readonly SocialPostDto[]): void {
  const hasErrors = posts.some((p) => Boolean(p.lastErrorCode || p.lastErrorMessage));
  const columns = ['uid', 'kind', 'status', 'time', 'snippet', 'views', 'likes', 'bookmarks', 'sessions'];
  if (hasErrors) columns.push('error');

  const rows = posts.map((p) => {
    const timeIso = p.status === 'published'
      ? p.publishedAt
      : p.status === 'scheduled'
        ? p.scheduledFor
        : (p.scheduledFor ?? p.updatedAt);
    const row: Record<string, unknown> = {
      uid: p.uid,
      kind: p.kind ?? 'post',
      status: p.status,
      time: formatShortTime(timeIso),
      snippet: formatPostSnippet(p),
      views: p.metrics ? p.metrics.views : '—',
      likes: p.metrics ? p.metrics.likes : '—',
      bookmarks: p.metrics ? p.metrics.bookmarks : '—',
      sessions: p.attribution ? p.attribution.sessions : '—',
    };
    if (hasErrors) {
      row.error = p.lastErrorCode
        ? (p.lastErrorMessage ? `${p.lastErrorCode}: ${p.lastErrorMessage}` : p.lastErrorCode)
        : (p.lastErrorMessage ?? '');
    }
    return row;
  });

  printTable(rows, columns);
}

function printMetricsTable(posts: readonly SocialPostDto[]): void {
  const relevant = posts.filter(
    (p) => p.status === 'published' || p.metrics != null || p.attribution != null,
  );
  const rows = relevant.map((p) => ({
    uid: p.uid,
    kind: p.kind ?? 'post',
    status: p.status,
    views: p.metrics?.views ?? '—',
    likes: p.metrics?.likes ?? '—',
    reposts: p.metrics?.reposts ?? '—',
    replies: p.metrics?.replies ?? '—',
    bookmarks: p.metrics?.bookmarks ?? '—',
    sessions: p.attribution?.sessions ?? '—',
    pageviews: p.attribution?.pageviews ?? '—',
    source: p.metrics?.source ?? '—',
    synced_at: formatShortTime(p.metrics?.syncedAt),
  }));
  printTable(rows, [
    'uid',
    'kind',
    'status',
    'views',
    'likes',
    'reposts',
    'replies',
    'bookmarks',
    'sessions',
    'pageviews',
    'source',
    'synced_at',
  ]);
}

function sanitizeArticleForUpdate(article: SocialArticleDto | null | undefined): SocialArticleDto | undefined {
  if (!article) return undefined;
  return {
    title: article.title,
    ...(article.subtitle !== undefined ? { subtitle: article.subtitle } : {}),
    ...(article.coverImageUrl !== undefined ? { coverImageUrl: article.coverImageUrl } : {}),
    markdown: article.markdown,
    ...(article.canonicalUrl !== undefined ? { canonicalUrl: article.canonicalUrl } : {}),
  };
}

function sanitizeAutoPlugForUpdate(
  plug: SocialAutoPlugDto | null | undefined,
): { text: string; delayMinutes: number; minLikes?: number | null } | undefined {
  if (!plug) return undefined;
  return {
    text: plug.text,
    delayMinutes: plug.delayMinutes,
    ...(plug.minLikes !== undefined ? { minLikes: plug.minLikes } : {}),
  };
}

export async function status(args: BaseArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const data = await apiGet<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
  });

  const posts = Array.isArray(data.posts) ? data.posts : [];
  const counts = countByStatus(posts);
  const x = data.x ?? null;

  if (x?.connected && x.mediaWriteGranted === false) {
    warn(
      `X media write permission is NOT granted for @${x.handle} (mediaWriteGranted=false). ` +
      'Reconnect X via OAuth in the Arcops dashboard before uploading or publishing media.',
    );
  }

  if (outputFormat(args.output) === 'json') {
    return printJson({
      site,
      x,
      xOAuthAvailable: Boolean(data.xOAuthAvailable),
      totalPosts: posts.length,
      counts,
    });
  }

  const rows: [string, string][] = [
    ['site', `${site.domain} (#${site.id})`],
    ['connected', x?.connected ? 'yes' : 'no'],
  ];
  if (x?.connected) {
    rows.push(
      ['handle', `@${x.handle.replace(/^@/, '')}`],
      ['name', x.name || '—'],
      ['verified', x.verified === true ? 'yes' : x.verified === false ? 'no' : 'unknown'],
      ['max_chars_per_post', x.maxCharsPerPost != null ? String(x.maxCharsPerPost) : '—'],
      [
        'media_write_granted',
        x.mediaWriteGranted === true ? 'yes' : x.mediaWriteGranted === false ? 'NO (reconnect required)' : 'unknown',
      ],
      ['connected_at', formatShortTime(x.connectedAt)],
    );
  }
  rows.push(
    ['x_oauth_available', data.xOAuthAvailable ? 'yes' : 'no'],
    ['posts_total', String(posts.length)],
    ['draft', String(counts.draft)],
    ['scheduled', String(counts.scheduled)],
    ['publishing', String(counts.publishing)],
    ['published', String(counts.published)],
    ['failed', String(counts.failed)],
  );
  printKV(rows);
}

export async function ls(args: BaseArgs & { status?: string; kind?: string }) {
  const statusFilter = args.status
    ? assertOneOf(args.status.trim(), SOCIAL_LS_STATUSES, '--status')
    : 'all';
  const kindFilter = args.kind
    ? assertOneOf(args.kind.trim(), SOCIAL_LS_KINDS, '--kind')
    : 'all';

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const data = await apiGet<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
  });

  const allPosts = Array.isArray(data.posts) ? data.posts : [];
  const filtered = allPosts.filter((p) => {
    if (statusFilter !== 'all' && p.status !== statusFilter) return false;
    const effectiveKind: SocialPostKind = p.kind ?? 'post';
    if (kindFilter !== 'all' && effectiveKind !== kindFilter) return false;
    return true;
  });

  if (outputFormat(args.output) === 'json') {
    return printJson({
      site,
      x: data.x ?? null,
      xOAuthAvailable: Boolean(data.xOAuthAvailable),
      filters: { status: statusFilter, kind: kindFilter },
      posts: filtered,
    });
  }

  info(
    `Social posts for ${site.domain}: ${filtered.length} shown` +
      (filtered.length !== allPosts.length ? ` of ${allPosts.length}` : '') +
      (statusFilter !== 'all' ? ` (status=${statusFilter})` : '') +
      (kindFilter !== 'all' ? ` (kind=${kindFilter})` : ''),
  );
  printSocialPostsTable(filtered);
}

export async function upload(args: BaseArgs & { file?: string }) {
  const filePath = (args.file ?? '').trim();
  if (!filePath) {
    throw new CliUsageError('file argument is required.', 'missing_argument', 2);
  }

  const contentType = inferSocialMediaMime(filePath);
  if (!contentType) {
    throw new CliUsageError(
      `Unsupported media file extension for "${filePath}". Allowed: .jpg, .jpeg, .png, .webp, .gif, .mp4.`,
      'unsupported_media_type',
      2,
    );
  }

  let stat;
  try {
    stat = statSync(filePath);
  } catch (e) {
    throw new CliUsageError(
      `Could not access media file "${filePath}": ${(e as Error).message}`,
      'invalid_file',
      2,
    );
  }
  if (!stat.isFile()) {
    throw new CliUsageError(
      `Media path "${filePath}" is not a regular file.`,
      'invalid_file',
      2,
    );
  }
  if (stat.size <= 0) {
    throw new CliUsageError(
      `Media file "${filePath}" is empty (0 bytes).`,
      'empty_file',
      2,
    );
  }

  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (e) {
    throw new CliUsageError(
      `Could not read media file "${filePath}": ${(e as Error).message}`,
      'invalid_file',
      2,
    );
  }

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);

  const form = new FormData();
  form.append('file', new Blob([buf], { type: contentType }), basename(filePath));

  const result = await apiPost<SocialMediaUploadResponse>(
    `/api/sites/${site.id}/social-media`,
    { api: auth.api, token: auth.token, body: form, timeoutMs: LONG_MEDIA_TIMEOUT_MS },
  );

  if (outputFormat(args.output) === 'json') {
    return printJson(result);
  }

  success(
    `Uploaded ${result.mediaKind} (${result.contentType}, ${result.bytes} bytes, key=${result.key})`,
  );
  process.stdout.write(`${result.url}\n`);
}

type DraftFileInput = {
  tweets?: string[];
  mediaUrls?: string[];
  mediaAltTexts?: string[];
  tweetMedia?: SocialTweetMediaDto[];
  replySettings?: string;
  communityId?: string | null;
  scheduledFor?: string | null;
  kind?: SocialPostKind;
  article?: SocialArticleDto;
  quoteTweetId?: string | null;
  campaignSlug?: string | null;
  autoPlug?: { text: string; delayMinutes: number; minLikes?: number | null };
};

function readDraftFile(
  filePath: string,
  hintKind: SocialPostKind | undefined,
  hasTitleFlag: boolean,
): DraftFileInput {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (e) {
    throw new CliUsageError(
      `Could not read --file "${filePath}": ${(e as Error).message}`,
      'invalid_file',
      2,
    );
  }

  const ext = extname(filePath).toLowerCase();
  const trimmed = raw.trim();
  if (ext === '.json' || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new CliUsageError(
        `Invalid JSON in --file "${filePath}": ${(e as Error).message}`,
        'invalid_file',
        2,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliUsageError(
        `Invalid --file "${filePath}": expected a JSON object.`,
        'invalid_file',
        2,
      );
    }
    const obj = parsed as Record<string, unknown>;
    const out: DraftFileInput = {};
    if (Array.isArray(obj.tweets)) {
      out.tweets = obj.tweets.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean);
    }
    if (Array.isArray(obj.mediaUrls)) {
      out.mediaUrls = obj.mediaUrls.filter((u): u is string => typeof u === 'string').map((u) => u.trim()).filter(Boolean);
    }
    if (Array.isArray(obj.mediaAltTexts)) {
      out.mediaAltTexts = obj.mediaAltTexts.filter((a): a is string => typeof a === 'string');
    }
    if (Array.isArray(obj.tweetMedia)) {
      out.tweetMedia = obj.tweetMedia as SocialTweetMediaDto[];
    }
    if (typeof obj.replySettings === 'string') out.replySettings = obj.replySettings;
    if (typeof obj.communityId === 'string' || obj.communityId === null) out.communityId = obj.communityId;
    if (typeof obj.scheduledFor === 'string' || obj.scheduledFor === null) out.scheduledFor = obj.scheduledFor;
    if (obj.kind === 'post' || obj.kind === 'x_article') out.kind = obj.kind;
    if (obj.article && typeof obj.article === 'object' && !Array.isArray(obj.article)) {
      const a = obj.article as Record<string, unknown>;
      out.article = {
        title: typeof a.title === 'string' ? a.title.trim() : '',
        markdown: typeof a.markdown === 'string' ? a.markdown : '',
        ...(typeof a.subtitle === 'string' || a.subtitle === null ? { subtitle: a.subtitle } : {}),
        ...(typeof a.coverImageUrl === 'string' || a.coverImageUrl === null ? { coverImageUrl: a.coverImageUrl } : {}),
        ...(typeof a.canonicalUrl === 'string' || a.canonicalUrl === null ? { canonicalUrl: a.canonicalUrl } : {}),
      };
    }
    if (typeof obj.quoteTweetId === 'string' || obj.quoteTweetId === null) {
      out.quoteTweetId = obj.quoteTweetId;
    }
    if (typeof obj.campaignSlug === 'string' || obj.campaignSlug === null) {
      out.campaignSlug = obj.campaignSlug;
    }
    if (obj.autoPlug && typeof obj.autoPlug === 'object' && !Array.isArray(obj.autoPlug)) {
      const p = obj.autoPlug as Record<string, unknown>;
      if (typeof p.text !== 'string' || !p.text.trim()) {
        throw new CliUsageError(
          `Invalid autoPlug.text in --file "${filePath}": expected non-empty string.`,
          'invalid_file',
          2,
        );
      }
      if (
        typeof p.delayMinutes !== 'number' ||
        !Number.isInteger(p.delayMinutes) ||
        p.delayMinutes < PLUG_DELAY_MIN ||
        p.delayMinutes > PLUG_DELAY_MAX
      ) {
        throw new CliUsageError(
          `Invalid autoPlug.delayMinutes in --file "${filePath}": expected an integer between ${PLUG_DELAY_MIN} and ${PLUG_DELAY_MAX}.`,
          'invalid_file',
          2,
        );
      }
      if (p.minLikes !== undefined && p.minLikes !== null) {
        if (
          typeof p.minLikes !== 'number' ||
          !Number.isInteger(p.minLikes) ||
          p.minLikes < PLUG_MIN_LIKES_MIN ||
          p.minLikes > PLUG_MIN_LIKES_MAX
        ) {
          throw new CliUsageError(
            `Invalid autoPlug.minLikes in --file "${filePath}": expected an integer between ${PLUG_MIN_LIKES_MIN} and ${PLUG_MIN_LIKES_MAX}.`,
            'invalid_file',
            2,
          );
        }
      }
      out.autoPlug = {
        text: p.text,
        delayMinutes: p.delayMinutes,
        ...(p.minLikes !== undefined ? { minLikes: p.minLikes as number | null } : {}),
      };
    } else if (obj.autoPlug !== undefined && obj.autoPlug !== null) {
      throw new CliUsageError(
        `Invalid autoPlug in --file "${filePath}": expected an object.`,
        'invalid_file',
        2,
      );
    }
    return out;
  }

  if (hintKind === 'x_article' || hasTitleFlag) {
    return {
      kind: 'x_article',
      article: {
        title: extractLeadingHeading(raw) ?? '',
        markdown: raw,
      },
    };
  }

  return {
    tweets: splitMarkdownTweets(raw),
  };
}

export async function draft(
  args: BaseArgs & {
    tweet?: string;
    file?: string;
    kind?: string;
    title?: string;
    subtitle?: string;
    'cover-url'?: string;
    cover_url?: string;
    'canonical-url'?: string;
    canonical_url?: string;
    media?: string;
    alt?: string;
    quote?: string;
    campaign?: string;
    plug?: string;
    'plug-delay'?: string;
    plug_delay?: string;
    'plug-min-likes'?: string;
    plug_min_likes?: string;
    schedule?: string;
  },
) {
  const explicitKind = args.kind !== undefined
    ? assertOneOf(args.kind.trim(), SOCIAL_KINDS, '--kind')
    : undefined;
  const coverUrlFlag = args['cover-url'] ?? args.cover_url;
  const canonicalUrlFlag = args['canonical-url'] ?? args.canonical_url;
  const plugDelayFlag = args['plug-delay'] ?? args.plug_delay;
  const plugMinLikesFlag = args['plug-min-likes'] ?? args.plug_min_likes;

  const fromFile: DraftFileInput = args.file
    ? readDraftFile(args.file.trim(), explicitKind, Boolean(args.title?.trim()))
    : {};

  const kind: SocialPostKind = explicitKind ?? fromFile.kind ?? 'post';
  const tweetFlags = splitList(args.tweet).map((t) => t.trim()).filter(Boolean);
  const mediaFlags = splitList(args.media).map((m) => m.trim()).filter(Boolean);
  const altFlags = splitList(args.alt);

  const tweets = tweetFlags.length > 0 ? tweetFlags : (fromFile.tweets ?? []);
  const mediaUrls = mediaFlags.length > 0 ? mediaFlags : fromFile.mediaUrls;
  const mediaAltTexts = altFlags.length > 0 ? altFlags : fromFile.mediaAltTexts;

  const body: Record<string, unknown> = {
    action: 'create_draft',
    kind,
  };

  if (kind === 'x_article') {
    const title = (args.title ?? fromFile.article?.title ?? '').trim();
    const markdown = fromFile.article?.markdown ?? (tweets.length > 0 ? tweets.join('\n\n') : '');
    if (!title) {
      throw new CliUsageError(
        'X Article drafts require --title <title> (or a JSON/Markdown heading in --file).',
        'missing_required_flag',
        2,
      );
    }
    if (!markdown.trim()) {
      throw new CliUsageError(
        'X Article drafts require markdown body via --file <file.md|file.json> (or --tweet).',
        'missing_required_flag',
        2,
      );
    }
    const subtitle = args.subtitle !== undefined ? args.subtitle.trim() : fromFile.article?.subtitle;
    const coverImageUrl = coverUrlFlag !== undefined
      ? (coverUrlFlag.trim() ? assertHttpUrl(coverUrlFlag, '--cover-url') : null)
      : fromFile.article?.coverImageUrl;
    const canonicalUrl = canonicalUrlFlag !== undefined
      ? (canonicalUrlFlag.trim() ? assertHttpUrl(canonicalUrlFlag, '--canonical-url') : null)
      : fromFile.article?.canonicalUrl;

    body.article = {
      title,
      markdown,
      ...(subtitle !== undefined ? { subtitle: subtitle || null } : {}),
      ...(coverImageUrl !== undefined ? { coverImageUrl } : {}),
      ...(canonicalUrl !== undefined ? { canonicalUrl } : {}),
    };
    body.tweets = tweets;
  } else {
    if (tweets.length === 0) {
      throw new CliUsageError(
        'Pass at least one --tweet <text> (or --file <json|md>).',
        'missing_required_flag',
        2,
      );
    }
    body.tweets = tweets;
  }

  if (mediaUrls && mediaUrls.length > 0) body.mediaUrls = mediaUrls;
  if (mediaAltTexts && mediaAltTexts.length > 0) body.mediaAltTexts = mediaAltTexts;
  if (fromFile.tweetMedia && fromFile.tweetMedia.length > 0) body.tweetMedia = fromFile.tweetMedia;
  if (fromFile.replySettings) body.replySettings = fromFile.replySettings;
  if (fromFile.communityId !== undefined) body.communityId = fromFile.communityId;

  const quoteRaw = args.quote !== undefined ? args.quote.trim() : fromFile.quoteTweetId;
  if (quoteRaw !== undefined && quoteRaw !== null && quoteRaw !== '') {
    if (!QUOTE_TWEET_ID_RE.test(quoteRaw)) {
      throw new CliUsageError(
        `Invalid --quote "${quoteRaw}". Expected a numeric X post ID (5-30 digits).`,
        'invalid_flag',
        2,
      );
    }
    body.quoteTweetId = quoteRaw;
  }

  const campaignRaw = args.campaign !== undefined ? args.campaign.trim() : fromFile.campaignSlug;
  if (campaignRaw !== undefined && campaignRaw !== null && campaignRaw !== '') {
    if (!CAMPAIGN_SLUG_RE.test(campaignRaw)) {
      throw new CliUsageError(
        `Invalid --campaign "${campaignRaw}". Expected lowercase letters, digits, "_" or "-" (2-64 chars, starting with alphanumeric).`,
        'invalid_flag',
        2,
      );
    }
    body.campaignSlug = campaignRaw;
  }

  if (args.plug !== undefined || fromFile.autoPlug) {
    const plugText = (args.plug ?? fromFile.autoPlug?.text ?? '').trim();
    if (!plugText) {
      throw new CliUsageError('--plug requires non-empty reply text.', 'invalid_flag', 2);
    }
    const delayMinutes = plugDelayFlag !== undefined
      ? parseIntInRange(plugDelayFlag, '--plug-delay', { min: PLUG_DELAY_MIN, max: PLUG_DELAY_MAX })
      : (fromFile.autoPlug?.delayMinutes ?? 30);
    const minLikes = plugMinLikesFlag !== undefined
      ? parseIntInRange(plugMinLikesFlag, '--plug-min-likes', { min: PLUG_MIN_LIKES_MIN, max: PLUG_MIN_LIKES_MAX })
      : fromFile.autoPlug?.minLikes;
    body.autoPlug = {
      text: plugText,
      delayMinutes,
      ...(minLikes !== undefined ? { minLikes } : {}),
    };
  } else if (plugDelayFlag !== undefined || plugMinLikesFlag !== undefined) {
    throw new CliUsageError(
      '--plug-delay and --plug-min-likes require --plug <text>.',
      'invalid_flag',
      2,
    );
  }

  if (args.schedule !== undefined) {
    body.scheduledFor = parseIsoTimestamp(args.schedule, '--schedule');
  } else if (fromFile.scheduledFor !== undefined && fromFile.scheduledFor !== null) {
    body.scheduledFor = parseIsoTimestamp(fromFile.scheduledFor, 'scheduledFor');
  }

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await apiPost<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
    body,
  });

  if (!result) {
    throw new ApiError(200, 'Empty response from server when creating draft.', {
      code: 'empty_response',
    });
  }

  if (outputFormat(args.output) === 'json') {
    return printJson(result);
  }

  const post = result.post;
  success(`Created social ${post?.kind ?? kind} draft ${post?.uid ?? ''} on ${site.domain}`);
  if (post) {
    const kv: [string, string][] = [
      ['uid', post.uid],
      ['kind', post.kind ?? kind],
      ['status', post.status],
      ['tweets', String(post.tweets?.length ?? 0)],
      ['scheduled_for', post.scheduledFor ?? '—'],
      ['campaign_slug', post.campaignSlug ?? '—'],
      ['quote_tweet_id', post.quoteTweetId ?? '—'],
    ];
    if (post.article?.title) kv.push(['title', post.article.title]);
    if (post.autoPlug) {
      kv.push(['auto_plug', `${post.autoPlug.delayMinutes}m${post.autoPlug.minLikes != null ? ` (minLikes=${post.autoPlug.minLikes})` : ''}`]);
    }
    printKV(kv);
  }
}

export async function schedule(
  args: BaseArgs & { 'post-uid'?: string; post_uid?: string; at?: string; clear?: string },
) {
  const postUid = requirePostUid(args);
  const hasAt = args.at !== undefined;
  const hasClear = args.clear === 'true';
  if (hasAt === hasClear) {
    throw new CliUsageError(
      'Pass exactly one of --at <ISO> or --clear.',
      'invalid_flag',
      2,
    );
  }
  const scheduledFor = hasClear ? null : parseIsoTimestamp(args.at!, '--at');

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const current = await apiGet<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
  });
  const existing = (current.posts ?? []).find((p) => p.uid === postUid);
  if (!existing) {
    throw new CliUsageError(`Social post "${postUid}" not found on ${site.domain}.`, 'social_post_not_found', 1);
  }

  const body: Record<string, unknown> = {
    action: 'update_draft',
    postUid,
    expectedUpdatedAt: existing.updatedAt,
    tweets: existing.tweets ?? [],
    scheduledFor,
  };
  if (existing.mediaUrls !== undefined) body.mediaUrls = existing.mediaUrls;
  if (existing.mediaAltTexts !== undefined) body.mediaAltTexts = existing.mediaAltTexts;
  if (existing.tweetMedia !== undefined) body.tweetMedia = existing.tweetMedia;
  if (existing.replySettings !== undefined) body.replySettings = existing.replySettings;
  if (existing.communityId !== undefined) body.communityId = existing.communityId;
  if (existing.kind !== undefined) body.kind = existing.kind;
  const article = sanitizeArticleForUpdate(existing.article);
  if (article) body.article = article;
  if (existing.quoteTweetId !== undefined) body.quoteTweetId = existing.quoteTweetId;
  if (existing.campaignSlug !== undefined) body.campaignSlug = existing.campaignSlug;
  const autoPlug = sanitizeAutoPlugForUpdate(existing.autoPlug);
  if (autoPlug) body.autoPlug = autoPlug;

  const result = await apiPost<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
    body,
  });

  if (!result) {
    throw new ApiError(200, `Empty response from server when scheduling ${postUid}.`, {
      code: 'empty_response',
    });
  }

  if (outputFormat(args.output) === 'json') {
    return printJson(result);
  }

  const post = result.post ?? existing;
  success(
    hasClear
      ? `Cleared schedule for ${postUid} on ${site.domain}`
      : `Scheduled ${postUid} for ${scheduledFor} on ${site.domain}`,
  );
  printKV([
    ['uid', post.uid],
    ['status', post.status],
    ['scheduled_for', post.scheduledFor ?? '—'],
  ]);
}

function renderPublishPreview(siteDomain: string, post: SocialPostDto): void {
  process.stderr.write('\n─ Social publish preview ────────────────────────────\n');
  process.stderr.write(`Site:      ${siteDomain}\n`);
  process.stderr.write(`Post UID:  ${post.uid}\n`);
  process.stderr.write(`Kind:      ${post.kind ?? 'post'}\n`);
  process.stderr.write(`Status:    ${post.status}\n`);
  if (post.scheduledFor) process.stderr.write(`Scheduled: ${post.scheduledFor}\n`);
  if (post.campaignSlug) process.stderr.write(`Campaign:  ${post.campaignSlug}\n`);
  if (post.quoteTweetId) process.stderr.write(`Quote ID:  ${post.quoteTweetId}\n`);
  if (post.replySettings) process.stderr.write(`Replies:   ${post.replySettings}\n`);
  if (post.communityId) process.stderr.write(`Community: ${post.communityId}\n`);
  if (post.article) {
    process.stderr.write(`Title:     ${post.article.title}\n`);
    if (post.article.coverImageUrl) process.stderr.write(`Cover:     ${post.article.coverImageUrl}\n`);
  }
  const tweets = post.tweets ?? [];
  for (let i = 0; i < tweets.length; i++) {
    process.stderr.write(`Tweet ${i + 1}/${tweets.length} [${tweets[i].length} chars]:\n`);
    for (const line of tweets[i].split('\n')) {
      process.stderr.write(`  ${line}\n`);
    }
  }
  const mediaUrls = post.mediaUrls ?? [];
  if (mediaUrls.length > 0) {
    process.stderr.write(`Media (${mediaUrls.length}):\n`);
    for (let i = 0; i < mediaUrls.length; i++) {
      const alt = post.mediaAltTexts?.[i];
      process.stderr.write(`  - ${mediaUrls[i]}${alt ? ` (alt: ${alt})` : ''}\n`);
    }
  }
  if (post.tweetMedia && post.tweetMedia.length > 0) {
    for (const tm of post.tweetMedia) {
      process.stderr.write(`Tweet ${tm.tweetIndex + 1} media (${tm.mediaUrls.length}):\n`);
      for (let i = 0; i < tm.mediaUrls.length; i++) {
        const alt = tm.mediaAltTexts?.[i];
        process.stderr.write(`  - ${tm.mediaUrls[i]}${alt ? ` (alt: ${alt})` : ''}\n`);
      }
    }
  }
  if (post.autoPlug) {
    process.stderr.write(
      `Auto-plug: after ${post.autoPlug.delayMinutes}m` +
        (post.autoPlug.minLikes != null ? ` (minLikes=${post.autoPlug.minLikes})` : '') +
        `: ${post.autoPlug.text}\n`,
    );
  }
  process.stderr.write('─────────────────────────────────────────────────────\n');
}

export async function publish(
  args: BaseArgs & { 'post-uid'?: string; post_uid?: string; yes?: string },
) {
  const postUid = requirePostUid(args);
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);

  const current = await apiGet<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
  });
  const existing = (current.posts ?? []).find((p) => p.uid === postUid);
  if (!existing) {
    throw new CliUsageError(`Social post "${postUid}" not found on ${site.domain}.`, 'social_post_not_found', 1);
  }

  const isJson = outputFormat(args.output) === 'json';

  if (args.yes !== 'true' && !process.stdin.isTTY) {
    if (!isJson) {
      renderPublishPreview(site.domain, existing);
    }
    throw new CliUsageError(
      'refusing to confirm in non-interactive mode without --yes',
      'confirmation_required',
      1,
    );
  }

  const showHumanPreview = args.yes !== 'true' || !isJson;
  if (showHumanPreview) {
    renderPublishPreview(site.domain, existing);
  }

  if (existing.kind === 'x_article' && showHumanPreview) {
    warn(
      'This draft is an X Article and must be published manually on X. ' +
      `Use \`arcops social mark-published ${site.id} ${postUid} --url <x-url>\` afterward.`,
    );
  }

  if (args.yes !== 'true') {
    const ok = await confirmByTyping(
      postUid,
      `Type the post UID (${postUid}) to confirm publish to X: `,
    );
    if (!ok) {
      error('Publish aborted.');
      process.exit(1);
    }
    // Re-check draft revision after interactive prompt before sending, alongside
    // the atomic server-side expectedUpdatedAt precondition on publish_post.
    const latest = await apiGet<SocialStateResponse>(`/api/sites/${site.id}/social`, {
      api: auth.api,
      token: auth.token,
    });
    const refreshed = (latest.posts ?? []).find((p) => p.uid === postUid);
    if (!refreshed || refreshed.updatedAt !== existing.updatedAt) {
      throw new ApiError(
        409,
        `Draft ${postUid} changed while awaiting confirmation; re-run \`arcops social publish ${site.id} ${postUid}\` to review the latest version.`,
        { code: 'social_draft_changed', detail: { postUid } },
      );
    }
  }

  const result = await apiPost<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
    timeoutMs: LONG_MEDIA_TIMEOUT_MS,
    body: {
      action: 'publish_post',
      postUid,
      expectedUpdatedAt: existing.updatedAt,
    },
  });

  if (!result) {
    throw new ApiError(
      200,
      `Empty response from server when publishing ${postUid}; verify status with \`arcops social ls ${site.id}\`.`,
      { code: 'social_publish_unverified', detail: { postUid } },
    );
  }

  const post = result.post?.uid === postUid
    ? result.post
    : (result.posts ?? []).find((p) => p.uid === postUid);
  if (!post) {
    throw new ApiError(
      200,
      `Publish response did not include post state for ${postUid}; verify status with \`arcops social ls ${site.id}\`.`,
      { code: 'social_publish_unverified', detail: { postUid } },
    );
  }
  if (post.status === 'failed') {
    const errMsg = post.lastErrorMessage
      ? `Publish failed for ${postUid}: ${post.lastErrorMessage}`
      : `Publish failed for ${postUid}.`;
    throw new ApiError(200, errMsg, {
      code: post.lastErrorCode ?? 'social_publish_failed',
      detail: { postUid, status: post.status, lastErrorAt: post.lastErrorAt ?? null },
    });
  }
  if (post.publishUncertain === true) {
    throw new ApiError(
      200,
      `Publication outcome is uncertain for ${postUid}. Check X before retrying.`,
      { code: 'social_publish_uncertain', detail: { postUid, status: post.status } },
    );
  }
  if (post.status !== 'published') {
    throw new ApiError(
      200,
      `Post ${postUid} is not confirmed published (status=${post.status}). Check status with \`arcops social ls ${site.id}\`.`,
      { code: 'social_publish_incomplete', detail: { postUid, status: post.status } },
    );
  }

  if (outputFormat(args.output) === 'json') {
    return printJson(result);
  }

  success(`Published social post ${postUid} on ${site.domain}`);
  printKV([
    ['uid', post.uid],
    ['status', post.status],
    ['published_url', post.publishedUrl ?? '—'],
    ['published_tweet_ids', (post.publishedTweetIds ?? []).join(', ') || '—'],
    ['published_at', post.publishedAt ?? '—'],
  ]);
}

export async function markPublished(
  args: BaseArgs & { 'post-uid'?: string; post_uid?: string; url?: string },
) {
  const postUid = requirePostUid(args);
  const publishedUrl = (args.url ?? '').trim();
  if (!publishedUrl) {
    throw new CliUsageError('--url <x-url> is required.', 'missing_required_flag', 2);
  }
  if (!PUBLISHED_X_URL_RE.test(publishedUrl)) {
    throw new CliUsageError(
      `Invalid --url "${publishedUrl}". Expected an X post or article URL (https://x.com/<handle>/status/<id> or /article/<id>).`,
      'invalid_flag',
      2,
    );
  }

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await apiPost<SocialStateResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
    body: { action: 'mark_published', postUid, publishedUrl },
  });

  if (!result) {
    throw new ApiError(200, `Empty response from server when marking ${postUid} published.`, {
      code: 'empty_response',
    });
  }

  if (outputFormat(args.output) === 'json') {
    return printJson(result);
  }

  const post = result.post;
  success(`Marked ${postUid} as published on ${site.domain}`);
  printKV([
    ['uid', post?.uid ?? postUid],
    ['kind', post?.kind ?? '—'],
    ['status', post?.status ?? 'published'],
    ['published_url', post?.publishedUrl ?? publishedUrl],
    ['published_at', post?.publishedAt ?? '—'],
  ]);
}

export async function sync(args: BaseArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await apiPost<SocialSyncMetricsResponse>(`/api/sites/${site.id}/social`, {
    api: auth.api,
    token: auth.token,
    body: { action: 'sync_metrics' },
  });

  if (!result) {
    throw new ApiError(200, 'Empty response from server when syncing social metrics.', {
      code: 'empty_response',
    });
  }

  if (outputFormat(args.output) === 'json') {
    return printJson(result);
  }

  const posts = Array.isArray(result.state?.posts)
    ? result.state.posts
    : (Array.isArray(result.posts) ? result.posts : []);
  const withMetrics = posts.filter((p) => p.metrics != null).length;
  const countsParts: string[] = [];
  if (result.syncedCount !== undefined) countsParts.push(`synced=${result.syncedCount}`);
  if (result.failedCount !== undefined) countsParts.push(`failed=${result.failedCount}`);
  if (result.skippedCount !== undefined) countsParts.push(`skipped=${result.skippedCount}`);
  const summarySuffix = countsParts.length > 0
    ? `${countsParts.join(', ')}, ${withMetrics} post(s) with metrics`
    : `${withMetrics} post(s) with metrics`;
  success(`Synced social metrics for ${site.domain} (${summarySuffix})`);
  printMetricsTable(posts);
}

export async function preview(
  args: BaseArgs & {
    'post-uid'?: string;
    post_uid?: string;
    'tweet-index'?: string;
    tweet_index?: string;
    theme?: string;
    width?: string;
    dpr?: string;
    out?: string;
  },
) {
  const postUid = requirePostUid(args);
  const tweetIndexRaw = args['tweet-index'] ?? args.tweet_index;
  const tweetIndex = tweetIndexRaw !== undefined
    ? parseIntInRange(tweetIndexRaw, '--tweet-index', { min: 0 })
    : 0;
  const theme = args.theme !== undefined
    ? assertOneOf(args.theme.trim(), PREVIEW_THEMES, '--theme')
    : 'light';
  const width = args.width !== undefined
    ? parseIntInRange(args.width, '--width', { min: 200, max: 600 })
    : 390;
  const dpr = args.dpr !== undefined
    ? parseIntInRange(args.dpr, '--dpr', { min: 1, max: 3 })
    : 2;
  const outPath = args.out?.trim() || `${sanitizeFilename(postUid)}-t${tweetIndex}.png`;

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);

  const { bytes, contentType } = await apiGetBytes(`/api/sites/${site.id}/social-preview`, {
    api: auth.api,
    token: auth.token,
    accept: 'image/png',
    query: { postUid, tweetIndex, theme, width, dpr },
  });

  if (bytes.byteLength === 0 || !hasPngMagic(bytes)) {
    throw new ApiError(
      200,
      `Expected valid PNG image from /api/sites/${site.id}/social-preview, got ${contentType || 'no content-type'} (${bytes.byteLength} bytes without PNG signature).`,
      { kind: 'intercept' },
    );
  }

  writeFileSync(outPath, bytes);

  if (outputFormat(args.output) === 'json') {
    return printJson({
      outPath,
      bytes: bytes.byteLength,
      contentType: contentType || 'image/png',
      postUid,
      tweetIndex,
      theme,
      width,
      dpr,
    });
  }

  success(`Saved preview PNG (${bytes.byteLength} bytes, ${theme} ${width}px @${dpr}x)`);
  process.stdout.write(`${outPath}\n`);
}
