// src/routes/api/invites/stats.ts
//
// KEH-179 (INV-2) - GET /api/invites/stats returns aggregate counts of invite
// codes by status (total / pending / used / expired / revoked). The static
// `stats` segment takes precedence over the `/api/invites/$id` dynamic segment
// in the Tanstack route tree, so this path is not mistaken for an invitation id.

import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError } from '@/lib/api-error';
import { requireInviteAdminActor, invitationStats } from '@/lib/invite-admin';

const handler = async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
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

  const stats = await invitationStats();
  return res.status(200).json({ stats });
};

export const routeHandler = withAuthOrToken(handler, { requiredScope: 'read' });

export const Route = createFileRoute('/api/invites/stats')({
  server: { handlers: allMethods(routeHandler) },
});
