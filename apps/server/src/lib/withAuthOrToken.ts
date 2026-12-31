import { scopeAllows, type Scope } from './api-tokens';
import {
  resolveApiKey,
  authContextToOrg,
  resolveRequestSiteTarget,
  siteConstraintAllows,
} from './resolve-api-key';
import { ORG_API_RATE_WINDOW_MS, rateLimitOrgApi } from './rate-limit';
import { jsonError } from './api-error';
import { siteInRequestOrg } from './db/tenant';
import { resolveBaSession, resolveBaSessionOrg } from './ba-session';
import { blockCredentialWrites } from './credential-write-fence';
import { ensureFeatureForRequest } from './features/request-gate';
import type { FeatureKey } from './features/contracts';
import { authorizeShareTokenRequest, extractShareTokenHeader } from './share-link-auth';

// §8.3.2 ② - per-org API rate limit (api-key path only). Each org's request
// budget is isolated (rateLimitOrg namespaces by orgId) so a runaway agent in
// one org cannot degrade another. Generous default (600/min ~10 req/s sustained
// per org); set ORG_API_RATE_LIMIT_PER_MIN=0 to disable. Read per-request so
// ops can tune it without a redeploy and tests can set it inline.
type ScopeOrMap = Scope | Partial<Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', Scope>>;

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function bearerToken(req): string | null {
  const h = req.headers.authorization;
  if (!h || typeof h !== 'string') return null;
  if (!h.startsWith('Bearer ')) return null;
  return h.slice(7).trim();
}

