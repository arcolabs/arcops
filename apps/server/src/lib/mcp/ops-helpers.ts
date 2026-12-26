import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { inboxDrafts, inboxThreads, sites } from '@/db/schema';
import { parseDateRange, previousPeriod } from '@/lib/analytics';
import { getBingSearchSnapshot } from '@/lib/bing';
import { queryCustomerDossier } from '@/lib/customer-dossier';
import type {
  PortfolioOverviewPayload,
  PortfolioOverviewSummary,
  PortfolioPendingApprovalItem,
} from '@/lib/db/portfolio-overview';
import { systemDb, TenantDB, TenantError } from '@/lib/db/tenant';
import { resolveSiteForbiddenTerms } from '@/lib/facts';
import { getThread } from '@/lib/inbox';
import {
  checkInboxOutboundSafety,
  type InboxChannel,
  type InboxOutboundSafetyResult,
  type InboxVisibility,
} from '@/lib/inbox-safety';
import { formatMikaDraftEnvelope, parseMikaDraftBody } from '@/lib/mika-draft-body';
import { resolveTelegramThreadSafetyContext } from '@/lib/telegram/safety-context';
import { utcDayKey } from '@/lib/utc-day';
import { truncateText } from './compliance';

const MAX_OPS_PULSE_APPROVALS = 20;
const MAX_OPS_PULSE_DRAFT_CHARS = 4_000;
const MAX_OPS_PULSE_INBOUND_CHARS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type OpsPulsePendingApprovalItem = PortfolioPendingApprovalItem & {
  draft_body_truncated: boolean;
  draft_body_sha256: string;
};

export type OpsPulseSummary = Omit<
  PortfolioOverviewSummary,
  'online_runtimes' | 'total_runtimes'
> & {
  online_runtimes: number | null;
  total_runtimes: number | null;
};

