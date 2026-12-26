import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { jsonError } from '@/lib/api-error';
import { scopeAllows } from '@/lib/api-tokens';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

const HUMAN_ADMIN_ONLY_SOCIAL_ACTIONS = new Set([
  'connect_x',
  'start_x_oauth',
  'complete_x_oauth',
  'disconnect_x',
]);

export const routeHandler = defineSiteRoute({
  GET: {
    scope: 'read',
    handler: async ({ res, siteId, tdb }) => {
      await tdb.assertSiteInOrg(siteId);
      const state = await tdb.getSiteSocialState(siteId);
      return res.status(200).json(state);
    },
  },
  POST: {
    scope: 'write',
    body: z
      .object({
        action: z
          .enum([
            'connect_x',
            'start_x_oauth',
            'complete_x_oauth',
            'disconnect_x',
            'create_draft',
            'update_draft',
            'publish_post',
            'mark_published',
            'sync_metrics',
            'delete_post',
            'ask_mika_social',
          ])
          .optional(),
        accessToken: z.string().trim().max(500).optional(),
        redirectUri: z.string().trim().max(500).optional(),
        code: z.string().trim().max(500).optional(),
        state: z.string().trim().max(200).optional(),
        tweets: z.array(z.string().trim().max(4_000)).max(12).optional(),
        mediaUrls: z.array(z.string().trim().max(2_000)).max(4).optional(),
        mediaAltTexts: z.array(z.string().trim().max(1_000)).max(4).optional(),
        tweetMedia: z
          .array(
            z
              .object({
                tweetIndex: z.number().int().min(0).max(11),
                mediaUrls: z.array(z.string().trim().max(2_000)).min(1).max(4),
                mediaAltTexts: z.array(z.string().trim().max(1_000)).max(4).optional(),
              })
              .strict(),
          )
          .max(12)
          .optional(),
        postUid: z.string().trim().max(120).optional(),
        platform: z.enum(['x', 'youtube']).optional(),
        kind: z.enum(['post', 'x_article']).optional(),
        article: z
          .object({
            title: z.string().trim().min(1).max(200),
            subtitle: z.string().trim().max(500).nullable().optional(),
            coverImageUrl: z.string().trim().max(2_000).nullable().optional(),
            markdown: z.string().trim().min(1).max(50_000),
            canonicalUrl: z.string().trim().max(2_000).nullable().optional(),
          })
          .strict()
          .optional(),
        quoteTweetId: z.string().trim().max(40).nullable().optional(),
        campaignSlug: z.string().trim().max(80).nullable().optional(),
        autoPlug: z
          .object({
            text: z.string().trim().min(1).max(4_000),
            delayMinutes: z.number().int().min(1).max(10_080),
            minLikes: z.number().int().min(0).max(1_000_000).nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
        publishedUrl: z.string().trim().max(500).optional(),
        expectedUpdatedAt: z.string().trim().max(100).optional(),
        replySettings: z
          .enum(['everyone', 'following', 'mentionedUsers', 'subscribers', 'verified'])
          .optional(),
        communityId: z.string().trim().max(240).nullable().optional(),
        scheduledFor: z.string().trim().max(100).nullable().optional(),
        prompt: z.string().trim().max(4_000).optional(),
      })
      .strict(),
    invalidBodyCode: 'social_request_invalid',
    handler: async ({ req, res, siteId, tdb, body }) => {
      await tdb.assertSiteInOrg(siteId);
      const requiresHumanAdmin =
        !req.apiKey || (body.action != null && HUMAN_ADMIN_ONLY_SOCIAL_ACTIONS.has(body.action));
      if (requiresHumanAdmin && !(await requireCurrentOrgAdminActor(req))) {
        return workspaceAdminRequired(res);
      }
      if (!body.action) {
        return jsonError(res, {
          code: 'social_request_invalid',
          message: 'Missing social action.',
          httpStatus: 422,
        });
      }
      const callerCanSend = !req.apiKey || scopeAllows(req.apiKey.scope, 'send');
      if (body.action === 'publish_post' && !callerCanSend) {
        return jsonError(res, {
          code: 'insufficient_scope',
          message: `API key scope '${req.apiKey.scope}' insufficient (need 'send').`,
          httpStatus: 403,
          detail: { scope: req.apiKey.scope, need: 'send' },
        });
      }
      if (
        body.action === 'create_draft' &&
        !callerCanSend &&
        (Boolean(body.scheduledFor) || body.autoPlug != null)
      ) {
        return jsonError(res, {
          code: 'insufficient_scope',
          message: `API key scope '${req.apiKey.scope}' insufficient (need 'send' to schedule posts or configure auto-plug).`,
          httpStatus: 403,
          detail: { scope: req.apiKey.scope, need: 'send' },
        });
      }
      if (body.action === 'start_x_oauth') {
        const started = await tdb.startSiteSocialXOAuth(siteId, {
          redirectUri: body.redirectUri ?? '',
        });
        return res.status(200).json(started);
      }
      if (body.action === 'complete_x_oauth') {
        const state = await tdb.completeSiteSocialXOAuth(siteId, {
          code: body.code ?? '',
          state: body.state ?? '',
        });
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.social_x_connected',
          targetType: 'site_social',
          targetId: String(siteId),
          metadata: {
            handle: state.x?.handle ?? null,
            mode: 'oauth_pkce',
            grantedScopes: state.x?.grantedScopes ?? null,
            mediaWriteGranted: state.x?.mediaWriteGranted ?? null,
          },
        });
        return res.status(200).json(state);
      }
      if (body.action === 'connect_x') {
        const state = await tdb.connectSiteSocialX(siteId, {
          accessToken: body.accessToken,
        });
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.social_x_connected',
          targetType: 'site_social',
          targetId: String(siteId),
          metadata: { handle: state.x?.handle ?? null },
        });
        return res.status(200).json(state);
      }
      if (body.action === 'disconnect_x') {
        const state = await tdb.disconnectSiteSocialX(siteId);
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.social_x_disconnected',
          targetType: 'site_social',
          targetId: String(siteId),
          metadata: {},
        });
        return res.status(200).json(state);
      }
      if (body.action === 'create_draft') {
        const { state, post } = await tdb.createSiteSocialDraft(siteId, {
          tweets: body.tweets ?? [],
          mediaUrls: body.mediaUrls,
          mediaAltTexts: body.mediaAltTexts,
          tweetMedia: body.tweetMedia,
          platform: body.platform,
          createdBy: 'user',
          replySettings: body.replySettings,
          communityId: body.communityId,
          scheduledFor: body.scheduledFor,
          kind: body.kind,
          article: body.article,
          quoteTweetId: body.quoteTweetId,
          campaignSlug: body.campaignSlug,
          autoPlug: body.autoPlug,
        });
        return res.status(201).json({ ...state, post });
      }
      if (body.action === 'update_draft') {
        if (!body.postUid) {
          return jsonError(res, {
            code: 'social_request_invalid',
            message: 'Missing postUid.',
            httpStatus: 422,
          });
        }
        const { state, post } = await tdb.updateSiteSocialDraft(
          siteId,
          body.postUid,
          body.tweets ?? [],
          {
            mediaUrls: body.mediaUrls,
            mediaAltTexts: body.mediaAltTexts,
            tweetMedia: body.tweetMedia,
            replySettings: body.replySettings,
            communityId: body.communityId,
            scheduledFor: body.scheduledFor,
            kind: body.kind,
            article: body.article,
            quoteTweetId: body.quoteTweetId,
            campaignSlug: body.campaignSlug,
            autoPlug: body.autoPlug,
            callerCanSend,
            expectedUpdatedAt: body.expectedUpdatedAt,
          },
        );
        return res.status(200).json({ ...state, post });
      }
      if (body.action === 'ask_mika_social') {
        return jsonError(res, {
          code: 'cloud_mika_retired',
          message: 'Cloud Mika social drafting has been retired.',
          httpStatus: 410,
        });
      }
      if (body.action === 'publish_post') {
        if (!body.postUid) {
          return jsonError(res, {
            code: 'social_request_invalid',
            message: 'Missing postUid.',
            httpStatus: 422,
          });
        }
        const cap = await assertWorkspaceCapability(tdb.orgId, 'x_api_publish');
        if (!cap.allowed) {
          return jsonError(res, {
            code: cap.code,
            message: cap.message,
            httpStatus: cap.httpStatus,
          });
        }
        const { state, post } = await tdb.publishSiteSocialPost(
          siteId,
          body.postUid,
          body.expectedUpdatedAt ? { expectedUpdatedAt: body.expectedUpdatedAt } : undefined,
        );
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.social_post_published',
          targetType: 'site_social_post',
          targetId: post.uid,
          metadata: { platform: post.platform, published_url: post.publishedUrl },
        });
        return res.status(200).json({ ...state, post });
      }
      if (body.action === 'mark_published') {
        if (!body.postUid || !body.publishedUrl) {
          return jsonError(res, {
            code: 'social_request_invalid',
            message: 'Missing postUid or publishedUrl.',
            httpStatus: 422,
          });
        }
        const { state, post } = await tdb.markSiteSocialPostPublished(siteId, body.postUid, {
          publishedUrl: body.publishedUrl,
          callerCanSend,
        });
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.social_post_marked_published',
          targetType: 'site_social_post',
          targetId: post.uid,
          metadata: {
            platform: post.platform,
            kind: post.kind ?? 'post',
            published_url: post.publishedUrl,
          },
        });
        return res.status(200).json({ ...state, post });
      }
      if (body.action === 'sync_metrics') {
        const result = await tdb.syncSiteSocialMetrics(siteId);
        return res.status(200).json(result);
      }
      if (body.action === 'delete_post') {
        if (!body.postUid) {
          return jsonError(res, {
            code: 'social_request_invalid',
            message: 'Missing postUid.',
            httpStatus: 422,
          });
        }
        const state = await tdb.deleteSiteSocialPost(siteId, body.postUid);
        return res.status(200).json(state);
      }
      return jsonError(res, {
        code: 'social_request_invalid',
        message: 'Unsupported social action.',
        httpStatus: 422,
      });
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/social')({
  server: { handlers: allMethods(routeHandler) },
});
