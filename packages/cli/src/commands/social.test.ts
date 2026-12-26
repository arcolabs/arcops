import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inferSocialMediaMime, type SocialPostDto } from './social';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

// Minimal valid 8-byte PNG signature + dummy payload for preview/upload tests.
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

let tmpHome: string;
let tmpWork: string;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let requests: Array<{
  method: string;
  pathname: string;
  searchParams: Record<string, string>;
  contentType: string | null;
  auth: string | null;
  body?: unknown;
  formFile?: { name: string; type: string; size: number };
}> = [];

let postsFixture: SocialPostDto[] = [];
let xConnectionFixture: Record<string, unknown> | null = null;
let previewOverride: (() => Response) | null = null;
let uploadOverride: (() => Response) | null = null;
let publishOverride: (() => Response) | null = null;

function defaultPosts(): SocialPostDto[] {
  return [
    {
      uid: 'sp_draft_1',
      platform: 'x',
      kind: 'post',
      status: 'draft',
      tweets: ['First tweet text', 'Second tweet in thread'],
      mediaUrls: ['https://cdn.arcops.cc/social/130/hero.png'],
      mediaAltTexts: ['Hero screenshot'],
      replySettings: 'everyone',
      communityId: null,
      scheduledFor: null,
      quoteTweetId: '1890000000000000001',
      campaignSlug: 'launch-v2',
      autoPlug: {
        text: 'Try it at https://loop.example.com?via=x-launch-v2',
        delayMinutes: 30,
        minLikes: 10,
        status: 'pending',
        publishedTweetId: null,
        publishedAt: null,
      },
      createdAt: '2026-12-25T10:00:00.000Z',
      updatedAt: '2026-12-25T10:05:00.000Z',
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    },
    {
      uid: 'sp_sched_2',
      platform: 'x',
      kind: 'post',
      status: 'scheduled',
      tweets: ['Scheduled launch note'],
      scheduledFor: '2026-12-27T14:00:00.000Z',
      createdAt: '2026-12-25T11:00:00.000Z',
      updatedAt: '2026-12-25T11:00:00.000Z',
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    },
    {
      uid: 'sp_pub_3',
      platform: 'x',
      kind: 'post',
      status: 'published',
      tweets: ['Live product update with real metrics'],
      publishedTweetIds: ['1891234567890123456'],
      publishedUrl: 'https://x.com/exampleloop/status/1891234567890123456',
      publishedAt: '2026-12-24T12:00:00.000Z',
      createdAt: '2026-12-24T11:00:00.000Z',
      updatedAt: '2026-12-24T12:00:00.000Z',
      metrics: {
        views: 12450,
        likes: 215,
        reposts: 34,
        replies: 19,
        bookmarks: 88,
        syncedAt: '2026-12-25T09:00:00.000Z',
        source: 'fxtwitter',
      },
      attribution: {
        sessions: 42,
        pageviews: 118,
        campaignKey: 'x-sp_pub_3',
      },
      createdBy: 'user',
    },
    {
      uid: 'sp_art_4',
      platform: 'x',
      kind: 'x_article',
      status: 'draft',
      tweets: [],
      article: {
        title: 'How We Scaled Creator Workflows',
        subtitle: 'A practical breakdown',
        coverImageUrl: 'https://cdn.arcops.cc/social/130/cover.png',
        markdown: '# How We Scaled Creator Workflows\n\nBody paragraph.',
        canonicalUrl: 'https://loop.example.com/guides/scaled-workflows',
      },
      createdAt: '2026-12-25T08:00:00.000Z',
      updatedAt: '2026-12-25T08:30:00.000Z',
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    },
    {
      uid: 'sp_fail_5',
      platform: 'x',
      kind: 'post',
      status: 'failed',
      tweets: ['Failed video upload post'],
      lastErrorCode: 'x_media_range_unsupported',
      lastErrorMessage: 'Origin returned 200 instead of 206',
      lastErrorAt: '2026-12-25T07:00:00.000Z',
      createdAt: '2026-12-25T06:00:00.000Z',
      updatedAt: '2026-12-25T07:00:00.000Z',
      publishedAt: null,
      publishedUrl: null,
      createdBy: 'user',
    },
  ];
}

