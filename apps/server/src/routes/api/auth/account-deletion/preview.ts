import { createFileRoute } from '@tanstack/react-router';

import { buildAccountDeletionPreview } from '@/lib/account-deletion';
import { jsonError } from '@/lib/api-error';
import { withBaSession } from '@/lib/ba-session';
import { allMethods } from '@/server/next-shim';

export const routeHandler = withBaSession(async function accountDeletionPreviewHandler(
  req: any,
  res: any,
) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }

  const preview = await buildAccountDeletionPreview(req.user.baUserId);
  if (!preview) {
    return jsonError(res, {
      code: 'account_not_found',
      message: 'Account was not found.',
      httpStatus: 404,
    });
  }

  return res.status(200).json({ preview });
});

export const Route = createFileRoute('/api/auth/account-deletion/preview')({
  server: { handlers: allMethods(routeHandler) },
});
