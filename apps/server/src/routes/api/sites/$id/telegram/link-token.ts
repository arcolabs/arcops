import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import {
  DEFAULT_LINK_TOKEN_TTL_SECS,
  MAX_LINK_TOKEN_TTL_SECS,
  MIN_LINK_TOKEN_TTL_SECS,
} from '@/lib/telegram/customer-links';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const linkTokenBodySchema = z
  .object({
    product_user_id: z.number().int().positive().optional(),
    user_id: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().email().max(254).optional(),
    ttl_seconds: z
      .number()
      .int()
      .min(MIN_LINK_TOKEN_TTL_SECS)
      .max(MAX_LINK_TOKEN_TTL_SECS)
      .optional(),
  })
  .strict();

export function createTelegramLinkTokenHandler(
  deps: {
    withTenantFn?: typeof withTenant;
    logAuditFn?: typeof logAudit;
  } = {},
) {
  const tenantFn = deps.withTenantFn ?? withTenant;
  const auditFn = deps.logAuditFn ?? logAudit;

  return async function handler(req: any, res: any) {
    if (req.method !== 'POST') {
      return methodNotAllowed(res, ['POST']);
    }

    const siteId = Number(req.query.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Invalid site id',
        httpStatus: 400,
      });
    }

    const parsed = linkTokenBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return jsonError(res, {
        code: 'invalid_request_body',
        message: parsed.error.issues[0]?.message ?? 'Invalid request body',
        httpStatus: 400,
      });
    }

    const { product_user_id, user_id, email, ttl_seconds } = parsed.data;
    if (product_user_id == null && !user_id && !email) {
      return jsonError(res, {
        code: 'missing_customer_identifier',
        message: 'At least one of product_user_id, user_id, or email is required.',
        httpStatus: 400,
      });
    }

    return tenantFn(req, res, async (tdb) => {
      const minted = await tdb.mintTelegramLinkToken(siteId, {
        productUserId: product_user_id ?? null,
        externalUserId: user_id ?? null,
        email: email ?? null,
        ttlSeconds: ttl_seconds ?? DEFAULT_LINK_TOKEN_TTL_SECS,
      });

      void auditFn({
        user: req.user ?? null,
        req,
        siteId,
        action: 'telegram.link_token_minted',
        targetType: 'telegram_link_token',
        targetId: minted.tokenId,
        metadata: {
          product_user_id: minted.productUserId,
          has_email: Boolean(minted.email),
          expires_at: minted.expiresAt.toISOString(),
        },
      });

      return res.status(201).json({
        token: minted.token,
        start_param: minted.startParam,
        start_command: minted.startCommand,
        deep_link_url: minted.deepLinkUrl,
        bot_username: minted.botUsername,
        product_user_id: minted.productUserId,
        email: minted.email,
        expires_at: minted.expiresAt.toISOString(),
      });
    });
  };
}

const routeHandler = withAuthOrToken(createTelegramLinkTokenHandler(), {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/telegram/link-token')({
  server: { handlers: allMethods(routeHandler) },
});
