// src/routes/api/invites/$id.ts
//
// KEH-179 (INV-2) - DELETE /api/invites/:id revokes an invite code (sets
// revoked_at = now()). Idempotent: revoking an already-revoked code is a 200,
// not an error. A revoked code is rejected by the plugin's validate and the
// INV-1 OAuth shim on every redeem path.

import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { requireInviteAdminActor, revokeInvitation } from '@/lib/invite-admin';

const handler = async function handler(req: any, res: any) {
  if (req.method !== 'DELETE') {
    res.setHeader('Allow', 'DELETE');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }

  const actor = await requireInviteAdminActor(req);
  if (!actor) {
    return jsonError(res, {
      code: 'invite_admin_required',
      message: 'Invite admin privileges required (owner/admin of the invite-admin org).',
      httpStatus: 403,
    });
  }

  const id = req.params?.id ?? req.query?.id;
  if (typeof id !== 'string' || id.length === 0) {
    return jsonError(res, {
      code: 'invalid_input',
      message: 'invitation id required.',
      httpStatus: 400,
    });
  }

  const result = await revokeInvitation(id);
  if (!result) {
    return jsonError(res, { code: 'not_found', message: 'Invitation not found.', httpStatus: 404 });
  }

  void logAudit({
    user: req.user,
    req,
    action: 'invite.revoke',
    targetType: 'invitation',
    targetId: id,
    metadata: { alreadyRevoked: result.alreadyRevoked, actor: actor.actor, source: actor.source },
  });

  return res.status(200).json({
    invitation: { id, revokedAt: result.revokedAt, alreadyRevoked: result.alreadyRevoked },
  });
};

export const routeHandler = withAuthOrToken(handler, { requiredScope: 'write' });

export const Route = createFileRoute('/api/invites/$id')({
  server: { handlers: allMethods(routeHandler) },
});
