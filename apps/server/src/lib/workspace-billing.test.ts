import { describe, expect, spyOn, test } from 'bun:test';

import { auth } from '@/lib/auth';
import { resolveWorkspaceTierMeta } from '@/lib/platform-billing/contracts';
import { readWorkspacePlatformBillingView } from '@/lib/platform-billing/service';
import { createWorkspaceBillingHandler, routeHandler } from '@/routes/api/billing/workspace';

function makeMockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 0,
    body: null,
    headers: {},
  };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
    setHeader(name: string, val: string) {
      out.headers[name.toLowerCase()] = String(val);
      return res;
    },
  };
  return { res, out };
}

function fakeUsageMeta(orgId: string, isComplimentary: boolean, env: NodeJS.ProcessEnv) {
  const planTier = isComplimentary ? 'pro' : 'free_trial';
  const tierMeta = resolveWorkspaceTierMeta(planTier, orgId, env);
  return {
    settings: {
      timezone: 'Auto-detect',
      autoReview: true,
      computerExecutionPolicy: 'ask_first' as const,
      customRules: [],
    },
    usage: {
      plan_tier: planTier as 'free_trial' | 'pro',
      plan_name: tierMeta.plan_name,
      plan_price_monthly_cents: tierMeta.plan_price_monthly_cents,
      product_limit: tierMeta.product_limit,
      products_used: 0,
      is_complimentary: isComplimentary,
      weekly_used_percent: 0,
      weekly_spent_usd: 0,
      weekly_limit_usd: tierMeta.weekly_limit_usd,
      resets_in_days: 7,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 0,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: null,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    },
  };
}

describe('readWorkspacePlatformBillingView', () => {
  test('returns complimentary access, disabled checkout, and partner product limit for 0-site complimentary orgs', async () => {
    const prevComplimentary = process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    const prevLimits = process.env.ARCOPS_PRODUCT_LIMIT_OVERRIDES;
    const orgId = '86b78292-8ada-4259-a522-97ed0059f33c';
    process.env.ARCOPS_COMPLIMENTARY_ORG_IDS = orgId;
    process.env.ARCOPS_PRODUCT_LIMIT_OVERRIDES = `${orgId}:10`;

    try {
      let seenOptions: { readOnly?: boolean } | undefined;
      const view = await readWorkspacePlatformBillingView(
        orgId,
        new Date('2026-12-10T05:00:00.000Z'),
        {
          readWorkspaceUsageAndSettingsFn: async (
            targetOrgId,
            _now,
            hasGrantedAccess,
            _tier,
            options,
          ) => {
            expect(hasGrantedAccess).toBe(true);
            seenOptions = options;
            return fakeUsageMeta(targetOrgId, true, process.env);
          },
        },
      );

      expect(seenOptions).toEqual({ readOnly: true });

      expect(view.access).toEqual({
        source: 'complimentary',
        access_state: 'active',
        current_period_start: null,
        current_period_end: null,
      });
      expect(view.checkout_enabled).toBe(false);
      expect(view.entitlement).toBeNull();
      expect(view.workspace_usage?.plan_tier).toBe('pro');
      expect(view.workspace_usage?.product_limit).toBe(10);
      expect(view.workspace_usage?.products_used).toBe(0);
      expect(view.workspace_usage?.is_complimentary).toBe(true);
    } finally {
      if (prevComplimentary === undefined) delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
      else process.env.ARCOPS_COMPLIMENTARY_ORG_IDS = prevComplimentary;
      if (prevLimits === undefined) delete process.env.ARCOPS_PRODUCT_LIMIT_OVERRIDES;
      else process.env.ARCOPS_PRODUCT_LIMIT_OVERRIDES = prevLimits;
    }
  });

  test('returns complimentary access and disables checkout when workspace grant marks is_complimentary without env override', async () => {
    const prevComplimentary = process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    try {
      const view = await readWorkspacePlatformBillingView(
        'org-db-granted-1',
        new Date('2026-12-10T05:00:00.000Z'),
        {
          readWorkspaceUsageAndSettingsFn: async (targetOrgId) =>
            fakeUsageMeta(targetOrgId, true, process.env),
        },
      );
      expect(view.access.source).toBe('complimentary');
      expect(view.access.access_state).toBe('active');
      expect(view.checkout_enabled).toBe(false);
    } finally {
      if (prevComplimentary === undefined) delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
      else process.env.ARCOPS_COMPLIMENTARY_ORG_IDS = prevComplimentary;
    }
  });

  test('returns free_trial and non-complimentary access for a normal 0-site workspace', async () => {
    const prevComplimentary = process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    try {
      const view = await readWorkspacePlatformBillingView(
        'org-regular-1',
        new Date('2026-12-10T05:00:00.000Z'),
        {
          readWorkspaceUsageAndSettingsFn: async (targetOrgId, _now, hasGrantedAccess) => {
            expect(hasGrantedAccess).toBe(false);
            return fakeUsageMeta(targetOrgId, false, process.env);
          },
        },
      );

      expect(view.access).toEqual({
        source: 'none',
        access_state: 'required',
        current_period_start: null,
        current_period_end: null,
      });
      expect(view.workspace_usage?.plan_tier).toBe('free_trial');
      expect(view.workspace_usage?.product_limit).toBe(1);
      expect(view.workspace_usage?.is_complimentary).toBe(false);
    } finally {
      if (prevComplimentary === undefined) delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
      else process.env.ARCOPS_COMPLIMENTARY_ORG_IDS = prevComplimentary;
    }
  });

  test('does not mark a non-complimentary org as complimentary even when usage plan_tier is elevated', async () => {
    const prevComplimentary = process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
    try {
      const view = await readWorkspacePlatformBillingView(
        'org-single-site-grant-1',
        new Date('2026-12-10T05:00:00.000Z'),
        {
          readWorkspaceUsageAndSettingsFn: async (targetOrgId) => {
            const meta = fakeUsageMeta(targetOrgId, false, process.env);
            return {
              ...meta,
              usage: { ...meta.usage, plan_tier: 'pro', is_complimentary: false },
            };
          },
        },
      );
      expect(view.access.source).toBe('subscription');
      expect(view.workspace_usage?.is_complimentary).toBe(false);
    } finally {
      if (prevComplimentary === undefined) delete process.env.ARCOPS_COMPLIMENTARY_ORG_IDS;
      else process.env.ARCOPS_COMPLIMENTARY_ORG_IDS = prevComplimentary;
    }
  });
});

