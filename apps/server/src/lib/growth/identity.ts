import crypto from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  productAccounts,
  productAccountMembers,
  outboundEvents,
  productUsers,
  productUserVisitors,
  stripeCustomers,
  visitorEmails,
} from '@/db/schema';
import type { DB, DBOrTx } from '@/db/types';
import { emitSiteEvent } from '@/lib/events/emit';
import type { IdentityUpsertInput } from './contracts';

export class GrowthIdentityError extends Error {
  constructor(
    public readonly code: 'stripe_customer_not_found',
    message: string,
  ) {
    super(message);
    this.name = 'GrowthIdentityError';
  }
}

export type ProductIdentityResult = {
  user: {
    id: string;
    email: string | null;
  } | null;
  account: {
    id: string;
    name: string | null;
    plan: string | null;
  } | null;
  membership: {
    role: string | null;
  } | null;
  visitor_linked: boolean;
  stripe_customer_linked: boolean;
};

function normalizeEmail(email: string | null | undefined): string | null {
  return email?.trim().toLowerCase() || null;
}

function emailHash(email: string | null): string | null {
  return email ? crypto.createHash('sha256').update(email).digest('hex') : null;
}

// A signup is announced only while it is fresh: a product reporting an
// account days later (retry backlog, backfill) must not page as a new signup.
export const SIGNUP_ANNOUNCE_WINDOW_MS = 72 * 60 * 60 * 1000;

