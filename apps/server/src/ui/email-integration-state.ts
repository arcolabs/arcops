import { QueryRequestError } from '@/ui/query-request';

export function isEmailV2Disabled(error: Error | null): boolean {
  if (!(error instanceof QueryRequestError) || !error.body || typeof error.body !== 'object')
    return false;
  const body = error.body as { error?: { code?: unknown } };
  return body.error?.code === 'email_integration_v2_disabled';
}
