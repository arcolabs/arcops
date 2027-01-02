import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { ApiError, badRequest, methodNotAllowed, siteNotFound } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { isApiKeyRequest } from '@/lib/inbox-decision-policy';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import {
  getWidgetAdminConfig,
  resolveWidgetPublicOrigin,
  upsertWidgetAdminConfig,
  upsertWidgetConfigSchema,
} from '@/lib/widget/service';

function parseJsonBody(body: unknown): unknown {
  if (body == null || body === '') return {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body;
}

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'PUT') {
      return methodNotAllowed(res, ['GET', 'PUT']);
    }

    const siteId = Number(req.query.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return siteNotFound(res, req.query.id);
    }

    return withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      const origin = resolveWidgetPublicOrigin(req);

      try {
        if (req.method === 'GET') {
          const widget = await getWidgetAdminConfig({
            orgId: tdb.orgId,
            siteId,
            origin,
          });
          return res.status(200).json({ widget });
        }

        const adminActor = await requireCurrentOrgAdminActor(req);
        if (!adminActor || isApiKeyRequest(req) || adminActor.source !== 'browser') {
          return workspaceAdminRequired(res);
        }

        const rawBody = parseJsonBody(req.body);
        const parsed = upsertWidgetConfigSchema.safeParse(rawBody);
        if (!parsed.success) {
          return badRequest(res, {
            code: 'invalid_widget_config',
            message: parsed.error.issues[0]?.message ?? 'Invalid widget configuration.',
          });
        }

        const result = await upsertWidgetAdminConfig({
          orgId: tdb.orgId,
          siteId,
          data: parsed.data,
          origin,
        });

        await logAudit({
          user: req.user,
          req,
          siteId,
          action: result.signingSecret ? 'web_widget.created' : 'web_widget.updated',
          targetType: 'site_web_widget',
          targetId: String(result.widget.id ?? siteId),
          metadata: {
            enabled: result.widget.enabled,
            require_verified_identity: result.widget.requireVerifiedIdentity,
            public_key: result.widget.publicKey,
            allowed_origins_count: result.widget.allowedOrigins.length,
            max_attachment_bytes: result.widget.maxAttachmentBytes,
          },
        });

        return res.status(200).json(result);
      } catch (err) {
        if (err instanceof ApiError) {
          return res.status(err.httpStatus).json({
            error: { code: err.code, message: err.message },
          });
        }
        throw err;
      }
    });
  },
  {
    requiredScope: { GET: 'read', PUT: 'write' },
    requireFeature: 'unified_inbox',
  },
);

export const Route = createFileRoute('/api/sites/$id/widget/')({
  server: { handlers: allMethods(routeHandler) },
});
