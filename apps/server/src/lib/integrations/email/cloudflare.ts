// src/lib/integrations/email/cloudflare.ts
//
// CloudflareEmailProvider — wraps the EXISTING Cloudflare Email Service send
// path (moved here verbatim from src/lib/inbox.ts, S8b). Wire behavior is
// byte-identical to the pre-S8b path: same endpoint, same payload shape, same
// ASCII-escaped JSON body, same error strings (`cf_send_failed: …` keeps its
// api-error mapping).
//
// Two construction sources:
//   - a site_integrations row (provider 'cloudflare_email') — config per §3.5
//   - the legacy compatibility path (per-site sites.cf_email_* columns) via
//     legacyCloudflareEmailCreds() — used only when the site has no active
//     integration row yet.  A global CF_EMAIL_* environment credential is
//     intentionally not a runtime fallback: it has no tenant owner and would
//     make a missing binding look configured for every site.
//
// The compatibility Worker still targets /api/inbox/webhook. V2 provisions a
// connection-scoped Worker and parses MIME in its dedicated webhook route, so
// this outbound provider seam still has no second inbound parser.

import { createHash } from 'node:crypto';

import { decrypt } from '@/lib/crypto';
import { readBoundedJson } from '@/lib/email-integrations/response';
import type { CloudflareEmailConfig } from '../config-schemas';
import {
  EmailSendError,
  IntegrationError,
  type EmailProvider,
  type EmailSendOptions,
  type EmailSendResult,
  type HealthResult,
  type OutboundEmail,
} from '../types';

type FetchImpl = typeof fetch;

type CloudflareAttachment = {
  content: string; // base64-encoded
  filename: string;
  type: string; // MIME type
  disposition?: 'attachment' | 'inline';
  content_id?: string;
};

type CloudflareSendPayload = {
  from: string | { address: string; name?: string };
  to: string | string[];
  cc?: string[];
  bcc?: string[];
  reply_to?: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: CloudflareAttachment[];
};

type CloudflareSendResponse = {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  result: {
    message_id?: string;
    delivered: string[];
    permanent_bounces: string[];
    queued: string[];
  } | null;
};

export const CLOUDFLARE_MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
const MAX_CLOUDFLARE_JSON_BYTES = 1024 * 1024;

function boundedProviderString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function boundedAddressList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 1_000) return null;
  return value.every((item) => boundedProviderString(item, 320)) ? value : null;
}

function parseCloudflareSendResponse(value: unknown): CloudflareSendResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.success !== 'boolean' || !Array.isArray(record.errors)) return null;
  const errors = record.errors.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const error = item as Record<string, unknown>;
    return Number.isFinite(error.code) && boundedProviderString(error.message, 2_000)
      ? [{ code: Number(error.code), message: error.message }]
      : [];
  });
  if (errors.length !== record.errors.length) return null;
  if (record.result === null) return { success: record.success, errors, result: null };
  if (!record.result || typeof record.result !== 'object' || Array.isArray(record.result))
    return null;
  const result = record.result as Record<string, unknown>;
  const delivered = boundedAddressList(result.delivered);
  const permanentBounces = boundedAddressList(result.permanent_bounces);
  const queued = boundedAddressList(result.queued);
  if (!delivered || !permanentBounces || !queued) return null;
  if (result.message_id !== undefined && !boundedProviderString(result.message_id, 1_000))
    return null;
  return {
    success: record.success,
    errors,
    result: {
      ...(result.message_id ? { message_id: result.message_id as string } : {}),
      delivered,
      permanent_bounces: permanentBounces,
      queued,
    },
  };
}

// Escape every non-ASCII codepoint as \uXXXX. CF's JSON parser decodes the
// escapes back to the original characters, but the body on the wire is pure
// ASCII — so nothing downstream (fetch/undici/Next/CF edge) can ever see a
// byte > 127 and blow up with a ByteString conversion error. Belt and
// braces: fetch already encodes string body as UTF-8, but a TypeError with
// no stack frames was still surfacing in prod, so we strip the source of
// the problem entirely.
function toAsciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u0080-\uFFFF]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

