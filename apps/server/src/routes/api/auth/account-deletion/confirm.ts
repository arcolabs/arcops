import { createFileRoute } from '@tanstack/react-router';

import {
  AccountDeletionError,
  accountDeletionEnabled,
  accountDeletionIdempotencyHash,
  deletePersonalAccount,
  findCompletedAccountDeletion,
} from '@/lib/account-deletion';
import { jsonError } from '@/lib/api-error';
import { resolveBaSession } from '@/lib/ba-session';
import { allMethods } from '@/server/next-shim';

const CONFIRMATION = 'DELETE MY ACCOUNT';

function idempotencyHeader(req: any): unknown {
  const value = req.headers?.['idempotency-key'];
  return Array.isArray(value) ? value[0] : value;
}

export async function routeHandler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }

  if (!accountDeletionEnabled()) {
    return jsonError(res, {
      code: 'account_deletion_disabled',
      message: 'Account deletion is not enabled in this environment.',
      httpStatus: 503,
    });
  }

  try {
    const idempotencyKeyHash = accountDeletionIdempotencyHash(idempotencyHeader(req));

    // A completed request invalidates every session. The high-entropy
    // idempotency key therefore doubles as the bearer receipt for an exact
    // retry; only the minimal terminal receipt is returned.
    const completed = await findCompletedAccountDeletion(idempotencyKeyHash);
    if (completed) return res.status(200).json({ deletion: completed });

    if (req.body?.confirmation !== CONFIRMATION) {
      throw new AccountDeletionError(
        422,
        'confirmation_required',
        `confirmation must equal "${CONFIRMATION}".`,
      );
    }

    const user = await resolveBaSession(req);
    if (!user) {
      throw new AccountDeletionError(401, 'unauthorized', 'No Better Auth session.');
    }

    const deletion = await deletePersonalAccount({ user, idempotencyKeyHash });
    return res.status(200).json({ deletion });
  } catch (error) {
    if (error instanceof AccountDeletionError) {
      return jsonError(res, {
        code: error.code,
        message: error.message,
        httpStatus: error.httpStatus,
      });
    }
    console.error('[account-deletion] confirmation failed:', error);
    return jsonError(res, {
      code: 'account_deletion_failed',
      message: 'Account deletion failed safely. No partial deletion was committed.',
      httpStatus: 500,
    });
  }
}

export const Route = createFileRoute('/api/auth/account-deletion/confirm')({
  server: { handlers: allMethods(routeHandler) },
});
