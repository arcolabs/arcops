import { apiFetch } from '@/ui/query-request';

export type PlatformBillingAction = 'checkout' | 'portal';
export type PlatformBillingCheckoutPlan =
  | 'starter'
  | 'pro'
  | 'starter_v2'
  | 'growth_v2'
  | 'studio_v2';
export type PlatformBillingCheckoutInterval = 'month' | 'year';
export type PlatformBillingTopupDollars = 10 | 25 | 100;

export async function requestPlatformBillingDestination(
  siteId: number,
  action: PlatformBillingAction,
  opts?: {
    plan?: PlatformBillingCheckoutPlan;
    interval?: PlatformBillingCheckoutInterval;
    topupDollars?: PlatformBillingTopupDollars;
  },
): Promise<string> {
  const payload =
    action === 'checkout'
      ? opts?.topupDollars !== undefined
        ? { topupDollars: opts.topupDollars }
        : {
            ...(opts?.plan ? { plan: opts.plan } : {}),
            ...(opts?.interval ? { interval: opts.interval } : {}),
          }
      : {};
  const response = await apiFetch<{ checkout_url?: string; portal_url?: string }>(
    `/api/sites/${siteId}/billing/${action}`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(payload),
    },
  );
  const destination = action === 'portal' ? response.portal_url : response.checkout_url;
  if (!destination) throw new Error('Billing did not return a destination.');
  return destination;
}