function cloudflarePayload(msg: OutboundEmail): CloudflareSendPayload {
  return {
    from: msg.from,
    to: msg.to,
    ...(msg.cc && msg.cc.length > 0 ? { cc: msg.cc } : {}),
    ...(msg.bcc && msg.bcc.length > 0 ? { bcc: msg.bcc } : {}),
    ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
    subject: msg.subject,
    ...(msg.text !== undefined ? { text: msg.text } : {}),
    ...(msg.html !== undefined ? { html: msg.html } : {}),
    ...(msg.headers !== undefined ? { headers: msg.headers } : {}),
    ...(msg.attachments && msg.attachments.length > 0
      ? {
          attachments: msg.attachments.map((a): CloudflareAttachment => ({
            content: typeof a.content === 'string' ? a.content : a.content.toString('base64'),
            filename: a.filename,
            type: a.contentType ?? 'application/octet-stream',
            disposition: 'attachment',
          })),
        }
      : {}),
  };
}

// Cloudflare's 5 MiB ceiling is for the whole encoded request, not raw
// attachment bytes. Use the exact ASCII wire representation before durable
// acceptance so an impossible payload never receives a 202.
export function assertCloudflareEmailSize(msg: OutboundEmail): void {
  const bytes = Buffer.byteLength(toAsciiJson(cloudflarePayload(msg)), 'ascii');
  if (bytes > CLOUDFLARE_MAX_MESSAGE_BYTES) throw new Error('payload_too_large');
}

// Legacy credential resolution: per-site columns are the only compatibility
// source.  Resolve the pair as a UNIT — never mix a per-site account id with
// another scope's token.  The former global CF_EMAIL_* fallback was removed
// in S2E because it has no organization owner and can silently cross tenants.
export function legacyCloudflareEmailCreds(site: {
  cfEmailAccountId: string | null;
  cfEmailTokenEncrypted: string | null;
  cfEmailTokenCiphertextKeyId?: string | null;
}): { accountId: string; token: string } {
  if (site.cfEmailAccountId || site.cfEmailTokenEncrypted) {
    const accountId = site.cfEmailAccountId;
    const apiToken = site.cfEmailTokenEncrypted
      ? decrypt(site.cfEmailTokenEncrypted, site.cfEmailTokenCiphertextKeyId)
      : null;
    if (!accountId || !apiToken) throw new Error('cf_email_site_creds_incomplete');
    return { accountId, token: apiToken };
  }
  throw new Error('cf_email_creds_not_configured');
}

export function legacyCloudflareEmailBinding(creds: { accountId: string; token: string }): string {
  const digest = createHash('sha256')
    .update('arcops-email-legacy-cloudflare-v1\0')
    .update(creds.accountId)
    .update('\0')
    .update(creds.token)
    .digest('hex');
  return `legacy:cloudflare_email:${digest}`;
}

export class CloudflareEmailProvider implements EmailProvider {
  readonly provider = 'cloudflare_email' as const;
  private readonly accountId: string;
  private readonly token: string;
  private readonly fetchImpl: FetchImpl;

