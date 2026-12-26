// src/routes/api/orgs/index.ts
//
// KEH-197 - org list/create surface for the CLI. The organization plugin's own
// list + create endpoints are session-cookie authed (unreachable by the CLI's
// Bearer token - the KEH-188 wall); these routes wrap the same operations with
// `withAuthOrToken` so the CLI can list/create orgs with its existing ts_ token.
//
// Authz: `withAuthOrToken` resolves the actor + scope; `requireOrgAdminActor`
// then requires an identified human (browser/CF-Access or ts_ -> BA user via
// legacy_user_map). Org-scoped BA api-keys are rejected (403) on every
// org-admin route - a BA key carries no attributable user, so there is no BA
// user to list orgs for or attribute a created org to (mirrors site-move's
// `move_requires_human_admin` and invite-admin option C). See
// src/lib/org-admin.ts.
//
// Create reuse: `createOrg` calls the plugin's auth.api.createOrganization
// (system-action mode, body.userId) - the org + owner member rows are written
// by the plugin's own adapter, never rewritten here. Pinned by
// src/lib/org-admin.pg.test.ts.

import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import {
  requireOrgAdminActor,
  listAdminOrgs,
  createOrg,
  OrgInputError,
  OrgCreateError,
} from '@/lib/org-admin';

const handler = async function handler(req: any, res: any) {
  const actor = await requireOrgAdminActor(req);
  if (!actor) {
    return jsonError(res, {
      code: 'org_admin_required',
      message:
        'Org administration requires an identified human admin (browser session or ts_ token), not an org-scoped API key.',
      httpStatus: 403,
    });
  }

  // GET /api/orgs
  // Lists orgs where the caller is an owner/admin member. Cross-tenant safe:
  // the query JOINs on the caller's member rows, so a non-member's org is
  // never returned (no existence leak).
  if (req.method === 'GET') {
    const orgs = await listAdminOrgs(actor.baUserId);
    return res.status(200).json({ orgs });
  }

  // POST /api/orgs  { name, slug? }
  // Creates an org with the caller as owner. Reuses the plugin's
  // createOrganization (system-action mode) so the org is indistinguishable
  // from one created through the plugin's own endpoint.
  if (req.method === 'POST') {
    const body = req.body ?? {};
    try {
      const created = await createOrg(
        {
          name: body.name,
          slug: body.slug ?? null,
        },
        actor.baUserId,
      );
      void logAudit({
        user: req.user,
        req,
        action: 'org.create',
        targetType: 'organization',
        targetId: created.id,
        metadata: {
          name: created.name,
          slug: created.slug,
          ownerBaUserId: actor.baUserId,
          actor: actor.actor,
          source: actor.source,
        },
      });
      return res.status(201).json({ org: created });
    } catch (e: any) {
      if (e instanceof OrgInputError) {
        return jsonError(res, {
          code: 'invalid_input',
          message: e.message,
          httpStatus: 422,
          detail: { field: e.field },
        });
      }
      if (e instanceof OrgCreateError) {
        return jsonError(res, { code: e.code, message: e.message, httpStatus: e.httpStatus });
      }
      throw e;
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return jsonError(res, {
    code: 'method_not_allowed',
    message: 'Method not allowed.',
    httpStatus: 405,
  });
};

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', POST: 'write' },
});

export const Route = createFileRoute('/api/orgs/')({
  server: { handlers: allMethods(routeHandler) },
});