export type OpsPulsePayload = Omit<PortfolioOverviewPayload, 'summary' | 'pending_approvals'> & {
  generated_at: string;
  summary: OpsPulseSummary;
  pending_approvals: OpsPulsePendingApprovalItem[];
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export type OpsPulseDeps = {
  db?: typeof systemDb;
  getThreadFn?: typeof getThread;
  queryCustomerDossierFn?: typeof queryCustomerDossier;
  getBingSearchSnapshotFn?: (
    siteId: number,
    window: Parameters<typeof getBingSearchSnapshot>[1],
  ) => Promise<Awaited<ReturnType<typeof getBingSearchSnapshot>> | null>;
  resolveTelegramThreadSafetyContextFn?: typeof resolveTelegramThreadSafetyContext;
  resolveSiteForbiddenTermsFn?: typeof resolveSiteForbiddenTerms;
};

export function utcWindowBounds(
  days: number,
  now: Date = new Date(),
): {
  from: string;
  toExclusive: string;
  previousFrom: string;
  previousToExclusive: string;
} {
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const toExclusiveDate = new Date(todayUtc.getTime() + DAY_MS);
  const fromDate = new Date(toExclusiveDate.getTime() - days * DAY_MS);
  const prevToExclusiveDate = new Date(fromDate.getTime());
  const prevFromDate = new Date(prevToExclusiveDate.getTime() - days * DAY_MS);
  return {
    from: utcDayKey(fromDate),
    toExclusive: utcDayKey(toExclusiveDate),
    previousFrom: utcDayKey(prevFromDate),
    previousToExclusive: utcDayKey(prevToExclusiveDate),
  };
}

function capApproval(item: PortfolioPendingApprovalItem): OpsPulsePendingApprovalItem {
  const fullBody = item.draft_body ?? '';
  const draftBodyTruncated = fullBody.length > MAX_OPS_PULSE_DRAFT_CHARS;
  return {
    ...item,
    draft_preview: truncateText(item.draft_preview, 180),
    draft_body: truncateText(fullBody, MAX_OPS_PULSE_DRAFT_CHARS),
    draft_body_truncated: draftBodyTruncated,
    draft_body_sha256: sha256Hex(fullBody),
    investigation_summary: item.investigation_summary
      ? truncateText(item.investigation_summary, 500)
      : null,
    latest_inbound_text: item.latest_inbound_text
      ? truncateText(item.latest_inbound_text, MAX_OPS_PULSE_INBOUND_CHARS)
      : null,
  };
}

export async function buildOpsPulsePayload(
  tdb: TenantDB,
  opts: {
    siteId?: number | null;
    siteConstraints?: number[] | null;
  } = {},
): Promise<OpsPulsePayload> {
  const raw = await tdb.getWorkspacePortfolioOverview(new Date());
  const allowedIds =
    opts.siteId != null
      ? new Set([opts.siteId])
      : opts.siteConstraints && opts.siteConstraints.length > 0
        ? new Set(opts.siteConstraints)
        : null;

  const products = allowedIds ? raw.products.filter((p) => allowedIds.has(p.id)) : raw.products;

  const pendingApprovals = (
    allowedIds
      ? raw.pending_approvals.filter((a) => allowedIds.has(a.site_id))
      : raw.pending_approvals
  )
    .slice(0, MAX_OPS_PULSE_APPROVALS)
    .map(capApproval);

  const summary: OpsPulseSummary = allowedIds
    ? {
        total_products: products.length,
        net_revenue_30d_cents: products.reduce((sum, p) => sum + p.net_revenue_30d_cents, 0),
        gross_revenue_30d_cents: products.reduce((sum, p) => sum + p.gross_revenue_30d_cents, 0),
        mrr_cents: products.reduce((sum, p) => sum + p.mrr_cents, 0),
        charge_count_30d: products.reduce((sum, p) => sum + p.charge_count_30d, 0),
        unread_threads: products.reduce((sum, p) => sum + p.unread_threads, 0),
        open_threads: products.reduce((sum, p) => sum + p.open_threads, 0),
        pending_approvals_count: products.reduce((sum, p) => sum + p.pending_approvals, 0),
        open_issues_count: products.reduce((sum, p) => sum + p.open_issues_count, 0),
        critical_issues_count: products.reduce((sum, p) => sum + p.critical_issues_count, 0),
        in_progress_issues_count: 0,
        verifying_issues_count: 0,
        online_runtimes: null,
        total_runtimes: null,
      }
    : raw.summary;

  return {
    generated_at: new Date().toISOString(),
    summary,
    products,
    pending_approvals: pendingApprovals,
  };
}

export function formatOpsPulseSummaryText(payload: OpsPulsePayload): string {
  const { summary, products, pending_approvals } = payload;
  const lines: string[] = [
    `Portfolio Ops Pulse (${summary.total_products} product${summary.total_products === 1 ? '' : 's'})`,
    `- Net revenue (30d): ${(summary.net_revenue_30d_cents / 100).toFixed(2)} USD (${summary.charge_count_30d} charges)`,
    `- Monthly recurring: ${(summary.mrr_cents / 100).toFixed(2)} USD`,
    `- Open support threads: ${summary.open_threads} (${summary.unread_threads} unread)`,
    `- Pending approval drafts: ${summary.pending_approvals_count}`,
    `- Open issues: ${summary.open_issues_count} (${summary.critical_issues_count} critical)`,
  ];
  if (products.length > 0) {
    lines.push('', 'Products:');
    for (const p of products.slice(0, 12)) {
      lines.push(
        `- #${p.id} ${p.name} (${p.domain}): ${p.visitors_7d} visitors/7d, ${(p.net_revenue_30d_cents / 100).toFixed(2)} net/30d, ${p.gsc_clicks_30d} search clicks/30d, ${p.pending_approvals} pending draft${p.pending_approvals === 1 ? '' : 's'}`,
      );
    }
  }
  if (pending_approvals.length > 0) {
    lines.push('', 'Pending approval drafts:');
    for (const d of pending_approvals.slice(0, 5)) {
      lines.push(
        `- Draft #${d.draft_id} on thread #${d.thread_id} (${d.site_name}, ${d.channel}): ${truncateText(d.draft_preview, 100)}`,
      );
    }
  }
  return lines.join('\n');
}

export async function buildProductMetrics(
  tdb: TenantDB,
  siteId: number,
  period: '24h' | '7d' | '30d' | '90d' = '30d',
) {
  await tdb.assertSiteInOrg(siteId);
  const site = (await tdb.siteWithSignals(siteId)) as {
    id: number;
    name: string;
    domain: string;
    has_stripe?: boolean;
    has_gsc?: boolean;
  } | null;
  if (!site) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const range = parseDateRange({ period });
  const days = period === '24h' ? 1 : period === '7d' ? 7 : period === '90d' ? 90 : 30;
  const bounds =
    period === '24h'
      ? (() => {
          const fromMs = new Date(range.fromDt).getTime();
          const toMs = new Date(range.toDt).getTime();
          const spanMs = Math.max(1_000, toMs - fromMs);
          return {
            from: range.fromDt,
            toExclusive: range.toDt,
            previousFrom: new Date(fromMs - spanMs).toISOString(),
            previousToExclusive: range.fromDt,
          };
        })()
      : utcWindowBounds(days);
  const revenueFrom = period === '24h' ? range.fromDt : `${bounds.from}T00:00:00.000Z`;
  const revenueTo = period === '24h' ? range.toDt : `${bounds.toExclusive}T00:00:00.000Z`;

  const [sessionRows, sparkRows, mrrRows, chargeRows, refundRows, churnRows, lastChargeRows] =
    await Promise.all([
      tdb.sessionAggregatesByRange([siteId], bounds),
      tdb.visitorSparklineByRange([siteId], {
        from: bounds.from,
        toExclusive: bounds.toExclusive,
      }),
      tdb.mrrBySite([siteId]),
      tdb.mtdChargesBySite([siteId], revenueFrom, revenueTo),
      tdb.mtdRefundsBySite([siteId], revenueFrom, revenueTo),
      tdb.churnBySite([siteId], revenueFrom, revenueTo),
      tdb.lastChargeBySite([siteId]),
    ]);

  const sess = (sessionRows[0] ?? {}) as Record<string, unknown>;
  const mrr = (mrrRows[0] ?? {}) as Record<string, unknown>;
  const charges = (chargeRows[0] ?? {}) as Record<string, unknown>;
  const refunds = (refundRows[0] ?? {}) as Record<string, unknown>;
  const churn = (churnRows[0] ?? {}) as Record<string, unknown>;
  const lastCharge = (lastChargeRows[0] ?? {}) as Record<string, unknown>;

  const visitors = Number(sess.visitors_now ?? 0);
  const visitorsPrev = Number(sess.visitors_prev ?? 0);
  const sessions = Number(sess.sessions_now ?? 0);
  const pageviews = Number(sess.pageviews_now ?? 0);
  const grossCents = Number(charges.gross_cents ?? 0);
  const refundCents = Number(refunds.refund_cents ?? 0);
  const disputeWithdrawnCents = Number(refunds.dispute_withdrawn_cents ?? 0);
  const disputeReversedCents = Number(refunds.dispute_reversed_cents ?? 0);
  const netCents = grossCents - refundCents - disputeWithdrawnCents + disputeReversedCents;
  const activeAtStart = Number(churn.active_at_start ?? 0);
  const canceledInWindow = Number(churn.canceled_this_month ?? 0);

  return {
    product: {
      id: site.id,
      name: site.name,
      domain: site.domain,
      has_payments: Boolean(site.has_stripe),
      has_search_console: Boolean(site.has_gsc),
    },
    period,
    window: { from: range.from, to: range.to },
    traffic: {
      visitors,
      visitors_prev: visitorsPrev,
      visitors_delta_ratio:
        visitorsPrev > 0 ? (visitors - visitorsPrev) / visitorsPrev : visitors > 0 ? 1 : 0,
      sessions,
      sessions_prev: Number(sess.sessions_prev ?? 0),
      pageviews,
      pageviews_prev: Number(sess.pageviews_prev ?? 0),
      engaged_sessions: Number(sess.engaged_sessions_now ?? 0),
      avg_duration_seconds: Math.round(Number(sess.avg_duration_now ?? 0)),
      last_event_at: sess.last_at ?? null,
      daily_visitors: sparkRows.map((row) => ({
        date: row.d instanceof Date ? utcDayKey(row.d) : String(row.d).slice(0, 10),
        visitors: Number(row.v ?? 0),
      })),
    },
    revenue: {
      currency: 'USD',
      gross_cents: grossCents,
      refund_cents: refundCents,
      dispute_withdrawn_cents: disputeWithdrawnCents,
      dispute_reversed_cents: disputeReversedCents,
      net_cents: netCents,
      charge_count: Number(charges.charge_count ?? 0),
      mrr_committed_cents: Number(mrr.committed_cents ?? 0),
      mrr_past_due_cents: Number(mrr.past_due_cents ?? 0),
      mrr_trialing_cents: Number(mrr.trialing_cents ?? 0),
      active_recurring_count: Number(mrr.active_subs ?? 0),
      churn_rate: activeAtStart > 0 ? canceledInWindow / activeAtStart : 0,
      last_charge_at: lastCharge.last_charge_at ?? null,
    },
  };
}

export async function buildSearchHealth(
  tdb: TenantDB,
  siteId: number,
  days = 30,
  deps: Pick<OpsPulseDeps, 'getBingSearchSnapshotFn'> = {},
) {
  await tdb.assertSiteInOrg(siteId);
  const bounds = utcWindowBounds(days);
  const range = parseDateRange({ days: String(days) });
  const prev = previousPeriod(range);
  const bingFn = deps.getBingSearchSnapshotFn ?? getBingSearchSnapshot;

  const [gscOverview, seoAuditSnapshot, organicOpportunities, bingSnapshot] = await Promise.all([
    tdb.gscEvidenceOverview30d(siteId, bounds).catch(() => null),
    tdb
      .seoAudit(siteId)
      .get()
      .catch(() => null),
    tdb.listOrganicOpportunities(siteId, 'active').catch(() => []),
    bingFn(siteId, {
      current: { fromDt: range.fromDt, toDt: range.toDt },
      previous: prev,
    }).catch(() => null),
  ]);

  return {
    siteId,
    window_days: days,
    window: { from: bounds.from, toExclusive: bounds.toExclusive },
    google_search_console: gscOverview,
    bing: bingSnapshot,
    seo_audit: seoAuditSnapshot
      ? {
          fetchedAt: seoAuditSnapshot.fetchedAt,
          rankedKeywordsTotal: seoAuditSnapshot.rankedKeywordsTotal,
          referringDomains: seoAuditSnapshot.referringDomains,
          backlinks: seoAuditSnapshot.backlinks,
          brokenBacklinks: seoAuditSnapshot.brokenBacklinks,
          domainRank: seoAuditSnapshot.domainRank,
          findings: seoAuditSnapshot.findings.slice(0, 20),
          aiCrawlers: seoAuditSnapshot.technical?.aiCrawlers ?? [],
        }
      : null,
    organic_opportunities: Array.isArray(organicOpportunities)
      ? organicOpportunities.slice(0, 20)
      : [],
  };
}

export async function buildSupportThreadResult(
  tdb: TenantDB,
  siteId: number,
  threadId: number,
  includeCustomerDossier: boolean,
  deps: Pick<OpsPulseDeps, 'db' | 'getThreadFn' | 'queryCustomerDossierFn'> = {},
) {
  await tdb.assertSiteInOrg(siteId);
  const getThreadFn = deps.getThreadFn ?? getThread;
  const result = await getThreadFn(siteId, threadId);
  if (!result) return null;

  if (!includeCustomerDossier) {
    const { customer_dossier: _omit, ...rest } = result;
    return rest;
  }

  let customerDossier = result.customer_dossier ?? null;
  if (!customerDossier) {
    const inbound = result.messages.find((m) => m.direction === 'inbound');
    const tgUserIdRaw = (result.thread as { tg_user_id?: number | string | null }).tg_user_id;
    const tgUserId = tgUserIdRaw != null ? Number(tgUserIdRaw) : null;
    if (inbound?.from_email || (tgUserId != null && Number.isSafeInteger(tgUserId))) {
      try {
        const queryDossierFn = deps.queryCustomerDossierFn ?? queryCustomerDossier;
        customerDossier = await queryDossierFn(deps.db ?? systemDb, {
          siteId,
          senderEmail: inbound?.from_email ?? null,
          tgUserId: tgUserId != null && Number.isSafeInteger(tgUserId) ? tgUserId : null,
          currentThreadId: threadId,
        });
      } catch {
        customerDossier = null;
      }
    }
  }

  return {
    ...result,
    customer_dossier: customerDossier,
  };
}

export type CreateSafeDraftResult =
  | {
      ok: true;
      draft: {
        id: number;
        siteId: number;
        threadId: number;
        approvalStatus: string;
        source: string;
        safetyFlags: string[];
        createdAt: string;
      };
    }
  | {
      ok: false;
      code: 'thread_not_found' | 'outbound_safety_blocked';
      message: string;
      safety?: InboxOutboundSafetyResult;
    };

export async function createSafeSupportDraft(
  tdb: TenantDB,
  input: {
    siteId: number;
    threadId: number;
    bodyText: string;
    investigationSummary?: string;
    authorLegacyUserId: number | null;
  },
  deps: Pick<
    OpsPulseDeps,
    'db' | 'resolveTelegramThreadSafetyContextFn' | 'resolveSiteForbiddenTermsFn'
  > = {},
): Promise<CreateSafeDraftResult> {
  await tdb.assertSiteInOrg(input.siteId);
  const dbHandle = deps.db ?? systemDb;

  const [siteRow] = await dbHandle
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, tdb.orgId)))
    .limit(1);
  if (!siteRow) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const [threadRow] = await dbHandle
    .select({
      id: inboxThreads.id,
      channel: inboxThreads.channel,
      visibility: inboxThreads.visibility,
      tgBotId: inboxThreads.tgBotId,
      tgUsername: inboxThreads.tgUsername,
    })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
    .limit(1);
  if (!threadRow) {
    return {
      ok: false,
      code: 'thread_not_found',
      message: 'Support thread not found for this product.',
    };
  }

  const resolveTg = deps.resolveTelegramThreadSafetyContextFn ?? resolveTelegramThreadSafetyContext;
  const tgSafetyCtx =
    threadRow.channel === 'telegram'
      ? await resolveTg(dbHandle, {
          siteId: input.siteId,
          threadId: input.threadId,
          tgBotId: threadRow.tgBotId ?? null,
          tgUsername: threadRow.tgUsername ?? null,
        })
      : null;
  const resolveForbidden = deps.resolveSiteForbiddenTermsFn ?? resolveSiteForbiddenTerms;
  const forbiddenTerms = await resolveForbidden(
    dbHandle,
    input.siteId,
    tgSafetyCtx?.forbiddenTerms,
  );

  // Scan the customer-visible reply text BEFORE adding the internal investigation marker.
  const safety = checkInboxOutboundSafety({
    body: input.bodyText,
    channel: (threadRow.channel as InboxChannel) ?? 'email',
    visibility: (threadRow.visibility as InboxVisibility) ?? 'private',
    siteDomain: siteRow.domain,
    tgUsername: threadRow.tgUsername,
    allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
    forbiddenTerms,
  });

  if (safety.blocked) {
    return {
      ok: false,
      code: 'outbound_safety_blocked',
      message: 'Draft blocked by outbound safety guardrails.',
      safety,
    };
  }

  const storedBody = input.investigationSummary?.trim()
    ? formatMikaDraftEnvelope(input.investigationSummary, input.bodyText)
    : input.bodyText.trim();

  // inbox_drafts_source_ck only allows ('human', 'agent_daemon', 'cli').
  const [created] = await dbHandle
    .insert(inboxDrafts)
    .values({
      siteId: input.siteId,
      threadId: input.threadId,
      authorUserId: input.authorLegacyUserId,
      bodyText: storedBody,
      source: 'cli',
      approvalStatus: 'pending_approval',
      safetyFlagsJson: [],
    })
    .returning();

  return {
    ok: true,
    draft: {
      id: created!.id,
      siteId: created!.siteId,
      threadId: created!.threadId,
      approvalStatus: created!.approvalStatus,
      source: created!.source,
      safetyFlags: [],
      createdAt: created!.createdAt.toISOString(),
    },
  };
}

