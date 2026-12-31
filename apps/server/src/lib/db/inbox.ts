// src/lib/db/inbox.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).
// Method bodies moved verbatim; `ctx` carries what they used to read via
// `this`: orgId, the raw db handle, and the org-scoped exec/lock/assert
// helpers (implementations remain in tenant.ts, the sole raw-db module).

import type { TenantScope } from './internal';
import { sites } from '@/db/schema';
import { intArray } from '@/lib/db';
import { sql } from 'drizzle-orm';

export async function inboxSummary(ctx: TenantScope) {
  return ctx.exec<{
    id: number;
    name: string;
    domain: string;
    logo_url: string | null;
    unread: number;
    open_threads: number;
  }>(sql`
    SELECT
      s.id,
      s.name,
      s.domain,
      sp.logo_url,
      COALESCE(SUM(
        CASE WHEN it.unread_for_ops AND it.status != 'closed' THEN 1 ELSE 0 END
      ), 0)::int AS unread,
      COALESCE(SUM(
        CASE WHEN it.status = 'open' THEN 1 ELSE 0 END
      ), 0)::int AS open_threads
    FROM sites s
    LEFT JOIN site_profiles sp ON sp.site_id = s.id
    LEFT JOIN inbox_threads it ON it.site_id = s.id
    WHERE s.org_id = ${ctx.orgId}
      AND s.archived_at IS NULL
    GROUP BY s.id, s.name, s.domain, sp.logo_url
    ORDER BY s.name
  `);
}

