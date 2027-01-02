import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { logAudit } from '@/lib/audit';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { encrypt } from '@/lib/crypto';
import { requireCurrentOrgAdminOrAdminApiKeyActor, workspaceAdminRequired } from '@/lib/org-admin';
import { allMethods } from '@/server/next-shim';
import { newEndpointUid } from '@/lib/events/ids';
import { newWebhookSecret } from '@/lib/events/signature';
import { assertDeliveryUrlAllowed, urlHost } from '@/lib/events/url-guard';
import { createEndpointInputSchema, presentEndpoint } from '@/lib/events/endpoint-config';

// S8d-2 product surface (design §8): org-scoped event destinations.
//
// Secret discipline (design §3/§11): the plaintext `whsec_` secret is
// returned ONCE here, in the create response. Every other projection
// (list/show) goes through presentEndpoint, which never carries it.
async function webhookEndpointsHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method === 'GET') {
      const rows = await tdb.listNotificationEndpoints();
      return res.status(200).json({ endpoints: rows.map(presentEndpoint) });
    }

    if (req.method === 'POST') {
      if (!(await requireCurrentOrgAdminOrAdminApiKeyActor(req))) {
        return workspaceAdminRequired(res);
      }
      const parsed = createEndpointInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return badRequest(res, {
          code: 'invalid_endpoint',
          message: 'Invalid event destination input.',
          detail: {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          },
        });
      }
      const input = parsed.data;

      // SSRF discipline at write time (design §11) — and again at delivery
      // time inside the transport, so a config written before a guard
      // tightening still can't reach internal ranges.
      try {
        await assertDeliveryUrlAllowed(input.url);
      } catch (err) {
        return badRequest(res, {
          code: 'url_not_allowed',
          message:
            'Endpoint URL is not an allowed delivery target (https only; no internal ranges, loopback, or arcops itself).',
          detail: { reason: (err as Error).message, url_host: urlHost(input.url) },
        });
      }

      const secret = input.transport === 'webhook' ? newWebhookSecret() : undefined;
      const config =
        input.transport === 'webhook'
          ? { url: input.url, secret }
          : input.transport === 'lark'
            ? { webhookUrl: input.url, ...(input.secret ? { secret: input.secret } : {}) }
            : { webhookUrl: input.url };
      const row = await tdb.createNotificationEndpoint({
        endpointUid: newEndpointUid(),
        transport: input.transport,
        name: input.name,
        encryptedConfig: encrypt(JSON.stringify(config))!,
        enabledEvents: input.enabled_events,
        siteFilter: input.site_filter ?? null,
      });

      void logAudit({
        user: req.user,
        req,
        action: 'event_destination.created',
        targetType: 'event_destination',
        targetId: row.endpointUid,
        metadata: {
          transport: input.transport,
          name: input.name,
          url_host: urlHost(input.url),
          enabled_events: input.enabled_events,
        },
      });

      return res.status(201).json({
        endpoint: presentEndpoint(row),
        // Plaintext shown exactly once — save it now. Lost = rotate via PATCH.
        ...(secret ? { secret } : {}),
      });
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  });
}

const handler = withAuthOrToken(webhookEndpointsHandler, {
  requiredScope: { GET: 'read', POST: 'write' },
});

export const Route = createFileRoute('/api/webhook-endpoints/')({
  server: { handlers: allMethods(handler) },
});