export type ManagePendingDraftResult =
  | {
      ok: true;
      draftId: number;
      approvalStatus: string;
      updatedBody: boolean;
    }
  | {
      ok: false;
      code:
        | 'draft_not_found'
        | 'draft_already_sent'
        | 'draft_conflict'
        | 'body_text_required'
        | 'outbound_safety_blocked';
      message: string;
      safety?: InboxOutboundSafetyResult;
    };

/**
 * App-only pending draft manager. Allows editing or discarding pending drafts
 * with optimistic concurrency protection; never approves or sends outbound
 * messages over OAuth.
 */
export async function managePendingSupportDraft(
  tdb: TenantDB,
  input: {
    siteId: number;
    threadId: number;
    draftId: number;
    action: 'edit' | 'reject';
    bodyText?: string;
    expectedBodySha256?: string;
    actorEmail?: string | null;
  },
  deps: Pick<
    OpsPulseDeps,
    'db' | 'resolveTelegramThreadSafetyContextFn' | 'resolveSiteForbiddenTermsFn'
  > = {},
): Promise<ManagePendingDraftResult> {
  await tdb.assertSiteInOrg(input.siteId);
  const dbHandle = deps.db ?? systemDb;

  const [siteRow] = await dbHandle
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, tdb.orgId)))
    .limit(1);
  if (!siteRow) {
    throw new TenantError(404, 'not_found', 'Product not found.');
  }

  const [threadRow] = await dbHandle
    .select({
      id: inboxThreads.id,
      channel: inboxThreads.channel,
      visibility: inboxThreads.visibility,
      tgBotId: inboxThreads.tgBotId,
      tgUsername: inboxThreads.tgUsername,
    })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
    .limit(1);
  if (!threadRow) {
    return { ok: false, code: 'draft_not_found', message: 'Draft thread not found.' };
  }

  const [draftRow] = await dbHandle
    .select()
    .from(inboxDrafts)
    .where(
      and(
        eq(inboxDrafts.id, input.draftId),
        eq(inboxDrafts.threadId, input.threadId),
        eq(inboxDrafts.siteId, input.siteId),
        eq(inboxDrafts.approvalStatus, 'pending_approval'),
        isNull(inboxDrafts.sentAt),
      ),
    )
    .limit(1);
  if (!draftRow) {
    return { ok: false, code: 'draft_not_found', message: 'Pending draft not found.' };
  }

  const parsedExisting = parseMikaDraftBody(draftRow.bodyText);
  if (input.expectedBodySha256) {
    const rawHash = sha256Hex(draftRow.bodyText);
    const bodyHash = sha256Hex(parsedExisting.bodyText);
    if (input.expectedBodySha256 !== rawHash && input.expectedBodySha256 !== bodyHash) {
      return {
        ok: false,
        code: 'draft_conflict',
        message: 'Draft was updated by another operator. Refresh before applying changes.',
      };
    }
  }

  if (input.action === 'reject') {
    const updatedRows = await dbHandle
      .update(inboxDrafts)
      .set({ approvalStatus: 'rejected' })
      .where(
        and(
          eq(inboxDrafts.id, draftRow.id),
          eq(inboxDrafts.threadId, input.threadId),
          eq(inboxDrafts.siteId, input.siteId),
          eq(inboxDrafts.approvalStatus, 'pending_approval'),
          eq(inboxDrafts.bodyText, draftRow.bodyText),
          isNull(inboxDrafts.sentAt),
        ),
      )
      .returning({ id: inboxDrafts.id });
    if (updatedRows.length === 0) {
      return {
        ok: false,
        code: 'draft_conflict',
        message: 'Draft state changed before rejection completed. Refresh and try again.',
      };
    }
    return {
      ok: true,
      draftId: draftRow.id,
      approvalStatus: 'rejected',
      updatedBody: false,
    };
  }

  const candidateBody = input.bodyText?.trim() ?? '';
  if (!candidateBody) {
    return {
      ok: false,
      code: 'body_text_required',
      message: 'Draft reply text is required.',
    };
  }

  const resolveTg = deps.resolveTelegramThreadSafetyContextFn ?? resolveTelegramThreadSafetyContext;
  const tgSafetyCtx =
    threadRow.channel === 'telegram'
      ? await resolveTg(dbHandle, {
          siteId: input.siteId,
          threadId: input.threadId,
          tgBotId: threadRow.tgBotId ?? null,
          tgUsername: threadRow.tgUsername ?? null,
        })
      : null;
  const resolveForbidden = deps.resolveSiteForbiddenTermsFn ?? resolveSiteForbiddenTerms;
  const forbiddenTerms = await resolveForbidden(
    dbHandle,
    input.siteId,
    tgSafetyCtx?.forbiddenTerms,
  );

  const safety = checkInboxOutboundSafety({
    body: candidateBody,
    channel: (threadRow.channel as InboxChannel) ?? 'email',
    visibility: (threadRow.visibility as InboxVisibility) ?? 'private',
    siteDomain: siteRow.domain,
    tgUsername: threadRow.tgUsername,
    allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
    forbiddenTerms,
  });

  if (safety.blocked) {
    return {
      ok: false,
      code: 'outbound_safety_blocked',
      message: 'Draft blocked by outbound safety guardrails.',
      safety,
    };
  }

  const storedBody = parsedExisting.investigationSummary
    ? formatMikaDraftEnvelope(parsedExisting.investigationSummary, candidateBody)
    : candidateBody;
  const updatedRows = await dbHandle
    .update(inboxDrafts)
    .set({ bodyText: storedBody, bodyHtml: null, safetyFlagsJson: [] })
    .where(
      and(
        eq(inboxDrafts.id, draftRow.id),
        eq(inboxDrafts.threadId, input.threadId),
        eq(inboxDrafts.siteId, input.siteId),
        eq(inboxDrafts.approvalStatus, 'pending_approval'),
        eq(inboxDrafts.bodyText, draftRow.bodyText),
        isNull(inboxDrafts.sentAt),
      ),
    )
    .returning({ id: inboxDrafts.id });
  if (updatedRows.length === 0) {
    return {
      ok: false,
      code: 'draft_conflict',
      message: 'Draft state changed before edit completed. Refresh and try again.',
    };
  }
  return {
    ok: true,
    draftId: draftRow.id,
    approvalStatus: 'pending_approval',
    updatedBody: true,
  };
}
