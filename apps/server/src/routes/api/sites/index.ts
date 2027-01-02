import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { logAudit } from '@/lib/audit';
import { readPlatformBillingConfig } from '@/lib/platform-billing/contracts';
import { isSelfHosted } from '@/lib/features/contracts';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import {
  inspectProductWebsite,
  normalizeInspectDomain,
  type InspectedSiteProfile,
} from '@/lib/site-inspector';
import { allMethods } from '@/server/next-shim';
import { evaluateRevenueSilence, normalizeTimestampIso } from '@/lib/metrics/revenue-silence';
import { utcDayKey } from '@/lib/utc-day';

// Tenant-scoped (P1 §6.2): all reads/writes go through the withTenant boundary,
// which resolves the request's org fail-closed and wraps every repository call
// in one TenantError catch (schema-missing -> structured 503, not bare 500).
export async function sitesHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method === 'GET') {
      const startedAt = performance.now();
      const includeArchived = req.query.include_archived === '1';

      const siteList = await tdb.listSitesWithSignals({ includeArchived });

      if (siteList.length === 0) {
        res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
        return res.status(200).json({ sites: [], totals: emptyTotals() });
      }

      const siteIds = siteList.map((s) => s.id);

      const [sessionAggRows, pageviews7dRows, convAggRows, lastChargeRows, sparkRows] =
        await Promise.all([
          // Combined visitors (current + prev window) + last event in one sessions scan.
          tdb.sessionAggregates14d(siteIds),
          tdb.pageviews7dBySite(siteIds),
          // Combined conversions (current + prev window) in a single scan.
          tdb.conversionAggregates14d(siteIds),
          tdb.lastChargeBySite(siteIds),
          tdb.visitorSparkline7d(siteIds),
        ]);
      const sessionAgg: Record<number, any> = Object.fromEntries(
        sessionAggRows.map((r) => [r.site_id, r]),
      );

      const pageviews7d: Record<number, number> = Object.fromEntries(
        pageviews7dRows.map((r) => [r.site_id, Number(r.v)]),
      );

      const convAgg: Record<number, any> = Object.fromEntries(
        convAggRows.map((r) => [r.site_id, r]),
      );

      const lastChargeMap: Record<number, string | null> = Object.fromEntries(
        lastChargeRows.map((r) => [r.site_id, normalizeTimestampIso(r.last_charge_at)]),
      );

      const sparkByMap: Record<number, Record<string, number>> = {};
      for (const row of sparkRows) {
        const dateKey = row.d instanceof Date ? utcDayKey(row.d) : String(row.d).slice(0, 10);
        (sparkByMap[row.site_id] ||= {})[dateKey] = Number(row.v);
      }
      const days = buildLast7Days();

      const now = Date.now();
      const STALE_MS = 24 * 60 * 60 * 1000;
      const DROP_THRESHOLD = -0.4;

      const enriched = siteList.map((s) => {
        const sa = sessionAgg[s.id];
        const ca = convAgg[s.id];
        const vNow = Number(sa?.visitors_now) || 0;
        const vPrev = Number(sa?.visitors_prev) || 0;
        const pv = pageviews7d[s.id] || 0;
        const conv = {
          count: Number(ca?.count_now) || 0,
          revenue_cents: Number(ca?.revenue_now) || 0,
        };
        const convPrev = {
          count: Number(ca?.count_prev) || 0,
          revenue_cents: Number(ca?.revenue_prev) || 0,
        };
        const lastAt = sa?.last_at;
        const lastAtMs = lastAt ? new Date(lastAt).getTime() : null;
        const isStale = lastAtMs != null ? now - lastAtMs > STALE_MS : true;
        const wowVisitors = vPrev > 0 ? (vNow - vPrev) / vPrev : vNow > 0 ? 1 : 0;
        const dropping = vPrev >= 50 && wowVisitors < DROP_THRESHOLD;
        const convRate = vNow > 0 ? conv.count / vNow : 0;

        const lastChargeAt = lastChargeMap[s.id] ?? null;
        const revenueSilence = evaluateRevenueSilence({
          hasStripe: !!s.has_stripe,
          archivedAt: s.archived_at,
          visitors7d: vNow,
          conversions14d: conv.count + convPrev.count,
          lastChargeAt,
          createdAt: s.created_at,
          nowMs: now,
        });

        const sparkline = days.map((d) => ({
          date: d,
          visitors: sparkByMap[s.id]?.[d] || 0,
        }));

        return {
          id: s.id,
          name: s.name,
          domain: s.domain,
          logo_url: s.logo_url ?? null,
          created_by: s.created_by,
          created_at: s.created_at,
          archived_at: s.archived_at,
          has_allowlist: !!s.has_allowlist,
          has_stripe: !!s.has_stripe,
          has_gsc: !!s.has_gsc,
          visitors_7d: vNow,
          visitors_prev_7d: vPrev,
          visitors_wow_delta: wowVisitors,
          pageviews_7d: pv,
          conversions_7d: conv.count,
          conversions_prev_7d: convPrev.count,
          revenue_7d_cents: conv.revenue_cents,
          revenue_prev_7d_cents: convPrev.revenue_cents,
          conversion_rate_7d: convRate,
          last_event_at: lastAt ?? null,
          last_charge_at: lastChargeAt,
          is_stale: isStale,
          is_dropping: dropping,
          revenue_silent: revenueSilence.revenue_silent,
          silent_revenue_days: revenueSilence.silent_revenue_days,
          sparkline,
        };
      });

      const active = enriched.filter((s) => !s.archived_at);
      const totals = {
        visitors_7d: sumField(active, 'visitors_7d'),
        visitors_prev_7d: sumField(active, 'visitors_prev_7d'),
        pageviews_7d: sumField(active, 'pageviews_7d'),
        conversions_7d: sumField(active, 'conversions_7d'),
        conversions_prev_7d: sumField(active, 'conversions_prev_7d'),
        revenue_7d_cents: sumField(active, 'revenue_7d_cents'),
        revenue_prev_7d_cents: sumField(active, 'revenue_prev_7d_cents'),
        stale_count: active.filter((s) => s.is_stale).length,
        dropping_count: active.filter((s) => s.is_dropping).length,
        revenue_silent_count: active.filter((s) => s.revenue_silent).length,
        missing_allowlist_count: active.filter((s) => !s.has_allowlist).length,
      };

      res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
      return res.status(200).json({ sites: enriched, totals });
    }

    if (req.method === 'POST') {
      const {
        domain,
        name,
        inspect_only,
        auto_inspect,
        inspection: clientInspection,
      } = req.body ?? {};

      if (inspect_only === true && typeof domain === 'string' && domain.trim()) {
        const validDomain = normalizeInspectDomain(domain);
        if (!validDomain) {
          return res.status(400).json({ error: 'Invalid domain for inspection' });
        }
        const inspection = await inspectProductWebsite(
          validDomain,
          typeof name === 'string' ? name : undefined,
        );
        return res.status(200).json({ inspection });
      }

      if (!domain || !name) {
        return res.status(400).json({ error: 'Domain and name are required' });
      }

      let maxProducts: number | undefined;
      let limitErrorMessage: string | undefined;
      if (!isSelfHosted() && readPlatformBillingConfig().enforcementEnabled) {
        const cap = await assertWorkspaceCapability(tdb.orgId, 'add_product');
        if (!cap.allowed) {
          return res.status(cap.httpStatus).json({
            code: cap.code,
            error: cap.message,
          });
        }
        maxProducts = cap.usage.product_limit;
        limitErrorMessage =
          cap.usage.plan_tier === 'pro'
            ? `Your Pro plan includes up to ${cap.usage.product_limit} active products.`
            : cap.usage.product_limit > 1
              ? `Your current workspace limit includes up to ${cap.usage.product_limit} active products.`
              : 'Your current plan includes 1 active product. Upgrade to Pro ($99/mo) to operate up to 5 products in one workspace.';
      }

      const cleanDomain = domain.replace(/^https?:\/\//, '').replace(/\/+$/, '');

      try {
        // org_id is stamped from the request's tenant context, never from input.
        const site = await tdb.createSite({
          domain: cleanDomain,
          name,
          userId: req.user.userId,
          ...(maxProducts !== undefined ? { maxProducts, limitErrorMessage } : {}),
        });

        let inspection: InspectedSiteProfile | null = null;
        if (auto_inspect === true) {
          try {
            inspection =
              clientInspection &&
              typeof clientInspection === 'object' &&
              typeof clientInspection.domain === 'string'
                ? (clientInspection as InspectedSiteProfile)
                : await inspectProductWebsite(cleanDomain, name);
            await tdb.upsertInspectedSiteProfile(site.id, name, inspection);
          } catch {
            // Non-blocking profile enrichment
          }
        }

        void logAudit({
          user: req.user,
          req,
          siteId: site.id,
          action: 'site.created',
          targetType: 'site',
          targetId: site.id,
          metadata: { domain: cleanDomain, name },
        });

        return res.status(201).json({
          site: inspection?.logo_url ? { ...site, logo_url: inspection.logo_url } : site,
          ...(inspection ? { inspection } : {}),
        });
      } catch (err: any) {
        if (isSiteDomainConflict(err)) {
          return res.status(409).json({ error: 'Site with this domain already exists' });
        }
        throw err;
      }
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  });
}

export const routeHandler = withAuthOrToken(sitesHandler, {
  requiredScope: { GET: 'read', POST: 'write' },
});

function isSiteDomainConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (
      candidate.code === '23505' &&
      (constraint === 'sites_org_domain_uq' || constraint === 'sites_domain_unique')
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function sumField<T extends Record<string, any>>(rows: T[], key: keyof T): number {
  return rows.reduce((acc, r) => acc + (Number(r[key]) || 0), 0);
}

function buildLast7Days(): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    out.push(utcDayKey(d));
  }
  return out;
}

function emptyTotals() {
  return {
    visitors_7d: 0,
    visitors_prev_7d: 0,
    pageviews_7d: 0,
    conversions_7d: 0,
    conversions_prev_7d: 0,
    revenue_7d_cents: 0,
    revenue_prev_7d_cents: 0,
    stale_count: 0,
    dropping_count: 0,
    revenue_silent_count: 0,
    missing_allowlist_count: 0,
  };
}

export const Route = createFileRoute('/api/sites/')({
  server: { handlers: allMethods(routeHandler) },
});
