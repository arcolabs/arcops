import { beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { encrypt } from '@/lib/crypto';
import type { RawDb, TenantScope } from '@/lib/db/internal';
import {
  X_MEDIA_RANGE_CHUNK_BYTES,
  completeSiteSocialXOAuth,
  createSiteSocialDraft,
  deleteSiteSocialPost,
  disconnectSiteSocialX,
  getSiteSocialState,
  markSiteSocialPostPublished,
  parsePublishedXUrl,
  publishSiteSocialPost,
  runScheduledSocialMetricsSync,
  runScheduledSocialPosts,
  startSiteSocialXOAuth,
  syncSiteSocialMetrics,
  updateSiteSocialDraft,
  uploadMediaToX,
} from '@/lib/db/site-social';
import {
  SocialMediaValidationError,
  validateSocialMediaBuffer,
  validateSocialMediaHeader,
} from '@/lib/social/media-upload';

beforeAll(() => {
  if (!process.env.ENCRYPTION_KEY) {
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  }
});

type StoredProfile = {
  siteId: number;
  orgId: string;
  name: string;
  domain: string;
  archivedAt?: string | null;
  social: Record<string, unknown>;
};

function createFakeDb(
  initialSites: StoredProfile[],
  opts?: {
    attributionRows?: Array<{
      post_uid: string;
      campaign_key: string;
      sessions: number;
      pageviews: number;
    }>;
  },
) {
  const sitesById = new Map<number, StoredProfile>(
    initialSites.map((s) => [s.siteId, { ...s, social: structuredClone(s.social) }]),
  );
  const executedSqlTexts: string[] = [];

  const sqlChunksToText = (query: any): string => {
    const chunks = query?.queryChunks;
    if (!Array.isArray(chunks)) return String(query ?? '');
    return chunks
      .map((chunk: any) => {
        if (typeof chunk === 'string') return chunk;
        if (Array.isArray(chunk?.value)) return chunk.value.join('');
        if (chunk?.queryChunks) return sqlChunksToText(chunk);
        return '?';
      })
      .join('');
  };

  const makeTx = () => ({
    execute: async (query: any) => {
      const text = sqlChunksToText(query);
      executedSqlTexts.push(text);
      if (text.includes('FROM sites') && text.includes('FOR UPDATE')) {
        const siteIdParam = query?.queryChunks?.find(
          (c: any) => typeof c === 'number' && sitesById.has(c),
        );
        const found = siteIdParam ? sitesById.get(siteIdParam) : undefined;
        return found
          ? [
              {
                id: found.siteId,
                name: found.name,
                domain: found.domain,
                archivedAt: found.archivedAt ?? null,
              },
            ]
          : [];
      }
      if (text.includes('FROM site_profiles') && text.includes('FOR UPDATE')) {
        const siteIdParam = query?.queryChunks?.find(
          (c: any) => typeof c === 'number' && sitesById.has(c),
        );
        const found = siteIdParam ? sitesById.get(siteIdParam) : undefined;
        return found ? [{ social: structuredClone(found.social) }] : [];
      }
      return [];
    },
    insert: () => ({
      values: (vals: { siteId: number; social: Record<string, unknown> }) => ({
        onConflictDoUpdate: async () => {
          const existing = sitesById.get(vals.siteId);
          if (existing) {
            existing.social = structuredClone(vals.social);
          }
        },
      }),
    }),
  });

  const db: any = {
    transaction: async (fn: (tx: any) => Promise<any>) => fn(makeTx()),
    execute: async (query: any) => {
      const text = sqlChunksToText(query);
      executedSqlTexts.push(text);
      if (text.includes('FROM page_views pv')) {
        return opts?.attributionRows ?? [];
      }
      if (text.includes('FROM site_profiles sp') && text.includes('INNER JOIN sites s')) {
        const rows = [...sitesById.values()]
          .filter((s) => Boolean(s.social && '_arcops_social' in s.social))
          .map((s) => {
            const inner = (s.social._arcops_social ?? {}) as Record<string, unknown>;
            const lastSync =
              typeof inner.lastMetricsSyncAt === 'string' ? inner.lastMetricsSyncAt : '';
            return {
              site_id: s.siteId,
              org_id: s.orgId,
              social: structuredClone(s.social),
              last_metrics_sync_at: lastSync || null,
            };
          });
        if (text.includes('lastMetricsSyncAt')) {
          rows.sort((a, b) => {
            const sa = a.last_metrics_sync_at ?? '';
            const sb = b.last_metrics_sync_at ?? '';
            if (sa !== sb) return sa.localeCompare(sb);
            return a.site_id - b.site_id;
          });
          const limitNum = query?.queryChunks?.find(
            (c: any) => typeof c === 'number' && c > 0 && c <= 100,
          );
          if (typeof limitNum === 'number') return rows.slice(0, limitNum);
        }
        return rows;
      }
      if (text.includes('SELECT id FROM sites')) {
        const siteIdParam = query?.queryChunks?.find(
          (c: any) => typeof c === 'number' && sitesById.has(c),
        );
        return siteIdParam ? [{ id: siteIdParam }] : [];
      }
      return [];
    },
    select: () => ({
      from: () => ({
        where: (cond: any) => ({
          limit: async () => {
            const findNum = (node: any): number | undefined => {
              if (typeof node === 'number' && sitesById.has(node)) return node;
              if (!node || typeof node !== 'object') return undefined;
              if (typeof node.value === 'number' && sitesById.has(node.value)) return node.value;
              if (Array.isArray(node.queryChunks)) {
                for (const c of node.queryChunks) {
                  const n = findNum(c);
                  if (n !== undefined) return n;
                }
              }
              return undefined;
            };
            const sid = findNum(cond) ?? initialSites[0]?.siteId;
            const found = sid !== undefined ? sitesById.get(sid) : undefined;
            return found ? [{ social: structuredClone(found.social) }] : [];
          },
        }),
      }),
    }),
  };

  const scopeFor = (orgId: string): TenantScope => ({
    orgId,
    self: null as unknown as TenantScope['self'],
    db: db as RawDb,
    exec: async (q) => (await db.execute(q)) as any[],
    lockSiteInOrg: async () => {},
    assertSiteInOrg: async () => {},
  });

  return {
    db: db as RawDb,
    sitesById,
    executedSqlTexts,
    scopeFor,
  };
}

function makeConnectedXEnvelope(posts: unknown[], handle = 'arcops_test') {
  return {
    _arcops_social: {
      x: {
        connected: true,
        userId: '999000111',
        handle,
        name: 'Arcops Test',
        verified: true,
        mediaWriteGranted: true,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
      xEncryptedToken: encrypt('oauth2_test_access_token'),
      xEncryptedRefreshToken: null,
      xTokenExpiresAt: null,
      posts,
    },
  };
}

function makePngBuffer(extraBytes = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return extraBytes > 0 ? Buffer.concat([sig, Buffer.alloc(extraBytes, 0)]) : sig;
}

function makeJpegBuffer(extraBytes = 0): Buffer {
  const sig = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  return extraBytes > 0 ? Buffer.concat([sig, Buffer.alloc(extraBytes, 0)]) : sig;
}

function makeWebpBuffer(): Buffer {
  const buf = Buffer.alloc(16, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.write('WEBP', 8, 'ascii');
  return buf;
}

function makeGifBuffer(extraBytes = 0): Buffer {
  const sig = Buffer.from('GIF89a', 'ascii');
  return extraBytes > 0 ? Buffer.concat([sig, Buffer.alloc(extraBytes, 0)]) : sig;
}

function makeMp4Buffer(): Buffer {
  const buf = Buffer.alloc(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('isom', 8, 'ascii');
  return buf;
}

describe('social media upload validation', () => {
  test('accepts valid PNG, JPEG, WebP, GIF, and MP4 signatures', () => {
    expect(validateSocialMediaBuffer(makePngBuffer(32), 'image/png')).toMatchObject({
      contentType: 'image/png',
      ext: 'png',
      mediaKind: 'image',
    });
    expect(validateSocialMediaBuffer(makeJpegBuffer(32), 'image/jpeg')).toMatchObject({
      contentType: 'image/jpeg',
      ext: 'jpg',
      mediaKind: 'image',
    });
    expect(validateSocialMediaBuffer(makeWebpBuffer(), 'image/webp')).toMatchObject({
      contentType: 'image/webp',
      ext: 'webp',
      mediaKind: 'image',
    });
    expect(validateSocialMediaBuffer(makeGifBuffer(32), 'image/gif')).toMatchObject({
      contentType: 'image/gif',
      ext: 'gif',
      mediaKind: 'gif',
    });
    expect(validateSocialMediaBuffer(makeMp4Buffer(), 'video/mp4')).toMatchObject({
      contentType: 'video/mp4',
      ext: 'mp4',
      mediaKind: 'video',
    });
  });

  test('rejects empty, unsupported MIME, spoofed magic bytes, and oversized files', () => {
    expect(() => validateSocialMediaBuffer(Buffer.alloc(0), 'image/png')).toThrow(
      SocialMediaValidationError,
    );
    expect(() => validateSocialMediaBuffer(makePngBuffer(), 'image/svg+xml')).toThrow(
      SocialMediaValidationError,
    );
    expect(() => validateSocialMediaBuffer(makePngBuffer(), 'image/jpeg')).toThrow(
      SocialMediaValidationError,
    );
    expect(() =>
      validateSocialMediaBuffer(Buffer.from('not a real media file'), 'video/mp4'),
    ).toThrow(SocialMediaValidationError);
    expect(() =>
      validateSocialMediaBuffer(makePngBuffer(5 * 1024 * 1024 + 1), 'image/png'),
    ).toThrow(SocialMediaValidationError);
    expect(() =>
      validateSocialMediaBuffer(makeGifBuffer(15 * 1024 * 1024 + 1), 'image/gif'),
    ).toThrow(SocialMediaValidationError);
  });
});

describe('uploadMediaToX chunked Range 206 flow', () => {
  test('uploads 3MB MP4 in 2MB + 1MB Range 206 slices and polls STATUS to succeeded', async () => {
    const totalBytes = X_MEDIA_RANGE_CHUNK_BYTES + 1024 * 1024;
    const calls: Array<{ method: string; url: string; range?: string | null; body?: any }> = [];
    const sleeps: number[] = [];
    let leaseRenewals = 0;
    let statusCalls = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      calls.push({ method, url, range: headers.get('range'), body: init?.body });

      if (method === 'HEAD' && url.includes('cdn.arcops.cc')) {
        return new Response(null, {
          status: 200,
          headers: {
            'content-length': String(totalBytes),
            'content-type': 'video/mp4',
          },
        });
      }
      if (method === 'GET' && url.includes('cdn.arcops.cc')) {
        const range = headers.get('range') ?? '';
        const match = /bytes=(\d+)-(\d+)/.exec(range);
        const start = Number(match![1]);
        const end = Number(match![2]);
        const slice = Buffer.alloc(end - start + 1, 0x42);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${totalBytes}`,
            'content-length': String(slice.length),
          },
        });
      }
      if (url === 'https://api.x.com/2/media/upload/initialize') {
        const json = JSON.parse(String(init?.body));
        expect(json).toEqual({
          media_type: 'video/mp4',
          total_bytes: totalBytes,
          media_category: 'tweet_video',
        });
        return Response.json({ data: { id: 'media_vid_123' } });
      }
      if (url === 'https://api.x.com/2/media/upload/media_vid_123/append') {
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(null, { status: 204 });
      }
      if (url === 'https://api.x.com/2/media/upload/media_vid_123/finalize') {
        return Response.json({
          data: {
            id: 'media_vid_123',
            processing_info: { state: 'pending', check_after_secs: 99 },
          },
        });
      }
      if (url === 'https://api.x.com/2/media/upload?command=STATUS&media_id=media_vid_123') {
        statusCalls += 1;
        if (statusCalls === 1) {
          return Response.json({
            data: {
              id: 'media_vid_123',
              processing_info: { state: 'in_progress', check_after_secs: 0 },
            },
          });
        }
        return Response.json({
          data: {
            id: 'media_vid_123',
            processing_info: { state: 'succeeded' },
          },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const mediaId = await uploadMediaToX({
      accessToken: 'oauth2_token',
      imageUrl: 'https://cdn.arcops.cc/social/130/demo.mp4',
      fetchImpl: mockFetch,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      nowImpl: () => 1_000,
      onLeaseRenew: async () => {
        leaseRenewals += 1;
      },
    });

    expect(mediaId).toBe('media_vid_123');
    const rangeCalls = calls.filter((c) => c.method === 'GET' && c.url.includes('cdn.arcops.cc'));
    expect(rangeCalls.map((c) => c.range)).toEqual([
      `bytes=0-${X_MEDIA_RANGE_CHUNK_BYTES - 1}`,
      `bytes=${X_MEDIA_RANGE_CHUNK_BYTES}-${totalBytes - 1}`,
    ]);
    const appendCalls = calls.filter((c) => c.url.endsWith('/append'));
    expect(appendCalls.length).toBe(2);
    expect(sleeps).toEqual([15_000, 1_000]);
    expect(leaseRenewals).toBe(4);
  });

  test('rejects HTTP 200 when CDN ignores Range header', async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': '1024', 'content-type': 'video/mp4' },
        });
      }
      if (url.endsWith('/initialize')) {
        return Response.json({ data: { id: 'media_vid_200' } });
      }
      if (method === 'GET' && url.includes('cdn.arcops.cc')) {
        return new Response(Buffer.alloc(1024), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    await expect(
      uploadMediaToX({
        accessToken: 'oauth2_token',
        imageUrl: 'https://cdn.arcops.cc/social/130/no-range.mp4',
        fetchImpl: mockFetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'x_media_range_unsupported' });
  });

  test('throws x_media_processing_failed when STATUS returns failed', async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': '256', 'content-type': 'image/gif' },
        });
      }
      if (url.endsWith('/initialize')) {
        return Response.json({ data: { id: 'media_gif_fail' } });
      }
      if (method === 'GET' && url.includes('cdn.arcops.cc')) {
        return new Response(Buffer.alloc(256), { status: 206 });
      }
      if (url.endsWith('/append')) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/finalize')) {
        return Response.json({
          data: {
            id: 'media_gif_fail',
            processing_info: { state: 'pending', check_after_secs: 1 },
          },
        });
      }
      if (url.includes('command=STATUS')) {
        return Response.json({
          data: {
            id: 'media_gif_fail',
            processing_info: {
              state: 'failed',
              error: { name: 'InvalidMedia', message: 'Corrupt GIF stream.' },
            },
          },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    await expect(
      uploadMediaToX({
        accessToken: 'oauth2_token',
        imageUrl: 'https://cdn.arcops.cc/social/130/bad.gif',
        fetchImpl: mockFetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'x_media_processing_failed' });
  });
});

describe('draft media rules, x_article, mark_published, and attribution', () => {
  test('enforces X rules: up to 4 images or 1 video/GIF', async () => {
    const fake = createFakeDb([
      { siteId: 130, orgId: 'org_1', name: 'ExampleLoop', domain: 'loop.example.com', social: {} },
    ]);
    const ctx = fake.scopeFor('org_1');

    const ok4 = await createSiteSocialDraft(ctx, 130, {
      tweets: ['Four photos'],
      mediaUrls: [
        'https://cdn.arcops.cc/social/130/1.png',
        'https://cdn.arcops.cc/social/130/2.png',
        'https://cdn.arcops.cc/social/130/3.png',
        'https://cdn.arcops.cc/social/130/4.png',
      ],
    });
    expect(ok4.post.mediaUrls?.length).toBe(4);

    await expect(
      createSiteSocialDraft(ctx, 130, {
        tweets: ['Too many'],
        mediaUrls: [
          'https://cdn.arcops.cc/social/130/1.png',
          'https://cdn.arcops.cc/social/130/2.png',
          'https://cdn.arcops.cc/social/130/3.png',
          'https://cdn.arcops.cc/social/130/4.png',
          'https://cdn.arcops.cc/social/130/5.png',
        ],
      }),
    ).rejects.toMatchObject({ code: 'social_media_limit_exceeded' });

    await expect(
      createSiteSocialDraft(ctx, 130, {
        tweets: ['Mix video and image'],
        mediaUrls: [
          'https://cdn.arcops.cc/social/130/clip.mp4',
          'https://cdn.arcops.cc/social/130/1.png',
        ],
      }),
    ).rejects.toMatchObject({ code: 'social_media_limit_exceeded' });

    const okVideo = await createSiteSocialDraft(ctx, 130, {
      tweets: ['Demo clip'],
      mediaUrls: ['https://cdn.arcops.cc/social/130/clip.mp4'],
    });
    expect(okVideo.post.mediaUrls).toEqual(['https://cdn.arcops.cc/social/130/clip.mp4']);
  });

  test('x_article draft rejects publishSiteSocialPost and allows mark_published', async () => {
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');

    const created = await createSiteSocialDraft(ctx, 130, {
      kind: 'x_article',
      tweets: [],
      article: {
        title: 'Complete Guide to SFW AI Creators',
        subtitle: 'Practical breakdown',
        coverImageUrl: 'https://cdn.arcops.cc/social/130/cover.png',
        markdown: '# Guide\n\nBody text.',
        canonicalUrl: 'https://loop.example.com/guides/sfw-guide',
      },
      campaignSlug: 'x-article-guide',
    });
    expect(created.post.kind).toBe('x_article');
    expect(created.post.tweets).toEqual(['Complete Guide to SFW AI Creators']);

    await expect(publishSiteSocialPost(ctx, 130, created.post.uid)).rejects.toMatchObject({
      httpStatus: 422,
      code: 'x_article_manual_publish_required',
    });

    expect(() => parsePublishedXUrl('https://evil.example/user/status/123456')).toThrow();
    const marked = await markSiteSocialPostPublished(ctx, 130, created.post.uid, {
      publishedUrl: 'https://x.com/exampleloop/article/1899999999999999999?s=20',
    });
    expect(marked.post.status).toBe('published');
    expect(marked.post.publishedTweetIds).toEqual(['1899999999999999999']);
    expect(marked.post.publishedUrl).toBe('https://x.com/exampleloop/article/1899999999999999999');
  });

  test('getSiteSocialState enriches published posts with single SQL query using page_views.timestamp', async () => {
    const fake = createFakeDb(
      [
        {
          siteId: 130,
          orgId: 'org_1',
          name: 'ExampleLoop',
          domain: 'loop.example.com',
          social: makeConnectedXEnvelope([
            {
              uid: 'xpost_attr1',
              platform: 'x',
              status: 'published',
              tweets: ['Hello'],
              campaignSlug: 'launch-dec',
              publishedTweetIds: ['111222333444'],
              publishedAt: '2026-12-20T00:00:00.000Z',
              publishedUrl: 'https://x.com/arcops_test/status/111222333444',
              createdAt: '2026-12-20T00:00:00.000Z',
              updatedAt: '2026-12-20T00:00:00.000Z',
              createdBy: 'user',
            },
          ]),
        },
      ],
      {
        attributionRows: [
          {
            post_uid: 'xpost_attr1',
            campaign_key: 'launch-dec',
            sessions: 42,
            pageviews: 87,
          },
        ],
      },
    );

    const state = await getSiteSocialState(fake.scopeFor('org_1'), 130);
    expect(state.posts[0]?.attribution).toEqual({
      sessions: 42,
      pageviews: 87,
      campaignKey: 'launch-dec',
    });
    const pvQueries = fake.executedSqlTexts.filter((t) => t.includes('FROM page_views pv'));
    expect(pvQueries.length).toBe(1);
    expect(pvQueries[0]).toContain('pv.timestamp');
    expect(pvQueries[0]).not.toContain('created_at');
  });
});

describe('scheduled publish, failure state, thread spacing, auto-plug, and metrics sync', () => {
  test('publishes thread with delayMs and quote_tweet_id on tweet 0', async () => {
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_thread1',
            platform: 'x',
            status: 'draft',
            tweets: ['Tweet 1', 'Tweet 2'],
            quoteTweetId: '1888888888888888888',
            publishedTweetIds: [],
            createdAt: '2026-12-25T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const sentBodies: any[] = [];
    const sleeps: number[] = [];
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { id: `tweet_${sentBodies.length}` } });
    }) as typeof fetch;

    const { post } = await publishSiteSocialPost(fake.scopeFor('org_1'), 130, 'xpost_thread1', {
      fetchImpl: mockFetch,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      threadDelayMs: 2_000,
    });
    expect(post.status).toBe('published');
    expect(sentBodies[0].quote_tweet_id).toBe('1888888888888888888');
    expect(sentBodies[1].reply).toEqual({ in_reply_to_tweet_id: 'tweet_1' });
    expect(sleeps).toEqual([2_000]);
  });

  test('runScheduledSocialPosts publishes due post and marks 4xx failure cleanly', async () => {
    const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_ok',
            platform: 'x',
            status: 'scheduled',
            tweets: ['Scheduled OK'],
            scheduledFor: '2026-12-26T11:55:00.000Z',
            targetXUserId: '999000111',
            publishedTweetIds: [],
            createdAt: '2026-12-26T10:00:00.000Z',
            updatedAt: '2026-12-26T10:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_403',
            platform: 'x',
            status: 'scheduled',
            tweets: ['Will be rejected'],
            scheduledFor: '2026-12-26T11:56:00.000Z',
            targetXUserId: '999000111',
            publishedTweetIds: [],
            createdAt: '2026-12-26T10:00:00.000Z',
            updatedAt: '2026-12-26T10:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.text === 'Will be rejected') {
        return Response.json({ detail: 'Duplicate content rejected.' }, { status: 403 });
      }
      return Response.json({ data: { id: 'sched_tweet_1' } });
    }) as typeof fetch;

    const result = await runScheduledSocialPosts(fake.db, {
      nowMs,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      threadDelayMs: 0,
      capabilityCheck: async () => ({ allowed: true }),
    });
    expect(result.postsPublished).toBe(1);
    expect(result.postsFailed).toBe(1);

    const state = await getSiteSocialState(fake.scopeFor('org_1'), 130);
    const okPost = state.posts.find((p) => p.uid === 'xpost_ok')!;
    const badPost = state.posts.find((p) => p.uid === 'xpost_403')!;
    expect(okPost.status).toBe('published');
    expect(badPost.status).toBe('failed');
    expect(badPost.lastErrorCode).toBe('x_publish_rejected');
    expect(badPost.lastErrorMessage).toContain('Duplicate content');
  });

  test('auto-plug honors delayMinutes and minLikes, replies to last tweet, and runs once', async () => {
    const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_plug',
            platform: 'x',
            status: 'published',
            tweets: ['Hook', 'Body'],
            targetXUserId: '999000111',
            publishedTweetIds: ['10001', '10002'],
            publishedAt: '2026-12-26T11:30:00.000Z',
            publishedUrl: 'https://x.com/arcops_test/status/10001',
            metrics: {
              views: 500,
              likes: 4,
              reposts: 1,
              replies: 0,
              bookmarks: 2,
              syncedAt: '2026-12-26T11:50:00.000Z',
              source: 'fxtwitter',
            },
            autoPlug: {
              text: 'Try it here: https://loop.example.com?via=x-plug',
              delayMinutes: 20,
              minLikes: 10,
              status: 'pending',
            },
            createdAt: '2026-12-26T11:00:00.000Z',
            updatedAt: '2026-12-26T11:50:00.000Z',
            createdBy: 'user',
          },
        ]),
      },
    ]);

    const replyBodies: any[] = [];
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      replyBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { id: 'plug_999' } });
    }) as typeof fetch;

    // 1. minLikes not met (4 < 10) -> should NOT fire
    const r1 = await runScheduledSocialPosts(fake.db, {
      nowMs: baseMs,
      fetchImpl: mockFetch,
      capabilityCheck: async () => ({ allowed: true }),
    });
    expect(r1.plugsAttempted).toBe(0);

    // 2. Bump likes to 12 -> should fire and reply to last tweet (10002)
    const raw = fake.sitesById.get(130)!.social._arcops_social as any;
    raw.posts[0].metrics.likes = 12;

    const r2 = await runScheduledSocialPosts(fake.db, {
      nowMs: baseMs,
      fetchImpl: mockFetch,
      capabilityCheck: async () => ({ allowed: true }),
    });
    expect(r2.plugsPublished).toBe(1);
    expect(replyBodies[0].reply).toEqual({ in_reply_to_tweet_id: '10002' });

    // 3. Running again does NOT double-plug
    const r3 = await runScheduledSocialPosts(fake.db, {
      nowMs: baseMs + 60_000,
      fetchImpl: mockFetch,
      capabilityCheck: async () => ({ allowed: true }),
    });
    expect(r3.plugsAttempted).toBe(0);
    expect(replyBodies.length).toBe(1);
  });

  test('syncSiteSocialMetrics uses fxtwitter first and falls back to X API v2', async () => {
    const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_fx',
            platform: 'x',
            status: 'published',
            tweets: ['FX tweet'],
            publishedTweetIds: ['20001'],
            publishedAt: '2026-12-25T12:00:00.000Z',
            publishedUrl: 'https://x.com/arcops_test/status/20001',
            createdAt: '2026-12-25T12:00:00.000Z',
            updatedAt: '2026-12-25T12:00:00.000Z',
            createdBy: 'user',
          },
          {
            uid: 'xpost_fb',
            platform: 'x',
            status: 'published',
            tweets: ['Fallback tweet'],
            publishedTweetIds: ['20002'],
            publishedAt: '2026-12-24T12:00:00.000Z',
            publishedUrl: 'https://x.com/arcops_test/status/20002',
            createdAt: '2026-12-24T12:00:00.000Z',
            updatedAt: '2026-12-24T12:00:00.000Z',
            createdBy: 'user',
          },
          {
            uid: 'xpost_old',
            platform: 'x',
            status: 'published',
            tweets: ['Too old'],
            publishedTweetIds: ['20003'],
            publishedAt: '2026-11-01T12:00:00.000Z',
            publishedUrl: 'https://x.com/arcops_test/status/20003',
            createdAt: '2026-11-01T12:00:00.000Z',
            updatedAt: '2026-11-01T12:00:00.000Z',
            createdBy: 'user',
          },
        ]),
      },
    ]);

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.fxtwitter.com') && url.endsWith('/20001')) {
        return Response.json({
          tweet: { views: 1200, likes: 35, retweets: 8, replies: 5, bookmarks: 19 },
        });
      }
      if (url.includes('api.fxtwitter.com') && url.endsWith('/20002')) {
        return new Response('unavailable', { status: 503 });
      }
      if (url.includes('api.x.com/2/tweets/20002')) {
        return Response.json({
          data: {
            public_metrics: {
              impression_count: 340,
              like_count: 11,
              retweet_count: 2,
              reply_count: 1,
              bookmark_count: 4,
            },
          },
        });
      }
      return new Response('unexpected', { status: 404 });
    }) as typeof fetch;

    const res = await syncSiteSocialMetrics(fake.scopeFor('org_1'), 130, {
      nowMs,
      maxAgeDays: 30,
      fetchImpl: mockFetch,
    });
    expect(res.syncedCount).toBe(2);
    expect(res.skippedCount).toBe(1);
    expect(res.failedCount).toBe(0);

    const pFx = res.state.posts.find((p) => p.uid === 'xpost_fx')!;
    const pFb = res.state.posts.find((p) => p.uid === 'xpost_fb')!;
    expect(pFx.metrics).toMatchObject({
      views: 1200,
      likes: 35,
      reposts: 8,
      replies: 5,
      bookmarks: 19,
      source: 'fxtwitter',
    });
    expect(pFb.metrics).toMatchObject({
      views: 340,
      likes: 11,
      reposts: 2,
      replies: 1,
      bookmarks: 4,
      source: 'x_api',
    });
  });

  test('send scope guard blocks write-only edits to scheduled posts and pending auto-plugs', async () => {
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_sched_guard',
            platform: 'x',
            status: 'scheduled',
            tweets: ['Scheduled'],
            scheduledFor: '2026-12-30T12:00:00.000Z',
            targetXUserId: '999000111',
            publishedTweetIds: [],
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_plug_guard',
            platform: 'x',
            status: 'draft',
            tweets: ['Draft with plug'],
            autoPlug: { text: 'Plug reply', delayMinutes: 15, status: 'pending' },
            publishedTweetIds: [],
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');

    await expect(
      updateSiteSocialDraft(ctx, 130, 'xpost_sched_guard', ['Edited without send'], {
        callerCanSend: false,
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'insufficient_scope' });

    await expect(
      markSiteSocialPostPublished(ctx, 130, 'xpost_plug_guard', {
        publishedUrl: 'https://x.com/arcops_test/status/5555555555',
        callerCanSend: false,
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'insufficient_scope' });

    await expect(
      markSiteSocialPostPublished(ctx, 130, 'xpost_sched_guard', {
        publishedUrl: 'https://x.com/arcops_test/status/6666666666',
        callerCanSend: false,
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'insufficient_scope' });
  });

  test('stale schedule and changed X account are skipped/paused safely', async () => {
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope(
          [
            {
              uid: 'xpost_stale',
              platform: 'x',
              status: 'scheduled',
              tweets: ['Moved to tomorrow'],
              scheduledFor: '2026-12-27T12:00:00.000Z',
              targetXUserId: 'account_B',
              publishedTweetIds: [],
              createdAt: '2026-12-26T00:00:00.000Z',
              updatedAt: '2026-12-26T00:00:00.000Z',
              publishedAt: null,
              publishedUrl: null,
              createdBy: 'user',
            },
            {
              uid: 'xpost_wrong_acct',
              platform: 'x',
              status: 'scheduled',
              tweets: ['Written for account A'],
              scheduledFor: '2026-12-26T11:00:00.000Z',
              targetXUserId: 'account_A',
              publishedTweetIds: [],
              createdAt: '2026-12-26T00:00:00.000Z',
              updatedAt: '2026-12-26T00:00:00.000Z',
              publishedAt: null,
              publishedUrl: null,
              createdBy: 'user',
            },
          ],
          'acct_b_handle',
        ),
      },
    ]);
    // Set connected account userId to account_B
    const env = fake.sitesById.get(130)!.social._arcops_social as any;
    env.x.userId = 'account_B';

    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ data: { id: 'should_not_post' } });
    }) as unknown as typeof fetch;

    const r1 = await publishSiteSocialPost(fake.scopeFor('org_1'), 130, 'xpost_stale', {
      fetchImpl: mockFetch,
      expectedScheduledFor: '2026-12-26T11:00:00.000Z',
      eligibilityNowMs: Date.parse('2026-12-26T12:00:00.000Z'),
    });
    expect(r1.skippedStale).toBe(true);
    expect(fetchCalls).toBe(0);

    const r2 = await publishSiteSocialPost(fake.scopeFor('org_1'), 130, 'xpost_wrong_acct', {
      fetchImpl: mockFetch,
      expectedScheduledFor: '2026-12-26T11:00:00.000Z',
      eligibilityNowMs: Date.parse('2026-12-26T12:00:00.000Z'),
    });
    expect(r2.skippedStale).toBe(true);
    expect(r2.post.status).toBe('draft');
    expect(r2.post.lastErrorCode).toBe('x_account_changed');
    expect(fetchCalls).toBe(0);

    // Missing targetXUserId on legacy/unbound scheduled post must also be paused
    const liveEnv = fake.sitesById.get(130)!.social._arcops_social as any;
    liveEnv.posts.push({
      uid: 'xpost_unbound_acct',
      platform: 'x',
      status: 'scheduled',
      tweets: ['No target account bound'],
      scheduledFor: '2026-12-26T11:00:00.000Z',
      targetXUserId: null,
      publishedTweetIds: [],
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    });
    const r3 = await publishSiteSocialPost(fake.scopeFor('org_1'), 130, 'xpost_unbound_acct', {
      fetchImpl: mockFetch,
      expectedScheduledFor: '2026-12-26T11:00:00.000Z',
      eligibilityNowMs: Date.parse('2026-12-26T12:00:00.000Z'),
    });
    expect(r3.skippedStale).toBe(true);
    expect(r3.post.status).toBe('draft');
    expect(r3.post.lastErrorCode).toBe('x_account_changed');
    expect(fetchCalls).toBe(0);

    // Disconnected account cannot create a scheduled post
    const discFake = createFakeDb([
      { siteId: 131, orgId: 'org_1', name: 'Disc', domain: 'disc.example', social: {} },
    ]);
    await expect(
      createSiteSocialDraft(discFake.scopeFor('org_1'), 131, {
        tweets: ['Scheduled while disconnected'],
        scheduledFor: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'x_account_not_connected' });
  });

  test('mark_published is idempotent for same URL and rejects overwriting published or partial threads', async () => {
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_pub',
            platform: 'x',
            status: 'published',
            tweets: ['One', 'Two'],
            publishedTweetIds: ['11111', '22222'],
            publishedAt: '2026-12-20T00:00:00.000Z',
            publishedUrl: 'https://x.com/arcops_test/status/11111',
            createdAt: '2026-12-20T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
            createdBy: 'user',
          },
          {
            uid: 'xpost_partial',
            platform: 'x',
            status: 'draft',
            tweets: ['One', 'Two'],
            publishedTweetIds: ['33333'],
            publishedAt: null,
            publishedUrl: null,
            createdAt: '2026-12-20T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');

    const same = await markSiteSocialPostPublished(ctx, 130, 'xpost_pub', {
      publishedUrl: 'https://x.com/arcops_test/status/11111?s=20',
    });
    expect(same.post.publishedTweetIds).toEqual(['11111', '22222']);

    await expect(
      markSiteSocialPostPublished(ctx, 130, 'xpost_pub', {
        publishedUrl: 'https://x.com/arcops_test/status/99999',
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'social_post_already_published' });

    await expect(
      markSiteSocialPostPublished(ctx, 130, 'xpost_partial', {
        publishedUrl: 'https://x.com/arcops_test/status/99999',
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'social_post_already_published' });
  });

  test('OAuth 1.0a chunked upload signs INIT and FINALIZE form params and STATUS polling times out with advancing clock', async () => {
    const prevKey = process.env.X_API_KEY;
    const prevSecret = process.env.X_API_SECRET;
    process.env.X_API_KEY = 'ck_test';
    process.env.X_API_SECRET = 'cs_test';
    try {
      const authHeaders: Record<string, string> = {};
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'content-length': '128', 'content-type': 'video/mp4' },
          });
        }
        if (method === 'GET' && url.includes('cdn.arcops.cc')) {
          return new Response(Buffer.alloc(128, 1), { status: 206 });
        }
        if (url === 'https://upload.twitter.com/1.1/media/upload.json' && method === 'POST') {
          const auth = headers.get('authorization') ?? '';
          if (typeof init?.body === 'string') {
            const sp = new URLSearchParams(init.body);
            const cmd = sp.get('command') ?? '';
            authHeaders[cmd] = auth;
            if (cmd === 'INIT') return Response.json({ media_id_string: 'm_oauth1_1' });
            if (cmd === 'FINALIZE') {
              return Response.json({
                media_id_string: 'm_oauth1_1',
                processing_info: { state: 'pending', check_after_secs: 15 },
              });
            }
          }
          return new Response(null, { status: 204 });
        }
        if (url.includes('command=STATUS')) {
          return Response.json({
            media_id_string: 'm_oauth1_1',
            processing_info: { state: 'pending', check_after_secs: 15 },
          });
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch;

      let fakeNow = 0;
      await expect(
        uploadMediaToX({
          accessToken: 'at_test:as_test',
          imageUrl: 'https://cdn.arcops.cc/social/130/timeout.mp4',
          fetchImpl: mockFetch,
          sleepImpl: async (ms) => {
            fakeNow += ms;
          },
          nowImpl: () => fakeNow,
        }),
      ).rejects.toMatchObject({ httpStatus: 504, code: 'x_media_processing_timeout' });

      expect(authHeaders.INIT).toContain('OAuth ');
      expect(authHeaders.INIT).toContain('oauth_signature=');
      expect(authHeaders.INIT).not.toContain('total_bytes');
      expect(authHeaders.FINALIZE).toContain('OAuth ');
      expect(authHeaders.FINALIZE).not.toContain('command=');
      // Recompute HMAC-SHA1 signature and verify form params were included in INIT & FINALIZE
      const pct = (s: string) =>
        encodeURIComponent(s)
          .replace(/!/g, '%21')
          .replace(/\*/g, '%2A')
          .replace(/'/g, '%27')
          .replace(/\(/g, '%28')
          .replace(/\)/g, '%29');
      const verifyFormSig = (header: string, formParams: Record<string, string>) => {
        const oauthMap: Record<string, string> = {};
        for (const m of header.matchAll(/([a-z_]+)="([^"]+)"/g)) {
          oauthMap[m[1]!] = decodeURIComponent(m[2]!);
        }
        const actualSig = oauthMap.oauth_signature!;
        delete oauthMap.oauth_signature;
        const compute = (extra: Record<string, string>) => {
          const pairs = [...Object.entries(oauthMap), ...Object.entries(extra)]
            .map(([k, v]) => [pct(k), pct(v)] as [string, string])
            .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
            .map(([k, v]) => `${k}=${v}`)
            .join('&');
          const base = [
            'POST',
            pct('https://upload.twitter.com/1.1/media/upload.json'),
            pct(pairs),
          ].join('&');
          const key = `${pct('cs_test')}&${pct('as_test')}`;
          return createHmac('sha1', key).update(base).digest('base64');
        };
        expect(actualSig).toBe(compute(formParams));
        expect(actualSig).not.toBe(compute({}));
      };
      verifyFormSig(authHeaders.INIT!, {
        command: 'INIT',
        total_bytes: '128',
        media_type: 'video/mp4',
        media_category: 'tweet_video',
      });
      verifyFormSig(authHeaders.FINALIZE!, {
        command: 'FINALIZE',
        media_id: 'm_oauth1_1',
      });
    } finally {
      if (prevKey === undefined) delete process.env.X_API_KEY;
      else process.env.X_API_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.X_API_SECRET;
      else process.env.X_API_SECRET = prevSecret;
    }
  });

  test('runScheduledSocialMetricsSync rotates fairly across 26 sites without starvation', async () => {
    const sites: StoredProfile[] = Array.from({ length: 26 }, (_, i) => ({
      siteId: i + 1,
      orgId: 'org_1',
      name: `Site ${i + 1}`,
      domain: `s${i + 1}.example`,
      social: makeConnectedXEnvelope([]),
    }));
    const fake = createFakeDb(sites);

    const t1 = await runScheduledSocialMetricsSync(fake.db, {
      maxSites: 25,
      nowMs: Date.parse('2026-12-26T12:00:00.000Z'),
    });
    expect(t1.sitesChecked).toBe(25);
    const site26AfterT1 = (fake.sitesById.get(26)!.social._arcops_social as any).lastMetricsSyncAt;
    expect(site26AfterT1).toBeFalsy();

    const t2 = await runScheduledSocialMetricsSync(fake.db, {
      maxSites: 25,
      nowMs: Date.parse('2026-12-26T18:00:00.000Z'),
    });
    expect(t2.sitesChecked).toBe(25);
    const site26AfterT2 = (fake.sitesById.get(26)!.social._arcops_social as any).lastMetricsSyncAt;
    expect(site26AfterT2).toBe('2026-12-26T18:00:00.000Z');
    const scanSql = fake.executedSqlTexts.find((t) => t.includes('lastMetricsSyncAt')) ?? '';
    expect(scanSql).toContain(
      "COALESCE(sp.social->'_arcops_social'->>'lastMetricsSyncAt', '') ASC",
    );
  });

  test('validateSocialMediaHeader validates streaming uploads without buffering whole file', () => {
    expect(
      validateSocialMediaHeader(makeMp4Buffer().subarray(0, 16), 50 * 1024 * 1024, 'video/mp4'),
    ).toMatchObject({
      contentType: 'video/mp4',
      ext: 'mp4',
      mediaKind: 'video',
      bytes: 50 * 1024 * 1024,
    });
    expect(() =>
      validateSocialMediaHeader(makeMp4Buffer().subarray(0, 16), 129 * 1024 * 1024, 'video/mp4'),
    ).toThrow(SocialMediaValidationError);
    expect(() =>
      validateSocialMediaHeader(makePngBuffer().subarray(0, 16), 6 * 1024 * 1024, 'image/png'),
    ).toThrow(SocialMediaValidationError);
    expect(() =>
      validateSocialMediaHeader(makePngBuffer().subarray(0, 16), 0, 'image/png'),
    ).toThrow(SocialMediaValidationError);
  });

  test('expectedUpdatedAt enforces optimistic concurrency on update_draft and publish_post', async () => {
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_occ',
            platform: 'x',
            status: 'draft',
            tweets: ['Initial'],
            publishedTweetIds: [],
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T01:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');

    await expect(
      updateSiteSocialDraft(ctx, 130, 'xpost_occ', ['Stale edit'], {
        expectedUpdatedAt: '2026-12-26T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'social_post_conflict' });

    const okUpdate = await updateSiteSocialDraft(ctx, 130, 'xpost_occ', ['Fresh edit'], {
      expectedUpdatedAt: '2026-12-26T01:00:00.000Z',
    });
    expect(okUpdate.post.tweets).toEqual(['Fresh edit']);

    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ data: { id: 'occ_tweet_1' } });
    }) as unknown as typeof fetch;

    await expect(
      publishSiteSocialPost(ctx, 130, 'xpost_occ', {
        fetchImpl: mockFetch,
        expectedUpdatedAt: '2026-12-26T01:00:00.000Z',
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'social_post_conflict' });
    expect(fetchCalls).toBe(0);

    const okPub = await publishSiteSocialPost(ctx, 130, 'xpost_occ', {
      fetchImpl: mockFetch,
      expectedUpdatedAt: okUpdate.post.updatedAt,
    });
    expect(okPub.post.status).toBe('published');
    expect(fetchCalls).toBe(1);
  });

  test('uploadMediaToX rejects image responses with Content-Length > 5MB before buffering', async () => {
    let arrayBufferCalled = false;
    const mockFetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-type': 'image/png',
        'content-length': String(6 * 1024 * 1024),
      }),
      body: { cancel: async () => undefined },
      arrayBuffer: async () => {
        arrayBufferCalled = true;
        return new ArrayBuffer(0);
      },
    })) as unknown as typeof fetch;

    await expect(
      uploadMediaToX({
        accessToken: 'oauth2_token',
        imageUrl: 'https://cdn.arcops.cc/social/130/huge.png',
        fetchImpl: mockFetch,
      }),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'x_media_size_invalid' });
    expect(arrayBufferCalled).toBe(false);
  });

  test('ordinary edit preserves targetXUserId and expired auto-plug lease fails uncertain safely', async () => {
    const baseNow = Date.now();
    const futureSchedIso = new Date(baseNow + 60 * 60_000).toISOString();
    const cronNowMs = baseNow + 2 * 60 * 60_000;
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_keep_acct',
            platform: 'x',
            status: 'scheduled',
            tweets: ['Original for account A'],
            scheduledFor: futureSchedIso,
            targetXUserId: 'account_A',
            publishedTweetIds: [],
            createdAt: new Date(baseNow - 60_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_stuck_plug',
            platform: 'x',
            status: 'published',
            tweets: ['Published post'],
            targetXUserId: 'account_B',
            publishedTweetIds: ['77777'],
            publishedAt: new Date(baseNow - 3_600_000).toISOString(),
            publishedUrl: 'https://x.com/arcops_test/status/77777',
            autoPlug: {
              text: 'Stuck plug',
              delayMinutes: 5,
              status: 'publishing',
              publishingToken: 'old_tok',
              publishingStartedAt: new Date(baseNow - 1_200_000).toISOString(),
              publishingLeaseExpiresAt: new Date(baseNow - 600_000).toISOString(),
            },
            createdAt: new Date(baseNow - 7_200_000).toISOString(),
            updatedAt: new Date(baseNow - 1_200_000).toISOString(),
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const live = fake.sitesById.get(130)!.social._arcops_social as any;
    live.x.userId = 'account_B';

    const updated = await updateSiteSocialDraft(
      fake.scopeFor('org_1'),
      130,
      'xpost_keep_acct',
      ['Edited text while connected to B'],
      { scheduledFor: futureSchedIso },
    );
    expect(updated.post.status).toBe('scheduled');
    expect(updated.post.scheduledFor).toBe(futureSchedIso);
    expect(updated.post.targetXUserId).toBe('account_A');

    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ data: { id: 'never' } });
    }) as unknown as typeof fetch;

    const r = await runScheduledSocialPosts(fake.db, {
      nowMs: cronNowMs,
      fetchImpl: mockFetch,
      capabilityCheck: async () => ({ allowed: true }),
    });
    expect(fetchCalls).toBe(0);
    expect(r.plugsFailed).toBe(1);

    const state = await getSiteSocialState(fake.scopeFor('org_1'), 130);
    const keepAcct = state.posts.find((p) => p.uid === 'xpost_keep_acct')!;
    expect(keepAcct.status).toBe('draft');
    expect(keepAcct.lastErrorCode).toBe('x_account_changed');
    expect(keepAcct.targetXUserId).toBeNull();
    const stuck = state.posts.find((p) => p.uid === 'xpost_stuck_plug')!;
    expect(stuck.autoPlug?.status).toBe('failed');
    expect(stuck.autoPlug?.errorCode).toBe('x_plug_outcome_uncertain');

    // Rescheduling the paused draft while connected to account_B binds account_B (no deadlock)
    const nextSchedIso = new Date(baseNow + 3 * 60 * 60_000).toISOString();
    const rescheduled = await updateSiteSocialDraft(
      fake.scopeFor('org_1'),
      130,
      'xpost_keep_acct',
      ['Rescheduled for account B'],
      { scheduledFor: nextSchedIso },
    );
    expect(rescheduled.post.status).toBe('scheduled');
    expect(rescheduled.post.targetXUserId).toBe('account_B');
  });

  test('archived site race skips scheduled publish and expired plug settles before capability check', async () => {
    const baseNow = Date.now();
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        archivedAt: new Date(baseNow).toISOString(),
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_arch',
            platform: 'x',
            status: 'scheduled',
            tweets: ['Should skip archived'],
            scheduledFor: new Date(baseNow - 60_000).toISOString(),
            targetXUserId: '999000111',
            publishedTweetIds: [],
            createdAt: new Date(baseNow - 120_000).toISOString(),
            updatedAt: new Date(baseNow - 120_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
      {
        siteId: 131,
        orgId: 'org_2',
        name: 'ExpiredPlugSite',
        domain: 'plug.example',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_exp_cap',
            platform: 'x',
            status: 'published',
            tweets: ['Published'],
            targetXUserId: '999000111',
            publishedTweetIds: ['88888'],
            publishedAt: new Date(baseNow - 3_600_000).toISOString(),
            publishedUrl: 'https://x.com/arcops_test/status/88888',
            autoPlug: {
              text: 'Stuck expired plug on denied workspace',
              delayMinutes: 5,
              status: 'publishing',
              publishingToken: 'expired_tok',
              publishingStartedAt: new Date(baseNow - 1_200_000).toISOString(),
              publishingLeaseExpiresAt: new Date(baseNow - 600_000).toISOString(),
            },
            createdAt: new Date(baseNow - 7_200_000).toISOString(),
            updatedAt: new Date(baseNow - 1_200_000).toISOString(),
            createdBy: 'user',
          },
        ]),
      },
    ]);

    let fetchCalls = 0;
    let capCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return Response.json({ data: { id: 'should_not_send' } });
    }) as unknown as typeof fetch;

    const r = await runScheduledSocialPosts(fake.db, {
      nowMs: baseNow,
      nowImpl: () => baseNow + 60_000,
      fetchImpl: mockFetch,
      capabilityCheck: async (orgId) => {
        capCalls += 1;
        if (orgId === 'org_1') return { allowed: true };
        return {
          allowed: false,
          code: 'plan_upgrade_required',
          message: 'Upgrade required.',
          httpStatus: 403,
        };
      },
    });
    expect(fetchCalls).toBe(0);
    // Site 130 archived -> skipped cleanly; Site 131 expired plug settled BEFORE capability check
    const s130 = await getSiteSocialState(fake.scopeFor('org_1'), 130);
    expect(s130.posts[0]?.status).toBe('scheduled');
    const s131 = await getSiteSocialState(fake.scopeFor('org_2'), 131);
    expect(s131.posts[0]?.autoPlug?.status).toBe('failed');
    expect(s131.posts[0]?.autoPlug?.errorCode).toBe('x_plug_outcome_uncertain');
    expect(capCalls).toBe(1); // only called for site 130 scheduled post, NOT site 131 expired plug
    expect(r.plugsFailed).toBe(1);
  });

  test('paused draft with pending auto-plug does not silently bind on text edit; reschedule binds new account', async () => {
    const baseNow = Date.now();
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_plug_pause',
            platform: 'x',
            status: 'draft',
            tweets: ['Original post for A'],
            scheduledFor: null,
            targetXUserId: null,
            lastErrorCode: 'x_account_changed',
            lastErrorMessage: 'Target X account changed.',
            lastErrorAt: new Date(baseNow - 60_000).toISOString(),
            autoPlug: {
              text: 'Plug reply',
              delayMinutes: 15,
              status: 'pending',
            },
            publishedTweetIds: [],
            createdAt: new Date(baseNow - 120_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');
    const live = fake.sitesById.get(130)!.social._arcops_social as any;
    live.x.userId = 'account_B';

    // 1. Ordinary text edit while connected to account_B keeps targetXUserId null & notice intact
    const textEdited = await updateSiteSocialDraft(ctx, 130, 'xpost_plug_pause', [
      'Updated copy while connected to B',
    ]);
    expect(textEdited.post.targetXUserId).toBeNull();
    expect(textEdited.post.lastErrorCode).toBe('x_account_changed');

    // 2. Switch to account_C and explicitly reschedule -> binds account_C and clears notice
    const liveAfterEdit = fake.sitesById.get(130)!.social._arcops_social as any;
    liveAfterEdit.x.userId = 'account_C';
    const schedIso = new Date(baseNow + 3_600_000).toISOString();
    const rescheduled = await updateSiteSocialDraft(
      ctx,
      130,
      'xpost_plug_pause',
      ['Updated copy while connected to B'],
      { scheduledFor: schedIso },
    );
    expect(rescheduled.post.status).toBe('scheduled');
    expect(rescheduled.post.targetXUserId).toBe('account_C');
    expect(rescheduled.post.lastErrorCode).toBeNull();
  });

  test('failed scheduled edit stays draft, partial thread blocks wrong account, and publishing plug blocks delete/disconnect', async () => {
    const baseNow = Date.now();
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_failed_sched',
            platform: 'x',
            status: 'failed',
            tweets: ['Failed scheduled tweet'],
            scheduledFor: new Date(baseNow - 60_000).toISOString(),
            targetXUserId: 'account_A',
            publishedTweetIds: [],
            lastErrorCode: 'x_publish_rejected',
            lastErrorMessage: 'Rejected',
            createdAt: new Date(baseNow - 120_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_partial_thread',
            platform: 'x',
            status: 'failed',
            tweets: ['Part 1', 'Part 2'],
            targetXUserId: 'account_A',
            publishedTweetIds: ['123456'],
            createdAt: new Date(baseNow - 120_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_inflight_plug',
            platform: 'x',
            status: 'published',
            tweets: ['Live post'],
            targetXUserId: 'account_B',
            publishedTweetIds: ['987654'],
            publishedAt: new Date(baseNow - 600_000).toISOString(),
            publishedUrl: 'https://x.com/arcops_test/status/987654',
            autoPlug: {
              text: 'In-flight plug',
              delayMinutes: 5,
              status: 'publishing',
              publishingToken: 'tok_live',
              publishingStartedAt: new Date(baseNow - 10_000).toISOString(),
              publishingLeaseExpiresAt: new Date(baseNow + 290_000).toISOString(),
            },
            createdAt: new Date(baseNow - 600_000).toISOString(),
            updatedAt: new Date(baseNow - 10_000).toISOString(),
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');
    const live = fake.sitesById.get(130)!.social._arcops_social as any;
    live.x.userId = 'account_B';

    // 1. Editing failed scheduled post text must NOT reactivate expired schedule
    const edited = await updateSiteSocialDraft(ctx, 130, 'xpost_failed_sched', ['Fixed copy']);
    expect(edited.post.status).toBe('draft');
    expect(edited.post.scheduledFor).toBeNull();

    // 2. Manual retry on partial thread from a different account must be rejected
    await expect(publishSiteSocialPost(ctx, 130, 'xpost_partial_thread')).rejects.toMatchObject({
      httpStatus: 409,
      code: 'x_account_changed',
    });

    // 3. Delete and disconnect blocked while an auto-plug is publishing
    await expect(deleteSiteSocialPost(ctx, 130, 'xpost_inflight_plug')).rejects.toMatchObject({
      httpStatus: 409,
      code: 'social_post_publish_in_progress',
    });
    await expect(disconnectSiteSocialX(ctx, 130)).rejects.toMatchObject({
      httpStatus: 409,
      code: 'social_post_publish_in_progress',
    });

    // 4. Manual publish of account A's scheduled draft while connected to B must reject
    const live2 = fake.sitesById.get(130)!.social._arcops_social as any;
    live2.posts.push({
      uid: 'xpost_sched_a_manual',
      platform: 'x',
      status: 'scheduled',
      tweets: ['Scheduled for account A'],
      scheduledFor: new Date(baseNow + 3_600_000).toISOString(),
      targetXUserId: 'account_A',
      publishedTweetIds: [],
      createdAt: new Date(baseNow - 120_000).toISOString(),
      updatedAt: new Date(baseNow - 60_000).toISOString(),
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    });
    let postCalls = 0;
    let ownerCheckCalls = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.includes('/2/tweets?ids=555666')) {
        ownerCheckCalls += 1;
        return Response.json({ data: [{ id: '555666', author_id: 'account_A' }] });
      }
      postCalls += 1;
      return Response.json({ data: { id: 'never' } });
    }) as unknown as typeof fetch;
    await expect(
      publishSiteSocialPost(ctx, 130, 'xpost_sched_a_manual', { fetchImpl: mockFetch }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'x_account_changed',
    });

    // 5. Partial thread missing targetXUserId checks ownership read-only and rejects mismatch
    live2.posts.push({
      uid: 'xpost_partial_unbound',
      platform: 'x',
      status: 'failed',
      tweets: ['Part 1', 'Part 2'],
      targetXUserId: null,
      publishedTweetIds: ['555666'],
      createdAt: new Date(baseNow - 120_000).toISOString(),
      updatedAt: new Date(baseNow - 60_000).toISOString(),
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    });
    await expect(
      publishSiteSocialPost(ctx, 130, 'xpost_partial_unbound', { fetchImpl: mockFetch }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'x_account_changed',
    });
    expect(ownerCheckCalls).toBe(1);
    expect(postCalls).toBe(0);
    const partialAfter = (fake.sitesById.get(130)!.social._arcops_social as any).posts.find(
      (p: any) => p.uid === 'xpost_partial_unbound',
    );
    expect(partialAfter.status).toBe('failed');
    expect(partialAfter.targetXUserId).toBeNull();
  });

  test('publish_post rejects x_account_changed paused drafts and reconciles legacy uncertain unbound records', async () => {
    const baseNow = Date.now();
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_paused_direct',
            platform: 'x',
            status: 'draft',
            tweets: ['Paused for account change'],
            scheduledFor: null,
            targetXUserId: null,
            lastErrorCode: 'x_account_changed',
            lastErrorMessage: 'Target X account changed.',
            publishedTweetIds: [],
            createdAt: new Date(baseNow - 60_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_legacy_wrong_owner',
            platform: 'x',
            status: 'publishing',
            publishUncertain: true,
            tweets: ['Part 1', 'Part 2'],
            targetXUserId: null,
            publishedTweetIds: ['444111'],
            publishingStartedAt: new Date(baseNow - 600_000).toISOString(),
            publishingLeaseExpiresAt: null,
            createdAt: new Date(baseNow - 600_000).toISOString(),
            updatedAt: new Date(baseNow - 600_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_legacy_same_owner',
            platform: 'x',
            status: 'publishing',
            publishUncertain: true,
            tweets: ['Legacy tweet'],
            targetXUserId: null,
            publishedTweetIds: [],
            publishingStartedAt: new Date(baseNow - 600_000).toISOString(),
            publishingLeaseExpiresAt: null,
            createdAt: new Date(baseNow - 600_000).toISOString(),
            updatedAt: new Date(baseNow - 600_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');

    // 1. Direct publish_post on x_account_changed paused draft must fail closed
    await expect(
      publishSiteSocialPost(ctx, 130, 'xpost_paused_direct', {
        fetchImpl: (async () => {
          throw new Error('must not call X');
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'x_account_changed' });

    // 2. Legacy uncertain post with prior tweet owned by another account refuses continuation
    const mockFetchWrongOwner = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/2/tweets?ids=444111')) {
        return Response.json({ data: [{ id: '444111', author_id: 'other_user_id' }] });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    await expect(
      publishSiteSocialPost(ctx, 130, 'xpost_legacy_wrong_owner', {
        fetchImpl: mockFetchWrongOwner,
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'x_account_changed' });

    // 3. Legacy uncertain post with matching timeline entry reconciles, binds owner, and completes
    const mockFetchMatched = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/2/users/999000111/tweets')) {
        return Response.json({
          data: [
            {
              id: 'leg_matched_999',
              text: 'Legacy tweet',
              created_at: new Date(baseNow - 300_000).toISOString(),
            },
          ],
        });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const reconciled = await publishSiteSocialPost(ctx, 130, 'xpost_legacy_same_owner', {
      fetchImpl: mockFetchMatched,
    });
    expect(reconciled.post.status).toBe('published');
    expect(reconciled.post.publishedTweetIds).toEqual(['leg_matched_999']);
    expect(reconciled.post.targetXUserId).toBe('999000111');
  });

  test('mark_published blocks paused pending auto-plug, legacy draft partial resumes when owner matches, non-X rejects scheduling, and missing plug id fails uncertain', async () => {
    const baseNow = Date.now();
    const fake = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_mark_paused_plug',
            platform: 'x',
            status: 'draft',
            tweets: ['Paused post with plug'],
            targetXUserId: null,
            lastErrorCode: 'x_account_changed',
            autoPlug: { text: 'Plug', delayMinutes: 10, status: 'pending' },
            publishedTweetIds: [],
            createdAt: new Date(baseNow - 60_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_legacy_draft_partial',
            platform: 'x',
            status: 'draft',
            tweets: ['Part 1', 'Part 2'],
            targetXUserId: null,
            publishedTweetIds: ['777111'],
            createdAt: new Date(baseNow - 120_000).toISOString(),
            updatedAt: new Date(baseNow - 60_000).toISOString(),
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
          {
            uid: 'xpost_plug_empty_200',
            platform: 'x',
            status: 'published',
            tweets: ['Live'],
            targetXUserId: '999000111',
            publishedTweetIds: ['90001'],
            publishedAt: new Date(baseNow - 3_600_000).toISOString(),
            publishedUrl: 'https://x.com/arcops_test/status/90001',
            autoPlug: { text: 'Plug empty 200', delayMinutes: 5, status: 'pending' },
            createdAt: new Date(baseNow - 3_600_000).toISOString(),
            updatedAt: new Date(baseNow - 3_600_000).toISOString(),
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx = fake.scopeFor('org_1');

    // 1. mark_published refuses paused pending auto-plug
    await expect(
      markSiteSocialPostPublished(ctx, 130, 'xpost_mark_paused_plug', {
        publishedUrl: 'https://x.com/arcops_test/status/123456789',
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'x_account_changed' });

    // 2. Non-X platform rejects scheduling and auto-plug
    await expect(
      createSiteSocialDraft(ctx, 130, {
        platform: 'youtube',
        tweets: ['YouTube video'],
        scheduledFor: new Date(baseNow + 3_600_000).toISOString(),
      }),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'social_platform_publish_unsupported' });

    // 3. Legacy draft partial thread owned by connected account verifies, binds, and continues
    const mockFetchLegacyOk = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/2/tweets?ids=777111')) {
        return Response.json({ data: [{ id: '777111', author_id: '999000111' }] });
      }
      if (url === 'https://api.x.com/2/tweets' && init?.method === 'POST') {
        return Response.json({ data: { id: '777222' } });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const resumed = await publishSiteSocialPost(ctx, 130, 'xpost_legacy_draft_partial', {
      fetchImpl: mockFetchLegacyOk,
      threadDelayMs: 0,
    });
    expect(resumed.post.status).toBe('published');
    expect(resumed.post.targetXUserId).toBe('999000111');
    expect(resumed.post.publishedTweetIds).toEqual(['777111', '777222']);

    // 4. Auto-plug HTTP 200 missing data.id records failed / x_plug_outcome_uncertain
    const mockFetchEmptyPlug = (async () => Response.json({})) as unknown as typeof fetch;
    const r = await runScheduledSocialPosts(fake.db, {
      nowMs: baseNow,
      fetchImpl: mockFetchEmptyPlug,
      capabilityCheck: async () => ({ allowed: true }),
    });
    expect(r.plugsPublished).toBe(0);
    expect(r.plugsFailed).toBe(1);
    const st = await getSiteSocialState(ctx, 130);
    const emptyPlug = st.posts.find((p) => p.uid === 'xpost_plug_empty_200')!;
    expect(emptyPlug.autoPlug?.status).toBe('failed');
    expect(emptyPlug.autoPlug?.errorCode).toBe('x_plug_outcome_uncertain');
  });

  test('OAuth 2.0 scope parsing stores grantedScopes, supports media alias, and never false-blocks when scope omits media.write', async () => {
    const prevClientId = process.env.X_CLIENT_ID;
    const prevClientSecret = process.env.X_CLIENT_SECRET;
    const prevApiKey = process.env.X_API_KEY;
    const prevApiSecret = process.env.X_API_SECRET;
    const prevFetch = globalThis.fetch;
    process.env.X_CLIENT_ID = 'test_client_id';
    process.env.X_CLIENT_SECRET = 'test_client_secret';
    delete process.env.X_API_KEY;
    delete process.env.X_API_SECRET;

    try {
      const scenarios: Array<{
        tokenScope: string | undefined;
        expectedMediaWrite: boolean | undefined;
        expectedScopes: string[] | undefined;
      }> = [
        {
          tokenScope: 'tweet.read tweet.write media.write offline.access',
          expectedMediaWrite: true,
          expectedScopes: ['tweet.read', 'tweet.write', 'media.write', 'offline.access'],
        },
        {
          tokenScope: 'tweet.read tweet.write media offline.access',
          expectedMediaWrite: true,
          expectedScopes: ['tweet.read', 'tweet.write', 'media', 'offline.access'],
        },
        {
          tokenScope: 'tweet.read tweet.write users.read offline.access',
          expectedMediaWrite: undefined,
          expectedScopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'],
        },
        {
          tokenScope: undefined,
          expectedMediaWrite: undefined,
          expectedScopes: undefined,
        },
      ];

      for (const s of scenarios) {
        const fake = createFakeDb([
          {
            siteId: 130,
            orgId: 'org_1',
            name: 'ExampleLoop',
            domain: 'loop.example.com',
            social: {},
          },
        ]);
        const ctx = fake.scopeFor('org_1');
        const started = await startSiteSocialXOAuth(ctx, 130, {
          redirectUri: 'https://arcops.cc/',
        });

        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === 'https://api.x.com/2/oauth2/token') {
            return Response.json({
              access_token: 'tok_abc',
              refresh_token: 'ref_abc',
              expires_in: 7200,
              ...(s.tokenScope !== undefined ? { scope: s.tokenScope } : {}),
            });
          }
          if (url.startsWith('https://api.x.com/2/users/me')) {
            return Response.json({
              data: { id: '2073057886876708864', username: 'exampleloop_app', name: 'ExampleLoop' },
            });
          }
          throw new Error(`unexpected fetch ${url}`);
        }) as typeof fetch;

        const completed = await completeSiteSocialXOAuth(ctx, 130, {
          code: 'code_123',
          state: started.state,
        });
        expect(completed.x?.mediaWriteGranted).toBe(s.expectedMediaWrite);
        expect(completed.x?.grantedScopes).toEqual(s.expectedScopes);
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevClientId === undefined) delete process.env.X_CLIENT_ID;
      else process.env.X_CLIENT_ID = prevClientId;
      if (prevClientSecret === undefined) delete process.env.X_CLIENT_SECRET;
      else process.env.X_CLIENT_SECRET = prevClientSecret;
      if (prevApiKey === undefined) delete process.env.X_API_KEY;
      else process.env.X_API_KEY = prevApiKey;
      if (prevApiSecret === undefined) delete process.env.X_API_SECRET;
      else process.env.X_API_SECRET = prevApiSecret;
    }
  });

  test('media publish lets X authorize upload, flips mediaWriteGranted=false on real 403, and self-heals to true on 200', async () => {
    const imgUrl = 'https://cdn.arcops.cc/social/130/test-shot.png';
    const videoUrl = 'https://cdn.arcops.cc/social/130/test-reel.mp4';
    const pngBytes = makePngBuffer(64);
    const mp4Bytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypmp42'),
    ]);

    // Case A: Image post with previously false mediaWriteGranted self-heals to true on HTTP 200
    const fakeHeal = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: {
          _arcops_social: {
            x: {
              connected: true,
              userId: '999000111',
              handle: 'exampleloop_app',
              name: 'ExampleLoop',
              verified: false,
              mediaWriteGranted: false,
              connectedAt: '2026-12-26T05:54:51.934Z',
            },
            xEncryptedToken: encrypt('oauth2_valid_token'),
            xEncryptedRefreshToken: null,
            xTokenExpiresAt: null,
            posts: [
              {
                uid: 'xpost_heal_img',
                platform: 'x',
                status: 'draft',
                tweets: ['Self-heal media test'],
                mediaUrls: [imgUrl],
                createdAt: '2026-12-26T05:55:00.000Z',
                updatedAt: '2026-12-26T05:55:00.000Z',
                publishedAt: null,
                publishedUrl: null,
                createdBy: 'user',
              },
            ],
          },
        },
      },
    ]);
    const ctxHeal = fakeHeal.scopeFor('org_1');
    const publishedHeal = await publishSiteSocialPost(ctxHeal, 130, 'xpost_heal_img', {
      threadDelayMs: 0,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === imgUrl) {
          return new Response(new Uint8Array(pngBytes), {
            status: 200,
            headers: {
              'content-type': 'image/png',
              'content-length': String(pngBytes.length),
            },
          });
        }
        if (url === 'https://api.x.com/2/media/upload' && init?.method === 'POST') {
          return Response.json({ data: { id: 'media_ok_1' } });
        }
        if (url === 'https://api.x.com/2/tweets' && init?.method === 'POST') {
          return Response.json({ data: { id: 'tweet_ok_1' } });
        }
        throw new Error(`unexpected ${url}`);
      }) as typeof fetch,
    });
    expect(publishedHeal.post.status).toBe('published');
    expect(publishedHeal.state.x?.mediaWriteGranted).toBe(true);

    // Case B: Real X 403 on image upload posts 0 tweets and persists mediaWriteGranted=false
    const fake403Img = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_403_img',
            platform: 'x',
            status: 'draft',
            tweets: ['Should fail on 403'],
            mediaUrls: [imgUrl],
            createdAt: '2026-12-26T05:55:00.000Z',
            updatedAt: '2026-12-26T05:55:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx403Img = fake403Img.scopeFor('org_1');
    let tweetPostedImg = 0;
    await expect(
      publishSiteSocialPost(ctx403Img, 130, 'xpost_403_img', {
        threadDelayMs: 0,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === imgUrl) {
            return new Response(new Uint8Array(pngBytes), {
              status: 200,
              headers: { 'content-type': 'image/png', 'content-length': String(pngBytes.length) },
            });
          }
          if (url === 'https://api.x.com/2/media/upload' && init?.method === 'POST') {
            return new Response('Forbidden', { status: 403 });
          }
          if (url === 'https://api.x.com/2/tweets') {
            tweetPostedImg += 1;
            return Response.json({ data: { id: 'never' } });
          }
          throw new Error(`unexpected ${url}`);
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'x_oauth_reconnect_required' });
    expect(tweetPostedImg).toBe(0);
    const st403Img = await getSiteSocialState(ctx403Img, 130);
    expect(st403Img.x?.mediaWriteGranted).toBe(false);
    expect(st403Img.posts[0]?.status).toBe('failed');
    expect(st403Img.posts[0]?.lastErrorCode).toBe('x_oauth_reconnect_required');

    // Case C: Real X 403 on chunked video INIT posts 0 tweets and persists mediaWriteGranted=false
    const fake403Vid = createFakeDb([
      {
        siteId: 130,
        orgId: 'org_1',
        name: 'ExampleLoop',
        domain: 'loop.example.com',
        social: makeConnectedXEnvelope([
          {
            uid: 'xpost_403_vid',
            platform: 'x',
            status: 'draft',
            tweets: ['Video 403 test'],
            mediaUrls: [videoUrl],
            createdAt: '2026-12-26T05:55:00.000Z',
            updatedAt: '2026-12-26T05:55:00.000Z',
            publishedAt: null,
            publishedUrl: null,
            createdBy: 'user',
          },
        ]),
      },
    ]);
    const ctx403Vid = fake403Vid.scopeFor('org_1');
    let tweetPostedVid = 0;
    await expect(
      publishSiteSocialPost(ctx403Vid, 130, 'xpost_403_vid', {
        threadDelayMs: 0,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === videoUrl && init?.method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'content-type': 'video/mp4', 'content-length': String(mp4Bytes.length) },
            });
          }
          if (url === 'https://api.x.com/2/media/upload/initialize' && init?.method === 'POST') {
            return new Response('Forbidden', { status: 403 });
          }
          if (url === 'https://api.x.com/2/tweets') {
            tweetPostedVid += 1;
            return Response.json({ data: { id: 'never' } });
          }
          throw new Error(`unexpected ${url}`);
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: 'x_oauth_reconnect_required' });
    expect(tweetPostedVid).toBe(0);
    const st403Vid = await getSiteSocialState(ctx403Vid, 130);
    expect(st403Vid.x?.mediaWriteGranted).toBe(false);
    expect(st403Vid.posts[0]?.status).toBe('failed');
    expect(st403Vid.posts[0]?.lastErrorCode).toBe('x_oauth_reconnect_required');
  });
});
