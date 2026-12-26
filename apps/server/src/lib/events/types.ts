// Shared types + per-transport config schemas for the S8d events subsystem
// (docs/design/s8d-events-webhooks.md §3/§5). The plaintext config shapes live
// here as zod schemas; only the AES-GCM ciphertext ever touches the DB
// (notification_endpoints.encrypted_config).
import { z } from 'zod';

// §3: single pinned version for now. Adding fields = non-breaking; changing
// field semantics = bump.
export const EVENT_API_VERSION = '2026-07-17';

// The common envelope every transport renders from. For transport=webhook
// (8d-2) this exact shape is the POST body; chat transports (Lark/Slack)
// render their own payloads from it.
export type OutboundEnvelope = {
  id: string; // evt_…
  type: string;
  api_version: string;
  created_at: Date;
  org_id: string;
  org_slug?: string;
  site: { id: number; domain: string } | null;
  data: Record<string, unknown>;
};

export const larkConfigSchema = z.object({
  webhookUrl: z.string().url(),
  secret: z.string().optional(),
});
export type LarkConfig = z.infer<typeof larkConfigSchema>;

// Generic webhook and chat-destination configs share the same encrypted
// endpoint table while keeping transport-specific validation at delivery.
export const webhookConfigSchema = z.object({
  url: z.string().url(),
  secret: z.string().min(1),
});
export type WebhookConfig = z.infer<typeof webhookConfigSchema>;
export const slackConfigSchema = z.object({
  webhookUrl: z.string().url(),
});
export type SlackConfig = z.infer<typeof slackConfigSchema>;

export type Transport = 'webhook' | 'lark' | 'slack';
