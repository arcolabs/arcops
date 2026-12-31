import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { ApiError, badRequest, methodNotAllowed, siteNotFound } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { isApiKeyRequest } from '@/lib/inbox-decision-policy';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import {
  resolveWidgetPublicOrigin,
  rotateWidgetSecretSchema,
  rotateWidgetSigningSecret,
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
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const adminActor = await requireCurrentOrgAdminActor(req);
    if (!adminActor || isApiKeyRequest(req) || adminActor.source !== 'browser') {
      return workspaceAdminRequired(res);
    }

    const siteId = Number(req.query.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return siteNotFound(res, req.query.id);
    }

    const parsed = rotateWidgetSecretSchema.safeParse(parseJsonBody(req.body));
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_rotate_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid secret rotation payload.',
      });
    }

    return withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      try {
        const result = await rotateWidgetSigningSecret({
          orgId: tdb.orgId,
          siteId,
          graceHours: parsed.data.graceHours,
          origin: resolveWidgetPublicOrigin(req),
        });

        await logAudit({
          user: req.user,
          req,
          siteId,
          action: 'web_widget.secret_rotated',
          targetType: 'site_web_widget',
          targetId: String(result.widget.id ?? siteId),
          metadata: {
            secret_version: result.widget.secretVersion,
            grace_hours: parsed.data.graceHours,
            prev_secret_expires_at: result.widget.prevSecretExpiresAt,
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
    requiredScope: { POST: 'write' },
    requireFeature: 'unified_inbox',
  },
);

export const Route = createFileRoute('/api/sites/$id/widget/rotate-secret')({
  server: { handlers: allMethods(routeHandler) },
});
