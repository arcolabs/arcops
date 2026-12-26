import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { getMessageBody } from '@/lib/inbox';
import { methodNotAllowed, siteNotFound, jsonError } from '@/lib/api-error';
import { and, eq } from 'drizzle-orm';
import { inboxMessages, sites } from '@/db/schema';
import { siteInRequestOrg } from '@/lib/db/tenant';

const handler = async function handler(req: any, res: any) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const { id, messageId } = req.query;
  // Cross-org deny (same explicit guard as threads/index.ts; withAuthOrToken
  // already enforces this for api-key requests at the middleware layer - this
  // is the belt-and-suspenders route-level copy, kept so the check survives
  // any future auth-stack refactor).
  if (!(await siteInRequestOrg(req, Number(id))))
    return res.status(404).json({ error: 'Site not found' });
  const [site] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(eq(sites.id, Number(id)));
  if (!site) return siteNotFound(res, Number(id));

  // Confirm the message belongs to this site before forwarding the body —
  // otherwise any authenticated user could read any message by ID.
  const [msg] = await db
    .select({ id: inboxMessages.id })
    .from(inboxMessages)
    .where(and(eq(inboxMessages.id, Number(messageId)), eq(inboxMessages.siteId, Number(id))));
  if (!msg)
    return jsonError(res, {
      code: 'message_not_found',
      message: 'Inbox message not found.',
      httpStatus: 404,
      detail: { message_id: Number(messageId) },
    });

  try {
    const body = await getMessageBody(messageId as string);

    // Rewrite cid: references to our download endpoint so inline images render
    // inside the sandboxed iframe. Only rewrites attachments that have both a
    // content_id and a storage_key (unavailable attachments stay as broken imgs).
    if (body.html) {
      let html = body.html;
      body.attachments.forEach((a, idx) => {
        if (a.disposition === 'inline' && a.content_id && a.storage_key) {
          const cidBare = a.content_id.replace(/[<>]/g, '');
          const downloadUrl = `/api/sites/${id}/inbox/messages/${messageId}/attachments/${idx}?inline=1`;
          html = html.replaceAll(`cid:${cidBare}`, downloadUrl);
        }
      });
      body.html = html;
    }

    return res.status(200).json(body);
  } catch (err) {
    console.error('[inbox body] failed:', (err as Error).message);
    return jsonError(res, {
      code: 'message_body_failed',
      message: 'Failed to read message body.',
      httpStatus: 500,
      detail: { error: (err as Error).message },
    });
  }
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'read',
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/messages/$messageId/body')({
  server: { handlers: allMethods(routeHandler) },
});
