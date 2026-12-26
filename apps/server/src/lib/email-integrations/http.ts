import { jsonError } from '@/lib/api-error';
import { EmailIntegrationError } from './contracts';

export function emailIntegrationErrorResponse(res: any, error: unknown) {
  if (error instanceof EmailIntegrationError) {
    return jsonError(res, {
      code: error.code,
      message: error.message,
      httpStatus: error.httpStatus,
    });
  }
  throw error;
}

export function parseSiteId(value: unknown): number | null {
  const siteId = Number(value);
  return Number.isSafeInteger(siteId) && siteId > 0 ? siteId : null;
}
