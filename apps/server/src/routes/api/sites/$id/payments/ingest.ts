import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  PAYMENT_PROVIDERS,
  parsePaymentIngestPayload,
  paymentSecretProvisionSchema,
  type PaymentProviderName,
} from '@/lib/payments/contracts';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

function positiveSiteId(raw: unknown): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function resolveAppBaseUrl(req: any): string {
  const envBase = process.env.BETTER_AUTH_URL?.trim().replace(/\/+$/, '');
  if (envBase && envBase.startsWith('http')) return envBase;
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host;
  if (host) {
    const proto = req.headers?.['x-forwarded-proto'] || 'https';
    return `${proto}://${host}`;
  }
  return resolveRuntimeOrigin();
}

async function paymentsIngestHandler(req: any, res: any) {
  const siteId = positiveSiteId(req.query.id);
  if (siteId == null) {
    return jsonError(res, {
      code: 'not_found',
      message: 'Site not found.',
      httpStatus: 404,
    });
  }

  return withTenant(req, res, async (tdb) => {
    // Enforce tenant ownership BEFORE inspecting request body so bodyless
    // cross-tenant probes always receive 404 rather than 422.
    await tdb.assertSiteInOrg(siteId);
    const baseUrl = resolveAppBaseUrl(req);

    if (req.method === 'GET') {
      const payments = await tdb.getSitePaymentsState(siteId, baseUrl);
      return res.status(200).json({ payments });
    }

    if (req.method === 'DELETE') {
      if (!(await requireCurrentOrgAdminActor(req))) {
        return workspaceAdminRequired(res);
      }
      const payments = await tdb.disableSitePayments(siteId, baseUrl);
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'payments.webhook_disabled',
        targetType: 'site',
        targetId: siteId,
        metadata: {},
      });
      return res.status(200).json({ payments });
    }

    if (req.method === 'POST') {
      const body = req.body ?? {};

      // Action 1: Provision or rotate per-site payment webhook secret (admin-gated)
      if (
        body &&
        typeof body === 'object' &&
        (body.action === 'provision_secret' || body.action === 'rotate_secret')
      ) {
        if (!(await requireCurrentOrgAdminActor(req))) {
          return workspaceAdminRequired(res);
        }
        const parsedAction = paymentSecretProvisionSchema.safeParse(body);
        if (!parsedAction.success) {
          const issue = parsedAction.error.issues[0];
          return jsonError(res, {
            code: 'invalid_input',
            message: issue?.message ?? 'Invalid secret configuration payload.',
            httpStatus: 422,
          });
        }
        const rawProv = parsedAction.data.provider?.toLowerCase();
        const provider: PaymentProviderName = PAYMENT_PROVIDERS.includes(
          rawProv as PaymentProviderName,
        )
          ? (rawProv as PaymentProviderName)
          : 'oxapay';

        const { payments, secret } = await tdb.provisionSitePaymentsSecret(siteId, {
          provider,
          customSecret: parsedAction.data.webhook_secret,
          baseUrl,
        });
        void logAudit({
          user: req.user,
          req,
          siteId,
          action:
            parsedAction.data.action === 'rotate_secret'
              ? 'payments.secret_rotated'
              : 'payments.secret_provisioned',
          targetType: 'site',
          targetId: siteId,
          metadata: {
            provider,
            credential_version: payments.credential_version,
          },
        });
        return res.status(200).json({ payments, secret });
      }

      // Action 2: Ingest one or more payment events (charge / refund / subscription)
      const parsed = parsePaymentIngestPayload(body);
      if (!parsed.ok) {
        const httpStatus =
          parsed.code === 'missing_occurred_at' || parsed.code === 'invalid_occurred_at'
            ? 400
            : 422;
        return jsonError(res, {
          code: parsed.code,
          message: parsed.message,
          detail: parsed.field ? { field: parsed.field } : undefined,
          httpStatus,
        });
      }

      if (parsed.items.length === 0) {
        return res.status(200).json({
          ok: true,
          processed: 0,
          duplicates: 0,
          ignored: parsed.ignoredCount,
          results: [],
        });
      }

      const result = await tdb.ingestSitePayments(siteId, parsed.items);
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'payments.events_ingested',
        targetType: 'site',
        targetId: siteId,
        metadata: {
          processed: result.processed,
          duplicates: result.duplicates,
          ignored: parsed.ignoredCount,
          providers: [...new Set(parsed.items.map((i) => i.provider))],
        },
      });

      return res.status(200).json({
        ok: true,
        processed: result.processed,
        duplicates: result.duplicates,
        ignored: parsed.ignoredCount,
        results: result.results,
      });
    }

    return methodNotAllowed(res, ['GET', 'POST', 'DELETE']);
  });
}

export const routeHandler = withAuthOrToken(paymentsIngestHandler, {
  requiredScope: { GET: 'read', POST: 'write', DELETE: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/payments/ingest')({
  server: { handlers: allMethods(routeHandler) },
});
