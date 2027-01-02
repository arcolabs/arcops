import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { logAudit } from '@/lib/audit';
import { badRequest, jsonError, methodNotAllowed } from '@/lib/api-error';
import { encrypt } from '@/lib/crypto';
import { requireCurrentOrgAdminOrAdminApiKeyActor, workspaceAdminRequired } from '@/lib/org-admin';
import { allMethods } from '@/server/next-shim';
import { newWebhookSecret } from '@/lib/events/signature';
import { assertDeliveryUrlAllowed, urlHost } from '@/lib/events/url-guard';
import {
  decryptConfig,
  presentEndpoint,
  updateEndpointInputSchema,
} from '@/lib/events/endpoint-config';

// Single event destination (design §8). `:id` is the external endpoint_uid
// (we_…). Org boundary: TenantDB verbs filter by org_id, so a cross-org uid
// reads as 404 (existence is not leaked).
//
// PATCH supports name / url / enabled_events / site_filter / status
// (active|disabled — re-enabling also clears the circuit-breaker counter)
// and rotate_secret (mints a new whsec_; plaintext in THIS response only).
async function webhookEndpointHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    const endpointUid = String(req.query.id ?? '');

    if (req.method === 'GET') {
      const row = await tdb.getNotificationEndpoint(endpointUid);
      if (!row) return endpointNotFound(res);
      return res.status(200).json({ endpoint: presentEndpoint(row) });
    }

    if (req.method === 'PATCH') {
      if (!(await requireCurrentOrgAdminOrAdminApiKeyActor(req))) {
        return workspaceAdminRequired(res);
      }
      const row = await tdb.getNotificationEndpoint(endpointUid);
      if (!row) return endpointNotFound(res);

      const parsed = updateEndpointInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return badRequest(res, {
          code: 'invalid_endpoint_update',
          message: 'Invalid event destination update.',
          detail: {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          },
        });
      }
      const input = parsed.data;

      if (input.url != null) {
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
      }

      // Config rewrite (url and/or secret rotation) happens against the
      // decrypted existing config so untouched fields survive.
      let encryptedConfig: string | undefined;
      let rotatedSecret: string | undefined;
      if (input.rotate_secret && row.transport !== 'webhook') {
        return badRequest(res, {
          code: 'secret_rotation_not_supported',
          message: 'Only generic webhook destinations use an Arcops signing secret.',
        });
      }
      if (input.url != null || input.rotate_secret) {
        const config = decryptConfig(row.encryptedConfig, row.ciphertextKeyId);
        if (input.url != null) {
          if (row.transport === 'webhook') config.url = input.url;
          else config.webhookUrl = input.url;
        }
        if (input.rotate_secret) {
          rotatedSecret = newWebhookSecret();
          config.secret = rotatedSecret;
        }
        encryptedConfig = encrypt(JSON.stringify(config))!;
      }

      const updated = await tdb.updateNotificationEndpoint(endpointUid, {
        ...(input.name != null ? { name: input.name } : {}),
        ...(input.enabled_events != null ? { enabledEvents: input.enabled_events } : {}),
        ...(input.site_filter !== undefined ? { siteFilter: input.site_filter } : {}),
        // Re-enable clears the circuit-breaker counter (design §4: recovery
        // from auto_disabled is this manual path).
        ...(input.status != null
          ? {
              status: input.status,
              ...(input.status === 'active' ? { consecutiveFailures: 0 } : {}),
            }
          : {}),
        ...(encryptedConfig != null
          ? { encryptedConfig, expectedCredentialVersion: row.credentialVersion }
          : {}),
      });
      if (!updated) {
        if (encryptedConfig != null) {
          return jsonError(res, {
            code: 'endpoint_changed',
            message:
              'Event destination changed while it was being updated; retry with a fresh read.',
            httpStatus: 409,
          });
        }
        return endpointNotFound(res);
      }

      void logAudit({
        user: req.user,
        req,
        action: 'event_destination.updated',
        targetType: 'event_destination',
        targetId: endpointUid,
        metadata: {
          fields: Object.keys(input).filter((k) => (input as any)[k] !== undefined),
          ...(input.url != null ? { url_host: urlHost(input.url) } : {}),
        },
      });

      return res.status(200).json({
        endpoint: presentEndpoint(updated),
        ...(rotatedSecret != null ? { secret: rotatedSecret } : {}),
      });
    }

    if (req.method === 'DELETE') {
      if (!(await requireCurrentOrgAdminOrAdminApiKeyActor(req))) {
        return workspaceAdminRequired(res);
      }
      const row = await tdb.getNotificationEndpoint(endpointUid);
      if (!row) return endpointNotFound(res);
      await tdb.deleteNotificationEndpoint(endpointUid);
      void logAudit({
        user: req.user,
        req,
        action: 'event_destination.deleted',
        targetType: 'event_destination',
        targetId: endpointUid,
        metadata: { name: row.name, transport: row.transport },
      });
      return res.status(200).json({ deleted: true, id: endpointUid });
    }

    return methodNotAllowed(res, ['GET', 'PATCH', 'DELETE']);
  });
}

function endpointNotFound(res: any) {
  return jsonError(res, {
    code: 'endpoint_not_found',
    message: 'Event destination not found.',
    httpStatus: 404,
  });
}

const handler = withAuthOrToken(webhookEndpointHandler, {
  requiredScope: { GET: 'read', PATCH: 'write', DELETE: 'write' },
});

export const Route = createFileRoute('/api/webhook-endpoints/$id')({
  server: { handlers: allMethods(handler) },
});
