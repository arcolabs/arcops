import { ApiError, sendApiError } from '@/lib/api-error';
import { fingerprintIdempotency, readIdempotencyKey, runIdempotent } from '@/lib/idempotency';
import { drizzleIdempotencyStore } from '@/lib/idempotency-store';
import type { GrowthReplayKey } from '@/lib/db/tenant';

export async function runGrowthWrite(input: {
  req: any;
  siteId: number;
  method: string;
  path: string;
  payload: unknown;
  run: (replay?: GrowthReplayKey) => Promise<{ status: number; body: unknown }>;
}) {
  const key = readIdempotencyKey(input.req.headers as Record<string, unknown>);
  const fingerprint = fingerprintIdempotency({
    method: input.method,
    path: input.path,
    payload: input.payload,
  });
  return runIdempotent(drizzleIdempotencyStore, {
    siteId: input.siteId,
    key,
    fingerprint,
    createdByEmail: input.req.user?.email,
    run: () => input.run(key ? { key, fingerprint } : undefined),
  });
}

export function sendGrowthError(res: any, err: unknown): unknown {
  if (err instanceof ApiError) return sendApiError(res, err);
  throw err;
}
