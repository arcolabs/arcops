import { sql, type SQL } from 'drizzle-orm';

/**
 * Runtime feature flag gating multi-account `ownership_id` read filtering in
 * revenue, MRR, and churn queries so schema rollout and backfill can proceed
 * independently with single-env-var rollback.
 */
export function stripeOwnershipScopingEnabled(): boolean {
  return process.env.STRIPE_OWNERSHIP_SCOPING_ENABLED === '1';
}

/**
 * Returns an optional SQL AND-clause scoping Stripe ledger reads to the site's
 * currently active Stripe ownership IDs (managed `stripe_site_bindings` or
 * claimed active `legacy` mappings) when enabled. Rows with `ownership_id IS NULL`
 * (pre-backfill or non-Stripe payment ingests) and sites without any active
 * Stripe ownership route remain included.
 */
export function stripeOwnershipScopeCondition(
  siteExpr: SQL,
  tableAlias?: string,
  options?: { table?: 'charges' | 'refunds' },
): SQL {
  if (!stripeOwnershipScopingEnabled()) return sql``;
  const col = tableAlias ? sql.raw(`${tableAlias}.ownership_id`) : sql.raw('ownership_id');
  let effectiveOwnershipExpr: SQL = col;
  if (options?.table === 'charges') {
    const outerChargeId = sql.raw(`${tableAlias ?? 'stripe_charges'}.stripe_charge_id`);
    effectiveOwnershipExpr = sql`COALESCE(${col}, (
      SELECT sr.ownership_id
      FROM stripe_refunds sr
      WHERE sr.site_id = ${siteExpr}
        AND sr.stripe_charge_id = ${outerChargeId}
        AND sr.ownership_id IS NOT NULL
      ORDER BY sr.id DESC
      LIMIT 1
    ))`;
  } else if (options?.table === 'refunds') {
    const outerChargeId = sql.raw(`${tableAlias ?? 'stripe_refunds'}.stripe_charge_id`);
    effectiveOwnershipExpr = sql`COALESCE(${col}, (
      SELECT sc.ownership_id
      FROM stripe_charges sc
      WHERE sc.site_id = ${siteExpr}
        AND sc.stripe_charge_id = ${outerChargeId}
        AND sc.ownership_id IS NOT NULL
      LIMIT 1
    ))`;
  }
  return sql` AND (
    ${effectiveOwnershipExpr} IS NULL
    OR (
      NOT EXISTS (
        SELECT 1 FROM stripe_site_bindings sb
        WHERE sb.site_id = ${siteExpr} AND sb.status = 'active'
      )
      AND NOT EXISTS (
        SELECT 1 FROM stripe_account_mappings sm
        INNER JOIN stripe_account_ownership so
          ON so.id = sm.ownership_id
         AND so.status = 'claimed'
         AND so.current_claim_version = sm.claim_version
        INNER JOIN stripe_account_claim_generations cg
          ON cg.ownership_id = sm.ownership_id
         AND cg.claim_version = sm.claim_version
         AND cg.active_site_id = sm.site_id
         AND cg.status = 'active'
        WHERE sm.site_id = ${siteExpr}
          AND sm.source_kind = 'legacy'
          AND sm.status = 'active'
      )
    )
    OR ${effectiveOwnershipExpr} IN (
      SELECT sb.ownership_id FROM stripe_site_bindings sb
      WHERE sb.site_id = ${siteExpr} AND sb.status = 'active'
      UNION
      SELECT sm.ownership_id FROM stripe_account_mappings sm
      INNER JOIN stripe_account_ownership so
        ON so.id = sm.ownership_id
       AND so.status = 'claimed'
       AND so.current_claim_version = sm.claim_version
      INNER JOIN stripe_account_claim_generations cg
        ON cg.ownership_id = sm.ownership_id
       AND cg.claim_version = sm.claim_version
       AND cg.active_site_id = sm.site_id
       AND cg.status = 'active'
      WHERE sm.site_id = ${siteExpr}
        AND sm.source_kind = 'legacy'
        AND sm.status = 'active'
    )
  )`;
}
