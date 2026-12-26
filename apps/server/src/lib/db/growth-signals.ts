// src/lib/db/growth-signals.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).
// Owns organic search opportunity queries.

import type { TenantScope } from './internal';
import { sql } from 'drizzle-orm';

export async function listOrganicOpportunities(
  ctx: TenantScope,
  siteId: number,
  status: 'open' | 'selected' | 'dismissed' | 'resolved' | 'active' = 'active',
) {
  await ctx.assertSiteInOrg(siteId);
  const statusFilter =
    status === 'active' ? sql`AND status IN ('open', 'selected')` : sql`AND status = ${status}`;
  return ctx.exec(sql`
    SELECT *
    FROM organic_opportunities
    WHERE site_id = ${siteId}
    ${statusFilter}
    ORDER BY score DESC, last_seen_at DESC
    LIMIT 100
  `);
}

export async function listWorkspaceOrganicOpportunities(ctx: TenantScope, limit: number) {
  return ctx.exec(sql`
    SELECT ranked.*
    FROM (
      SELECT
        opportunity.*,
        site.name AS site_name,
        site.domain AS site_domain,
        profile.logo_url AS site_logo_url,
        row_number() OVER (
          PARTITION BY opportunity.site_id
          ORDER BY
            CASE WHEN opportunity.user_priority = 'boosted' THEN 0 ELSE 1 END,
            opportunity.agent_rank ASC NULLS LAST,
            opportunity.score DESC,
            opportunity.last_seen_at DESC
        ) AS pool_rank
      FROM organic_opportunities opportunity
      JOIN sites site
        ON site.id = opportunity.site_id
       AND site.org_id = ${ctx.orgId}
       AND site.archived_at IS NULL
      LEFT JOIN site_profiles profile ON profile.site_id = site.id
      WHERE opportunity.status IN ('open', 'selected')
        AND (opportunity.user_priority IS NULL OR opportunity.user_priority <> 'vetoed')
    ) ranked
    WHERE ranked.pool_rank <= ${limit}
    ORDER BY ranked.pool_rank, ranked.site_id
    LIMIT ${limit}
  `);
}
