import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { eq } from 'drizzle-orm';
import { sites } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { inspectSiteGscAnomalies } from '@/lib/gsc-anomalies';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

function parseOptionalBoundedFloat(
  raw: unknown,
  min: number,
  max: number,
  field: string,
): number | undefined {
  if (raw === undefined) return undefined;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < min || val > max) {
    throw new ApiError({
      code: 'invalid_query_param',
      httpStatus: 400,
      message: `${field} must be between ${min} and ${max}.`,
    });
  }
  return val;
}

export function createGscAnomaliesHandler(
  deps: {
    db?: typeof systemDb;
    inspectFn?: typeof inspectSiteGscAnomalies;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const inspectFn = deps.inspectFn ?? inspectSiteGscAnomalies;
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

  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return sendApiError(
          res,
          new ApiError({
            code: 'method_not_allowed',
            httpStatus: 405,
            message: 'Method not allowed. GET is required.',
            detail: { allow: ['GET'] },
          }),
        );
      }

      const siteId = Number(req.query.id);
      if (!Number.isSafeInteger(siteId) || siteId <= 0) {
        return sendApiError(
          res,
          new ApiError({
            code: 'invalid_site_id',
            httpStatus: 400,
            message: 'Invalid site id.',
          }),
        );
      }

      const orgId = await verifySite(req, res, siteId);
      if (!orgId) return;

      const [site] = await db
        .select({ id: sites.id, domain: sites.domain })
        .from(sites)
        .where(eq(sites.id, siteId));
      if (!site) {
        return sendApiError(
          res,
          new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
        );
      }

      const dropThresholdPct = parseOptionalBoundedFloat(req.query.drop_pct, 5, 95, 'drop_pct');
      const minBaselineClicksWeekly = parseOptionalBoundedFloat(
        req.query.min_clicks,
        1,
        1_000_000,
        'min_clicks',
      );
      const minBaselineImpressionsWeekly = parseOptionalBoundedFloat(
        req.query.min_impressions,
        1,
        100_000_000,
        'min_impressions',
      );
      const checkUrls = req.query.check_urls !== 'false';

      const report = await inspectFn(site, {
        db,
        dropThresholdPct,
        minBaselineClicksWeekly,
        minBaselineImpressionsWeekly,
        checkUrls,
      });

      return res.status(200).json(report);
    },
    {
      fallbackCode: 'internal',
      logLabel: 'gsc anomalies',
      logContext: (req) => ({ site: req.query.id, operator: req.user?.email }),
    },
  );
}

export const handler = createGscAnomaliesHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
});

export const Route = createFileRoute('/api/sites/$id/gsc/anomalies')({
  server: { handlers: allMethods(routeHandler) },
});
