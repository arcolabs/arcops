// Pure helpers for the webhook-endpoints product surface (design §8): input
// validation, the safe response projection, and config URL extraction. No DB
// access — route handlers combine these with TenantDB verbs.
//
// Secret discipline (design §3/§11): the plaintext `whsec_` secret appears
// exactly once — in the POST create response (or the PATCH rotate response).
// `presentEndpoint` NEVER includes any part of it; the DB holds only the
// AES-GCM ciphertext of the whole config JSON.
import { z } from 'zod';

import { decrypt } from '@/lib/crypto';
import { urlHost } from './url-guard';

// enabled_events patterns: '*', a family wildcard 'inbox.*', or an exact
// dotted type 'inbox.message.received' (matching.ts semantics).
const EVENT_PATTERN = /^(\*|[a-z0-9_]+(\.[a-z0-9_]+)*(\.\*)?)$/;

export const enabledEventsSchema = z
  .array(z.string().regex(EVENT_PATTERN, 'must be "*", "family.*", or an exact event type'))
  .min(1)
  .max(50);

export const siteFilterSchema = z.array(z.number().int().positive()).max(200).nullable();

export const endpointTransportSchema = z.enum(['webhook', 'lark', 'slack']);

export const createEndpointInputSchema = z.object({
  // Omitted by pre-Event-delivery CLI clients; generic webhook remains the
  // compatibility default.
  transport: endpointTransportSchema.default('webhook'),
  name: z.string().trim().min(1).max(100),
  url: z.string().url().max(2048),
  secret: z.string().trim().max(512).optional(),
  enabled_events: enabledEventsSchema,
  site_filter: siteFilterSchema.optional(),
});
export type CreateEndpointInput = z.infer<typeof createEndpointInputSchema>;

export const updateEndpointInputSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    url: z.string().url().max(2048).optional(),
    enabled_events: enabledEventsSchema.optional(),
    site_filter: siteFilterSchema.optional(),
    // Manual disable / re-enable (re-enable also clears the circuit-breaker
    // counter). 'auto_disabled' is system-set only, never caller input.
    status: z.enum(['active', 'disabled']).optional(),
    // Mint a new whsec_ secret; the plaintext rides in this response only.
    rotate_secret: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field to update is required',
  });
export type UpdateEndpointInput = z.infer<typeof updateEndpointInputSchema>;

// What the API may ever show about an endpoint. Works on both camelCase
// drizzle rows and snake_case raw-sql rows; the ciphertext is decrypted only
// to extract the destination host (URL = credential — never returned whole).
export function presentEndpoint(row: any) {
  const encryptedConfig = row.encryptedConfig ?? row.encrypted_config;
  const ciphertextKeyId = row.ciphertextKeyId ?? row.ciphertext_key_id;
  return {
    id: row.endpointUid ?? row.endpoint_uid,
    transport: row.transport,
    name: row.name,
    enabled_events: row.enabledEvents ?? row.enabled_events ?? [],
    site_filter: row.siteFilter ?? row.site_filter ?? null,
    status: row.status,
    consecutive_failures: row.consecutiveFailures ?? row.consecutive_failures ?? 0,
    url_host: configHost(encryptedConfig, ciphertextKeyId),
    created_at: row.createdAt ?? row.created_at,
    updated_at: row.updatedAt ?? row.updated_at,
  };
}

// Host of the destination URL (webhook: config.url; lark/slack: webhookUrl;
// null when the config can't be decrypted/parsed — the
// endpoint still works, the host is just not displayable here.
export function configHost(
  encryptedConfig: string | null | undefined,
  ciphertextKeyId?: string | null,
): string | null {
  if (!encryptedConfig) return null;
  try {
    const plain = decrypt(encryptedConfig, ciphertextKeyId);
    if (!plain) return null;
    const config = JSON.parse(plain) as { url?: string; webhookUrl?: string };
    const url = config.url ?? config.webhookUrl;
    return url ? urlHost(url) : null;
  } catch {
    return null;
  }
}

// Decrypt + parse the transport config JSON. Throws on tamper/key mismatch —
// callers treat that as a server error, never as user input failure.
export function decryptConfig(
  encryptedConfig: string,
  ciphertextKeyId?: string | null,
): Record<string, unknown> {
  const plain = decrypt(encryptedConfig, ciphertextKeyId);
  if (!plain) throw new Error('config_decrypt_failed');
  return JSON.parse(plain) as Record<string, unknown>;
}

export function presentDelivery(row: any) {
  return {
    id: Number(row.id),
    event_id: row.eventUid ?? row.event_uid ?? undefined,
    endpoint_id: row.endpoint_uid,
    endpoint_name: row.endpoint_name,
    transport: row.transport,
    status: row.status,
    attempt_count: row.attempt_count ?? row.attemptCount,
    next_attempt_at: row.next_attempt_at ?? row.nextAttemptAt,
    last_http_status: row.last_http_status ?? row.lastHttpStatus ?? null,
    last_error: row.last_error ?? row.lastError ?? null,
    delivered_at: row.delivered_at ?? row.deliveredAt ?? null,
    created_at: row.created_at ?? row.createdAt,
  };
}
