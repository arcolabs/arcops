import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  inboxThreads,
  productUsers,
  sites,
  stripeCharges,
  stripeCustomers,
  stripeRefunds,
  stripeSubscriptions,
} from '@/db/schema';
import { badRequest, methodNotAllowed, siteNotFound, threadNotFound } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { buildVisibilityRedlines, getSiteFactSheet, type SiteFactSheet } from '@/lib/facts';
import { resolveVerifiedTelegramCustomer } from '@/lib/telegram/customer-links';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// Customer context sidebar + CLI `--with-context` API.
// Supports both Email threads (matched by counterparty email) and Telegram
// threads (strictly gated on `telegram_customer_links.verified = true`).
// Unverified Telegram senders receive zero billing or cross-site thread data.

export function createThreadContextHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    resolveVerifiedTgFn?: typeof resolveVerifiedTelegramCustomer;
    getFactSheetFn?: (db: typeof systemDb, siteId: number) => Promise<SiteFactSheet>;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const resolveVerifiedTg = deps.resolveVerifiedTgFn ?? resolveVerifiedTelegramCustomer;
  const loadFactSheet = deps.getFactSheetFn ?? getSiteFactSheet;
  const verifySite =
    deps.verifySiteAccess ??
    (async (req: any, res: any, siteId: number) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        await tdb.assertSiteInOrg(siteId);
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const { id, threadId } = req.query;
    const siteId = Number(id);
    const numericThreadId = Number(threadId);
    if (
      !Number.isSafeInteger(siteId) ||
      siteId <= 0 ||
      !Number.isSafeInteger(numericThreadId) ||
      numericThreadId <= 0
    ) {
      return badRequest(res, {
        code: 'invalid_ids',
        message: 'Invalid site or thread id.',
      });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    const [site] = await db
      .select({ id: sites.id, name: sites.name, domain: sites.domain })
      .from(sites)
      .where(eq(sites.id, siteId));
    if (!site) return siteNotFound(res, siteId);

    const [thread] = await db
      .select({
        id: inboxThreads.id,
        channel: inboxThreads.channel,
        visibility: inboxThreads.visibility,
        tgUserId: inboxThreads.tgUserId,
        tgUsername: inboxThreads.tgUsername,
        linkedProductUserId: inboxThreads.linkedProductUserId,
        participantEmailsJson: inboxThreads.participantEmailsJson,
      })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, numericThreadId), eq(inboxThreads.siteId, siteId)));
    if (!thread) return threadNotFound(res, numericThreadId);

    const channel = thread.channel === 'telegram' ? 'telegram' : 'email';
    const visibility = thread.visibility === 'public_group' ? 'public_group' : 'private';
    const factSheet = await loadFactSheet(db, siteId);

    let customerEmail: string | null = null;
    let resolvedProductUserId: number | null = thread.linkedProductUserId ?? null;
    let tgVerified: boolean | null = null;
    let matchedCustomers: Array<typeof stripeCustomers.$inferSelect> = [];

    if (channel === 'telegram') {
      if (thread.tgUserId == null) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: false,
          tg_user_id: null,
          tg_username: thread.tgUsername ?? null,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: false,
          }),
        });
      }

      const verifiedLink = await resolveVerifiedTg(db, siteId, thread.tgUserId);
      if (!verifiedLink) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: false,
          tg_user_id: thread.tgUserId,
          tg_username: thread.tgUsername ?? null,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: false,
          }),
        });
      }

      tgVerified = true;
      resolvedProductUserId = verifiedLink.productUserId ?? resolvedProductUserId;
      customerEmail = verifiedLink.email?.trim().toLowerCase() ?? null;

      if (!customerEmail && resolvedProductUserId != null) {
        const [productUser] = await db
          .select({ email: productUsers.email })
          .from(productUsers)
          .where(and(eq(productUsers.siteId, siteId), eq(productUsers.id, resolvedProductUserId)))
          .limit(1);
        if (productUser?.email) {
          customerEmail = productUser.email.trim().toLowerCase();
        }
      }
    } else {
      const participants: string[] = Array.isArray(thread.participantEmailsJson)
        ? (thread.participantEmailsJson as string[])
        : JSON.parse((thread.participantEmailsJson as string) || '[]');
      const siteDomain = site.domain.toLowerCase();
      const counterparties = participants
        .filter((e): e is string => typeof e === 'string')
        .map((e) => e.toLowerCase())
        .filter((e) => !e.endsWith('@' + siteDomain));

      if (counterparties.length === 0) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: null,
          tg_user_id: null,
          tg_username: null,
          customer_matched: false,
          product_user_id: resolvedProductUserId,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: null,
          }),
        });
      }

      customerEmail = counterparties[0];
      for (const email of counterparties) {
        const rows = await db
          .select()
          .from(stripeCustomers)
          .where(
            and(
              eq(stripeCustomers.siteId, siteId),
              sql`LOWER(${stripeCustomers.email}) = ${email}`,
            ),
          )
          .orderBy(asc(stripeCustomers.createdAt));
        if (rows.length > 0) {
          matchedCustomers = rows;
          customerEmail = email;
          break;
        }
      }
    }

    if (matchedCustomers.length === 0 && (customerEmail || resolvedProductUserId != null)) {
      const lookupPredicates: SQL[] = [];
      if (customerEmail) {
        lookupPredicates.push(sql`LOWER(${stripeCustomers.email}) = ${customerEmail}`);
      }
      if (resolvedProductUserId != null) {
        lookupPredicates.push(eq(stripeCustomers.productUserId, resolvedProductUserId));
      }
      if (lookupPredicates.length > 0) {
        matchedCustomers = await db
          .select()
          .from(stripeCustomers)
          .where(
            and(
              eq(stripeCustomers.siteId, siteId),
              lookupPredicates.length === 1 ? lookupPredicates[0]! : or(...lookupPredicates),
            ),
          )
          .orderBy(asc(stripeCustomers.createdAt));
      }
    }

    let stripeInfo: Record<string, unknown> = { matched: false };
    let attribution: Record<string, unknown> | null = null;
    if (matchedCustomers.length > 0) {
      const customerIds = matchedCustomers.map((c) => c.stripeCustomerId);
      const primaryCustomer = matchedCustomers[0]!;
      const [grossRows, refundRows, subscriptionRows] = await Promise.all([
        db
          .select({ total: sql<number>`COALESCE(SUM(${stripeCharges.amountCents}), 0)` })
          .from(stripeCharges)
          .where(
            and(
              eq(stripeCharges.siteId, siteId),
              inArray(stripeCharges.stripeCustomerId, customerIds),
              eq(stripeCharges.status, 'succeeded'),
            ),
          ),
        db
          .select({
            refundTotal: sql<number>`COALESCE(SUM(CASE
            WHEN ${stripeRefunds.kind} = 'refund'
              AND (${stripeRefunds.status} = 'succeeded' OR ${stripeRefunds.status} IS NULL)
            THEN ${stripeRefunds.amountCents} ELSE 0 END), 0)`,
            disputeWithdrawn: sql<number>`COALESCE(SUM(CASE
            WHEN ${stripeRefunds.kind} = 'dispute_withdrawn'
            THEN ${stripeRefunds.amountCents} ELSE 0 END), 0)`,
            disputeReversed: sql<number>`COALESCE(SUM(CASE
            WHEN ${stripeRefunds.kind} = 'dispute_reversed'
            THEN ${stripeRefunds.amountCents} ELSE 0 END), 0)`,
            n: sql<number>`COUNT(*) FILTER (
            WHERE ${stripeRefunds.kind} = 'refund'
              AND (${stripeRefunds.status} = 'succeeded' OR ${stripeRefunds.status} IS NULL)
          )`,
          })
          .from(stripeRefunds)
          .innerJoin(
            stripeCharges,
            and(
              eq(stripeCharges.siteId, stripeRefunds.siteId),
              eq(stripeCharges.stripeChargeId, stripeRefunds.stripeChargeId),
            ),
          )
          .where(
            and(
              eq(stripeRefunds.siteId, Number(id)),
              eq(stripeCharges.siteId, Number(id)),
              inArray(stripeCharges.stripeCustomerId, customerIds),
            ),
          ),
        db
          .select()
          .from(stripeSubscriptions)
          .where(
            and(
              eq(stripeSubscriptions.siteId, siteId),
              inArray(stripeSubscriptions.stripeCustomerId, customerIds),
            ),
          )
          .orderBy(
            sql`CASE WHEN ${stripeSubscriptions.status} IN ('active', 'trialing', 'past_due') THEN 0 ELSE 1 END`,
            desc(stripeSubscriptions.startedAt),
          )
          .limit(1),
      ]);

      const gross = grossRows[0];
      const refund = refundRows[0];
      const sub = subscriptionRows[0];

      const grossTotal = Number(gross?.total ?? 0);
      const refundTotal = Number(refund?.refundTotal ?? 0);
      const disputeWithdrawn = Number(refund?.disputeWithdrawn ?? 0);
      const disputeReversed = Number(refund?.disputeReversed ?? 0);
      const refundCount = Number(refund?.n ?? 0);

      stripeInfo = {
        matched: true,
        customer_id: primaryCustomer.stripeCustomerId,
        customer_ids: customerIds,
        email: primaryCustomer.email ?? customerEmail,
        first_seen: primaryCustomer.createdAt,
        lifetime_gross_cents: grossTotal,
        lifetime_refund_cents: refundTotal,
        lifetime_dispute_withdrawn_cents: disputeWithdrawn,
        lifetime_dispute_reversed_cents: disputeReversed,
        lifetime_net_cents: grossTotal - refundTotal - disputeWithdrawn + disputeReversed,
        refund_count: refundCount,
        subscription: sub
          ? {
              status: sub.status,
              mrr_cents: sub.mrrCents,
              plan_interval: sub.planInterval,
              plan_amount_cents: sub.planAmountCents,
              started_at: sub.startedAt,
              current_period_end: sub.currentPeriodEnd,
              cancel_at_period_end: sub.cancelAtPeriodEnd,
            }
          : null,
      };
      attribution = {
        first: {
          source: primaryCustomer.firstUtmSource,
          medium: primaryCustomer.firstUtmMedium,
          campaign: primaryCustomer.firstUtmCampaign,
          referrer: primaryCustomer.firstReferrerDomain,
          landing: primaryCustomer.firstLandingPath,
        },
        last: {
          source: primaryCustomer.lastUtmSource,
          medium: primaryCustomer.lastUtmMedium,
          campaign: primaryCustomer.lastUtmCampaign,
          referrer: primaryCustomer.lastReferrerDomain,
          landing: primaryCustomer.lastLandingPath,
        },
      };
    }

    const threadMatchFilters: SQL[] = [];
    if (customerEmail) {
      threadMatchFilters.push(
        sql`${inboxThreads.participantEmailsJson} @> ${JSON.stringify([customerEmail])}::jsonb`,
      );
    }
    if (tgVerified === true && thread.tgUserId != null) {
      threadMatchFilters.push(
        and(eq(inboxThreads.channel, 'telegram'), eq(inboxThreads.tgUserId, thread.tgUserId))!,
      );
    }

    const otherThreads =
      threadMatchFilters.length > 0
        ? await db
            .select({
              id: inboxThreads.id,
              channel: inboxThreads.channel,
              subject: inboxThreads.subject,
              status: inboxThreads.status,
              last_message_at: inboxThreads.lastMessageAt,
              site_id: sites.id,
              site_name: sites.name,
              site_domain: sites.domain,
            })
            .from(inboxThreads)
            .innerJoin(sites, eq(sites.id, inboxThreads.siteId))
            .where(
              and(
                threadMatchFilters.length === 1
                  ? threadMatchFilters[0]!
                  : or(...threadMatchFilters),
                ne(inboxThreads.id, numericThreadId),
                isNull(sites.archivedAt),
                eq(sites.orgId, orgId),
              ),
            )
            .orderBy(desc(inboxThreads.lastMessageAt))
            .limit(10)
        : [];

    const customerMatched =
      Boolean(stripeInfo.matched) || resolvedProductUserId != null || tgVerified === true;

    return res.status(200).json({
      channel,
      visibility,
      tg_verified: tgVerified,
      tg_user_id: channel === 'telegram' ? (thread.tgUserId ?? null) : null,
      tg_username: channel === 'telegram' ? (thread.tgUsername ?? null) : null,
      customer_matched: customerMatched,
      product_user_id: resolvedProductUserId,
      counterparty_email: customerEmail,
      stripe: stripeInfo,
      attribution,
      other_threads: otherThreads,
      fact_sheet: factSheet,
      visibility_redlines: buildVisibilityRedlines({
        channel,
        visibility,
        tgVerified,
      }),
    });
  };
}

export const handler = createThreadContextHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  requireFeature: 'unified_inbox',
  allowAgentRuntime: true,
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/context')({
  server: { handlers: allMethods(routeHandler) },
});