export async function inboxQueue(
  ctx: TenantScope,
  opts: {
    siteId?: number;
    siteIds?: number[];
    channel?: 'all' | 'email' | 'telegram' | 'discord' | 'web_widget';
    status?: 'open' | 'waiting' | 'snoozed' | 'closed' | 'spam' | 'all';
    unread?: boolean;
    search?: string;
    limit: number;
    cursor?: { lastMessageAt: Date; id: number };
  },
) {
  if (opts.siteId != null) await ctx.assertSiteInOrg(opts.siteId);
  const scopedSiteIds =
    opts.siteId == null && Array.isArray(opts.siteIds)
      ? Array.from(new Set(opts.siteIds.filter((id) => Number.isInteger(id) && id > 0)))
      : null;
  if (scopedSiteIds && scopedSiteIds.length === 0) {
    return {
      rows: [],
      hasMore: false,
      counts: { open: 0, waiting: 0, snoozed: 0, closed: 0, spam: 0 },
    };
  }
  const siteClause =
    opts.siteId != null
      ? sql`AND it.site_id = ${opts.siteId}`
      : scopedSiteIds
        ? sql`AND it.site_id = ANY(${intArray(scopedSiteIds)})`
        : sql``;
  const channelClause =
    opts.channel && opts.channel !== 'all' ? sql`AND it.channel = ${opts.channel}` : sql``;
  const statusClause =
    opts.status && opts.status !== 'all'
      ? sql`AND it.status = ${opts.status}`
      : opts.search
        ? sql``
        : sql`AND it.status != 'spam'`;
  const unreadClause = opts.unread ? sql`AND it.unread_for_ops = true` : sql``;
  const searchClause = opts.search
    ? sql`AND (
        it.subject ILIKE ${`%${opts.search}%`}
        OR it.tg_username ILIKE ${`%${opts.search}%`}
        OR it.external_sender_handle ILIKE ${`%${opts.search}%`}
        OR it.external_user_id ILIKE ${`%${opts.search}%`}
        OR it.participant_emails_json::text ILIKE ${`%${opts.search}%`}
        OR EXISTS (
          SELECT 1
          FROM inbox_messages search_message
          WHERE search_message.thread_id = it.id
            AND (
              search_message.from_email ILIKE ${`%${opts.search}%`}
              OR search_message.sender_handle ILIKE ${`%${opts.search}%`}
              OR search_message.from_name ILIKE ${`%${opts.search}%`}
              OR search_message.snippet ILIKE ${`%${opts.search}%`}
              OR search_message.body_text ILIKE ${`%${opts.search}%`}
            )
        )
      )`
    : sql``;
  const cursorClause = opts.cursor
    ? sql`AND (it.last_message_at, it.id) < (${opts.cursor.lastMessageAt}, ${opts.cursor.id})`
    : sql``;

  const rows = await ctx.exec<{
    id: number;
    site_id: number;
    site_name: string;
    site_domain: string;
    site_logo_url: string | null;
    channel: 'email' | 'telegram' | 'discord' | 'web_widget';
    visibility: 'private' | 'public_group';
    tg_username: string | null;
    human_takeover_until: Date | null;
    conversation_key: string | null;
    external_sender_id: string | null;
    external_sender_handle: string | null;
    external_user_id: string | null;
    channel_context_json: Record<string, unknown> | null;
    subject: string | null;
    participant_emails: unknown;
    status: string;
    classification: string | null;
    classification_reason: string | null;
    snoozed_until: Date | null;
    last_message_at: Date;
    assignee_email: string | null;
    unread_for_ops: boolean;
    created_at: Date;
    message_count: number;
    latest_message_id: number | null;
    latest_direction: string | null;
    latest_snippet: string | null;
    contact_email: string | null;
    contact_handle: string | null;
    contact_name: string | null;
    has_attachments: boolean;
    draft_count: number;
    customer_net_revenue_cents: number;
    customer_subscription_status: string | null;
    customer_total_sessions: number;
    decision_status: string | null;
    decision_profile: string | null;
    decision_model: string | null;
    decision_intent: string | null;
    decision_intent_confidence: number | null;
    decision_quality_score: number | null;
    decision_severity_score: number | null;
    decision_score_confidence: number | null;
    decision_suppress_probability: number | null;
    decision_signals_json: Record<string, unknown> | null;
    decision_action_taken: string | null;
    decision_evaluated_at: Date | null;
  }>(sql`
    SELECT
      it.id,
      it.site_id,
      s.name AS site_name,
      s.domain AS site_domain,
      sp.logo_url AS site_logo_url,
      it.channel,
      it.visibility,
      it.tg_username,
      it.human_takeover_until,
      it.conversation_key,
      it.external_sender_id,
      it.external_sender_handle,
      it.external_user_id,
      it.channel_context_json,
      it.subject,
      it.participant_emails_json AS participant_emails,
      it.status,
      it.classification,
      it.classification_reason,
      it.snoozed_until,
      it.last_message_at,
      it.assignee_email,
      it.unread_for_ops,
      it.created_at,
      COALESCE(message_stats.message_count, 0)::int AS message_count,
      message_stats.latest_message_id,
      message_stats.latest_direction,
      message_stats.latest_snippet,
      message_stats.contact_email,
      message_stats.contact_handle,
      message_stats.contact_name,
      COALESCE(message_stats.has_attachments, false) AS has_attachments,
      COALESCE(draft_stats.draft_count, 0)::int AS draft_count,
      COALESCE(customer_rev.net_cents, 0)::int AS customer_net_revenue_cents,
      customer_rev.sub_status AS customer_subscription_status,
      COALESCE(customer_sess.session_count, 0)::int AS customer_total_sessions,
      itd.status AS decision_status,
      itd.profile AS decision_profile,
      itd.model AS decision_model,
      itd.intent AS decision_intent,
      itd.intent_confidence AS decision_intent_confidence,
      itd.quality_score AS decision_quality_score,
      itd.severity_score AS decision_severity_score,
      itd.score_confidence AS decision_score_confidence,
      itd.suppress_probability AS decision_suppress_probability,
      itd.signals_json AS decision_signals_json,
      itd.action_taken AS decision_action_taken,
      itd.evaluated_at AS decision_evaluated_at
    FROM inbox_threads it
    INNER JOIN sites s ON s.id = it.site_id AND s.org_id = ${ctx.orgId}
    LEFT JOIN site_profiles sp ON sp.site_id = s.id
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS message_count,
        (ARRAY_AGG(im.id ORDER BY im.received_at DESC, im.id DESC))[1] AS latest_message_id,
        (ARRAY_AGG(im.id ORDER BY im.received_at DESC, im.id DESC)
          FILTER (WHERE im.direction = 'inbound'))[1] AS latest_inbound_message_id,
        (ARRAY_AGG(im.direction ORDER BY im.received_at DESC, im.id DESC))[1] AS latest_direction,
        (ARRAY_AGG(im.snippet ORDER BY im.received_at DESC, im.id DESC))[1] AS latest_snippet,
        (ARRAY_AGG(im.from_email ORDER BY im.received_at DESC, im.id DESC)
          FILTER (WHERE im.direction = 'inbound'))[1] AS contact_email,
        (ARRAY_AGG(im.sender_handle ORDER BY im.received_at DESC, im.id DESC)
          FILTER (WHERE im.direction = 'inbound'))[1] AS contact_handle,
        (ARRAY_AGG(im.from_name ORDER BY im.received_at DESC, im.id DESC)
          FILTER (WHERE im.direction = 'inbound'))[1] AS contact_name,
        BOOL_OR(
          (im.attachments_json IS NOT NULL
            AND JSONB_TYPEOF(im.attachments_json) = 'array'
            AND JSONB_ARRAY_LENGTH(im.attachments_json) > 0)
          OR (im.channel_meta_json IS NOT NULL
            AND JSONB_TYPEOF(im.channel_meta_json->'tg_attachments') = 'array'
            AND JSONB_ARRAY_LENGTH(im.channel_meta_json->'tg_attachments') > 0)
        ) AS has_attachments
      FROM inbox_messages im
      WHERE im.thread_id = it.id
    ) message_stats ON true
    LEFT JOIN inbox_thread_decisions itd
      ON itd.thread_id = it.id
      AND itd.message_id = message_stats.latest_inbound_message_id
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS draft_count
      FROM inbox_drafts draft
      WHERE draft.thread_id = it.id
        AND draft.sent_at IS NULL
        AND draft.approval_status <> 'rejected'
        AND it.status NOT IN ('closed', 'spam')
        AND NOT EXISTS (
          SELECT 1
          FROM inbox_messages om
          LEFT JOIN inbox_outbound_deliveries od ON od.message_id = om.id
          WHERE om.thread_id = it.id
            AND om.direction = 'outbound'
            AND om.received_at >= draft.created_at
            AND COALESCE(od.status, 'sent') <> 'failed'
            AND COALESCE(od.provider_event_status, '') NOT IN ('bounced', 'failed')
        )
    ) draft_stats ON true
    LEFT JOIN LATERAL (
      SELECT
        (
          COALESCE((
            SELECT SUM(ch.amount_cents)
            FROM stripe_charges ch
            JOIN stripe_customers sc
              ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
            WHERE ch.site_id = it.site_id
              AND ch.status = 'succeeded'
              AND lower(sc.email) = lower(message_stats.contact_email)
          ), 0)
          -
          COALESCE((
            SELECT SUM(rf.amount_cents)
            FROM stripe_refunds rf
            JOIN stripe_charges ch
              ON ch.site_id = rf.site_id AND ch.stripe_charge_id = rf.stripe_charge_id
            JOIN stripe_customers sc
              ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
            WHERE rf.site_id = it.site_id
              AND rf.kind = 'refund'
              AND (rf.status = 'succeeded' OR rf.status IS NULL)
              AND lower(sc.email) = lower(message_stats.contact_email)
          ), 0)
        )::int AS net_cents,
        (
          SELECT sub.status
          FROM stripe_subscriptions sub
          JOIN stripe_customers sc
            ON sc.site_id = sub.site_id AND sc.stripe_customer_id = sub.stripe_customer_id
          WHERE sub.site_id = it.site_id
            AND lower(sc.email) = lower(message_stats.contact_email)
          ORDER BY
            CASE WHEN sub.status IN ('active', 'trialing', 'past_due') THEN 0 ELSE 1 END,
            sub.updated_at DESC
          LIMIT 1
        ) AS sub_status
      WHERE message_stats.contact_email IS NOT NULL
    ) customer_rev ON true
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS session_count
      FROM sessions sess
      WHERE sess.site_id = it.site_id
        AND message_stats.contact_email IS NOT NULL
        AND sess.visitor_id IN (
          SELECT ve.visitor_id FROM visitor_emails ve
          WHERE ve.site_id = it.site_id AND lower(ve.email) = lower(message_stats.contact_email)
          UNION
          SELECT sc.first_visitor_id FROM stripe_customers sc
          WHERE sc.site_id = it.site_id AND sc.first_visitor_id IS NOT NULL
            AND lower(sc.email) = lower(message_stats.contact_email)
        )
    ) customer_sess ON true
    WHERE s.archived_at IS NULL
      ${siteClause}
      ${channelClause}
      ${statusClause}
      ${unreadClause}
      ${searchClause}
      ${cursorClause}
    ORDER BY it.last_message_at DESC, it.id DESC
    LIMIT ${opts.limit + 1}
  `);

  const countRows = await ctx.exec<{ status: string; count: number }>(sql`
    SELECT it.status, COUNT(*)::int AS count
    FROM inbox_threads it
    INNER JOIN sites s ON s.id = it.site_id AND s.org_id = ${ctx.orgId}
    WHERE s.archived_at IS NULL
      ${siteClause}
      ${channelClause}
    GROUP BY it.status
  `);
  const counts = { open: 0, waiting: 0, snoozed: 0, closed: 0, spam: 0 };
  for (const row of countRows) {
    if (row.status in counts) {
      counts[row.status as keyof typeof counts] = Number(row.count) || 0;
    }
  }
  return {
    rows: rows.slice(0, opts.limit),
    hasMore: rows.length > opts.limit,
    counts,
  };
}