// Wraps a handler, accepting EITHER a Better Auth browser session OR an
// `Authorization: Bearer ...` API key. The token branch dual-reads (S7, §4): a
// `ts_` legacy token OR a Better Auth org-scoped api-key, via resolveApiKey.
// The token path skips the same-origin check (CSRF doesn't apply - bearer
// credentials aren't ambient).
//
// `requiredScope` defaults to 'read'. Endpoints that mutate state should
// pass 'write' or 'send' explicitly. Can also be a per-method map.
// `requireFeature` gates the endpoint behind a workspace feature entitlement
// (src/lib/features/); denied requests 404 like foreign-org resources.
export function withAuthOrToken(
  handler,
  opts: {
    requiredScope?: ScopeOrMap;
    requireFeature?: FeatureKey;
    allowAgentRuntime?: boolean;
    allowSiteConstrainedWithoutSiteParam?: boolean;
  } = {},
  _deps?: {
    resolveApiKeyFn?: typeof resolveApiKey;
    siteInRequestOrgFn?: typeof siteInRequestOrg;
    ensureFeatureFn?: typeof ensureFeatureForRequest;
    resolveBaSessionFn?: typeof resolveBaSession;
    resolveBaSessionOrgFn?: typeof resolveBaSessionOrg;
  },
) {
  const resolveKey = _deps?.resolveApiKeyFn ?? resolveApiKey;
  const checkSiteInOrg = _deps?.siteInRequestOrgFn ?? siteInRequestOrg;
  const checkFeature = _deps?.ensureFeatureFn ?? ensureFeatureForRequest;
  const getBaSession = _deps?.resolveBaSessionFn ?? resolveBaSession;
  const getBaSessionOrg = _deps?.resolveBaSessionOrgFn ?? resolveBaSessionOrg;
  return async (req, res) => {
    const need: Scope = (() => {
      const r = opts.requiredScope;
      if (!r) return 'read';
      if (typeof r === 'string') return r;
      return r[req.method as keyof typeof r] ?? 'read';
    })();

    const bearer = bearerToken(req);
    const siteTarget = resolveRequestSiteTarget(req);
    if (siteTarget.kind === 'invalid_path') {
      return jsonError(res, {
        code: 'bad_request',
        message: siteTarget.message,
        httpStatus: 400,
      });
    }
    const requestedSiteId = siteTarget.kind === 'site' ? siteTarget.siteId : null;

    if (!bearer && extractShareTokenHeader(req)) {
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

    if (bearer) {
      // S7 dual-read (§4): ts_ legacy token OR Better Auth api-key. resolveApiKey
      // returns one path-agnostic AuthContext (orgId + scope + siteConstraint)
      // or null (-> 401). verifyToken/api-tokens.ts is reused untouched on the
      // ts_ path; the BA path goes through auth.api.verifyApiKey.
      const ctx = await resolveKey(bearer);
      if (!ctx) {
        return jsonError(res, {
          code: 'invalid_token',
          message: 'Invalid or revoked API key.',
          httpStatus: 401,
        });
      }
      const permitted =
        scopeAllows(ctx.scope, need) ||
        (ctx.scope === 'agent_runtime' && opts.allowAgentRuntime === true);
      if (!permitted) {
        return jsonError(res, {
          code: 'insufficient_scope',
          message: `API key scope '${ctx.scope}' insufficient (need '${need}').`,
          httpStatus: 403,
          detail: { scope: ctx.scope, need },
        });
      }
      if (siteTarget.kind === 'invalid_site_id') {
        return jsonError(res, {
          code: 'invalid_site_id',
          message: siteTarget.message,
          httpStatus: 400,
        });
      }
      // A BA key with a single- or multi-site constraint is bound to those site(s)
      // at the auth layer (a mismatched or non-site-scoped request is rejected
      // here); the tenant repository verbs stay unaware of the constraint.
      const effectiveSiteConstraints =
        ctx.siteConstraints !== undefined
          ? ctx.siteConstraints
          : ctx.siteConstraint != null
            ? [ctx.siteConstraint]
            : null;
      if (effectiveSiteConstraints && effectiveSiteConstraints.length > 0) {
        const allowWithoutSiteParam =
          requestedSiteId == null && opts.allowSiteConstrainedWithoutSiteParam === true;
        if (
          !allowWithoutSiteParam &&
          !siteConstraintAllows(effectiveSiteConstraints, requestedSiteId)
        ) {
          return jsonError(res, {
            code: 'site_constraint_violation',
            message:
              effectiveSiteConstraints.length === 1
                ? 'API key is constrained to a different site.'
                : 'API key is constrained to different sites.',
            httpStatus: 403,
            detail: {
              constraint: ctx.siteConstraint,
              constraints: effectiveSiteConstraints,
              requested: requestedSiteId,
            },
          });
        }
      }
      // §8.3.2 ②: per-org API rate limit. Only authenticated, sufficient-scope
      // requests consume the org's budget (401/403 short-circuit above). A 429
      // carries Retry-After so the CLI can back off. Disabled when the limit is 0.
      const rl = rateLimitOrgApi(ctx.orgId);
      if (rl && !rl.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(rl.resetMs / 1000))));
        return jsonError(res, {
          code: 'rate_limit_exceeded',
          message: 'Per-org API rate limit exceeded.',
          httpStatus: 429,
          detail: {
            limit: rl.limit,
            windowMs: ORG_API_RATE_WINDOW_MS,
            remaining: rl.remaining,
            resetMs: rl.resetMs,
          },
        });
      }
      // Better Auth API keys are intentionally org-scoped and therefore do
      // not carry a human email.  A few legacy side-effect contracts still
      // require a non-empty actor string (for example sent_by_email and
      // idempotency.created_by_email).  Give those paths a stable, non-secret
      // machine actor rather than letting a valid send key fall through to an
      // operator-identity 500.  The key id is also stamped separately on the
      // audit row via req.apiKey, so this label is only the compatibility
      // actor field, not an authentication credential.
      const actorEmail =
        ctx.email ?? (ctx.source === 'ba-key' && ctx.keyId ? `api-key:${ctx.keyId}` : null);
      req.user = { userId: ctx.userId, email: actorEmail, name: null, viaToken: ctx.viaToken };
      req.org = authContextToOrg(ctx);
      // §8.3.2 ③: expose the resolved key (id + scope + source) so send/write
      // routes can stamp audit event attribution via logAudit. Null on the
      // browser/CF-Access fall-through below (no api key present).
      req.apiKey = {
        id: ctx.keyId,
        scope: ctx.scope,
        source: ctx.source,
        createdByUserId: ctx.createdByUserId ?? null,
      };
      // Tenant boundary for every site-scoped API-key route. This runs before
      // the legacy handler, so a send/write route that only queried `sites.id`
      // can never act on another org's site. 404 deliberately does not reveal
      // whether the site exists.
      if (requestedSiteId != null && !(await checkSiteInOrg(req, requestedSiteId))) {
        return jsonError(res, {
          code: 'site_not_found',
          message: 'Site not found.',
          httpStatus: 404,
        });
      }
      if (opts.requireFeature && !(await checkFeature(req, res, opts.requireFeature))) return;
      if (blockCredentialWrites(req, res)) return;
      return handler(req, res);
    }

    // Browser path: Better Auth is the only human session on arcops.cc.
    if (MUTATING.has(req.method) && !isSameOrigin(req)) {
      return jsonError(res, {
        code: 'cross_origin_blocked',
        message: 'Cross-origin request blocked.',
        httpStatus: 403,
      });
    }
    const user = await getBaSession(req);
    if (!user) {
      return jsonError(res, {
        code: 'unauthorized',
        message: 'No Better Auth session.',
        httpStatus: 401,
      });
    }
    const org = await getBaSessionOrg(user);
    if (!org) {
      return jsonError(res, {
        code: 'tenant_unbound',
        message: 'Session has no unambiguous organization membership.',
        httpStatus: 401,
      });
    }
    req.user = user;
    req.org = org;
    req.apiKey = null;
    if (need === 'agent_runtime') {
      return jsonError(res, {
        code: 'agent_runtime_token_required',
        message: 'Agent runtime endpoints require an agent_runtime Bearer token.',
        httpStatus: 403,
      });
    }
    if (siteTarget.kind === 'invalid_site_id') {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: siteTarget.message,
        httpStatus: 400,
      });
    }
    if (requestedSiteId != null && !(await checkSiteInOrg(req, requestedSiteId))) {
      return jsonError(res, {
        code: 'site_not_found',
        message: 'Site not found.',
        httpStatus: 404,
      });
    }
    if (opts.requireFeature && !(await checkFeature(req, res, opts.requireFeature))) return;
    if (blockCredentialWrites(req, res)) return;
    return handler(req, res);
  };
}
