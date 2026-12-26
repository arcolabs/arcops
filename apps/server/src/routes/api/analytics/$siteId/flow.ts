import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { jsonError } from '@/lib/api-error';
import { db } from '@/lib/db';
import { shareLinkAllowsSection } from '@/lib/db/site-share-links';
import { sql } from 'drizzle-orm';
import { withAuth } from '@/lib/withAuth';
import { parseDateRange, siteInOrg } from '@/lib/analytics';

/**
 * User-flow / Sankey tree endpoint.
 *
 * Performance notes:
 *  - Single SQL query (ORDER BY visitor_id, timestamp) instead of N+1 per visitor.
 *  - In-memory cache keyed by (siteId|from|to|converters) lives for FLOW_TTL_MS.
 *    Tree shaping (root, depth, topN) is done in JS against the cached journeys,
 *    so changing root / "converters only" toggle is instant after the first hit.
 *
 * Query params:
 *   root        - starting pathname (optional; auto-picks the most common entry page)
 *   depth       - max tree depth (default 4, max 6)
 *   topN        - children per node (default 3, max 5)
 *   converters  - "1" to restrict pool to converted visitors only
 */

const FLOW_TTL_MS = 60_000; // 1 minute
// Hard ceiling on rows pulled into memory for the Sankey. On a high-traffic
// site a wide window could otherwise stream millions of page_views into the
// process and OOM it. The cap samples the earliest visitors (rows are ordered
// by visitor_id) — a Sankey is an approximation anyway. `truncated` is surfaced
// so the UI can flag it.
const FLOW_ROW_CAP = 500_000;
const flowCache = new Map(); // key -> { expires, journeys, entryOptions, totalVisitors, truncated }

async function loadJourneys(siteId, range, convertersOnly) {
  // Round to day granularity so cache hits across requests within the same UTC day.
  const dayFrom = range.fromDt.substring(0, 10);
  const dayTo = range.toDt.substring(0, 10);
  const cacheKey = `${siteId}|${dayFrom}|${dayTo}|${convertersOnly ? 1 : 0}`;
  const cached = flowCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached;

  let rows: any[];
  if (convertersOnly) {
    // Converted visitors = customers with a charge in-range, resolved to a
    // visitor_id via stripe_customers.first_visitor_id (first-touch).
    rows = (await db.execute(sql`
      SELECT pv.visitor_id, pv.pathname, pv.timestamp
      FROM page_views pv
      INNER JOIN (
        SELECT DISTINCT sc.first_visitor_id AS visitor_id
        FROM stripe_charges ch
        INNER JOIN stripe_customers sc
          ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
        WHERE ch.site_id = ${siteId}
          AND ch.status = 'succeeded'
          AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
          AND sc.first_visitor_id IS NOT NULL
      ) c ON c.visitor_id = pv.visitor_id
      WHERE pv.site_id = ${siteId}
      AND pv.timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
      ORDER BY pv.visitor_id, pv.timestamp ASC
      LIMIT ${FLOW_ROW_CAP}
    `)) as any[];
  } else {
    rows = (await db.execute(sql`
      SELECT visitor_id, pathname, timestamp
      FROM page_views
      WHERE site_id = ${siteId}
      AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
      ORDER BY visitor_id, timestamp ASC
      LIMIT ${FLOW_ROW_CAP}
    `)) as any[];
  }
  const truncated = rows.length >= FLOW_ROW_CAP;

  // Single linear pass: bucket by visitor_id, dedupe consecutive pathnames.
  const journeys: string[][] = [];
  let curVisitor: string | null = null;
  let curPath: string[] | null = null;
  for (const r of rows) {
    if (r.visitor_id !== curVisitor) {
      if (curPath && curPath.length > 0) journeys.push(curPath);
      curVisitor = r.visitor_id;
      curPath = [];
    }
    if (curPath![curPath!.length - 1] !== r.pathname) curPath!.push(r.pathname);
  }
  if (curPath && curPath.length > 0) journeys.push(curPath);

  // Top entry pages.
  const entryCounts = new Map<string, number>();
  for (const j of journeys) {
    entryCounts.set(j[0], (entryCounts.get(j[0]) || 0) + 1);
  }
  const entryOptions = [...entryCounts.entries()]
    .map(([pathname, visitors]) => ({ pathname, visitors }))
    .sort((a, b) => b.visitors - a.visitors)
    .slice(0, 8);

  const entry = {
    expires: Date.now() + FLOW_TTL_MS,
    journeys,
    entryOptions,
    totalVisitors: journeys.length,
    truncated,
  };

  // Tiny LRU-ish cap so the cache doesn't grow unbounded.
  if (flowCache.size > 100) {
    const firstKey = flowCache.keys().next().value;
    flowCache.delete(firstKey);
  }
  flowCache.set(cacheKey, entry);
  return entry;
}

function buildTree(journeys: string[][], rootPath: string, depth: number, topN: number) {
  const rootSuffixes: string[][] = [];
  for (const j of journeys) {
    const idx = j.indexOf(rootPath);
    if (idx !== -1) rootSuffixes.push(j.slice(idx + 1));
  }

  function recurse(suffixes: string[][], level: number): any {
    const visitors = suffixes.length;
    if (level >= depth) return { visitors, children: [] };

    const nextCounts = new Map<string, number>();
    const buckets = new Map<string, string[][]>();
    for (const s of suffixes) {
      if (s.length === 0) continue;
      const next = s[0];
      nextCounts.set(next, (nextCounts.get(next) || 0) + 1);
      if (!buckets.has(next)) buckets.set(next, []);
      buckets.get(next)!.push(s.slice(1));
    }

    const top = [...nextCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN);

    const children = top.map(([pathname]) => {
      const child = recurse(buckets.get(pathname)!, level + 1);
      return { pathname, ...child };
    });

    return { visitors, children };
  }

  const tree = recurse(rootSuffixes, 1);
  return { pathname: rootPath, visitors: rootSuffixes.length, children: tree.children };
}

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const { siteId } = req.query;
  const site = await siteInOrg(Number(siteId), req.org.orgId);
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const range = parseDateRange(req.query);
  const depth = Math.min(6, Math.max(1, parseInt(req.query.depth) || 4));
  const topN = Math.min(5, Math.max(1, parseInt(req.query.topN) || 3));
  const convertersOnly = req.query.converters === '1';
  if (convertersOnly && !shareLinkAllowsSection(req.shareLink, 'revenue')) {
    return jsonError(res, {
      code: 'share_link_section_forbidden',
      message: 'This section is not included in the shared report link.',
      httpStatus: 403,
    });
  }

  // Share-token responses must never be cached across tokens or post-revocation.
  res.setHeader('Vary', 'x-arcops-share-token');
  res.setHeader('Cache-Control', req.shareLink ? 'private, no-store' : 'private, max-age=60');

  const { journeys, entryOptions, totalVisitors, truncated } = await loadJourneys(
    siteId,
    range,
    convertersOnly,
  );

  if (totalVisitors === 0) {
    return res.status(200).json({ root: null, totalVisitors: 0, entryOptions: [], truncated });
  }

  const rootPath = req.query.root || entryOptions[0]?.pathname;
  if (!rootPath) {
    return res.status(200).json({ root: null, totalVisitors, entryOptions, truncated });
  }

  const root = buildTree(journeys, rootPath, depth, topN);

  res.status(200).json({
    site: { id: site.id, name: site.name, domain: site.domain },
    root,
    totalVisitors,
    entryOptions,
    truncated,
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/flow')({
  server: { handlers: allMethods(routeHandler) },
});
