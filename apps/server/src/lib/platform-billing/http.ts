import { jsonError } from '@/lib/api-error';
import { PlatformBillingError } from './service';

const MESSAGES: Record<string, string> = {
  platform_billing_unconfigured: 'Arcops billing is not configured yet.',
  platform_billing_event_in_progress: 'Stripe is already processing this event.',
  checkout_disabled: 'Checkout is temporarily unavailable.',
  billing_livemode_mismatch: 'Billing mode is not configured safely.',
  billing_price_contract_mismatch:
    'The configured Stripe price does not match the active plan contract.',
  billing_subscription_exists:
    'This Product already has a subscription. Manage it in the billing portal.',
  billing_customer_not_found: 'No billing account exists for this Product yet.',
  billing_checkout_url_missing: 'Stripe did not return a Checkout URL.',
  billing_checkout_confirmation_pending: 'Your completed Checkout is still being confirmed.',
  billing_checkout_confirmation_invalid: 'This Checkout does not match the current Product.',
  billing_subscription_id_missing: 'The Stripe event does not identify a subscription.',
  billing_subscription_identity_invalid:
    'The Stripe subscription does not match a valid Arcops Cloud plan.',
  billing_subscription_site_mismatch: 'The Stripe subscription does not match this Product.',
  billing_subscription_customer_mismatch:
    'The Stripe subscription does not match this workspace billing account.',
  billing_product_already_subscribed: 'This Product is already linked to another subscription.',
  platform_billing_provider_unavailable: 'Stripe is temporarily unavailable. Try again shortly.',
  site_not_found: 'Site not found.',
  invalid_topup_pack_amount: 'Select one of the supported prepaid Tool Credit packs.',
  invalid_idempotency_key: 'The billing idempotency key format is invalid.',
  invalid_checkout_plan: 'The selected plan is not active for this billing configuration.',
  topup_amount_mismatch: 'The Tool Credit pack payment amount did not match the expected total.',
  topup_currency_mismatch: 'Tool Credit packs must be settled in USD.',
  topup_payment_not_paid: 'The Tool Credit pack payment has not settled yet.',
  topup_session_incomplete: 'The Tool Credit pack checkout session is not complete.',
  billing_topup_identity_invalid: 'The Tool Credit top-up payload is missing workspace identity.',
  billing_topup_org_mismatch: 'The Tool Credit top-up does not match this workspace.',
  topup_packs_disabled: 'Prepaid Tool Credit top-up packs are disabled for this release.',
};

export function sendPlatformBillingError(res: any, error: unknown) {
  if (error instanceof PlatformBillingError) {
    return jsonError(res, {
      code: error.code,
      message: MESSAGES[error.code] ?? 'The billing request failed safely.',
      httpStatus: error.httpStatus,
    });
  }
  return jsonError(res, {
    code: 'platform_billing_internal_error',
    message: 'The billing request failed safely.',
    httpStatus: 500,
  });
}
