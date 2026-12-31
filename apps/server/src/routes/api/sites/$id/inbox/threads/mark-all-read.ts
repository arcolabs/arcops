import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { logAudit } from '@/lib/audit';
import { badRequest, methodNotAllowed, siteNotFound } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { markAllThreadsRead, type ThreadStatus } from '@/lib/inbox';
import type { InboxChannel } from '@/lib/inbox-safety';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const ALLOWED_STATUSES = new Set(['open', 'waiting', 'snoozed', 'closed', 'spam', 'all']);
const ALLOWED_CHANNELS = new Set(['all', 'email', 'telegram', 'discord', 'web_widget']);

function parseBodyObject(body: unknown): Record<string, unknown> | null {
  if (body == null || body === '') return {};
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return null;
}

const handler = async function handler(req: any, res: any) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return siteNotFound(res, siteId);
  }

  const body = parseBodyObject(req.body);
  if (!body) {
    return badRequest(res, {
      code: 'invalid_body',
      message: 'Request body must be a JSON object.',
    });
  }

  const rawStatus = body.status;
  if (
    rawStatus !== undefined &&
    (typeof rawStatus !== 'string' || !ALLOWED_STATUSES.has(rawStatus))
  ) {
    return badRequest(res, { code: 'invalid_status', message: 'Invalid inbox status.' });
  }
  const status = rawStatus as ThreadStatus | 'all' | undefined;

  const rawChannel = body.channel;
  if (
    rawChannel !== undefined &&
    (typeof rawChannel !== 'string' || !ALLOWED_CHANNELS.has(rawChannel))
  ) {
    return badRequest(res, { code: 'invalid_channel', message: 'Invalid channel filter.' });
  }
  const channel = rawChannel as InboxChannel | 'all' | undefined;

  if (body.search !== undefined && typeof body.search !== 'string') {
    return badRequest(res, { code: 'invalid_search', message: 'Invalid search filter.' });
  }
  const search =
    typeof body.search === 'string' && body.search.trim()
      ? body.search.trim().slice(0, 200)
      : undefined;

  if (body.assignee !== undefined && typeof body.assignee !== 'string') {
    return badRequest(res, { code: 'invalid_assignee', message: 'Invalid assignee filter.' });
  }
  const rawAssignee = typeof body.assignee === 'string' ? body.assignee.trim() : undefined;
  const unassigned = rawAssignee === 'unassigned' || rawAssignee === '__unassigned__' || undefined;
  const assignee = unassigned ? undefined : rawAssignee || undefined;

  if (body.from !== undefined && typeof body.from !== 'string') {
    return badRequest(res, { code: 'invalid_from', message: 'Invalid sender filter.' });
  }
  const from =
    typeof body.from === 'string' && body.from.trim() ? body.from.trim().slice(0, 320) : undefined;

  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    const result = await markAllThreadsRead(siteId, {
      status,
      channel,
      search,
      assignee,
      unassigned,
      from,
    });
    await logAudit({
      user: req.user,
      req,
      siteId,
      action: 'inbox.thread.mark_all_read',
      targetType: 'inbox_thread',
      targetId: String(siteId),
      metadata: {
        updated: result.updated,
        status: status ?? 'all',
        channel: channel ?? 'all',
        has_search: Boolean(search),
        has_assignee: Boolean(assignee || unassigned),
        has_from: Boolean(from),
      },
    });
    return res.status(200).json({
      ok: true,
      updated: result.updated,
      unreadCount: result.unreadCount,
    });
  });
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/mark-all-read')({
  server: { handlers: allMethods(routeHandler) },
});
