import {
  loadXeet,
  type Media,
  type Post,
  type RenderOptions,
  type Report,
  type Surface,
  type Theme,
  type Xeet,
} from '@xeet/core/node';
import type { SiteSocialPostItem, SiteSocialXConnection } from '@/lib/db/site-social';
import { assertDeliveryUrlAllowed } from '@/lib/events/url-guard';

let xeetPromise: Promise<Xeet> | null = null;

async function getXeet(): Promise<Xeet> {
  if (!xeetPromise) {
    xeetPromise = loadXeet().catch((err) => {
      xeetPromise = null;
      throw err;
    });
  }
  return xeetPromise;
}

const IMAGE_CACHE = new Map<string, { base64: string; width: number; height: number }>();
const MAX_IMAGE_CACHE = 64;
const FETCH_TIMEOUT_MS = 2_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

function parseImageDimensions(buf: Uint8Array): { width: number; height: number } | null {
  // PNG: 8-byte signature + IHDR chunk (width @ 16..20, height @ 20..24)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
  }
  // JPEG: scan SOF0..SOF2 markers
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1]!;
      const len = (buf[i + 2]! << 8) | buf[i + 3]!;
      if (marker >= 0xc0 && marker <= 0xc2 && i + 9 < buf.length) {
        const height = (buf[i + 5]! << 8) | buf[i + 6]!;
        const width = (buf[i + 7]! << 8) | buf[i + 8]!;
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

async function fetchImageBase64(
  url: string,
): Promise<{ base64: string; width: number; height: number } | null> {
  if (!url.startsWith('https://')) return null;
  const cached = IMAGE_CACHE.get(url);
  if (cached) return cached;

  try {
    await assertDeliveryUrlAllowed(url);
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (contentLength > MAX_IMAGE_BYTES) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) return null;
    const dims = parseImageDimensions(buf) ?? { width: 1200, height: 675 };
    const entry = {
      base64: Buffer.from(buf).toString('base64'),
      width: dims.width,
      height: dims.height,
    };
    if (IMAGE_CACHE.size >= MAX_IMAGE_CACHE) {
      const oldestKey = IMAGE_CACHE.keys().next().value;
      if (oldestKey) IMAGE_CACHE.delete(oldestKey);
    }
    IMAGE_CACHE.set(url, entry);
    return entry;
  } catch {
    return null;
  }
}

export interface XPreviewRenderInput {
  text: string;
  authorName?: string | undefined;
  authorHandle?: string | undefined;
  authorVerified?: boolean | undefined;
  authorAvatarUrl?: string | undefined;
  mediaUrls?: string[] | undefined;
  mediaAltTexts?: string[] | undefined;
  createdAt?: string | undefined;
}

export interface XPreviewRenderOptions {
  surface?: Surface | undefined;
  theme?: Theme | undefined;
  width?: number | undefined;
  dpr?: number | undefined;
  expanded?: boolean | undefined;
}

async function buildXeetPost(input: XPreviewRenderInput): Promise<Post> {
  const avatar = input.authorAvatarUrl ? await fetchImageBase64(input.authorAvatarUrl) : null;

  let media: Media[] | undefined;
  if (input.mediaUrls && input.mediaUrls.length > 0) {
    const items = await Promise.all(
      input.mediaUrls.slice(0, 4).map(async (url, idx) => {
        const fetched = await fetchImageBase64(url);
        const alt = input.mediaAltTexts?.[idx];
        return {
          kind: 'image' as const,
          width: fetched?.width ?? 1200,
          height: fetched?.height ?? 675,
          ...(fetched ? { data: fetched.base64 } : {}),
          ...(alt ? { alt } : {}),
        };
      }),
    );
    media = items;
  }

  const handle = input.authorHandle?.trim().replace(/^@+/, '');
  const name = input.authorName?.trim();

  return {
    text: input.text,
    ...(name || handle || avatar || input.authorVerified
      ? {
          author: {
            ...(name ? { name } : {}),
            ...(handle ? { handle } : {}),
            ...(input.authorVerified ? { verified: 'blue' as const } : {}),
            ...(avatar ? { avatar: avatar.base64 } : {}),
          },
        }
      : {}),
    ...(media && media.length > 0 ? { media } : {}),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  };
}

