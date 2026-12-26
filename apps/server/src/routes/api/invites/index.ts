// src/routes/api/invites/index.ts
//
// KEH-179 (INV-2) - invite-code admin surface for the CLI. The plugin's own
// admin endpoints are session-cookie authed (unreachable by the CLI's Bearer
// token); these routes wrap the same operations with `withAuthOrToken` so the
// CLI can mint/list invite codes with its existing ts_ token.
//
// Authz: `withAuthOrToken` resolves the actor + scope; `requireInviteAdminActor`
// then enforces invite-admin membership (owner/admin of INVITE_ADMIN_ORG_SLUG,
// verified per-request). BA api-keys are rejected (403) on every invite-admin
// route - a BA key carries no attributable creator, so no per-user role check
// is possible (CEO option C, 2026-07-19). See src/lib/invite-admin.ts.
//
// Hash compatibility: `createInvitation` reuses the plugin's generateInviteCode
// + hashInviteCode, so minted codes redeem through the plugin's email path and
// the INV-1 OAuth shim. Pinned by src/lib/invite-admin.pg.test.ts.

import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import {
  requireInviteAdminActor,
  createInvitation,
  listInvitations,
  InviteInputError,
} from '@/lib/invite-admin';

const handler = async function handler(req: any, res: any) {
  const actor = await requireInviteAdminActor(req);
  if (!actor) {
    return jsonError(res, {
      code: 'invite_admin_required',
      message: 'Invite admin privileges required (owner/admin of the invite-admin org).',
      httpStatus: 403,
    });
  }

  // GET /api/invites[?status=pending|used|expired|revoked|all]
  // Lists invite-code rows (code_hash IS NOT NULL). The plaintext code is never
  // returned - it was shown once at create time and is not retrievable.
  if (req.method === 'GET') {
    const status =
      typeof req.query?.status === 'string' && req.query.status !== ''
        ? req.query.status
        : undefined;
    const invitations = await listInvitations({ status });
    return res.status(200).json({ invitations });
  }

  // POST /api/invites  { email, orgName?, maxUses?, expires?, note? }
  // Mints a code. The plaintext `code` is returned ONCE in the response; the
  // row stores only its SHA-256 hash.
  if (req.method === 'POST') {
    const body = req.body ?? {};
    try {
      const created = await createInvitation(
        {
          email: body.email,
          orgName: body.orgName ?? body.org_name ?? null,
          maxUses: body.maxUses ?? body.max_uses,
          expires: body.expires ?? null,
          note: body.note ?? null,
        },
        actor.baUserId,
      );
      void logAudit({
        user: req.user,
        req,
        action: 'invite.create',
        targetType: 'invitation',
        targetId: created.id,
        metadata: {
          email: created.email,
          maxUses: created.maxUses,
          orgName: body.orgName ?? body.org_name ?? null,
          actor: actor.actor,
          source: actor.source,
        },
      });
      return res.status(201).json({ invitation: created });
    } catch (e: any) {
      if (e instanceof InviteInputError) {
        return jsonError(res, {
          code: 'invalid_input',
          message: e.message,
          httpStatus: 422,
          detail: { field: e.field },
        });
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

export const Route = createFileRoute('/api/invites/')({
  server: { handlers: allMethods(routeHandler) },
});
