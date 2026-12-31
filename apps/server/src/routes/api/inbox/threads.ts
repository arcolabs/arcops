import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { decodeInboxCursor, encodeInboxCursor } from '@/lib/inbox';
import { withAuth } from '@/lib/withAuth';

const STATUSES = new Set(['open', 'waiting', 'snoozed', 'closed', 'spam', 'all']);
const CHANNELS = new Set(['all', 'email', 'telegram', 'discord', 'web_widget']);

const routeHandler = withAuth(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const siteId =
      typeof req.query.site === 'string' && req.query.site ? Number(req.query.site) : undefined;
    if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
      return badRequest(res, { code: 'invalid_site', message: 'Invalid site filter.' });
    }
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    if (!STATUSES.has(status)) {
      return badRequest(res, { code: 'invalid_status', message: 'Invalid inbox status.' });
    }
    const channel = typeof req.query.channel === 'string' ? req.query.channel : 'all';
    if (!CHANNELS.has(channel)) {
      return badRequest(res, { code: 'invalid_channel', message: 'Invalid channel filter.' });
    }
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
    const search =
      typeof req.query.search === 'string' && req.query.search.trim()
        ? req.query.search.trim().slice(0, 200)
        : undefined;
    const unread = req.query.unread === 'true';

    const cursorRaw =
      typeof req.query.cursor === 'string' && req.query.cursor.trim()
        ? req.query.cursor.trim()
        : undefined;
    const cursor = cursorRaw ? decodeInboxCursor(cursorRaw) : undefined;
    if (cursorRaw && !cursor) {
      return badRequest(res, { code: 'invalid_cursor', message: 'Invalid pagination cursor.' });
    }

    return withTenant(req, res, async (tdb) => {
      const result = await tdb.inboxQueue({
        siteId,
        channel: channel as 'all' | 'email' | 'telegram' | 'discord' | 'web_widget',
        status: status as 'open' | 'waiting' | 'snoozed' | 'closed' | 'spam' | 'all',
        unread,
        search,
        limit,
        cursor: cursor ?? undefined,
      });
      const threads = result.rows.map((row) => {
        const {
          decision_status,
          decision_profile,
          decision_model,
          decision_intent,
          decision_intent_confidence,
          decision_quality_score,
          decision_severity_score,
          decision_score_confidence,
          decision_suppress_probability,
          decision_signals_json,
          decision_action_taken,
          decision_evaluated_at,
          ...rest
        } = row;
        const decision = decision_status
          ? {
              status: decision_status,
              profile: decision_profile,
              model: decision_model,
              intent: decision_intent,
              intent_confidence: decision_intent_confidence,
              quality_score: decision_quality_score,
              severity_score: decision_severity_score,
              score_confidence: decision_score_confidence,
              suppress_probability: decision_suppress_probability,
              signals: decision_signals_json ?? null,
              action_taken: decision_action_taken,
              evaluated_at: decision_evaluated_at
                ? new Date(decision_evaluated_at).toISOString()
                : null,
            }
          : null;
        return {
          ...rest,
          participant_emails: Array.isArray(rest.participant_emails) ? rest.participant_emails : [],
          snoozed_until: rest.snoozed_until ? new Date(rest.snoozed_until).toISOString() : null,
          human_takeover_until: rest.human_takeover_until
            ? new Date(rest.human_takeover_until).toISOString()
            : null,
          last_message_at: new Date(rest.last_message_at).toISOString(),
          created_at: new Date(rest.created_at).toISOString(),
          message_count: Number(rest.message_count),
          draft_count: Number(rest.draft_count),
          decision,
        };
      });
      const last = threads.at(-1);
      const nextCursor =
        result.hasMore && last ? encodeInboxCursor(new Date(last.last_message_at), last.id) : null;
      return res.status(200).json({ threads, counts: result.counts, nextCursor });
    });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/inbox/threads')({
  server: { handlers: allMethods(routeHandler) },
});
