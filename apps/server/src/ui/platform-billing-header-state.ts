import { platformBillingManagementMode } from '@/lib/platform-billing/contracts';
import type { PlatformBillingPayload } from '@/ui/query-options';

export type PlatformBillingHeaderAction = 'checkout' | 'portal' | null;

export type PlatformBillingHeaderState = {
  eyebrow: string;
  label: string;
  action: PlatformBillingHeaderAction;
  retry: boolean;
  alert: string | null;
};

export function platformBillingHeaderState(input: {
  billing: PlatformBillingPayload | undefined;
  isPending: boolean;
  isError: boolean;
  canManage: boolean;
  returnState?: 'success' | 'canceled';
}): PlatformBillingHeaderState {
  if (input.isPending) {
    return {
      eyebrow: 'Arcops plan',
      label: 'Checking plan',
      action: null,
      retry: false,
      alert: null,
    };
  }
  if (input.isError || !input.billing) {
    return {
      eyebrow: 'Arcops plan',
      label: 'Plan unavailable',
      action: null,
      retry: true,
      alert: 'Arcops could not verify the current plan. No billing action was taken.',
    };
  }

  const { access, checkout_enabled: checkoutEnabled, configured, entitlement } = input.billing;
  const managementMode = platformBillingManagementMode(entitlement?.status);
  const eyebrow = 'Arcops Growth';
  const label =
    access.source === 'internal'
      ? 'Growth · Internal'
      : access.source === 'complimentary'
        ? 'Growth · Complimentary'
        : access.access_state === 'active'
          ? entitlement?.cancel_at_period_end
            ? 'Growth · Ends this period'
            : 'Growth · Active'
          : access.access_state === 'trial'
            ? entitlement?.cancel_at_period_end
              ? 'Growth · Trial ending'
              : 'Growth · Free trial'
            : access.access_state === 'grace' || access.access_state === 'past_due'
              ? 'Growth · Payment due'
              : input.returnState === 'success'
                ? 'Confirming payment'
                : 'Daily execution locked';

  if (!input.canManage || (input.returnState === 'success' && managementMode !== 'portal')) {
    return { eyebrow, label, action: null, retry: false, alert: null };
  }
  if (managementMode === 'portal') {
    return { eyebrow, label, action: 'portal', retry: false, alert: null };
  }
  if (
    access.access_state !== 'trial' &&
    access.access_state !== 'active' &&
    configured &&
    checkoutEnabled
  ) {
    return { eyebrow, label, action: 'checkout', retry: false, alert: null };
  }
  return { eyebrow, label, action: null, retry: false, alert: null };
}