function parseSignedUpAt(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isRecentSignup(signedUpAt: Date, now: Date): boolean {
  const age = now.getTime() - signedUpAt.getTime();
  return age <= SIGNUP_ANNOUNCE_WINDOW_MS;
}

// A user already announced under the legacy model (or by an earlier trusted
// report) must not be announced again when the site switches models.
async function signupAlreadyAnnounced(
  conn: DBOrTx,
  siteId: number,
  externalId: string,
): Promise<boolean> {
  const [row] = await conn
    .select({ id: outboundEvents.id })
    .from(outboundEvents)
    .where(
      and(
        eq(outboundEvents.siteId, siteId),
        eq(outboundEvents.eventType, 'product.user.created'),
        sql`${outboundEvents.payloadJson}->>'external_id' = ${externalId}`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

function positiveCount(count: unknown): number {
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 1;
}

// Emit product.user.created through emitSiteEvent — the single site-scoped
// write path into the events subsystem. It resolves the owning org from the
// site (endpoint matching stays org-scoped, so no cross-tenant delivery rows
// can expand), degrades to a log line for legacy NULL-org sites, and writes
// the event + expanded deliveries on the passed connection. Payload carries
// safe, useful identifiers only — never traits or sensitive data.
async function emitProductUserCreated(
  conn: DBOrTx,
  siteId: number,
  subject: {
    externalId: string;
    email: string | null;
    visitorId: string | null;
    sessionId: string | null;
    siteUserCount: number;
    signedUpAt: Date | null;
  },
): Promise<void> {
  const data: Record<string, unknown> = {
    external_id: subject.externalId,
    site_user_count: subject.siteUserCount,
  };
  if (subject.signedUpAt) data.signed_up_at = subject.signedUpAt.toISOString();
  if (subject.email) data.email = subject.email;
  if (subject.visitorId) data.visitor_id = subject.visitorId;
  if (subject.sessionId) data.session_id = subject.sessionId;
  await emitSiteEvent(siteId, 'product.user.created', data, conn);
}

// Enforce one global lock order across every identity write path (browser
// identify, tracked events, PostHog webhook, Stripe webhook/backfill/reconcile
// customer pages, and trusted TenantDB upsertGrowthIdentity which calls
// lockSiteInOrg FOR UPDATE first):
//   1. sites(id) row lock (FOR KEY SHARE here; already satisfied if caller
//      holds FOR UPDATE on sites(id), and waits if another tx holds FOR UPDATE)
//   2. per-site advisory lock (pg_advisory_xact_lock)
//   3. product_users / product_accounts / stripe_customers writes + COUNT(*)
export async function acquireProductIdentityLock(
  conn: DBOrTx,
  siteId: number,
  orgId?: string,
): Promise<void> {
  if (typeof (conn as { execute?: unknown }).execute === 'function') {
    await conn.execute(
      orgId
        ? sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${orgId} FOR KEY SHARE`
        : sql`SELECT id FROM sites WHERE id = ${siteId} FOR KEY SHARE`,
    );
    await conn.execute(
      sql`SELECT pg_advisory_xact_lock(${siteId}, hashtext('product.user.created'))`,
    );
  }
}

// The caller owns authorization. Browser claims may create analytics identity
// rows but cannot rewrite an existing profile. Trusted server paths may
// authoritatively replace explicitly supplied descriptive fields.
export async function upsertProductIdentity(
  conn: DBOrTx,
  siteId: number,
  input: IdentityUpsertInput,
  options: { trusted: boolean; allowStripeLink: boolean },
): Promise<ProductIdentityResult> {
  if (
    !('rollback' in conn) &&
    '$client' in conn &&
    typeof (conn as { transaction?: unknown }).transaction === 'function'
  ) {
    return (conn as DB).transaction((tx) => upsertProductIdentityInTx(tx, siteId, input, options));
  }
  return upsertProductIdentityInTx(conn, siteId, input, options);
}

async function upsertProductIdentityInTx(
  conn: DBOrTx,
  siteId: number,
  input: IdentityUpsertInput,
  options: { trusted: boolean; allowStripeLink: boolean },
): Promise<ProductIdentityResult> {
  const now = new Date();
  const normalizedEmail = normalizeEmail(input.user?.email);
  const hashedEmail = emailHash(normalizedEmail);
  let user: {
    id: number;
    externalId: string;
    email: string | null;
    inserted: boolean;
  } | null = null;
  let account: typeof productAccounts.$inferSelect | null = null;
  let membership: typeof productAccountMembers.$inferSelect | null = null;

  if (input.user || input.account || input.stripe_customer_id) {
    await acquireProductIdentityLock(conn, siteId);
  }

  if (input.user) {
    const userUpdate: Record<string, any> = {
      firstVisitorId: sql`COALESCE(${productUsers.firstVisitorId}, excluded.first_visitor_id)`,
      firstSessionId: sql`COALESCE(${productUsers.firstSessionId}, excluded.first_session_id)`,
      lastSeenAt: now,
      updatedAt: now,
    };
    if (options.trusted) {
      if (input.user.email !== undefined) {
        userUpdate.email = normalizedEmail;
        userUpdate.emailHash = hashedEmail;
      }
      if (input.user.traits !== undefined) userUpdate.traits = input.user.traits;
    } else {
      userUpdate.email = sql`COALESCE(${productUsers.email}, excluded.email)`;
      userUpdate.emailHash = sql`COALESCE(${productUsers.emailHash}, excluded.email_hash)`;
      userUpdate.traits = sql`COALESCE(${productUsers.traits}, excluded.traits)`;
    }

    // Read the site's signup model and this user's prior signup record before
    // the write; the per-site identity lock acquired above makes both stable.
    // A product clock running ahead must not record a future signup that
    // could never be announced; clamp it to now.
    const reportedSignedUpAt = options.trusted ? parseSignedUpAt(input.user.signed_up_at) : null;
    const signedUpAt =
      reportedSignedUpAt && reportedSignedUpAt.getTime() > now.getTime() ? now : reportedSignedUpAt;
    const [siteModelRow] = await conn
      .select({ id: productUsers.id })
      .from(productUsers)
      .where(and(eq(productUsers.siteId, siteId), sql`${productUsers.signedUpAt} IS NOT NULL`))
      .limit(1);
    const siteIsServerAuthoritative = Boolean(siteModelRow);
    const [previousRow] = await conn
      .select({ signedUpAt: productUsers.signedUpAt })
      .from(productUsers)
      .where(and(eq(productUsers.siteId, siteId), eq(productUsers.externalId, input.user.id)))
      .limit(1);
    const previousSignedUpAt = previousRow?.signedUpAt ?? null;
    if (signedUpAt !== null) userUpdate.signedUpAt = signedUpAt;

    // RETURNING (xmax = 0) tells us whether this statement inserted a fresh
    // row (true) or took the ON CONFLICT DO UPDATE path (false) — the same
    // idiom as the /api/collect sessions upsert. It is race-free: concurrent
    // inserts of the same (site_id, external_id) serialize on the unique
    // index, and the loser observes the committed row via the update path.
    [user] = await conn
      .insert(productUsers)
      .values({
        siteId,
        externalId: input.user.id,
        email: normalizedEmail,
        emailHash: hashedEmail,
        traits: input.user.traits,
        firstVisitorId: input.visitor_id,
        firstSessionId: input.session_id,
        signedUpAt,
        firstSeenAt: now,
        lastSeenAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [productUsers.siteId, productUsers.externalId],
        set: userUpdate,
      })
      .returning({
        id: productUsers.id,
        externalId: productUsers.externalId,
        email: productUsers.email,
        inserted: sql<boolean>`(xmax = 0)`,
      });
    if (!user) {
      throw new Error('Product user upsert returned no row.');
    }

    // Two signup models, decided per site:
    //
    // * Server-authoritative (issue #515): the product's own server reports
    //   each account with user.signed_up_at through the trusted API. Once any
    //   user on the site carries signed_up_at, the product database is the
    //   source of truth: browser identify never announces a signup, a trusted
    //   call announces one only when it first records a recent signed_up_at
    //   for a user not announced before, and the user number is the count of
    //   accounts the product has reported so far. Old dates (backfill)
    //   never announce anything.
    // * Legacy: the first canonical product_users insert for this (site,
    //   external user) is the signup boundary, and the number is the count of
    //   rows Arcops has seen.
    //
    // Every runtime call site wraps this upsert in a DB transaction and holds
    // the per-site identity lock, so the reads below and the emit commit or
    // roll back atomically with the identity row.
    const recordedSignup = signedUpAt !== null && previousSignedUpAt === null;
    if (siteIsServerAuthoritative || signedUpAt !== null) {
      if (
        recordedSignup &&
        isRecentSignup(signedUpAt!, now) &&
        !(await signupAlreadyAnnounced(conn, siteId, user.externalId))
      ) {
        // The number is the count of accounts the product has reported so far,
        // this one included. Counting by arrival rather than ranking by
        // signed_up_at keeps numbers unique when reports arrive out of order;
        // after backfill the total equals the product database's user count.
        const [rankRow] = await conn
          .select({ count: sql<number>`count(*)::int` })
          .from(productUsers)
          .where(and(eq(productUsers.siteId, siteId), sql`${productUsers.signedUpAt} IS NOT NULL`));
        await emitProductUserCreated(conn, siteId, {
          externalId: user.externalId,
          email: user.email,
          visitorId: input.visitor_id ?? null,
          sessionId: input.session_id ?? null,
          siteUserCount: positiveCount(rankRow?.count),
          signedUpAt,
        });
      }
    } else if (user.inserted) {
      const [countRow] = await conn
        .select({ count: sql<number>`count(*)::int` })
        .from(productUsers)
        .where(eq(productUsers.siteId, siteId));

      await emitProductUserCreated(conn, siteId, {
        externalId: user.externalId,
        email: user.email,
        visitorId: input.visitor_id ?? null,
        sessionId: input.session_id ?? null,
        siteUserCount: positiveCount(countRow?.count),
        signedUpAt: null,
      });
    }

    if (input.visitor_id) {
      await conn
        .insert(productUserVisitors)
        .values({
          siteId,
          productUserId: user.id,
          visitorId: input.visitor_id,
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: [
            productUserVisitors.siteId,
            productUserVisitors.productUserId,
            productUserVisitors.visitorId,
          ],
          set: { lastSeenAt: now },
        });
    }

    if (normalizedEmail && input.visitor_id) {
      await conn
        .insert(visitorEmails)
        .values({
          siteId,
          visitorId: input.visitor_id,
          email: normalizedEmail,
          emailHash: hashedEmail!,
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: [visitorEmails.siteId, visitorEmails.visitorId, visitorEmails.email],
          set: { lastSeenAt: now },
        });
    }
  }

  if (input.account) {
    const accountUpdate: Record<string, any> = {
      firstVisitorId: sql`COALESCE(${productAccounts.firstVisitorId}, excluded.first_visitor_id)`,
      firstSessionId: sql`COALESCE(${productAccounts.firstSessionId}, excluded.first_session_id)`,
      lastSeenAt: now,
      updatedAt: now,
    };
    if (options.trusted) {
      if (input.account.name !== undefined) accountUpdate.name = input.account.name;
      if (input.account.plan !== undefined) accountUpdate.plan = input.account.plan;
      if (input.account.traits !== undefined) accountUpdate.traits = input.account.traits;
    } else {
      accountUpdate.name = sql`COALESCE(${productAccounts.name}, excluded.name)`;
      accountUpdate.plan = sql`COALESCE(${productAccounts.plan}, excluded.plan)`;
      accountUpdate.traits = sql`COALESCE(${productAccounts.traits}, excluded.traits)`;
    }

    [account] = await conn
      .insert(productAccounts)
      .values({
        siteId,
        externalId: input.account.id,
        name: input.account.name,
        plan: input.account.plan,
        traits: input.account.traits,
        firstVisitorId: input.visitor_id,
        firstSessionId: input.session_id,
        firstSeenAt: now,
        lastSeenAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [productAccounts.siteId, productAccounts.externalId],
        set: accountUpdate,
      })
      .returning();
  }

  if (user && account) {
    const membershipRole = options.trusted
      ? input.account?.role !== undefined
        ? input.account.role
        : sql`${productAccountMembers.role}`
      : sql`COALESCE(${productAccountMembers.role}, excluded.role)`;
    [membership] = await conn
      .insert(productAccountMembers)
      .values({
        siteId,
        accountId: account.id,
        userId: user.id,
        role: input.account?.role,
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: [
          productAccountMembers.siteId,
          productAccountMembers.accountId,
          productAccountMembers.userId,
        ],
        set: {
          role: membershipRole,
          lastSeenAt: now,
        },
      })
      .returning();
  }

  let stripeCustomerLinked = false;
  if (input.stripe_customer_id) {
    if (!options.allowStripeLink) {
      throw new Error('Untrusted identity input cannot bind a Stripe customer.');
    }
    const [linked] = await conn
      .update(stripeCustomers)
      .set({
        productUserId: user?.id ?? sql`${stripeCustomers.productUserId}`,
        productAccountId: account?.id ?? sql`${stripeCustomers.productAccountId}`,
        updatedAt: now,
      })
      .where(
        and(
          eq(stripeCustomers.siteId, siteId),
          eq(stripeCustomers.stripeCustomerId, input.stripe_customer_id),
        ),
      )
      .returning({ id: stripeCustomers.id });
    if (!linked) {
      throw new GrowthIdentityError(
        'stripe_customer_not_found',
        'Stripe customer is not present yet. Run Stripe backfill or retry after its webhook arrives.',
      );
    }
    stripeCustomerLinked = true;
  }

  return {
    user: user ? { id: user.externalId, email: user.email } : null,
    account: account ? { id: account.externalId, name: account.name, plan: account.plan } : null,
    membership: membership ? { role: membership.role } : null,
    visitor_linked: Boolean(user && input.visitor_id),
    stripe_customer_linked: stripeCustomerLinked,
  };
}

export async function resolveEventIdentity(
  conn: DBOrTx,
  siteId: number,
  input: {
    visitorId: string;
    userExternalId?: string;
    accountExternalId?: string;
  },
): Promise<{ productUserId: number | null; productAccountId: number | null }> {
  let productUserId: number | null = null;
  let productAccountId: number | null = null;

  if (input.userExternalId) {
    const [row] = await conn
      .select({ id: productUsers.id })
      .from(productUsers)
      .where(
        and(eq(productUsers.siteId, siteId), eq(productUsers.externalId, input.userExternalId)),
      )
      .limit(1);
    productUserId = row?.id ?? null;
  }

  if (productUserId == null) {
    const [row] = await conn
      .select({ id: productUserVisitors.productUserId })
      .from(productUserVisitors)
      .where(
        and(
          eq(productUserVisitors.siteId, siteId),
          eq(productUserVisitors.visitorId, input.visitorId),
        ),
      )
      .orderBy(desc(productUserVisitors.lastSeenAt))
      .limit(1);
    productUserId = row?.id ?? null;
  }

  if (input.accountExternalId) {
    const [row] = await conn
      .select({ id: productAccounts.id })
      .from(productAccounts)
      .where(
        and(
          eq(productAccounts.siteId, siteId),
          eq(productAccounts.externalId, input.accountExternalId),
        ),
      )
      .limit(1);
    productAccountId = row?.id ?? null;
  }

  if (productAccountId == null && productUserId != null) {
    const rows = await conn
      .select({ id: productAccountMembers.accountId })
      .from(productAccountMembers)
      .where(
        and(
          eq(productAccountMembers.siteId, siteId),
          eq(productAccountMembers.userId, productUserId),
        ),
      )
      .orderBy(desc(productAccountMembers.lastSeenAt))
      .limit(2);
    // A user may belong to multiple accounts. Without an explicit account ID
    // only infer the account when membership is unambiguous.
    productAccountId = rows.length === 1 ? rows[0].id : null;
  }

  return { productUserId, productAccountId };
}
