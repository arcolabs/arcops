import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { ReasoningCustomerDossier } from '@/lib/employee-protocol-types';
import { formatMikaTaskKey } from './task-key';

type SqlExecutor = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (
    result &&
    typeof result === 'object' &&
    'rows' in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }
  return null;
}

export function normalizeCustomerEmail(raw: string | null | undefined): {
  email: string;
  emailHash: string;
} | null {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (!cleaned || !cleaned.includes('@')) return null;
  const emailHash = createHash('sha256').update(cleaned).digest('hex');
  return { email: cleaned, emailHash };
}

export async function queryCustomerDossier(
  tx: SqlExecutor,
  input: {
    siteId: number;
    senderEmail?: string | null | undefined;
    tgUserId?: number | null | undefined;
    productUserId?: number | null | undefined;
    currentThreadId?: number | undefined;
  },
): Promise<ReasoningCustomerDossier | null> {
  const { siteId, currentThreadId } = input;
  let resolvedProductUserId =
    input.productUserId != null && Number.isSafeInteger(input.productUserId)
      ? input.productUserId
      : null;
  let candidateEmail = input.senderEmail ?? null;

  // For Telegram callers without an explicit email, strictly require a verified link row.
  if (!candidateEmail && input.tgUserId != null && Number.isSafeInteger(input.tgUserId)) {
    const linkRows = rowsOf<{
      email: string | null;
      product_user_id: number | null;
      verified: boolean;
    }>(
      await tx.execute(sql`
        SELECT email, product_user_id, verified
        FROM telegram_customer_links
        WHERE site_id = ${siteId}
          AND tg_user_id = ${input.tgUserId}
          AND verified = true
        LIMIT 1
      `),
    );
    const verifiedLink = linkRows[0];
    if (!verifiedLink || verifiedLink.verified !== true) return null;
    candidateEmail = verifiedLink.email ?? null;
    if (verifiedLink.product_user_id != null) {
      resolvedProductUserId = Number(verifiedLink.product_user_id);
    }
    if (!candidateEmail && resolvedProductUserId != null) {
      const puRows = rowsOf<{ email: string | null }>(
        await tx.execute(sql`
          SELECT email
          FROM product_users
          WHERE site_id = ${siteId} AND id = ${resolvedProductUserId}
          LIMIT 1
        `),
      );
      candidateEmail = puRows[0]?.email ?? null;
    }
  }

  const identity = normalizeCustomerEmail(candidateEmail);
  if (!identity) return null;
  const { email, emailHash } = identity;

  // 1. Resolve Stripe/canonical customers for this email (or verified product_user_id) on this site
  const customerRows = rowsOf<{
    stripe_customer_id: string;
    first_visitor_id: string | null;
    first_utm_source: string | null;
    first_utm_medium: string | null;
    first_utm_campaign: string | null;
    first_referrer_domain: string | null;
    first_landing_path: string | null;
  }>(
    await tx.execute(sql`
      SELECT
        stripe_customer_id,
        first_visitor_id,
        first_utm_source,
        first_utm_medium,
        first_utm_campaign,
        first_referrer_domain,
        first_landing_path
      FROM stripe_customers
      WHERE site_id = ${siteId}
        AND (
          email_hash = ${emailHash}
          OR lower(email) = ${email}
          ${resolvedProductUserId != null ? sql`OR product_user_id = ${resolvedProductUserId}` : sql``}
        )
      ORDER BY updated_at DESC, id DESC
      LIMIT 10
    `),
  );

  let grossRevenueCents = 0;
  let refundedCents = 0;
  let chargeCount = 0;
  let subscription: ReasoningCustomerDossier['revenue']['subscription'] = null;
  let recentCharges: ReasoningCustomerDossier['revenue']['recentCharges'] = [];

  if (customerRows.length > 0) {
    const [revTotals] = rowsOf<{
      gross_cents: number | string | null;
      charge_count: number | string | null;
      refund_cents: number | string | null;
    }>(
      await tx.execute(sql`
        WITH matched_customers AS (
          SELECT stripe_customer_id
          FROM stripe_customers
          WHERE site_id = ${siteId}
            AND (email_hash = ${emailHash} OR lower(email) = ${email})
        ),
        charge_agg AS (
          SELECT
            COALESCE(SUM(ch.amount_cents) FILTER (WHERE ch.status = 'succeeded'), 0)::bigint AS gross_cents,
            COUNT(*) FILTER (WHERE ch.status = 'succeeded')::int AS charge_count
          FROM stripe_charges ch
          WHERE ch.site_id = ${siteId}
            AND ch.stripe_customer_id IN (SELECT stripe_customer_id FROM matched_customers)
        ),
        refund_agg AS (
          SELECT
            COALESCE(SUM(rf.amount_cents), 0)::bigint AS refund_cents
          FROM stripe_refunds rf
          JOIN stripe_charges ch
            ON ch.site_id = rf.site_id AND ch.stripe_charge_id = rf.stripe_charge_id
          WHERE rf.site_id = ${siteId}
            AND ch.stripe_customer_id IN (SELECT stripe_customer_id FROM matched_customers)
            AND rf.kind = 'refund'
            AND (rf.status = 'succeeded' OR rf.status IS NULL)
        )
        SELECT
          charge_agg.gross_cents,
          charge_agg.charge_count,
          refund_agg.refund_cents
        FROM charge_agg, refund_agg
      `),
    );

    grossRevenueCents = Math.max(0, Number(revTotals?.gross_cents ?? 0));
    refundedCents = Math.max(0, Number(revTotals?.refund_cents ?? 0));
    chargeCount = Math.max(0, Number(revTotals?.charge_count ?? 0));

    const [subRow] = rowsOf<{
      status: string | null;
      plan_amount_cents: number | null;
      plan_interval: string | null;
      mrr_cents: number | null;
      current_period_end: Date | string | null;
    }>(
      await tx.execute(sql`
        SELECT
          sub.status,
          sub.plan_amount_cents,
          sub.plan_interval,
          sub.mrr_cents,
          sub.current_period_end
        FROM stripe_subscriptions sub
        WHERE sub.site_id = ${siteId}
          AND sub.stripe_customer_id IN (
            SELECT stripe_customer_id
            FROM stripe_customers
            WHERE site_id = ${siteId}
              AND (email_hash = ${emailHash} OR lower(email) = ${email})
          )
        ORDER BY
          CASE WHEN sub.status IN ('active', 'trialing', 'past_due') THEN 0 ELSE 1 END,
          sub.updated_at DESC,
          sub.id DESC
        LIMIT 1
      `),
    );

    if (subRow && subRow.status) {
      subscription = {
        status: String(subRow.status).slice(0, 100),
        planAmountCents: subRow.plan_amount_cents != null ? Number(subRow.plan_amount_cents) : null,
        planInterval: subRow.plan_interval ? String(subRow.plan_interval).slice(0, 50) : null,
        mrrCents: subRow.mrr_cents != null ? Number(subRow.mrr_cents) : null,
        currentPeriodEnd: toIso(subRow.current_period_end),
      };
    }

    const chargeRows = rowsOf<{
      stripe_charge_id: string;
      amount_cents: number;
      currency: string | null;
      status: string | null;
      product_type: string | null;
      captured_at: Date | string;
    }>(
      await tx.execute(sql`
        SELECT
          ch.stripe_charge_id,
          ch.amount_cents,
          ch.currency,
          ch.status,
          ch.product_type,
          ch.captured_at
        FROM stripe_charges ch
        WHERE ch.site_id = ${siteId}
          AND ch.stripe_customer_id IN (
            SELECT stripe_customer_id
            FROM stripe_customers
            WHERE site_id = ${siteId}
              AND (email_hash = ${emailHash} OR lower(email) = ${email})
          )
        ORDER BY ch.captured_at DESC, ch.id DESC
        LIMIT 8
      `),
    );

    recentCharges = chargeRows.map((ch) => ({
      stripeChargeId: String(ch.stripe_charge_id).slice(0, 200),
      amountCents: Math.max(0, Number(ch.amount_cents ?? 0)),
      currency: String(ch.currency || 'usd').slice(0, 20),
      status: String(ch.status || 'succeeded').slice(0, 100),
      productType: ch.product_type ? String(ch.product_type).slice(0, 100) : null,
      capturedAt: toIso(ch.captured_at) ?? new Date(0).toISOString(),
    }));
  }

  // 2. Resolve visitor_ids & product_user_ids for Analytics session/pageview/event join
  const visitorRows = rowsOf<{ visitor_id: string }>(
    await tx.execute(sql`
      SELECT DISTINCT visitor_id
      FROM (
        SELECT ve.visitor_id
        FROM visitor_emails ve
        WHERE ve.site_id = ${siteId}
          AND (ve.email_hash = ${emailHash} OR lower(ve.email) = ${email})
        UNION
        SELECT puv.visitor_id
        FROM product_user_visitors puv
        JOIN product_users pu
          ON pu.site_id = puv.site_id AND pu.id = puv.product_user_id
        WHERE pu.site_id = ${siteId}
          AND (pu.email_hash = ${emailHash} OR lower(pu.email) = ${email})
        UNION
        SELECT pu.first_visitor_id AS visitor_id
        FROM product_users pu
        WHERE pu.site_id = ${siteId}
          AND pu.first_visitor_id IS NOT NULL
          AND (pu.email_hash = ${emailHash} OR lower(pu.email) = ${email})
        UNION
        SELECT sc.first_visitor_id AS visitor_id
        FROM stripe_customers sc
        WHERE sc.site_id = ${siteId}
          AND sc.first_visitor_id IS NOT NULL
          AND (sc.email_hash = ${emailHash} OR lower(sc.email) = ${email})
      ) resolved
      WHERE visitor_id IS NOT NULL AND length(trim(visitor_id)) > 0
      LIMIT 25
    `),
  );

  let totalSessions = 0;
  let totalPageViews = 0;
  let firstSeenAt: string | null = null;
  let lastSeenAt: string | null = null;
  let country: string | null = null;
  let city: string | null = null;
  let device: string | null = null;
  const firstCustomer = customerRows[0];
  let acquisition: ReasoningCustomerDossier['analytics']['acquisition'] = {
    utmSource: firstCustomer?.first_utm_source?.slice(0, 300) ?? null,
    utmMedium: firstCustomer?.first_utm_medium?.slice(0, 300) ?? null,
    utmCampaign: firstCustomer?.first_utm_campaign?.slice(0, 300) ?? null,
    referrerDomain: firstCustomer?.first_referrer_domain?.slice(0, 300) ?? null,
    landingPath: firstCustomer?.first_landing_path?.slice(0, 2_000) ?? null,
  };
  let recentPages: ReasoningCustomerDossier['analytics']['recentPages'] = [];
  let recentEvents: ReasoningCustomerDossier['analytics']['recentEvents'] = [];

  if (visitorRows.length > 0) {
    const [sessionSummary] = rowsOf<{
      total_sessions: number | string;
      first_seen_at: Date | string | null;
      last_seen_at: Date | string | null;
      latest_country: string | null;
      latest_city: string | null;
      latest_browser: string | null;
      latest_os: string | null;
      latest_device: string | null;
      first_utm_source: string | null;
      first_utm_medium: string | null;
      first_utm_campaign: string | null;
      first_referrer_domain: string | null;
      first_entry_page: string | null;
    }>(
      await tx.execute(sql`
        WITH resolved_visitors AS (
          SELECT ve.visitor_id
          FROM visitor_emails ve
          WHERE ve.site_id = ${siteId}
            AND (ve.email_hash = ${emailHash} OR lower(ve.email) = ${email})
          UNION
          SELECT puv.visitor_id
          FROM product_user_visitors puv
          JOIN product_users pu
            ON pu.site_id = puv.site_id AND pu.id = puv.product_user_id
          WHERE pu.site_id = ${siteId}
            AND (pu.email_hash = ${emailHash} OR lower(pu.email) = ${email})
          UNION
          SELECT sc.first_visitor_id AS visitor_id
          FROM stripe_customers sc
          WHERE sc.site_id = ${siteId}
            AND sc.first_visitor_id IS NOT NULL
            AND (sc.email_hash = ${emailHash} OR lower(sc.email) = ${email})
        )
        SELECT
          COUNT(*)::int AS total_sessions,
          MIN(s.started_at) AS first_seen_at,
          MAX(s.last_activity) AS last_seen_at,
          (ARRAY_AGG(s.country ORDER BY s.last_activity DESC) FILTER (WHERE s.country IS NOT NULL))[1] AS latest_country,
          (ARRAY_AGG(s.city ORDER BY s.last_activity DESC) FILTER (WHERE s.city IS NOT NULL))[1] AS latest_city,
          (ARRAY_AGG(s.browser ORDER BY s.last_activity DESC) FILTER (WHERE s.browser IS NOT NULL))[1] AS latest_browser,
          (ARRAY_AGG(s.os ORDER BY s.last_activity DESC) FILTER (WHERE s.os IS NOT NULL))[1] AS latest_os,
          (ARRAY_AGG(s.device_type ORDER BY s.last_activity DESC) FILTER (WHERE s.device_type IS NOT NULL))[1] AS latest_device,
          (ARRAY_AGG(s.utm_source ORDER BY s.started_at ASC) FILTER (WHERE s.utm_source IS NOT NULL))[1] AS first_utm_source,
          (ARRAY_AGG(s.utm_medium ORDER BY s.started_at ASC) FILTER (WHERE s.utm_medium IS NOT NULL))[1] AS first_utm_medium,
          (ARRAY_AGG(s.utm_campaign ORDER BY s.started_at ASC) FILTER (WHERE s.utm_campaign IS NOT NULL))[1] AS first_utm_campaign,
          (ARRAY_AGG(s.referrer_domain ORDER BY s.started_at ASC) FILTER (WHERE s.referrer_domain IS NOT NULL))[1] AS first_referrer_domain,
          (ARRAY_AGG(s.entry_page ORDER BY s.started_at ASC) FILTER (WHERE s.entry_page IS NOT NULL))[1] AS first_entry_page
        FROM sessions s
        WHERE s.site_id = ${siteId}
          AND s.visitor_id IN (SELECT visitor_id FROM resolved_visitors WHERE visitor_id IS NOT NULL)
      `),
    );

    totalSessions = Math.max(0, Number(sessionSummary?.total_sessions ?? 0));
    firstSeenAt = toIso(sessionSummary?.first_seen_at);
    lastSeenAt = toIso(sessionSummary?.last_seen_at);
    country = sessionSummary?.latest_country?.slice(0, 100) ?? null;
    city = sessionSummary?.latest_city?.slice(0, 200) ?? null;
    const deviceParts = [
      sessionSummary?.latest_os,
      sessionSummary?.latest_browser,
      sessionSummary?.latest_device,
    ].filter(Boolean);
    device = deviceParts.length > 0 ? deviceParts.join(' · ').slice(0, 200) : null;

    acquisition = {
      utmSource: acquisition.utmSource ?? sessionSummary?.first_utm_source?.slice(0, 300) ?? null,
      utmMedium: acquisition.utmMedium ?? sessionSummary?.first_utm_medium?.slice(0, 300) ?? null,
      utmCampaign:
        acquisition.utmCampaign ?? sessionSummary?.first_utm_campaign?.slice(0, 300) ?? null,
      referrerDomain:
        acquisition.referrerDomain ?? sessionSummary?.first_referrer_domain?.slice(0, 300) ?? null,
      landingPath:
        acquisition.landingPath ?? sessionSummary?.first_entry_page?.slice(0, 2_000) ?? null,
    };

    const [pvCountRow] = rowsOf<{ total_pvs: number | string }>(
      await tx.execute(sql`
        SELECT COUNT(*)::int AS total_pvs
        FROM page_views pv
        WHERE pv.site_id = ${siteId}
          AND pv.visitor_id IN (
            SELECT ve.visitor_id FROM visitor_emails ve
            WHERE ve.site_id = ${siteId} AND (ve.email_hash = ${emailHash} OR lower(ve.email) = ${email})
            UNION
            SELECT puv.visitor_id FROM product_user_visitors puv
            JOIN product_users pu ON pu.site_id = puv.site_id AND pu.id = puv.product_user_id
            WHERE pu.site_id = ${siteId} AND (pu.email_hash = ${emailHash} OR lower(pu.email) = ${email})
            UNION
            SELECT sc.first_visitor_id FROM stripe_customers sc
            WHERE sc.site_id = ${siteId} AND sc.first_visitor_id IS NOT NULL
              AND (sc.email_hash = ${emailHash} OR lower(sc.email) = ${email})
          )
      `),
    );
    totalPageViews = Math.max(0, Number(pvCountRow?.total_pvs ?? 0));

    const pvRows = rowsOf<{ pathname: string; timestamp: Date | string }>(
      await tx.execute(sql`
        SELECT pv.pathname, pv.timestamp
        FROM page_views pv
        WHERE pv.site_id = ${siteId}
          AND pv.visitor_id IN (
            SELECT ve.visitor_id FROM visitor_emails ve
            WHERE ve.site_id = ${siteId} AND (ve.email_hash = ${emailHash} OR lower(ve.email) = ${email})
            UNION
            SELECT puv.visitor_id FROM product_user_visitors puv
            JOIN product_users pu ON pu.site_id = puv.site_id AND pu.id = puv.product_user_id
            WHERE pu.site_id = ${siteId} AND (pu.email_hash = ${emailHash} OR lower(pu.email) = ${email})
            UNION
            SELECT sc.first_visitor_id FROM stripe_customers sc
            WHERE sc.site_id = ${siteId} AND sc.first_visitor_id IS NOT NULL
              AND (sc.email_hash = ${emailHash} OR lower(sc.email) = ${email})
          )
        ORDER BY pv.timestamp DESC, pv.id DESC
        LIMIT 12
      `),
    );
    recentPages = pvRows.map((r) => ({
      pathname: String(r.pathname || '/').slice(0, 2_000),
      timestamp: toIso(r.timestamp) ?? new Date(0).toISOString(),
    }));

    const eventRows = rowsOf<{ name: string; pathname: string | null; timestamp: Date | string }>(
      await tx.execute(sql`
        SELECT ev.name, ev.pathname, ev.timestamp
        FROM events ev
        WHERE ev.site_id = ${siteId}
          AND ev.visitor_id IN (
            SELECT ve.visitor_id FROM visitor_emails ve
            WHERE ve.site_id = ${siteId} AND (ve.email_hash = ${emailHash} OR lower(ve.email) = ${email})
            UNION
            SELECT puv.visitor_id FROM product_user_visitors puv
            JOIN product_users pu ON pu.site_id = puv.site_id AND pu.id = puv.product_user_id
            WHERE pu.site_id = ${siteId} AND (pu.email_hash = ${emailHash} OR lower(pu.email) = ${email})
            UNION
            SELECT sc.first_visitor_id FROM stripe_customers sc
            WHERE sc.site_id = ${siteId} AND sc.first_visitor_id IS NOT NULL
              AND (sc.email_hash = ${emailHash} OR lower(sc.email) = ${email})
          )
        ORDER BY ev.timestamp DESC, ev.id DESC
        LIMIT 10
      `),
    );
    recentEvents = eventRows.map((e) => ({
      name: String(e.name).slice(0, 200),
      pathname: e.pathname ? String(e.pathname).slice(0, 2_000) : null,
      timestamp: toIso(e.timestamp) ?? new Date(0).toISOString(),
    }));
  }

  // 3. Related threads from the same sender on this site
  const excludeClause = currentThreadId != null ? sql`AND t.id <> ${currentThreadId}` : sql``;
  const relatedThreadRows = rowsOf<{
    id: number;
    subject: string | null;
    status: string;
    last_message_at: Date | string;
    has_draft: boolean;
  }>(
    await tx.execute(sql`
      SELECT
        t.id,
        t.subject,
        t.status,
        t.last_message_at,
        EXISTS (
          SELECT 1 FROM inbox_drafts d
          WHERE d.thread_id = t.id AND d.site_id = t.site_id AND d.sent_at IS NULL
        ) AS has_draft
      FROM inbox_threads t
      WHERE t.site_id = ${siteId}
        ${excludeClause}
        AND EXISTS (
          SELECT 1 FROM inbox_messages im
          WHERE im.thread_id = t.id
            AND im.site_id = t.site_id
            AND im.direction = 'inbound'
            AND lower(im.from_email) = ${email}
        )
      ORDER BY t.last_message_at DESC, t.id DESC
      LIMIT 10
    `),
  );

  // 4. Linked Mika tasks for this customer or thread
  let linkedTasks: ReasoningCustomerDossier['linkedTasks'] = [];
  try {
    const taskRows = rowsOf<{
      id: number;
      task_uid: string;
      site_name: string | null;
      site_domain: string | null;
      kind: string;
      status: string;
      priority: string;
      title: string;
      due_at: Date | string | null;
    }>(
      await tx.execute(sql`
        SELECT
          t.id,
          t.task_uid,
          s.name AS site_name,
          s.domain AS site_domain,
          t.kind,
          t.status,
          t.priority,
          t.title,
          t.due_at
        FROM mika_tasks t
        LEFT JOIN sites s ON s.id = t.site_id
        WHERE t.site_id = ${siteId}
          AND t.status <> 'canceled'
          AND (
            lower(t.customer_email) = ${email}
            ${currentThreadId != null ? sql`OR t.mail_thread_id = ${currentThreadId}` : sql``}
          )
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT 10
      `),
    );
    linkedTasks = taskRows.map((row) => ({
      uid: String(row.task_uid).slice(0, 120),
      taskKey: formatMikaTaskKey(Number(row.id), row.site_name, row.site_domain),
      kind: String(row.kind).slice(0, 50),
      status: String(row.status).slice(0, 50),
      priority: String(row.priority).slice(0, 50),
      title: String(row.title).slice(0, 500),
      dueAt: toIso(row.due_at),
    }));
  } catch {
    // Graceful fallback if mika_tasks migration is not yet applied on an older test DB
    linkedTasks = [];
  }

  return {
    email: email.slice(0, 500),
    revenue: {
      netRevenueCents: grossRevenueCents - refundedCents,
      grossRevenueCents,
      refundedCents,
      chargeCount,
      subscription,
      recentCharges,
    },
    analytics: {
      totalSessions,
      totalPageViews,
      firstSeenAt,
      lastSeenAt,
      country,
      city,
      device,
      acquisition,
      recentPages,
      recentEvents,
    },
    relatedThreads: relatedThreadRows.map((r) => ({
      id: Number(r.id),
      subject: r.subject ? String(r.subject).slice(0, 2_000) : null,
      status: String(r.status).slice(0, 100),
      lastMessageAt: toIso(r.last_message_at) ?? new Date(0).toISOString(),
      hasPendingDraft: Boolean(r.has_draft),
    })),
    linkedTasks,
  };
}
