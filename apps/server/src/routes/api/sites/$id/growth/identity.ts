import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { identityUpsertSchema } from '@/lib/growth/contracts';
import { GrowthIdentityError } from '@/lib/growth/identity';
import { runGrowthWrite, sendGrowthError } from '@/lib/growth/http';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

async function growthIdentityHandler(req: any, res: any) {
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, {
      code: 'not_found',
      message: 'Site not found.',
      httpStatus: 404,
    });
  }

  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    if (req.method === 'GET') {
      const identity = await tdb.growthIdentityOverview(siteId);
      return res.status(200).json({ identity });
    }

    if (req.method === 'POST') {
      const parsed = identityUpsertSchema.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return jsonError(res, {
          code: 'invalid_identity',
          message: issue?.message ?? 'Invalid identity payload.',
          detail: { field: issue?.path.join('.') || null },
          httpStatus: 422,
        });
      }

      try {
        const result = await runGrowthWrite({
          req,
          siteId,
          method: 'POST',
          path: `/api/sites/${siteId}/growth/identity`,
          payload: parsed.data,
          run: async () => {
            const identity = await tdb.upsertGrowthIdentity(siteId, parsed.data);
            void logAudit({
              user: req.user,
              req,
              siteId,
              action: 'growth.identity_upserted',
              targetType: parsed.data.account ? 'product_account' : 'product_user',
              targetId: parsed.data.account?.id ?? parsed.data.user?.id ?? null,
              metadata: {
                visitor_linked: identity.visitor_linked,
                stripe_customer_linked: identity.stripe_customer_linked,
              },
            });
            return { status: 200, body: { identity } };
          },
        });
        return res.status(result.status).json(result.body);
      } catch (err) {
        if (err instanceof GrowthIdentityError) {
          return jsonError(res, {
            code: err.code,
            message: err.message,
            httpStatus: 404,
          });
        }
        return sendGrowthError(res, err);
      }
    }

    res.setHeader('Allow', 'GET, POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  });
}

export const routeHandler = withAuthOrToken(growthIdentityHandler, {
  requiredScope: { GET: 'read', POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/growth/identity')({
  server: { handlers: allMethods(routeHandler) },
});
