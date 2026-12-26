import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { jsonError } from '@/lib/api-error';
import { defineSiteRoute } from '@/lib/site-route';
import {
  buildXPreviewInputFromPost,
  renderXPostPreview,
  renderXPostPreviewSheet,
} from '@/lib/social/x-preview';
import { allMethods } from '@/server/next-shim';

const previewBodySchema = z
  .object({
    text: z.string().trim().min(1).max(4_000),
    mediaUrls: z.array(z.string().trim().max(2_000)).max(4).optional(),
    mediaAltTexts: z.array(z.string().trim().max(1_000)).max(4).optional(),
    theme: z.enum(['light', 'dark']).optional(),
    width: z.number().int().min(200).max(600).optional(),
    dpr: z.number().int().min(1).max(3).optional(),
    surface: z.enum(['web-timeline', 'web-detail', 'ios-timeline', 'ios-detail']).optional(),
    expanded: z.boolean().optional(),
    sheet: z.boolean().optional(),
    format: z.enum(['png', 'json']).optional(),
  })
  .strict();

function parseTheme(raw: unknown): 'light' | 'dark' {
  return raw === 'dark' ? 'dark' : 'light';
}

function parseWidth(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 390;
  return Math.max(200, Math.min(600, Math.trunc(n)));
}

function parseDpr(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 2;
  return Math.max(1, Math.min(3, Math.trunc(n)));
}

function parseSurface(raw: unknown): 'web-timeline' | 'web-detail' | 'ios-timeline' | 'ios-detail' {
  if (
    raw === 'web-detail' ||
    raw === 'ios-timeline' ||
    raw === 'ios-detail' ||
    raw === 'web-timeline'
  ) {
    return raw;
  }
  return 'web-timeline';
}

export const routeHandler = defineSiteRoute({
  GET: {
    scope: 'read',
    handler: async ({ req, res, siteId, tdb }) => {
      await tdb.assertSiteInOrg(siteId);
      const postUid = typeof req.query.postUid === 'string' ? req.query.postUid.trim() : '';
      if (!postUid) {
        return jsonError(res, {
          code: 'social_preview_missing_post',
          message: 'Missing postUid query parameter.',
          httpStatus: 422,
        });
      }

      const state = await tdb.getSiteSocialState(siteId);
      const post = state.posts.find((p) => p.uid === postUid);
      if (!post) {
        return jsonError(res, {
          code: 'social_post_not_found',
          message: 'Social post draft not found.',
          httpStatus: 404,
          detail: { postUid },
        });
      }

      const tweetIndex = Math.max(0, Math.trunc(Number(req.query.tweetIndex ?? 0) || 0));
      const theme = parseTheme(req.query.theme);
      const width = parseWidth(req.query.width);
      const dpr = parseDpr(req.query.dpr);
      const surface = parseSurface(req.query.surface);
      const expanded = req.query.expanded === '1' || req.query.expanded === 'true';
      const isSheet = req.query.sheet === '1' || req.query.sheet === 'true';
      const format = req.query.format === 'json' ? 'json' : 'png';
      const download = req.query.download === '1' || req.query.download === 'true';

      const previewInput = buildXPreviewInputFromPost({
        post,
        tweetIndex,
        connection: state.x,
      });

      if (isSheet && format === 'png') {
        const png = await renderXPostPreviewSheet(previewInput, dpr);
        res.setHeader('Content-Type', 'image/png');
        res.setHeader(
          'Content-Disposition',
          `${download ? 'attachment' : 'inline'}; filename="${postUid}-sheet.png"`,
        );
        res.setHeader('Cache-Control', 'private, max-age=60');
        return res.status(200).send(Buffer.from(png));
      }

      const { png, report } = await renderXPostPreview(previewInput, {
        theme,
        width,
        dpr,
        surface,
        expanded,
      });

      if (format === 'json') {
        return res.status(200).json({ postUid, tweetIndex, report });
      }

      res.setHeader('Content-Type', 'image/png');
      res.setHeader(
        'Content-Disposition',
        `${download ? 'attachment' : 'inline'}; filename="${postUid}-${tweetIndex + 1}.png"`,
      );
      res.setHeader('Cache-Control', 'private, max-age=60');
      return res.status(200).send(Buffer.from(png));
    },
  },
  POST: {
    scope: 'read',
    body: previewBodySchema,
    invalidBodyCode: 'social_preview_request_invalid',
    handler: async ({ res, siteId, tdb, body }) => {
      await tdb.assertSiteInOrg(siteId);
      const state = await tdb.getSiteSocialState(siteId);
      const previewInput = {
        text: body.text,
        authorName: state.x?.name || 'Arcops',
        authorHandle: state.x?.handle || undefined,
        authorVerified: state.x?.verified,
        authorAvatarUrl: state.x?.avatarUrl,
        mediaUrls: body.mediaUrls,
        mediaAltTexts: body.mediaAltTexts,
      };
      const dpr = body.dpr ?? 2;

      if (body.sheet) {
        const png = await renderXPostPreviewSheet(previewInput, dpr);
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Disposition', 'inline; filename="x-preview-sheet.png"');
        return res.status(200).send(Buffer.from(png));
      }

      const { png, report } = await renderXPostPreview(previewInput, {
        theme: body.theme ?? 'light',
        width: body.width ?? 390,
        dpr,
        surface: body.surface ?? 'web-timeline',
        expanded: body.expanded,
      });

      if (body.format === 'json') {
        return res.status(200).json({ report });
      }

      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Disposition', 'inline; filename="x-preview.png"');
      return res.status(200).send(Buffer.from(png));
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/social-preview')({
  server: { handlers: allMethods(routeHandler) },
});
