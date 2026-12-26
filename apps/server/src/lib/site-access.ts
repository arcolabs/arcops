// src/lib/site-access.ts
//
// V1 §7/§9 (slice S15): a Site's Employee works only while the Site has paid
// access — the card is bound before the Employee starts working, and the free
// part of onboarding is the opportunity report only. A Site has access when
// EITHER
//   * its platform_product_entitlements row is 'trialing' or 'active', OR
//   * a platform_product_access_grants row is current (started, not expired,
//     not revoked).
// This is the same definition S14's activation queries use
// (ops-expected-events.ts), plus the grant table's own revocation semantics:
// a revoked grant must stop access before its expires_at, matching
// calendarWorkdayAccessAllowed's grant read.
//
// The ONE predicate below is embedded by every "must not START new work"
// gate — patrol candidate selection, opportunity start, the coding-dispatch
// claim, and the reasoning-run claim — so the definition of access can never
// drift between them (same pattern as activeEmployeePauseExistsSql in
// employee-pauses.ts). Gates apply it to NEW work only: queued runs and
// created handoffs wait (never deleted) and resume when access returns, while
// claimed/running work finishes.
//
// Deliberately NOT changed by S15: calendarWorkdayAccessAllowed
// (employee-runtime/store.ts) stays the in-flight-work gate — provider calls
// and Work proposals of an already-claimed run are "running work finishes"
// and keep the softer trial/grace semantics.

import { sql, type SQL } from 'drizzle-orm';

// Minimal executor shape, same as employee-pauses.ts: satisfied by systemDb,
// a TenantDB scope exec adapter, and any Drizzle transaction.
export type SiteAccessExecutor = { execute: (query: SQL) => Promise<unknown> };

// The ONE access predicate. siteIdColumn is a trusted column reference from
// the calling query (e.g. 'run.site_id'), never user input — sql.raw is used
// because SQL identifiers cannot be bound. Time is the statement's now(): the
// predicate means "current access", and a logical-now caller differs from
// statement time by milliseconds in practice.
export function siteAccessExistsSql(siteIdColumn: string): SQL {
  return sql`(
    EXISTS (
      SELECT 1
      FROM platform_product_entitlements access_entitlement
      WHERE access_entitlement.site_id = ${sql.raw(siteIdColumn)}
        AND access_entitlement.subscription_status IN ('trialing', 'active')
    )
    OR EXISTS (
      SELECT 1
      FROM platform_product_access_grants access_grant
      WHERE access_grant.site_id = ${sql.raw(siteIdColumn)}
        AND access_grant.revoked_at IS NULL
        AND access_grant.starts_at <= now()
        AND (access_grant.expires_at IS NULL OR access_grant.expires_at > now())
    )
  )`;
}

// Boolean form of the same predicate for read paths (the Site settings view,
// the Employee inbox status line). siteId is a number, so interpolating it
// through the fragment's identifier slot stays safe.
export async function siteHasAccess(tx: SiteAccessExecutor, siteId: number): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT ${siteAccessExistsSql(String(siteId))} AS has_access
  `)) as Array<{ has_access: boolean }>;
  return rows[0]?.has_access === true;
}

// What the Site-facing surfaces need: whether the Employee may start work,
// and whether onboarding completed (the "add a card" copy only applies once
// the free onboarding report could have been produced).
export async function readSiteAccessSurface(
  tx: SiteAccessExecutor,
  siteId: number,
): Promise<{ access: 'ok' | 'none'; onboardingComplete: boolean }> {
  const rows = (await tx.execute(sql`
    SELECT
      ${siteAccessExistsSql(String(siteId))} AS has_access,
      EXISTS (
        SELECT 1
        FROM seo_onboarding_drafts draft
        WHERE draft.site_id = ${siteId}
          AND draft.step = 'complete'
          AND draft.completed_at IS NOT NULL
      ) AS onboarding_complete
  `)) as Array<{ has_access: boolean; onboarding_complete: boolean }>;
  return {
    access: rows[0]?.has_access === true ? 'ok' : 'none',
    onboardingComplete: rows[0]?.onboarding_complete === true,
  };
}
