import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { parseDateRange } from '@/lib/analytics';
import { DIRECTORY_UTM_MEDIUM } from '@/lib/directories';
import { sql } from 'drizzle-orm';

type OverviewDirectoriesDeps = {
  withTenantFn?: typeof withTenant;
  executeFn?: (query: ReturnType<typeof sql>) => Promise<any[]>;
};

export function createOverviewDirectoriesHandler(deps: OverviewDirectoriesDeps = {}) {
  const runWithTenant = deps.withTenantFn ?? withTenant;
  const execute = deps.executeFn ?? ((query) => systemDb.execute(query) as Promise<any[]>);

  return async function handler(req: any, res: any) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    return runWithTenant(req, res, async (tdb) => {
      const range = parseDateRange(req.query);

      // One query per aggregation dimension, joined in JS by directory.slug.
      // Every tenant-owned table is restricted to the resolved workspace org
      // via INNER JOIN sites ON sites.id = ... AND sites.org_id = ${tdb.orgId}.

      const directoryRows = await execute(sql`
      SELECT id, slug, name, homepage_url, submission_url, category, curated_slug, source
      FROM directories
      WHERE is_active = true
      ORDER BY name
    `);

      const submissionAgg = await execute(sql`
      SELECT
        d.slug,
        COUNT(*) FILTER (WHERE s.status = 'planned')::int   AS sites_planned,
        COUNT(*) FILTER (WHERE s.status = 'submitted')::int AS sites_submitted,
        COUNT(*) FILTER (WHERE s.status = 'live')::int      AS sites_live,
        COUNT(*) FILTER (WHERE s.status = 'rejected')::int  AS sites_rejected
      FROM directories d
      LEFT JOIN (
        SELECT sds.directory_id, sds.status
        FROM site_directory_submissions sds
        INNER JOIN sites ON sites.id = sds.site_id AND sites.org_id = ${tdb.orgId}
      ) s ON s.directory_id = d.id
      WHERE d.is_active = true
      GROUP BY d.slug
    `);

      const sessionAgg = await execute(sql`
      SELECT
        sess.utm_source AS slug,
        COUNT(DISTINCT (sess.site_id, sess.visitor_id))::int AS visitors,
        COUNT(*)::int AS sessions
      FROM sessions sess
      INNER JOIN sites ON sites.id = sess.site_id AND sites.org_id = ${tdb.orgId}
      WHERE sess.utm_medium = ${DIRECTORY_UTM_MEDIUM}
        AND sess.utm_source IS NOT NULL
        AND sess.started_at BETWEEN ${range.fromDt}::timestamptz AND ${range.toDt}::timestamptz
      GROUP BY sess.utm_source
    `);

      const convAgg = await execute(sql`
      SELECT
        sc.first_utm_source AS slug,
        COUNT(*)::int AS conversions,
        COALESCE(SUM(ch.amount_cents), 0)::bigint AS revenue,
        COUNT(DISTINCT ch.site_id)::int AS paying_sites
      FROM stripe_charges ch
      INNER JOIN sites ON sites.id = ch.site_id AND sites.org_id = ${tdb.orgId}
      INNER JOIN stripe_customers sc
        ON sc.site_id = ch.site_id
       AND sc.stripe_customer_id = ch.stripe_customer_id
      INNER JOIN sites customer_sites
        ON customer_sites.id = sc.site_id
       AND customer_sites.org_id = ${tdb.orgId}
      WHERE ch.status = 'succeeded'
        AND sc.first_utm_medium = ${DIRECTORY_UTM_MEDIUM}
        AND sc.first_utm_source IS NOT NULL
        AND ch.captured_at BETWEEN ${range.fromDt}::timestamptz AND ${range.toDt}::timestamptz
      GROUP BY sc.first_utm_source
    `);

      const subBySlug = new Map(submissionAgg.map((r: any) => [r.slug, r]));
      const sessBySlug = new Map(sessionAgg.map((r: any) => [r.slug, r]));
      const convBySlug = new Map(convAgg.map((r: any) => [r.slug, r]));

      const rows = directoryRows.map((d: any) => {
        const sub = subBySlug.get(d.slug);
        const sess = sessBySlug.get(d.slug);
        const conv = convBySlug.get(d.slug);
        return {
          directory: d,
          status_counts: {
            planned: Number(sub?.sites_planned ?? 0),
            submitted: Number(sub?.sites_submitted ?? 0),
            live: Number(sub?.sites_live ?? 0),
            rejected: Number(sub?.sites_rejected ?? 0),
          },
          metrics: {
            visitors: Number(sess?.visitors ?? 0),
            sessions: Number(sess?.sessions ?? 0),
            conversions: Number(conv?.conversions ?? 0),
            revenue_cents: Number(conv?.revenue ?? 0),
            paying_sites: Number(conv?.paying_sites ?? 0),
          },
        };
      });

      return res.status(200).json({ directories: rows, period: req.query.period || '30d' });
    });
  };
}

export const overviewDirectoriesHandler = createOverviewDirectoriesHandler();

const routeHandler = withAuthOrToken(overviewDirectoriesHandler, { requiredScope: 'read' });

export const Route = createFileRoute('/api/overview/directories')({
  server: { handlers: allMethods(routeHandler) },
});