function defaultX() {
  return {
    connected: true,
    userId: '99887766',
    handle: 'exampleloop',
    name: 'ExampleLoop',
    verified: true,
    maxCharsPerPost: 25000,
    mediaWriteGranted: false,
    connectedAt: '2026-12-20T00:00:00.000Z',
  };
}

async function runCli(
  args: string[],
  opts: { cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, MAIN, ...args, '--api', baseUrl, '--token', 'test-token'],
    {
      cwd: opts.cwd ?? tmpWork,
      env: {
        ...(process.env as Record<string, string>),
        HOME: tmpHome,
        NO_COLOR: '1',
        ARCOPS_TIMEOUT_MS: '5000',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-social-home-'));
  tmpWork = mkdtempSync(join(tmpdir(), 'arcops-social-work-'));

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const searchParams = Object.fromEntries(url.searchParams.entries());
      const contentType = req.headers.get('content-type');
      const auth = req.headers.get('authorization');

      if (url.pathname === '/api/sites' && req.method === 'GET') {
        requests.push({ method: req.method, pathname: url.pathname, searchParams, contentType, auth });
        return Response.json({
          sites: [{ id: 130, domain: 'loop.example.com', name: 'ExampleLoop' }],
        });
      }

      if (url.pathname === '/api/sites/130/social' && req.method === 'GET') {
        requests.push({ method: req.method, pathname: url.pathname, searchParams, contentType, auth });
        return Response.json({
          x: xConnectionFixture,
          xOAuthAvailable: true,
          posts: postsFixture,
        });
      }

      if (url.pathname === '/api/sites/130/social-media' && req.method === 'POST') {
        const form = await req.formData();
        const file = form.get('file') as File | null;
        requests.push({
          method: req.method,
          pathname: url.pathname,
          searchParams,
          contentType,
          auth,
          formFile: file ? { name: file.name, type: file.type, size: file.size } : undefined,
        });
        if (uploadOverride) return uploadOverride();
        const ext = file?.name.split('.').pop()?.toLowerCase() ?? 'png';
        const mediaKind = ext === 'mp4' ? 'video' : ext === 'gif' ? 'gif' : 'image';
        return Response.json(
          {
            url: `https://cdn.arcops.cc/social/130/mock-uuid.${ext}`,
            key: `social/130/mock-uuid.${ext}`,
            contentType: file?.type ?? 'application/octet-stream',
            bytes: file?.size ?? 0,
            mediaKind,
          },
          { status: 201 },
        );
      }

      if (url.pathname === '/api/sites/130/social' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({ method: req.method, pathname: url.pathname, searchParams, contentType, auth, body });

        if (body.action === 'create_draft') {
          const created: SocialPostDto = {
            uid: 'sp_new_99',
            platform: 'x',
            kind: (body.kind as 'post' | 'x_article') ?? 'post',
            status: body.scheduledFor ? 'scheduled' : 'draft',
            tweets: Array.isArray(body.tweets) ? (body.tweets as string[]) : [],
            mediaUrls: body.mediaUrls as string[] | undefined,
            mediaAltTexts: body.mediaAltTexts as string[] | undefined,
            article: body.article as SocialPostDto['article'],
            quoteTweetId: (body.quoteTweetId as string | null | undefined) ?? null,
            campaignSlug: (body.campaignSlug as string | null | undefined) ?? null,
            autoPlug: body.autoPlug as SocialPostDto['autoPlug'],
            scheduledFor: (body.scheduledFor as string | null | undefined) ?? null,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
            publishedAt: null,
            publishedUrl: null,
          };
          postsFixture.unshift(created);
          return Response.json(
            { x: xConnectionFixture, xOAuthAvailable: true, posts: postsFixture, post: created },
            { status: 201 },
          );
        }

        if (body.action === 'update_draft') {
          const idx = postsFixture.findIndex((p) => p.uid === body.postUid);
          if (idx === -1) {
            return Response.json({ error: { code: 'social_post_not_found', message: 'Not found' } }, { status: 404 });
          }
          if (
            typeof body.expectedUpdatedAt === 'string' &&
            postsFixture[idx].updatedAt !== body.expectedUpdatedAt
          ) {
            return Response.json(
              { error: { code: 'social_post_conflict', message: 'Social post was modified concurrently; refresh and retry.' } },
              { status: 409 },
            );
          }
          const updated: SocialPostDto = {
            ...postsFixture[idx],
            tweets: Array.isArray(body.tweets) ? (body.tweets as string[]) : postsFixture[idx].tweets,
            scheduledFor: (body.scheduledFor as string | null | undefined) ?? null,
            status: body.scheduledFor ? 'scheduled' : 'draft',
            updatedAt: '2026-12-26T00:10:00.000Z',
          };
          postsFixture[idx] = updated;
          return Response.json({ x: xConnectionFixture, xOAuthAvailable: true, posts: postsFixture, post: updated });
        }

        if (body.action === 'publish_post') {
          if (publishOverride) return publishOverride();
          const idx = postsFixture.findIndex((p) => p.uid === body.postUid);
          if (idx === -1) {
            return Response.json({ error: { code: 'social_post_not_found', message: 'Not found' } }, { status: 404 });
          }
          if (
            typeof body.expectedUpdatedAt === 'string' &&
            postsFixture[idx].updatedAt !== body.expectedUpdatedAt
          ) {
            return Response.json(
              { error: { code: 'social_post_conflict', message: 'Social post was modified concurrently; refresh and retry.' } },
              { status: 409 },
            );
          }
          if (postsFixture[idx].kind === 'x_article') {
            return Response.json(
              {
                error: {
                  code: 'x_article_manual_publish_required',
                  message: 'X Articles must be published manually on X.',
                },
              },
              { status: 422 },
            );
          }
          const published: SocialPostDto = {
            ...postsFixture[idx],
            status: 'published',
            publishedTweetIds: ['1899999999999999999'],
            publishedUrl: 'https://x.com/exampleloop/status/1899999999999999999',
            publishedAt: '2026-12-26T01:00:00.000Z',
          };
          postsFixture[idx] = published;
          return Response.json({ x: xConnectionFixture, xOAuthAvailable: true, posts: postsFixture, post: published });
        }

        if (body.action === 'mark_published') {
          const idx = postsFixture.findIndex((p) => p.uid === body.postUid);
          if (idx === -1) {
            return Response.json({ error: { code: 'social_post_not_found', message: 'Not found' } }, { status: 404 });
          }
          const marked: SocialPostDto = {
            ...postsFixture[idx],
            status: 'published',
            publishedUrl: String(body.publishedUrl),
            publishedAt: '2026-12-26T02:00:00.000Z',
            publishedTweetIds: ['1897777777777777777'],
          };
          postsFixture[idx] = marked;
          return Response.json({ x: xConnectionFixture, xOAuthAvailable: true, posts: postsFixture, post: marked });
        }

        if (body.action === 'sync_metrics') {
          return Response.json({
            state: {
              x: xConnectionFixture,
              xOAuthAvailable: true,
              posts: postsFixture,
            },
            syncedCount: 1,
            failedCount: 0,
            skippedCount: 4,
          });
        }
      }

      if (url.pathname === '/api/sites/130/social-preview' && req.method === 'GET') {
        requests.push({ method: req.method, pathname: url.pathname, searchParams, contentType, auth });
        if (previewOverride) return previewOverride();
        return new Response(FAKE_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }

      return Response.json(
        { error: { code: 'not_found', message: `Unhandled ${req.method} ${url.pathname}` } },
        { status: 404 },
      );
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
  if (tmpWork) rmSync(tmpWork, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  postsFixture = defaultPosts();
  xConnectionFixture = defaultX();
  previewOverride = null;
  uploadOverride = null;
  publishOverride = null;
});

describe('inferSocialMediaMime', () => {
  test('infers allowed extensions case-insensitively and rejects unsupported', () => {
    expect(inferSocialMediaMime('/a/photo.JPG')).toBe('image/jpeg');
    expect(inferSocialMediaMime('/a/photo.jpeg')).toBe('image/jpeg');
    expect(inferSocialMediaMime('/a/shot.png')).toBe('image/png');
    expect(inferSocialMediaMime('/a/card.webp')).toBe('image/webp');
    expect(inferSocialMediaMime('/a/loop.gif')).toBe('image/gif');
    expect(inferSocialMediaMime('/a/clip.mp4')).toBe('video/mp4');
    expect(inferSocialMediaMime('/a/doc.pdf')).toBeNull();
    expect(inferSocialMediaMime('/a/noext')).toBeNull();
  });
});

describe('social status & ls', () => {
  test('status --output text warns loudly when mediaWriteGranted is false', async () => {
    const res = await runCli(['social', 'status', '130', '--output', 'text']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain('mediaWriteGranted=false');
    expect(res.stdout).toContain('@exampleloop');
    expect(res.stdout).toContain('25000');
    expect(res.stdout).toContain('NO (reconnect required)');
    expect(res.stdout).toContain('draft                2');
    expect(res.stdout).toContain('scheduled            1');
    expect(res.stdout).toContain('published            1');
    expect(res.stdout).toContain('failed               1');
  });

  test('status --output json returns structured counts and connection state', async () => {
    const res = await runCli(['social', 'status', 'loop.example.com', '--output', 'json']);
    expect(res.code, res.stderr).toBe(0);
    const json = JSON.parse(res.stdout) as {
      totalPosts: number;
      counts: Record<string, number>;
      x: { handle: string; mediaWriteGranted: boolean };
    };
    expect(json.totalPosts).toBe(5);
    expect(json.x.handle).toBe('exampleloop');
    expect(json.x.mediaWriteGranted).toBe(false);
    expect(json.counts).toEqual({
      draft: 2,
      scheduled: 1,
      publishing: 0,
      published: 1,
      failed: 1,
    });
  });

  test('ls --output text renders metrics, sessions, and error column', async () => {
    const res = await runCli(['social', 'ls', '130', '--output', 'text']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain('sp_pub_3');
    expect(res.stdout).toContain('12450');
    expect(res.stdout).toContain('215');
    expect(res.stdout).toContain('88');
    expect(res.stdout).toContain('42');
    expect(res.stdout).toContain('x_media_range_unsupported');
    expect(res.stdout).toContain('How We Scaled Creator Workflows');
  });

  test('ls filters by --status and --kind in JSON mode', async () => {
    const failed = await runCli(['social', 'ls', '130', '--status', 'failed', '--output', 'json']);
    expect(failed.code, failed.stderr).toBe(0);
    const failedJson = JSON.parse(failed.stdout) as { posts: SocialPostDto[] };
    expect(failedJson.posts.map((p) => p.uid)).toEqual(['sp_fail_5']);

    const articles = await runCli(['social', 'ls', '130', '--kind', 'x_article', '--output', 'json']);
    expect(articles.code, articles.stderr).toBe(0);
    const articleJson = JSON.parse(articles.stdout) as { posts: SocialPostDto[] };
    expect(articleJson.posts.map((p) => p.uid)).toEqual(['sp_art_4']);
  });

  test('ls rejects invalid --status with exit 2', async () => {
    const res = await runCli(['social', 'ls', '130', '--status', 'bogus', '--output', 'json']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('invalid_flag');
  });
});

describe('social upload', () => {
  test('uploads PNG multipart and prints CDN URL on stdout (text) and full object (json)', async () => {
    const imgPath = join(tmpWork, 'launch.png');
    writeFileSync(imgPath, FAKE_PNG);

    const textRes = await runCli(['social', 'upload', '130', imgPath, '--output', 'text']);
    expect(textRes.code, textRes.stderr).toBe(0);
    expect(textRes.stdout.trim()).toBe('https://cdn.arcops.cc/social/130/mock-uuid.png');
    expect(textRes.stderr).toContain('Uploaded image');

    const uploadReq = requests.find((r) => r.pathname === '/api/sites/130/social-media');
    expect(uploadReq?.formFile).toEqual({ name: 'launch.png', type: 'image/png', size: FAKE_PNG.length });

    const jsonRes = await runCli(['social', 'upload', '130', imgPath, '--output', 'json']);
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    const json = JSON.parse(jsonRes.stdout) as { url: string; mediaKind: string; contentType: string };
    expect(json.url).toBe('https://cdn.arcops.cc/social/130/mock-uuid.png');
    expect(json.mediaKind).toBe('image');
    expect(json.contentType).toBe('image/png');
  });

  test('rejects unsupported file extension and empty files with exit 2', async () => {
    const badExt = join(tmpWork, 'notes.txt');
    writeFileSync(badExt, 'hello');
    const r1 = await runCli(['social', 'upload', '130', badExt, '--output', 'json']);
    expect(r1.code).toBe(2);
    expect(r1.stderr).toContain('unsupported_media_type');

    const emptyMp4 = join(tmpWork, 'empty.mp4');
    writeFileSync(emptyMp4, Buffer.alloc(0));
    const r2 = await runCli(['social', 'upload', '130', emptyMp4, '--output', 'json']);
    expect(r2.code).toBe(2);
    expect(r2.stderr).toContain('empty_file');
  });

  test('surfaces structured server error envelope on upload failure', async () => {
    const imgPath = join(tmpWork, 'corrupt.png');
    writeFileSync(imgPath, Buffer.from('not-a-png'));
    uploadOverride = () =>
      Response.json(
        { error: { code: 'social_media_invalid_magic', message: 'File bytes do not match PNG signature.' } },
        { status: 422 },
      );
    const res = await runCli(['social', 'upload', '130', imgPath, '--output', 'json']);
    expect(res.code).toBe(1);
    const errEnv = JSON.parse(res.stderr) as { error: { code: string; status: number; message: string } };
    expect(errEnv.error.code).toBe('social_media_invalid_magic');
    expect(errEnv.error.status).toBe(422);
  });
});

describe('social draft', () => {
  test('creates thread draft with repeatable tweets/media/alt, quote, campaign, autoPlug, and schedule', async () => {
    const res = await runCli([
      'social', 'draft', '130',
      '--tweet', 'Tweet one',
      '--tweet', 'Tweet two',
      '--media', 'https://cdn.arcops.cc/social/130/a.png',
      '--media', 'https://cdn.arcops.cc/social/130/b.png',
      '--alt', 'First image',
      '--alt', 'Second image',
      '--quote', '1890000000000000001',
      '--campaign', 'spring-launch_1',
      '--plug', 'Try ExampleLoop today',
      '--plug-delay', '45',
      '--plug-min-likes', '25',
      '--schedule', '2026-12-28T15:00:00Z',
      '--output', 'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect(postReq?.body).toEqual({
      action: 'create_draft',
      kind: 'post',
      tweets: ['Tweet one', 'Tweet two'],
      mediaUrls: ['https://cdn.arcops.cc/social/130/a.png', 'https://cdn.arcops.cc/social/130/b.png'],
      mediaAltTexts: ['First image', 'Second image'],
      quoteTweetId: '1890000000000000001',
      campaignSlug: 'spring-launch_1',
      autoPlug: { text: 'Try ExampleLoop today', delayMinutes: 45, minLikes: 25 },
      scheduledFor: '2026-12-28T15:00:00.000Z',
    });
  });

  test('creates X Article draft from markdown file and flags', async () => {
    const mdPath = join(tmpWork, 'article.md');
    writeFileSync(mdPath, '# Default Heading\n\nFull long-form markdown body.');

    const res = await runCli([
      'social', 'draft', '130',
      '--kind', 'x_article',
      '--title', 'Overridden Title',
      '--subtitle', 'Clear subtitle',
      '--cover-url', 'https://cdn.arcops.cc/social/130/cover.png',
      '--canonical-url', 'https://loop.example.com/guides/launch',
      '--file', mdPath,
      '--output', 'text',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain('sp_new_99');
    expect(res.stdout).toContain('x_article');

    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect((postReq?.body as Record<string, unknown>).article).toEqual({
      title: 'Overridden Title',
      subtitle: 'Clear subtitle',
      coverImageUrl: 'https://cdn.arcops.cc/social/130/cover.png',
      canonicalUrl: 'https://loop.example.com/guides/launch',
      markdown: '# Default Heading\n\nFull long-form markdown body.',
    });
  });

  test('splits markdown file into thread tweets on --- separator and allows JSON override', async () => {
    const threadPath = join(tmpWork, 'thread.md');
    writeFileSync(threadPath, 'Part 1\n---\nPart 2\n---\nPart 3');
    const r1 = await runCli(['social', 'draft', '130', '--file', threadPath, '--output', 'json']);
    expect(r1.code, r1.stderr).toBe(0);
    const req1 = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect((req1?.body as Record<string, unknown>).tweets).toEqual(['Part 1', 'Part 2', 'Part 3']);

    requests = [];
    const jsonPath = join(tmpWork, 'draft.json');
    writeFileSync(
      jsonPath,
      JSON.stringify({ tweets: ['From file'], campaignSlug: 'file-slug', quoteTweetId: '1890000000000000002' }),
    );
    const r2 = await runCli([
      'social', 'draft', '130', '--file', jsonPath, '--campaign', 'cli-slug', '--output', 'json',
    ]);
    expect(r2.code, r2.stderr).toBe(0);
    const req2 = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect((req2?.body as Record<string, unknown>).campaignSlug).toBe('cli-slug');
    expect((req2?.body as Record<string, unknown>).tweets).toEqual(['From file']);
    expect((req2?.body as Record<string, unknown>).quoteTweetId).toBe('1890000000000000002');
  });

  test('validates required fields and formats on draft', async () => {
    expect((await runCli(['social', 'draft', '130'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--quote', 'abc'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--campaign', 'BAD SLUG!'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--plug-delay', '15'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--plug', 'Buy', '--plug-delay', '0'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--plug', 'Buy', '--plug-delay', '10081'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--plug', 'Buy', '--plug-min-likes', '1000001'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--schedule', 'not-a-date'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--schedule', '2026-02-30T10:00:00Z'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--schedule', '2026-12-28T10:00:00'])).code).toBe(2);
    expect((await runCli(['social', 'draft', '130', '--tweet', 'hi', '--schedule', '12/28/2026'])).code).toBe(2);

    const badPlugJson = join(tmpWork, 'bad-plug.json');
    writeFileSync(badPlugJson, JSON.stringify({ tweets: ['ok'], autoPlug: { text: 'plug', delayMinutes: 0 } }));
    expect((await runCli(['social', 'draft', '130', '--file', badPlugJson])).code).toBe(2);
  });
});

describe('social schedule', () => {
  test('schedules draft while preserving existing tweets and sanitized autoPlug', async () => {
    const res = await runCli([
      'social', 'schedule', '130', 'sp_draft_1', '--at', '2026-12-29T16:30:00Z', '--output', 'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect(postReq?.body).toMatchObject({
      action: 'update_draft',
      postUid: 'sp_draft_1',
      expectedUpdatedAt: '2026-12-25T10:05:00.000Z',
      tweets: ['First tweet text', 'Second tweet in thread'],
      scheduledFor: '2026-12-29T16:30:00.000Z',
      autoPlug: {
        text: 'Try it at https://loop.example.com?via=x-launch-v2',
        delayMinutes: 30,
        minLikes: 10,
      },
    });
    // Server-managed status fields must not be echoed back in update_draft.
    expect((postReq?.body as { autoPlug: Record<string, unknown> }).autoPlug.status).toBeUndefined();
  });

  test('clears schedule with --clear and rejects ambiguous flags', async () => {
    const clearRes = await runCli(['social', 'schedule', '130', 'sp_sched_2', '--clear', '--output', 'text']);
    expect(clearRes.code, clearRes.stderr).toBe(0);
    expect(clearRes.stderr).toContain('Cleared schedule for sp_sched_2');
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect((postReq?.body as Record<string, unknown>).scheduledFor).toBeNull();

    expect((await runCli(['social', 'schedule', '130', 'sp_sched_2'])).code).toBe(2);
    expect(
      (await runCli(['social', 'schedule', '130', 'sp_sched_2', '--at', '2026-12-29T16:30:00Z', '--clear'])).code,
    ).toBe(2);
  });
});

describe('social publish & mark-published', () => {
  test('publish refuses non-TTY without --yes (text preview on text mode, pure JSON error in json mode)', async () => {
    const res = await runCli(['social', 'publish', '130', 'sp_draft_1', '--output', 'text']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Social publish preview');
    expect(res.stderr).toContain('First tweet text');
    expect(res.stderr).toContain('Hero screenshot');
    expect(res.stderr).toContain('refusing to confirm in non-interactive mode without --yes');
    expect(requests.some((r) => r.method === 'POST')).toBe(false);

    const jsonRefusal = await runCli(['social', 'publish', '130', 'sp_draft_1', '--output', 'json']);
    expect(jsonRefusal.code).toBe(1);
    expect(jsonRefusal.stdout).toBe('');
    const errEnv = JSON.parse(jsonRefusal.stderr) as { error: { code: string; message: string } };
    expect(errEnv.error.code).toBe('confirmation_required');
    expect(errEnv.error.message).toContain('refusing to confirm');
    expect(requests.some((r) => r.method === 'POST')).toBe(false);
  });

  test('publish --yes posts publish_post and prints published URL', async () => {
    const res = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'text']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain('Published social post sp_draft_1');
    expect(res.stdout).toContain('https://x.com/exampleloop/status/1899999999999999999');
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect(postReq?.body).toEqual({
      action: 'publish_post',
      postUid: 'sp_draft_1',
      expectedUpdatedAt: '2026-12-25T10:05:00.000Z',
    });
  });

  test('publish on x_article warns and surfaces server 422 error', async () => {
    const res = await runCli(['social', 'publish', '130', 'sp_art_4', '--yes', '--output', 'json']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('x_article_manual_publish_required');
  });

  test('publish fails loudly when HTTP 200 returns failed, uncertain, publishing, or missing post', async () => {
    publishOverride = () =>
      Response.json({
        x: xConnectionFixture,
        posts: postsFixture,
        post: {
          ...postsFixture[0],
          status: 'failed',
          lastErrorCode: 'x_api_rejected',
          lastErrorMessage: 'Duplicate content',
        },
      });
    const failedRes = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'json']);
    expect(failedRes.code).toBe(1);
    expect((JSON.parse(failedRes.stderr) as { error: { code: string } }).error.code).toBe('x_api_rejected');

    publishOverride = () =>
      Response.json({
        x: xConnectionFixture,
        posts: postsFixture,
        post: { ...postsFixture[0], status: 'publishing', publishUncertain: true },
      });
    const uncertainRes = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'json']);
    expect(uncertainRes.code).toBe(1);
    expect((JSON.parse(uncertainRes.stderr) as { error: { code: string } }).error.code).toBe('social_publish_uncertain');

    publishOverride = () =>
      Response.json({
        x: xConnectionFixture,
        posts: postsFixture,
        post: { ...postsFixture[0], status: 'publishing' },
      });
    const pendingRes = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'text']);
    expect(pendingRes.code).toBe(1);
    expect(pendingRes.stderr).toContain('not confirmed published');

    publishOverride = () => Response.json({ x: xConnectionFixture, posts: [] });
    const missingRes = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'json']);
    expect(missingRes.code).toBe(1);
    expect((JSON.parse(missingRes.stderr) as { error: { code: string } }).error.code).toBe('social_publish_unverified');

    publishOverride = () =>
      Response.json({
        x: xConnectionFixture,
        posts: postsFixture.filter((p) => p.uid !== 'sp_draft_1'),
        post: { ...postsFixture.find((p) => p.uid === 'sp_pub_3')!, status: 'published' },
      });
    const wrongUidRes = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'json']);
    expect(wrongUidRes.code).toBe(1);
    expect((JSON.parse(wrongUidRes.stderr) as { error: { code: string } }).error.code).toBe('social_publish_unverified');

    publishOverride = () =>
      Response.json(
        { error: { code: 'social_post_conflict', message: 'Social post was modified concurrently; refresh and retry.' } },
        { status: 409 },
      );
    const conflictRes = await runCli(['social', 'publish', '130', 'sp_draft_1', '--yes', '--output', 'json']);
    expect(conflictRes.code).toBe(1);
    expect((JSON.parse(conflictRes.stderr) as { error: { code: string; status: number } }).error).toMatchObject({
      code: 'social_post_conflict',
      status: 409,
    });
  });

  test('mark-published validates URL and sends mark_published action', async () => {
    const bad = await runCli(['social', 'mark-published', '130', 'sp_art_4', '--url', 'https://example.com/foo']);
    expect(bad.code).toBe(2);

    const ok = await runCli([
      'social', 'mark-published', '130', 'sp_art_4',
      '--url', 'https://x.com/exampleloop/article/1897777777777777777',
      '--output', 'json',
    ]);
    expect(ok.code, ok.stderr).toBe(0);
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect(postReq?.body).toEqual({
      action: 'mark_published',
      postUid: 'sp_art_4',
      publishedUrl: 'https://x.com/exampleloop/article/1897777777777777777',
    });
  });
});

describe('social sync & preview', () => {
  test('sync triggers sync_metrics, reads nested state envelope, and prints counts + metrics table', async () => {
    const res = await runCli(['social', 'sync', '130', '--output', 'text']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain('Synced social metrics for loop.example.com (synced=1, failed=0, skipped=4, 1 post(s) with metrics)');
    expect(res.stdout).toContain('sp_pub_3');
    expect(res.stdout).toContain('12450');
    expect(res.stdout).toContain('42');
    expect(res.stdout).toContain('118');
    expect(res.stdout).toContain('fxtwitter');
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/sites/130/social');
    expect(postReq?.body).toEqual({ action: 'sync_metrics' });
  });

  test('preview writes exact PNG bytes with query params and supports json mode', async () => {
    const outPath = join(tmpWork, 'dark-preview.png');
    const res = await runCli([
      'social', 'preview', '130', 'sp_draft_1',
      '--tweet-index', '1',
      '--theme', 'dark',
      '--width', '600',
      '--dpr', '3',
      '--out', outPath,
      '--output', 'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    const json = JSON.parse(res.stdout) as { outPath: string; bytes: number; theme: string; width: number; dpr: number };
    expect(json.outPath).toBe(outPath);
    expect(json.bytes).toBe(FAKE_PNG.length);
    expect(json.theme).toBe('dark');
    expect(json.width).toBe(600);
    expect(json.dpr).toBe(3);
    expect(readFileSync(outPath).equals(FAKE_PNG)).toBe(true);

    const previewReq = requests.find((r) => r.pathname === '/api/sites/130/social-preview');
    expect(previewReq?.searchParams).toEqual({
      postUid: 'sp_draft_1',
      tweetIndex: '1',
      theme: 'dark',
      width: '600',
      dpr: '3',
    });
  });

  test('preview rejects non-PNG body even with image/png header without overwriting file', async () => {
    const outPath = join(tmpWork, 'keep-existing.png');
    writeFileSync(outPath, FAKE_PNG);

    previewOverride = () => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const badBody = await runCli(['social', 'preview', '130', 'sp_draft_1', '--out', outPath, '--output', 'json']);
    expect(badBody.code).toBe(1);
    expect(badBody.stderr).toContain('request_intercepted');
    expect(readFileSync(outPath).equals(FAKE_PNG)).toBe(true);

    previewOverride = () => new Response('{"error":"bad"}', { status: 200, headers: { 'content-type': 'image/png' } });
    const spoofedHeader = await runCli(['social', 'preview', '130', 'sp_draft_1', '--out', outPath, '--output', 'json']);
    expect(spoofedHeader.code).toBe(1);
    expect(spoofedHeader.stderr).toContain('request_intercepted');
    expect(readFileSync(outPath).equals(FAKE_PNG)).toBe(true);

    expect((await runCli(['social', 'preview', '130', 'sp_draft_1', '--theme', 'sepia'])).code).toBe(2);
    expect((await runCli(['social', 'preview', '130', 'sp_draft_1', '--width', '999'])).code).toBe(2);
  });
});
