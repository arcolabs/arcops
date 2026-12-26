import { jsonError } from '@/lib/api-error';
import { BingIntegrationError } from './bing';

export function bingIntegrationErrorResponse(res: any, error: unknown) {
  if (error instanceof BingIntegrationError) {
    return jsonError(res, {
      code: error.code,
      message: error.message,
      httpStatus: error.httpStatus,
    });
  }
  console.error('[Bing integration] provider_request_failed');
  return jsonError(res, {
    code: 'provider_request_failed',
    message: 'The provider request failed. Try again later.',
    httpStatus: 502,
  });
}

export function parsePositiveSiteId(value: unknown): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
