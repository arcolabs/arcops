import { jsonError } from './api-error';
import { resolveBaSession, resolveBaSessionOrg } from './ba-session';
import { siteInRequestOrg } from './db/tenant';
import { resolveRequestSiteTarget } from './resolve-api-key';
import { blockCredentialWrites } from './credential-write-fence';
import { ensureFeatureForRequest } from './features/request-gate';
import type { FeatureKey } from './features/contracts';
import { authorizeShareTokenRequest, extractShareTokenHeader } from './share-link-auth';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isSameOrigin(req) {
  // SameSite=lax doesn't fully cover top-level form POSTs, so mutating
  // Better Auth session requests must still come from our own origin.
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser callers (curl, server-side) have no Origin
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function withAuth(handler, opts: { requireFeature?: FeatureKey } = {}) {
  return async (req, res) => {
    if (MUTATING.has(req.method) && !isSameOrigin(req)) {
      return jsonError(res, {
        code: 'cross_origin_blocked',
        message: 'Cross-origin request blocked.',
        httpStatus: 403,
      });
    }

    const siteTarget = resolveRequestSiteTarget(req);
    if (siteTarget.kind === 'invalid_path') {
      return jsonError(res, {
        code: 'bad_request',
        message: siteTarget.message,
        httpStatus: 400,
      });
    }
    const requestedSiteId = siteTarget.kind === 'site' ? siteTarget.siteId : null;
    if (extractShareTokenHeader(req)) {
      const shareAuth = await authorizeShareTokenRequest(req, requestedSiteId);
      if (!shareAuth.ok) {
        return jsonError(res, {
          code: shareAuth.code,
          message: shareAuth.message,
          httpStatus: shareAuth.httpStatus,
        });
      }
      req.shareLink = shareAuth.resolved.link;
      req.org = {
        orgId: shareAuth.resolved.orgId,
        siteConstraint: requestedSiteId ?? shareAuth.resolved.siteId,
        source: 'session',
      };
      return handler(req, res);
    }

    const user = await resolveBaSession(req);
    if (!user) {
      return jsonError(res, {
        code: 'unauthorized',
        message: 'No Better Auth session.',
        httpStatus: 401,
      });
    }
    const org = await resolveBaSessionOrg(user);
    if (!org) {
      return jsonError(res, {
        code: 'tenant_unbound',
        message: 'Session has no unambiguous organization membership.',
        httpStatus: 401,
      });
    }

    req.user = user;
    req.org = org;
    if (siteTarget.kind === 'invalid_site_id') {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: siteTarget.message,
        httpStatus: 400,
      });
    }
    if (requestedSiteId != null && !(await siteInRequestOrg(req, requestedSiteId))) {
      return jsonError(res, {
        code: 'site_not_found',
        message: 'Site not found.',
        httpStatus: 404,
      });
    }
    if (opts.requireFeature && !(await ensureFeatureForRequest(req, res, opts.requireFeature)))
      return;
    if (blockCredentialWrites(req, res)) return;
    return handler(req, res);
  };
}