function buildRenderOptions(opts?: XPreviewRenderOptions): RenderOptions {
  return {
    surface: opts?.surface ?? 'web-timeline',
    theme: opts?.theme ?? 'light',
    width: opts?.width ?? 390,
    dpr: opts?.dpr ?? 2,
    ...(opts?.expanded !== undefined ? { expanded: opts.expanded } : {}),
  };
}

export function resolveTweetMediaForIndex(
  post: Pick<SiteSocialPostItem, 'mediaUrls' | 'mediaAltTexts' | 'tweetMedia'>,
  tweetIndex: number,
): { mediaUrls: string[]; mediaAltTexts: string[] } {
  const perTweet = post.tweetMedia?.find((item) => item.tweetIndex === tweetIndex);
  if (perTweet) {
    return {
      mediaUrls: perTweet.mediaUrls ?? [],
      mediaAltTexts: perTweet.mediaAltTexts ?? [],
    };
  }
  if (tweetIndex === 0 && post.mediaUrls && post.mediaUrls.length > 0) {
    return {
      mediaUrls: post.mediaUrls,
      mediaAltTexts: post.mediaAltTexts ?? [],
    };
  }
  return { mediaUrls: [], mediaAltTexts: [] };
}

export function buildXPreviewInputFromPost(params: {
  post: SiteSocialPostItem;
  tweetIndex?: number;
  connection?: SiteSocialXConnection | null;
  siteName?: string | null;
}): XPreviewRenderInput {
  const idx = Math.max(0, Math.min(params.tweetIndex ?? 0, params.post.tweets.length - 1));
  const text = params.post.tweets[idx] ?? params.post.tweets[0] ?? '';
  const media = resolveTweetMediaForIndex(params.post, idx);
  return {
    text,
    authorName: params.connection?.name || params.siteName || 'Arcops',
    authorHandle: params.connection?.handle || undefined,
    authorVerified: params.connection?.verified,
    authorAvatarUrl: params.connection?.avatarUrl,
    mediaUrls: media.mediaUrls,
    mediaAltTexts: media.mediaAltTexts,
    createdAt: params.post.publishedAt ?? params.post.updatedAt ?? params.post.createdAt,
  };
}

export async function renderXPostPreview(
  input: XPreviewRenderInput,
  opts?: XPreviewRenderOptions,
): Promise<{ png: Uint8Array; report: Report }> {
  const xeet = await getXeet();
  const post = await buildXeetPost(input);
  return xeet.render(post, buildRenderOptions(opts));
}

export async function renderXPostPreviewSheet(
  input: XPreviewRenderInput,
  dpr = 2,
): Promise<Uint8Array> {
  const xeet = await getXeet();
  const post = await buildXeetPost(input);
  return xeet.sheet({
    post,
    widths: [390, 600],
    themes: ['light', 'dark'],
    dpr,
  });
}

export async function explainXThread(
  tweets: string[],
  opts?: XPreviewRenderOptions,
): Promise<
  Array<{
    tweetIndex: number;
    weightedLength: number;
    limit: number;
    valid: boolean;
    lines: number;
    hasShowMore: boolean;
    showMore: 'inline' | 'clamped' | null;
    truncated: boolean;
    warnings: string[];
  }>
> {
  const xeet = await getXeet();
  const renderOpts = buildRenderOptions(opts);
  return tweets.map((text, tweetIndex) => {
    const report = xeet.explain({ text }, renderOpts);
    return {
      tweetIndex,
      weightedLength: report.length.weighted,
      limit: report.length.limit,
      valid: report.length.valid,
      lines: report.text.lines,
      hasShowMore: report.text.hasShowMore,
      showMore: report.text.showMore,
      truncated: report.text.truncated,
      warnings: report.warnings,
    };
  });
}
