import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import crypto from 'crypto';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { sql } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import {
  stripeCustomers,
  visitorEmails,
  sessions,
  productUsers,
  productUserVisitors,
} from '@/db/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { ApiError, sendApiError } from '@/lib/api-error';

// Retroactive first-touch attribution for Stripe customers that were
// created before the tracker was installed (or before ts.identify started
// firing on the product). We match stripe_customers.email hash ->
// visitor_emails.email_hash within the same site, then inherit UTM from
// the earliest known session of that visitor.
//
// Why email_hash, not raw email: stripe_customers.email and
// visitor_emails.email are both site-scoped, so raw comparison would work
// - but using the hash lets us share one index (idx_visitor_emails_
// site_email_hash) and keeps the query path identical to the cross-site
// /overview dedup logic, which reduces the odds of subtle case-folding
// drift between the two code paths.
//
// Idempotent: only touches customers with first_visitor_id IS NULL.
// Re-running is safe and cheap (no-op on previously-matched rows).
//
// Triggered manually by an operator - writes directly to the source of
// revenue attribution, so we don't want this running on a cron without
// observability. The response body reports how many customers matched
// and how many actually got new attribution (skipped rows = visitor had
// no session we can inherit from).

type BackfillResult = {
  scanned: number;
  matched_email: number;
  attributed: number;
  skipped_no_session: number;
};

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendApiError(
        res,
        new ApiError({
          code: 'method_not_allowed',
          httpStatus: 405,
          message: 'Method not allowed. POST is required.',
          detail: { allow: ['POST'] },
        }),
      );
    }

    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId)) {
      return sendApiError(
        res,
        new ApiError({ code: 'invalid_site_id', httpStatus: 400, message: 'Invalid site id.' }),
      );
    }
    if (!(await siteInRequestOrg(req, siteId))) {
      return sendApiError(
        res,
        new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
      );
    }

    // Each row needs 3 DB round-trips (visitor lookup + earliest session + update);
    // Cloudflare caps origin response at 100s, so we let the caller pick a smaller
    // batch and re-invoke. Default 100 ≈ comfortably under 100s on Neon.
    const limitRaw = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 5000) : 100;

    try {
      const backlog = (await db.execute(sql`
      SELECT stripe_customer_id, email, product_user_id
      FROM stripe_customers
      WHERE site_id = ${siteId}
        AND first_visitor_id IS NULL
        AND (email IS NOT NULL OR product_user_id IS NOT NULL)
      ORDER BY created_at ASC
      LIMIT ${limit}
    `)) as Array<{
        stripe_customer_id: string;
        email: string | null;
        product_user_id: number | null;
      }>;

      const result: BackfillResult = {
        scanned: backlog.length,
        matched_email: 0,
        attributed: 0,
        skipped_no_session: 0,
      };

      for (const row of backlog) {
        const emailHash = row.email
          ? crypto.createHash('sha256').update(row.email.toLowerCase()).digest('hex')
          : null;

        let resolvedVisitorId: string | null = null;

        if (emailHash) {
          const [visitor] = await db
            .select({ visitorId: visitorEmails.visitorId })
            .from(visitorEmails)
            .where(and(eq(visitorEmails.siteId, siteId), eq(visitorEmails.emailHash, emailHash)))
            .orderBy(visitorEmails.firstSeenAt)
            .limit(1);
          if (visitor?.visitorId) {
            resolvedVisitorId = visitor.visitorId;
          }
        }

        if (!resolvedVisitorId && row.product_user_id != null) {
          const [vLink] = await db
            .select({ visitorId: productUserVisitors.visitorId })
            .from(productUserVisitors)
            .where(
              and(
                eq(productUserVisitors.siteId, siteId),
                eq(productUserVisitors.productUserId, row.product_user_id),
              ),
            )
            .orderBy(asc(productUserVisitors.firstSeenAt))
            .limit(1);
          if (vLink?.visitorId) {
            resolvedVisitorId = vLink.visitorId;
          }
        }

        if (!resolvedVisitorId && emailHash) {
          const [userByEmail] = await db
            .select({ id: productUsers.id, firstVisitorId: productUsers.firstVisitorId })
            .from(productUsers)
            .where(and(eq(productUsers.siteId, siteId), eq(productUsers.emailHash, emailHash)))
            .orderBy(asc(productUsers.firstSeenAt))
            .limit(1);
          if (userByEmail?.firstVisitorId) {
            resolvedVisitorId = userByEmail.firstVisitorId;
          } else if (userByEmail?.id) {
            const [vLink] = await db
              .select({ visitorId: productUserVisitors.visitorId })
              .from(productUserVisitors)
              .where(
                and(
                  eq(productUserVisitors.siteId, siteId),
                  eq(productUserVisitors.productUserId, userByEmail.id),
                ),
              )
              .orderBy(asc(productUserVisitors.firstSeenAt))
              .limit(1);
            if (vLink?.visitorId) {
              resolvedVisitorId = vLink.visitorId;
            }
          }
        }

        if (!resolvedVisitorId) continue;
        result.matched_email++;

        // Earliest session for that visitor -> acquisition context.
        const [session] = await db
          .select({
            id: sessions.id,
            utmSource: sessions.utmSource,
            utmMedium: sessions.utmMedium,
            utmCampaign: sessions.utmCampaign,
            referrerDomain: sessions.referrerDomain,
            entryPage: sessions.entryPage,
          })
          .from(sessions)
          .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, resolvedVisitorId)))
          .orderBy(sessions.startedAt)
          .limit(1);

        if (!session) {
          result.skipped_no_session++;
          continue;
        }

        // COALESCE preserves any non-null first_* that might race in from a
        // concurrent customer.updated webhook, even though our WHERE above
        // filtered to NULL. Belt-and-suspenders for the writer concurrency
        // we can't lock around.
        await db
          .update(stripeCustomers)
          .set({
            firstVisitorId: resolvedVisitorId,
            firstSessionId: session.id,
            firstUtmSource: sql`COALESCE(${stripeCustomers.firstUtmSource}, ${session.utmSource})`,
            firstUtmMedium: sql`COALESCE(${stripeCustomers.firstUtmMedium}, ${session.utmMedium})`,
            firstUtmCampaign: sql`COALESCE(${stripeCustomers.firstUtmCampaign}, ${session.utmCampaign})`,
            firstReferrerDomain: sql`COALESCE(${stripeCustomers.firstReferrerDomain}, ${session.referrerDomain})`,
            firstLandingPath: sql`COALESCE(${stripeCustomers.firstLandingPath}, ${session.entryPage})`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(stripeCustomers.siteId, siteId),
              eq(stripeCustomers.stripeCustomerId, row.stripe_customer_id),
              isNull(stripeCustomers.firstVisitorId),
            ),
          );

        result.attributed++;
      }

      // Success-path JSON is unchanged: { scanned, matched_email, attributed, skipped_no_session }.
      return res.status(200).json(result);
    } catch (err) {
      // Previously this had no try/catch - any DB error surfaced as a bare,
      // opaque 5xx. Now the real reason rides in the envelope (detail.error)
      // so the caller can self-diagnose, with the full error logged server-side.
      return sendApiError(res, err, {
        logLabel: 'attribution backfill',
        logContext: { site: siteId, limit },
      });
    }
  },
  { requiredScope: { POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/attribution-backfill')({
  server: { handlers: allMethods(routeHandler) },
});