export async function inboxThreadSiteId(
  ctx: TenantScope,
  threadId: number,
): Promise<number | null> {
  const rows = await ctx.exec<{ site_id: number }>(sql`
    SELECT it.site_id
    FROM inbox_threads it
    INNER JOIN sites s ON s.id = it.site_id AND s.org_id = ${ctx.orgId}
    WHERE it.id = ${threadId}
    LIMIT 1
  `);
  return rows[0]?.site_id ?? null;
}

// Body source for the inbound-mail Lark card. Org-scoped through the thread's
// site so a delivery can only read mail that belongs to the event's own org.
export async function inboundMessageNotificationSource(
  ctx: TenantScope,
  messageId: number,
): Promise<{ bodyText: string | null; bodyHtml: string | null; attachments: unknown } | null> {
  const rows = await ctx.exec<{
    body_text: string | null;
    body_html: string | null;
    attachments_json: unknown;
  }>(sql`
    SELECT im.body_text, im.body_html, im.attachments_json
    FROM inbox_messages im
    INNER JOIN inbox_threads it ON it.id = im.thread_id
    INNER JOIN sites s ON s.id = it.site_id AND s.org_id = ${ctx.orgId}
    WHERE im.id = ${messageId} AND im.direction = 'inbound'
    LIMIT 1
  `);
  const row = rows[0];
  return row
    ? { bodyText: row.body_text, bodyHtml: row.body_html, attachments: row.attachments_json }
    : null;
}
