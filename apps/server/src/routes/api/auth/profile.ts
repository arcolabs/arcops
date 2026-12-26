import { createFileRoute } from '@tanstack/react-router';
import { eq } from 'drizzle-orm';

import { account, user } from '@/db/schema';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withBaSession } from '@/lib/ba-session';
import { systemDb } from '@/lib/db/tenant';
import { allMethods } from '@/server/next-shim';

const NAME_MAX = 100;

const handler = withBaSession(async function profileHandler(req: any, res: any) {
  if (req.method === 'GET') {
    const rows = await systemDb
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      })
      .from(user)
      .where(eq(user.id, req.user.baUserId))
      .limit(1);
    if (!rows[0]) {
      return jsonError(res, {
        code: 'profile_not_found',
        message: 'Account profile was not found.',
        httpStatus: 404,
      });
    }
    const providers = await systemDb
      .select({ providerId: account.providerId })
      .from(account)
      .where(eq(account.userId, req.user.baUserId));
    return res.status(200).json({
      profile: {
        ...rows[0],
        providers: [...new Set(providers.map((row) => row.providerId))],
      },
    });
  }

  if (req.method === 'PATCH') {
    if (typeof req.body?.name !== 'string') {
      return jsonError(res, {
        code: 'invalid_input',
        message: 'Name is required.',
        httpStatus: 422,
        detail: { field: 'name' },
      });
    }
    const name = req.body.name.trim();
    if (!name || name.length > NAME_MAX) {
      return jsonError(res, {
        code: 'invalid_input',
        message: `Name must be between 1 and ${NAME_MAX} characters.`,
        httpStatus: 422,
        detail: { field: 'name' },
      });
    }
    const rows = await systemDb
      .update(user)
      .set({ name })
      .where(eq(user.id, req.user.baUserId))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      });
    if (!rows[0]) {
      return jsonError(res, {
        code: 'profile_not_found',
        message: 'Account profile was not found.',
        httpStatus: 404,
      });
    }
    void logAudit({
      user: req.user,
      req,
      action: 'account.profile_updated',
      targetType: 'user',
      targetId: req.user.baUserId,
      metadata: { fields: ['name'] },
    });
    return res.status(200).json({ profile: rows[0] });
  }

  res.setHeader('Allow', 'GET, PATCH');
  return jsonError(res, {
    code: 'method_not_allowed',
    message: 'Method not allowed.',
    httpStatus: 405,
  });
});

export const Route = createFileRoute('/api/auth/profile')({
  server: { handlers: allMethods(handler) },
});
