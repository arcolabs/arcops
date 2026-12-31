// defineSiteRoute — the declarative boundary for site-scoped API routes.
//
// The route layer grew two incompatible "dialects" of hand-written preamble:
// ~160 hand-rolled `req.method !== 'X'` 405 gates, ~120 hand-rolled
// `Number(req.query.id)` parsers, and ~40 near-identical zod → 422 mappings.
// One factory now owns the shared boundary so a route file is only its
// business logic:
//
//   export const routeHandler = defineSiteRoute({
//     POST: { scope: 'write', admin: true, body: mySchema, handler: async ({ tdb, siteId, body, req, res }) => { … } },
//   });
//
// What the factory guarantees for every declared method, in order:
//   1. 405 with Allow header for undeclared methods
//   2. positive-integer site id from req.query.id (404, never a 500)
//   3. scope map for withAuthOrToken (read default, or per-method)
//   4. optional human admin/owner gate (requireCurrentOrgAdminActor)
//   5. optional zod body parse → bounded 422
//   6. TenantDB bound via withTenant (TenantError → jsonError)
// The wrapper still owns auth + fail-closed org scoping
// (extractSiteIdFromRequest + siteInRequestOrg) before any of this runs.

import type { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { withTenant, type TenantDB } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuth } from '@/lib/withAuth';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

type Scope = 'read' | 'write';
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type SiteRouteContext<B = unknown> = {
  req: any;
  res: any;
  siteId: number;
  body: B;
  tdb: TenantDB;
  /** The attributable human admin actor when `admin: true`, else null. */
  actor: Awaited<ReturnType<typeof requireCurrentOrgAdminActor>> | null;
};

type SiteMethodDef<B> = {
  /** API-key scope required for this method (default 'read'). */
  scope?: Scope;
  /** Require an attributable human owner/admin (scoped API keys fail). */
  admin?: boolean;
  /** zod schema for req.body; parse failure answers a bounded 422. */
  body?: z.ZodType<B>;
  /** 422 error code when body parsing fails (default 'invalid_request'). */
  invalidBodyCode?: string;
  handler: (ctx: SiteRouteContext<B>) => Promise<unknown>;
};

export function defineSiteRoute<M extends Partial<Record<HttpMethod, SiteMethodDef<any>>>>(
  methods: M,
  options: { wrapper?: 'auth' | 'authOrToken' } = {},
) {
  const declared = Object.keys(methods) as HttpMethod[];
  const scopeMap = Object.fromEntries(
    declared.map((method) => [method, methods[method]?.scope ?? 'read']),
  );
  const handler = async function siteRouteHandler(req: any, res: any) {
    const def = methods[req.method as HttpMethod];
    if (!def) {
      res.setHeader('Allow', declared.join(', '));
      return jsonError(res, {
        code: 'method_not_allowed',
        message: 'Method not allowed.',
        httpStatus: 405,
      });
    }

    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Site id must be a positive integer.',
        httpStatus: 422,
      });
    }

    const actor = def.admin ? await requireCurrentOrgAdminActor(req) : null;
    if (def.admin && !actor) {
      return workspaceAdminRequired(res);
    }

    let body: unknown;
    if (def.body) {
      const parsed = def.body.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return jsonError(res, {
          code: def.invalidBodyCode ?? 'invalid_request',
          message: issue?.message ?? 'Invalid request body.',
          detail: { field: issue?.path.join('.') || null },
          httpStatus: 422,
        });
      }
      body = parsed.data;
    }

    return withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      return def.handler({
        req,
        res,
        siteId,
        body,
        tdb,
        actor,
      });
    });
  };

  // withAuth has no scope concept (browser sessions authorize by org role);
  // only the token wrapper takes the scope map.
  return options.wrapper === 'auth'
    ? withAuth(handler)
    : withAuthOrToken(handler, { requiredScope: scopeMap });
}