describe('GET /api/billing/workspace handler', () => {
  test('rejects non-GET methods with 405 and returns tenant-scoped billing view on GET', async () => {
    const seenOrgs: string[] = [];
    const handler = createWorkspaceBillingHandler({
      withTenantFn: async (_req: any, _res: any, fn: any) => fn({ orgId: 'org-tenant-a' } as any),
      readViewFn: async (orgId) => {
        seenOrgs.push(orgId);
        return {
          plan: {
            code: 'growth_monthly',
            amount_cents: 9900,
            currency: 'usd',
            interval: 'month',
            trial_days: 30,
          },
          trial_available: false,
          checkout_enabled: false,
          enforcement_enabled: true,
          configured: true,
          access: {
            source: 'complimentary',
            access_state: 'active',
            current_period_start: null,
            current_period_end: null,
          },
          entitlement: null,
          workspace_usage: fakeUsageMeta(orgId, true, {
            ARCOPS_PRODUCT_LIMIT_OVERRIDES: 'org-tenant-a:10',
          } as any).usage,
        };
      },
    });

    const postRes = makeMockRes();
    await handler({ method: 'POST', headers: {} }, postRes.res);
    expect(postRes.out.statusCode).toBe(405);
    expect(postRes.out.headers.allow).toBe('GET');

    const getRes = makeMockRes();
    await handler({ method: 'GET', headers: {} }, getRes.res);
    expect(getRes.out.statusCode).toBe(200);
    expect(seenOrgs).toEqual(['org-tenant-a']);
    expect(getRes.out.body?.workspace_usage?.product_limit).toBe(10);
  });

  test('enforces auth and rejects unauthenticated requests with 401', async () => {
    const sessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue(null as any);
    try {
      const unauth = makeMockRes();
      await routeHandler({ method: 'GET', url: '/api/billing/workspace', headers: {} }, unauth.res);
      expect(unauth.out.statusCode).toBe(401);
    } finally {
      sessionSpy.mockRestore();
    }
  });
});
