import type { NextApiResponse } from '@/lib/http-types';
import { jsonError } from '@/lib/api-error';

import { INTEGRATION_ERROR_CODES, type IntegrationErrorCode } from './contracts';

type IntegrationErrorSpec = { httpStatus: number; message: string };

export const INTEGRATION_ERROR_SPECS = {
  bing_integration_disabled: {
    httpStatus: 503,
    message: 'Bing Webmaster integration is not enabled.',
  },
  bing_quota_exceeded: {
    httpStatus: 409,
    message: 'The Bing URL submission quota is not available for this batch.',
  },
  binding_plan_stale: {
    httpStatus: 409,
    message: 'The integration plan is stale. Create a new plan and review it.',
  },
  credential_invalid: { httpStatus: 400, message: 'The provider credential is invalid.' },
  grant_binding_mismatch: {
    httpStatus: 409,
    message: 'The selected grant does not match this site binding.',
  },
  grant_reconnect_required: { httpStatus: 409, message: 'The provider grant must be reconnected.' },
  grant_selection_required: {
    httpStatus: 409,
    message: 'Select a provider grant before continuing.',
  },
  integration_admin_required: {
    httpStatus: 403,
    message: 'An integration administrator must complete this action.',
  },
  indexnow_disabled: { httpStatus: 503, message: 'IndexNow submissions are not enabled.' },
  indexnow_host_mismatch: {
    httpStatus: 400,
    message: 'Every URL must belong to the configured site host.',
  },
  indexnow_key_invalid: {
    httpStatus: 409,
    message: 'The IndexNow key file could not be verified for this site.',
  },
  legacy_adoption_requires_human: {
    httpStatus: 409,
    message: 'A human administrator must confirm legacy credential ownership.',
  },
  oauth_client_not_configured: {
    httpStatus: 503,
    message: 'The provider OAuth application is not configured.',
  },
  oauth_state_invalid: {
    httpStatus: 400,
    message: 'The provider OAuth state is invalid or expired.',
  },
  provider_binding_retired: {
    httpStatus: 409,
    message: 'The provider binding generation is retired.',
  },
  provider_console_required: {
    httpStatus: 409,
    message: 'Complete credential revocation in the provider console.',
  },
  provider_not_supported: {
    httpStatus: 400,
    message: 'This integration provider is not supported.',
  },
  provider_request_failed: {
    httpStatus: 502,
    message: 'The provider request failed. Try again later.',
  },
  site_binding_invalid: {
    httpStatus: 400,
    message: 'The selected provider site does not match this Arcops site.',
  },
  stripe_account_unavailable: {
    httpStatus: 409,
    message: 'This Stripe account cannot be claimed.',
  },
  yandex_integration_disabled: {
    httpStatus: 503,
    message: 'Yandex Webmaster integration is not enabled.',
  },
  yandex_quota_exceeded: {
    httpStatus: 409,
    message: 'The Yandex recrawl daily quota is exhausted for this batch.',
  },
} as const satisfies Record<IntegrationErrorCode, IntegrationErrorSpec>;

if (Object.keys(INTEGRATION_ERROR_SPECS).length !== INTEGRATION_ERROR_CODES.length) {
  throw new Error('integration_error_registry_drift');
}
export function sendIntegrationError(
  res: NextApiResponse,
  code: IntegrationErrorCode,
  cause?: unknown,
): void {
  const spec = INTEGRATION_ERROR_SPECS[code];
  if (cause !== undefined) {
    // Provider/DB errors can contain credentials and tenant resource IDs.
    // Only the allowlisted fixed code crosses the logging boundary.
    console.error(`[integration] ${code}`);
  }
  jsonError(res, { code, message: spec.message, httpStatus: spec.httpStatus });
}