  constructor(
    config: Pick<CloudflareEmailConfig, 'accountId' | 'token'>,
    opts: { fetchImpl?: FetchImpl } = {},
  ) {
    this.accountId = config.accountId;
    this.token = config.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async send(msg: OutboundEmail, _options: EmailSendOptions = {}): Promise<EmailSendResult> {
    const payload = cloudflarePayload(msg);
    assertCloudflareEmailSize(msg);

    const url = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/email/sending/send`;
    const body = toAsciiJson(payload);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      const rawJson = await readBoundedJson(res, MAX_CLOUDFLARE_JSON_BYTES);
      const json = parseCloudflareSendResponse(rawJson);
      if (res.ok && !json) {
        throw new EmailSendError(
          'cloudflare_email',
          'cloudflare_invalid_success',
          'cf_send_failed: provider returned an unreadable success response',
          'unknown',
          false,
        );
      }
      if (!res.ok || !json?.success) {
        const msgText = json?.errors?.[0]?.message || `http ${res.status}`;
        // A freshly refreshed OAuth access token can observe a sub-second
        // propagation lag between dash.cloudflare.com and api.cloudflare.com
        // (returning 401 before the edge PoP sees the new grant). Because 401
        // is rejected at the auth gate (`outcome: 'not_accepted'`), retrying it
        // with backoff carries zero duplicate-send risk.
        const retryable = res.status === 429 || res.status === 401;
        const outcome = res.status >= 500 ? 'unknown' : 'not_accepted';
        throw new EmailSendError(
          'cloudflare_email',
          `cloudflare_http_${res.status}`,
          `cf_send_failed: ${msgText}`,
          outcome,
          retryable,
        );
      }
      const delivered = json.result?.delivered ?? [];
      const queued = json.result?.queued ?? [];
      const permanentBounces = json.result?.permanent_bounces ?? [];
      const recipientCount = new Set([
        ...msg.to.map((address) => address.toLowerCase()),
        ...(msg.cc ?? []).map((address) => address.toLowerCase()),
        ...(msg.bcc ?? []).map((address) => address.toLowerCase()),
      ]).size;
      if (!json.result?.message_id) {
        throw new EmailSendError(
          'cloudflare_email',
          'cloudflare_missing_message_id',
          'cf_send_failed: provider accepted the request without a message id',
          'unknown',
          false,
        );
      }
      const hasRecipientOutcome =
        delivered.length > 0 || queued.length > 0 || permanentBounces.length > 0;
      const recipientSummary = hasRecipientOutcome
        ? {
            expected: recipientCount,
            delivered: delivered.length,
            queued: queued.length,
            permanentBounces: permanentBounces.length,
          }
        : undefined;
      return {
        messageId: json.result.message_id,
        ...(recipientSummary ? { recipientSummary } : {}),
        ...(permanentBounces.length > 0
          ? { providerEventStatus: 'bounced' as const }
          : hasRecipientOutcome && queued.length === 0 && delivered.length === recipientCount
            ? { providerEventStatus: 'delivered' as const }
            : {}),
      };
    } catch (err) {
      if (err instanceof EmailSendError) throw err;
      // Cloudflare documents no request-idempotency contract. A timeout or
      // network error may happen after acceptance, so automatic retry is unsafe.
      throw new EmailSendError(
        'cloudflare_email',
        'cloudflare_transport_error',
        `cf_send_failed: ${(err as Error).message}`,
        'unknown',
        false,
      );
    }
  }

  async verifyDomain(): Promise<never> {
    // Cloudflare Email Service has no create-domain/verify flow comparable
    // to Resend's; domain setup lives in the CF dashboard (Email Routing).
    throw new IntegrationError(
      'verify_domain_not_supported',
      'Cloudflare Email Service domains are managed in the CF dashboard, not via API.',
    );
  }

  async parseInboundWebhook(): Promise<never> {
    // Compatibility inbound stays on /api/inbox/webhook; V2 inbound is parsed
    // by the connection-scoped route. Keep MIME parsing out of this send seam.
    throw new IntegrationError(
      'inbound_not_supported',
      'Cloudflare inbound is served by /api/inbox/webhook (worker path), not the provider seam.',
    );
  }

  async doctor(): Promise<HealthResult> {
    const checkedAt = new Date();
    try {
      // Token validity probe: GET the account root. The send endpoint itself
      // is POST-only, and we never send a probe email from doctor.
      const res = await this.fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${this.accountId}`,
        {
          headers: { Authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const rawJson = await readBoundedJson(res, MAX_CLOUDFLARE_JSON_BYTES);
      const json =
        rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)
          ? (rawJson as { success?: boolean; errors?: { message: string }[] })
          : {};
      if (res.ok && json.success) return { status: 'ok', checkedAt };
      return {
        status: 'fail',
        checkedAt,
        error: json.errors?.[0]?.message ?? `http ${res.status}`,
      };
    } catch (err) {
      return { status: 'fail', checkedAt, error: (err as Error).message };
    }
  }
}
