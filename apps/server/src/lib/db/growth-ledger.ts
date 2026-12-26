// src/lib/db/growth-ledger.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).

import { translateSchemaDrift } from './internal';
import type { TenantScope } from './internal';
import type { IdentityUpsertInput } from '@/lib/growth/contracts';
import { upsertProductIdentity } from '@/lib/growth/identity';
import { sql } from 'drizzle-orm';

export type GrowthReplayKey = { key: string; fingerprint: string };

// ── Product identity (t.js identify + server identity upsert) ────────────

export async function upsertGrowthIdentity(
  ctx: TenantScope,
  siteId: number,
  input: IdentityUpsertInput,
) {
  await ctx.assertSiteInOrg(siteId);
  try {
    return await ctx.db.transaction(async (tx) => {
      await ctx.lockSiteInOrg(tx, siteId);
      return upsertProductIdentity(tx, siteId, input, { trusted: true, allowStripeLink: true });
    });
  } catch (err: any) {
    translateSchemaDrift(err);
  }
}

export async function growthIdentityOverview(ctx: TenantScope, siteId: number) {
  await ctx.assertSiteInOrg(siteId);
  const [coverage] = await ctx.exec<{
    users: number;
    accounts: number;
    memberships: number;
    linked_visitors: number;
    stripe_customers: number;
    linked_stripe_customers: number;
    identified_events: number;
    total_events: number;
    last_identified_at: Date | null;
    last_event_at: Date | null;
  }>(sql`
    SELECT
      (SELECT count(*)::int FROM product_users WHERE site_id = ${siteId}) AS users,
      (SELECT count(*)::int FROM product_accounts WHERE site_id = ${siteId}) AS accounts,
      (SELECT count(*)::int FROM product_account_members WHERE site_id = ${siteId}) AS memberships,
      (SELECT count(DISTINCT visitor_id)::int FROM product_user_visitors
        WHERE site_id = ${siteId}) AS linked_visitors,
      (SELECT count(*)::int FROM stripe_customers WHERE site_id = ${siteId}) AS stripe_customers,
      (SELECT count(*)::int FROM stripe_customers
        WHERE site_id = ${siteId}
          AND (product_user_id IS NOT NULL OR product_account_id IS NOT NULL)
      ) AS linked_stripe_customers,
      (SELECT count(*)::int FROM events
        WHERE site_id = ${siteId}
          AND (product_user_id IS NOT NULL OR product_account_id IS NOT NULL)
      ) AS identified_events,
      (SELECT count(*)::int FROM events WHERE site_id = ${siteId}) AS total_events,
      GREATEST(
        (SELECT max(last_seen_at) FROM product_users WHERE site_id = ${siteId}),
        (SELECT max(last_seen_at) FROM product_accounts WHERE site_id = ${siteId})
      ) AS last_identified_at,
      (SELECT max(timestamp) FROM events WHERE site_id = ${siteId}) AS last_event_at
  `);
  const recentUsers = await ctx.exec<{
    external_id: string;
    email: string | null;
    account_count: number;
    visitor_count: number;
    last_seen_at: Date;
  }>(sql`
    SELECT
      pu.external_id,
      pu.email,
      count(DISTINCT pam.account_id)::int AS account_count,
      count(DISTINCT puv.visitor_id)::int AS visitor_count,
      pu.last_seen_at
    FROM product_users pu
    LEFT JOIN product_account_members pam
      ON pam.site_id = pu.site_id AND pam.user_id = pu.id
    LEFT JOIN product_user_visitors puv
      ON puv.site_id = pu.site_id AND puv.product_user_id = pu.id
    WHERE pu.site_id = ${siteId}
    GROUP BY pu.id
    ORDER BY pu.last_seen_at DESC
    LIMIT 50
  `);
  const recentAccounts = await ctx.exec<{
    external_id: string;
    name: string | null;
    plan: string | null;
    member_count: number;
    last_seen_at: Date;
  }>(sql`
    SELECT
      pa.external_id,
      pa.name,
      pa.plan,
      count(DISTINCT pam.user_id)::int AS member_count,
      pa.last_seen_at
    FROM product_accounts pa
    LEFT JOIN product_account_members pam
      ON pam.site_id = pa.site_id AND pam.account_id = pa.id
    WHERE pa.site_id = ${siteId}
    GROUP BY pa.id
    ORDER BY pa.last_seen_at DESC
    LIMIT 50
  `);

  const stats = coverage ?? {
    users: 0,
    accounts: 0,
    memberships: 0,
    linked_visitors: 0,
    stripe_customers: 0,
    linked_stripe_customers: 0,
    identified_events: 0,
    total_events: 0,
    last_identified_at: null,
    last_event_at: null,
  };
  return {
    counts: {
      users: stats.users,
      accounts: stats.accounts,
      memberships: stats.memberships,
      linked_visitors: stats.linked_visitors,
      stripe_customers: stats.stripe_customers,
      linked_stripe_customers: stats.linked_stripe_customers,
      identified_events: stats.identified_events,
      total_events: stats.total_events,
    },
    rates: {
      stripe_link:
        stats.stripe_customers > 0 ? stats.linked_stripe_customers / stats.stripe_customers : null,
      event_identity: stats.total_events > 0 ? stats.identified_events / stats.total_events : null,
    },
    freshness: {
      last_identified_at: stats.last_identified_at,
      last_event_at: stats.last_event_at,
    },
    recent_users: recentUsers,
    recent_accounts: recentAccounts,
  };
}
