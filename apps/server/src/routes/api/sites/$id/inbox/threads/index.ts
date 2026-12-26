import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { getThreadCounts, listThreads, decodeInboxCursor } from '@/lib/inbox';
import { methodNotAllowed, siteNotFound, badRequest } from '@/lib/api-error';
import { eq } from 'drizzle-orm';
import { sites } from '@/db/schema';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const { id } = req.query;
    const [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.id, Number(id)));
    if (!site) return siteNotFound(res, Number(id));

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const rawChannel = typeof req.query.channel === 'string' ? req.query.channel : undefined;
    if (rawChannel !== undefined && !['all', 'email', 'telegram'].includes(rawChannel)) {
      return badRequest(res, { code: 'invalid_channel', message: 'Invalid channel filter.' });
    }
    const channel = rawChannel as 'all' | 'email' | 'telegram' | undefined;
    const search =
      typeof req.query.search === 'string' && req.query.search.trim()
        ? req.query.search.trim()
        : undefined;
    const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : undefined;
    const offset =
      typeof req.query.offset === 'string' ? parseInt(req.query.offset, 10) : undefined;
    const unread = req.query.unread === 'true' ? true : undefined;
    const rawAssignee =
      typeof req.query.assignee === 'string' ? req.query.assignee.trim() : undefined;
    const unassigned =
      rawAssignee === 'unassigned' || rawAssignee === '__unassigned__' || undefined;
    const assignee = unassigned ? undefined : rawAssignee || undefined;
    const from =
      typeof req.query.from === 'string' && req.query.from.trim()
        ? req.query.from.trim()
        : undefined;

    // Cursor pagination (C4): an opaque keyset cursor returned as `nextCursor`
    // by the previous page. Takes precedence over `offset` (kept for back-compat
    // with the legacy UI). A present-but-malformed cursor is a 400 so the agent
    // learns its cursor is stale rather than silently restarting at page 1.
    const cursorRaw =
      typeof req.query.cursor === 'string' && req.query.cursor.trim()
        ? req.query.cursor.trim()
        : undefined;
    let cursor: { lastMessageAt: Date; id: number } | undefined;
    if (cursorRaw) {
      const decoded = decodeInboxCursor(cursorRaw);
      if (!decoded) {
        return badRequest(res, {
          code: 'invalid_cursor',
          message: 'Invalid pagination cursor.',
          detail: { cursor: cursorRaw.slice(0, 100) },
        });
      }
      cursor = decoded;
    }

    const { threads, nextCursor } = await listThreads(id as string, {
      status: status as any,
      channel,
      search,
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
      cursor,
      unread,
      assignee,
      unassigned,
      from,
    });
    const counts = await getThreadCounts(id as string);
    return res.status(200).json({ threads, counts, nextCursor });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/threads/')({
  server: { handlers: allMethods(routeHandler) },
});
