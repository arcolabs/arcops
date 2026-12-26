// src/lib/integrations/email/resend.ts
//
// ResendEmailProvider (S8b, P1 design §3.1) — the outbound default for new
// sites. Config per §3.5: apiKey + signingSecret + fromDomain.
//
// Inbound shape (Resend "Receiving"): the email.received webhook carries
// METADATA ONLY (no text/html/attachment bytes — Resend's design for large
// payloads in serverless). parseInboundWebhook therefore:
//   1. verifies the svix signature (whsec_ secret, HMAC-SHA256 over
//      `${svix-id}.${svix-timestamp}.${rawBody}`, 5-min timestamp tolerance)
//   2. GET /emails/receiving/{email_id} for text/html/headers (apiKey)
//   3. downloads each attachment's signed URL (apiKey -> download_url),
//      hard-capped at 25 MiB total to match the CF ingest ceiling. The cap is
//      enforced on ACTUAL bytes streamed from the response - never on the
//      untrusted metadata `size` (which Resend's webhook fallback omits and a
//      lying upstream could understate), so an oversized attachment is aborted
//      mid-download and dropped rather than buffered/persisted.
// All of it rides the injected fetchImpl so tests never hit the network.

import crypto from 'crypto';

import { readBoundedJson } from '@/lib/email-integrations/response';
import type { ResendEmailConfig } from '../config-schemas';
import {
  EmailSendError,
  VerifyError,
  type EmailProvider,
  type EmailSendOptions,
  type EmailSendResult,
  type HealthResult,
  type InboundEmail,
  type OutboundEmail,
} from '../types';

type FetchImpl = typeof fetch;

const API_BASE = 'https://api.resend.com';
const INBOUND_ATTACHMENT_HOST = 'inbound-cdn.resend.com';
const SVIX_TOLERANCE_SECONDS = 300;
// Total inbound attachment bytes per email (matches the CF ingest ceiling).
// Exported so tests pin the cap value rather than restating a magic number.
export const MAX_INBOUND_ATTACH_BYTES = 25 * 1024 * 1024;
const MAX_RESEND_EMAIL_JSON_BYTES = 25 * 1024 * 1024;
const MAX_RESEND_SEND_JSON_BYTES = 1024 * 1024;

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

// Verify a Svix webhook signature. Throws VerifyError on any failure —
// callers map that to 401 (a bad signature is never a retryable 5xx).
// Exported for the route's unit tests.
export function verifySvixSignature(
  rawBody: string,
  headers: Record<string, string>,
  signingSecret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  const id = headers['svix-id'];
  const timestamp = headers['svix-timestamp'];
  const signature = headers['svix-signature'];
  if (!id || !timestamp || !signature) {
    throw new VerifyError('missing svix headers (svix-id / svix-timestamp / svix-signature)');
  }
  const ts = /^\d{1,20}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isSafeInteger(ts) || Math.abs(nowSeconds - ts) > SVIX_TOLERANCE_SECONDS) {
    throw new VerifyError('svix timestamp outside tolerance');
  }
  // whsec_ prefix + base64 key material (Svix standard).
  const key = Buffer.from(signingSecret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto
    .createHmac('sha256', key)
    .update(`${id}.${timestamp}.${rawBody}`)
    .digest('base64');
  // Header carries space-separated `v1,<base64>` pairs (rotations send >1).
  const candidates = signature
    .split(' ')
    .map((s) => (s.startsWith('v1,') ? s.slice(3) : null))
    .filter((s): s is string => s !== null);
  const expBuf = Buffer.from(expected);
  const ok = candidates.some((c) => {
    const cBuf = Buffer.from(c);
    return cBuf.length === expBuf.length && crypto.timingSafeEqual(cBuf, expBuf);
  });
  if (!ok) throw new VerifyError('svix signature mismatch');
}

type ResendWebhookPayload = {
  type?: string;
  data?: {
    email_id?: string;
    created_at?: string;
    from?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    message_id?: string;
    attachments?: {
      id?: string;
      filename?: string;
      content_type?: string;
      content_disposition?: string;
      content_id?: string;
    }[];
  };
};

type ResendReceivedEmail = {
  id?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  subject?: string;
  message_id?: string;
  text?: string | null;
  html?: string | null;
  headers?: Record<string, string>;
  created_at?: string;
  attachments?: {
    id?: string;
    filename?: string;
    content_type?: string;
    content_disposition?: string;
    content_id?: string;
    size?: number;
  }[];
};

function boundedOptionalString(value: unknown, maxLength: number): string | undefined;
function boundedOptionalString(
  value: unknown,
  maxLength: number,
  allowNull: true,
): string | null | undefined;
function boundedOptionalString(
  value: unknown,
  maxLength: number,
  allowNull = false,
): string | null | undefined {
  if (allowNull && value === null) return null;
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length <= maxLength ? value : undefined;
}

function boundedStringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) return undefined;
  return value.every((item) => typeof item === 'string' && item.length <= 320) ? value : undefined;
}

function resendAttachments(
  value: unknown,
): NonNullable<ResendReceivedEmail['attachments']> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const attachments: NonNullable<ResendReceivedEmail['attachments']> = [];
  for (const valueItem of value) {
    if (!valueItem || typeof valueItem !== 'object' || Array.isArray(valueItem)) return undefined;
    const item = valueItem as Record<string, unknown>;
    if (!boundedString(item.id, 200)) return undefined;
    const filename = boundedOptionalString(item.filename, 1_000);
    const contentType = boundedOptionalString(item.content_type, 200);
    const contentDisposition = boundedOptionalString(item.content_disposition, 100);
    const contentId = boundedOptionalString(item.content_id, 1_000);
    const size =
      item.size === undefined
        ? undefined
        : Number.isSafeInteger(item.size) && Number(item.size) >= 0
          ? Number(item.size)
          : null;
    if (
      (item.filename !== undefined && filename === undefined) ||
      (item.content_type !== undefined && contentType === undefined) ||
      (item.content_disposition !== undefined && contentDisposition === undefined) ||
      (item.content_id !== undefined && contentId === undefined) ||
      (contentId !== undefined && /[\r\n]/.test(contentId)) ||
      size === null
    )
      return undefined;
    attachments.push({
      id: item.id,
      ...(filename !== undefined ? { filename } : {}),
      ...(contentType !== undefined ? { content_type: contentType } : {}),
      ...(contentDisposition !== undefined ? { content_disposition: contentDisposition } : {}),
      ...(contentId !== undefined ? { content_id: contentId } : {}),
      ...(size !== undefined ? { size } : {}),
    });
  }
  return attachments;
}

function parseResendWebhookPayload(value: unknown): ResendWebhookPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!boundedString(record.type, 100)) return null;
  if (!record.data || typeof record.data !== 'object' || Array.isArray(record.data)) return null;
  const data = record.data as Record<string, unknown>;
  if (!boundedString(data.email_id, 200)) return null;
  const createdAt = boundedOptionalString(data.created_at, 100);
  const from = boundedOptionalString(data.from, 1_000);
  const to = boundedStringList(data.to);
  const cc = boundedStringList(data.cc);
  const bcc = boundedStringList(data.bcc);
  const subject = boundedOptionalString(data.subject, 2_000);
  const messageId = boundedOptionalString(data.message_id, 1_000);
  const attachments = resendAttachments(data.attachments);
  if (
    (data.created_at !== undefined && createdAt === undefined) ||
    (data.from !== undefined && from === undefined) ||
    (data.to !== undefined && to === undefined) ||
    (data.cc !== undefined && cc === undefined) ||
    (data.bcc !== undefined && bcc === undefined) ||
    (data.subject !== undefined && subject === undefined) ||
    (data.message_id !== undefined && messageId === undefined) ||
    (data.attachments !== undefined && attachments === undefined)
  )
    return null;
  return {
    type: record.type,
    data: {
      email_id: data.email_id,
      ...(createdAt !== undefined ? { created_at: createdAt } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(cc !== undefined ? { cc } : {}),
      ...(bcc !== undefined ? { bcc } : {}),
      ...(subject !== undefined ? { subject } : {}),
      ...(messageId !== undefined ? { message_id: messageId } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    },
  };
}

function parseResendReceivedEmail(value: unknown): ResendReceivedEmail | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = boundedOptionalString(record.id, 200);
  const from = boundedOptionalString(record.from, 1_000);
  const to = boundedStringList(record.to);
  const cc = boundedStringList(record.cc);
  const subject = boundedOptionalString(record.subject, 2_000);
  const messageId = boundedOptionalString(record.message_id, 1_000);
  const text = boundedOptionalString(record.text, 10 * 1024 * 1024, true);
  const html = boundedOptionalString(record.html, 10 * 1024 * 1024, true);
  const createdAt = boundedOptionalString(record.created_at, 100);
  const attachments = resendAttachments(record.attachments);
  let headers: Record<string, string> | undefined;
  if (record.headers !== undefined) {
    if (!record.headers || typeof record.headers !== 'object' || Array.isArray(record.headers))
      return null;
    const entries = Object.entries(record.headers);
    if (
      entries.length > 200 ||
      entries.some(
        ([key, item]) =>
          !key || key.length > 200 || typeof item !== 'string' || item.length > 10_000,
      )
    )
      return null;
    headers = Object.fromEntries(entries) as Record<string, string>;
  }
  if (
    (record.id !== undefined && id === undefined) ||
    (record.from !== undefined && from === undefined) ||
    (record.to !== undefined && to === undefined) ||
    (record.cc !== undefined && cc === undefined) ||
    (record.subject !== undefined && subject === undefined) ||
    (record.message_id !== undefined && messageId === undefined) ||
    (record.text !== undefined && text === undefined) ||
    (record.html !== undefined && html === undefined) ||
    (record.created_at !== undefined && createdAt === undefined) ||
    (record.attachments !== undefined && attachments === undefined)
  )
    return null;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(cc !== undefined ? { cc } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(messageId !== undefined ? { message_id: messageId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(html !== undefined ? { html } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

function emailHeader(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const normalized = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === normalized)?.[1];
}

function headerMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  const bracketed = value.match(/<[^>]+>/g);
  const ids = bracketed?.length ? bracketed : [value.trim()].filter(Boolean);
  if (ids.length > 100 || ids.some((id) => id.length > 1_000 || /[\r\n]/.test(id))) {
    throw new Error('resend_thread_headers_invalid');
  }
  return [...new Set(ids)];
}

export class ResendEmailProvider implements EmailProvider {
  readonly provider = 'resend' as const;
  private readonly config: ResendEmailConfig;
  private readonly fetchImpl: FetchImpl;

  constructor(config: ResendEmailConfig, opts: { fetchImpl?: FetchImpl } = {}) {
    this.config = config;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private apiHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async apiGet(path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${API_BASE}${path}`, {
      headers: this.apiHeaders(),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await readBoundedJson(res, MAX_RESEND_EMAIL_JSON_BYTES);
    const message =
      json &&
      typeof json === 'object' &&
      !Array.isArray(json) &&
      boundedString((json as Record<string, unknown>).message, 2_000)
        ? (json as Record<string, string>).message
        : null;
    if (!res.ok) throw new Error(`resend_api_failed: ${message ?? `http ${res.status}`}`);
    return json;
  }

  /**
   * Stream-download `url` with a HARD byte cap. Returns the content only when
   * it fits within `maxBytes`; otherwise aborts the transfer as soon as the
   * cap is crossed and reports `oversized` so the caller drops the attachment
   * without persisting (or fully buffering) the over-limit bytes. The cap is
   * on ACTUAL bytes read off the stream - never on untrusted Content-Length or
   * metadata `size`, which only serve as a pre-download hint.
   */
  private async downloadCapped(
    url: string,
    maxBytes: number,
  ): Promise<
    | { ok: true; content: Buffer }
    | { ok: false; reason: 'http_error' | 'oversized'; status?: number; bytesSeen?: number }
  > {
    // Compose a 60s download timeout with a manual abort so an oversized
    // transfer can be cancelled mid-stream instead of being buffered whole.
    const cap = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(60_000), cap.signal]);
    const fileRes = await this.fetchImpl(url, { signal, redirect: 'error' });
    if (!fileRes.ok) return { ok: false, reason: 'http_error', status: fileRes.status };
    // No streaming body (atypical for a 200 with content) - buffer + check.
    if (!fileRes.body) {
      const buf = Buffer.from(await fileRes.arrayBuffer());
      if (buf.length > maxBytes) return { ok: false, reason: 'oversized', bytesSeen: buf.length };
      return { ok: true, content: buf };
    }
    const reader = fileRes.body.getReader();
    const chunks: Buffer[] = [];
    let seen = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        seen += value.byteLength;
        if (seen > maxBytes) {
          // Cancel the transfer the moment real bytes cross the cap - do NOT
          // push the over-limit chunk or add its length to the budget.
          cap.abort();
          return { ok: false, reason: 'oversized', bytesSeen: seen };
        }
        chunks.push(Buffer.from(value));
      }
      return { ok: true, content: Buffer.concat(chunks) };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Already released or the stream errored on abort - nothing to do.
      }
    }
  }

  async send(msg: OutboundEmail, options: EmailSendOptions = {}): Promise<EmailSendResult> {
    const deliveryTag =
      options.idempotencyKey && /^[A-Za-z0-9_-]{1,256}$/.test(options.idempotencyKey)
        ? options.idempotencyKey
        : null;
    const payload: Record<string, unknown> = {
      // A bare address is fine; "Name <addr>" also accepted by Resend.
      from: msg.from,
      to: msg.to,
      ...(msg.cc && msg.cc.length > 0 ? { cc: msg.cc } : {}),
      ...(msg.bcc && msg.bcc.length > 0 ? { bcc: msg.bcc } : {}),
      ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
      subject: msg.subject,
      // text + html both set -> Resend builds multipart/alternative.
      ...(msg.text !== undefined ? { text: msg.text } : {}),
      ...(msg.html !== undefined ? { html: msg.html } : {}),
      ...(msg.headers && Object.keys(msg.headers).length > 0 ? { headers: msg.headers } : {}),
      ...(msg.attachments && msg.attachments.length > 0
        ? {
            attachments: msg.attachments.map((a) => ({
              filename: a.filename,
              content: typeof a.content === 'string' ? a.content : a.content.toString('base64'),
              ...(a.contentType ? { content_type: a.contentType } : {}),
            })),
          }
        : {}),
      ...(deliveryTag ? { tags: [{ name: 'arcops_delivery', value: deliveryTag }] } : {}),
    };
    try {
      const res = await this.fetchImpl(`${API_BASE}/emails`, {
        method: 'POST',
        headers: {
          ...this.apiHeaders(),
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      const rawJson = await readBoundedJson(res, MAX_RESEND_SEND_JSON_BYTES);
      const json =
        rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)
          ? (rawJson as Record<string, unknown>)
          : {};
      if (!res.ok) {
        const providerMessage = boundedString(json.message, 2_000)
          ? json.message
          : `http ${res.status}`;
        const message = `resend_send_failed: ${providerMessage}`;
        const providerCode =
          typeof json.name === 'string' && /^[a-z0-9_]{1,80}$/.test(json.name) ? json.name : null;
        const quotaExceeded =
          providerCode === 'daily_quota_exceeded' || providerCode === 'monthly_quota_exceeded';
        const retryable =
          !quotaExceeded && (res.status === 429 || res.status >= 500 || res.status === 409);
        const outcome = res.status >= 500 || res.status === 409 ? 'unknown' : 'not_accepted';
        throw new EmailSendError(
          'resend',
          providerCode ? `resend_${providerCode}` : `resend_http_${res.status}`,
          message,
          outcome,
          retryable,
        );
      }
      if (!boundedString(json.id, 1_000)) {
        throw new EmailSendError(
          'resend',
          'resend_invalid_success',
          'resend_send_failed: provider returned success without an email id',
          'unknown',
          Boolean(options.idempotencyKey),
        );
      }
      return { messageId: json.id };
    } catch (err) {
      if (err instanceof EmailSendError) throw err;
      // With a stable Resend idempotency key, retrying a timeout or transport
      // failure cannot create a second email within the provider's retention
      // window. Synchronous legacy sends do not supply one and stay unknown.
      throw new EmailSendError(
        'resend',
        'resend_transport_error',
        `resend_send_failed: ${(err as Error).message}`,
        'unknown',
        Boolean(options.idempotencyKey),
      );
    }
  }

  async verifyDomain(domain: string): Promise<{
    status: 'pending' | 'verified' | 'failed';
    dnsRecords?: { type: string; name: string; value: string }[];
  }> {
    const res = await this.fetchImpl(`${API_BASE}/domains`, {
      method: 'POST',
      headers: this.apiHeaders(),
      body: JSON.stringify({ name: domain }),
      signal: AbortSignal.timeout(30_000),
    });
    const rawJson = await readBoundedJson(res, MAX_RESEND_SEND_JSON_BYTES);
    const json =
      rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)
        ? (rawJson as {
            status?: string;
            records?: { record?: string; type?: string; name?: string; value?: string }[];
            message?: string;
          })
        : {};
    if (!res.ok) throw new Error(`resend_domain_failed: ${json.message ?? `http ${res.status}`}`);
    const status =
      json.status === 'verified' ? 'verified' : json.status === 'failed' ? 'failed' : 'pending';
    return {
      status,
      dnsRecords: (json.records ?? []).map((r) => ({
        type: r.type ?? r.record ?? '',
        name: r.name ?? '',
        value: r.value ?? '',
      })),
    };
  }

  async parseInboundWebhook(
    rawBody: string | Buffer,
    headers: Record<string, string>,
  ): Promise<InboundEmail> {
    const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
    verifySvixSignature(bodyText, headers, this.config.signingSecret);

    let rawPayload: unknown;
    try {
      rawPayload = JSON.parse(bodyText) as unknown;
    } catch {
      throw new VerifyError('webhook body is not valid JSON');
    }
    const payload = parseResendWebhookPayload(rawPayload);
    if (!payload) throw new Error('resend_webhook_payload_invalid');
    const data = payload.data;
    const emailId = data?.email_id;
    if (payload.type !== 'email.received' || !data || !emailId) {
      throw new VerifyError(`unsupported webhook event: ${payload.type ?? '(none)'}`);
    }

    // The webhook is metadata-only; fetch the actual content.
    const email = parseResendReceivedEmail(
      await this.apiGet(`/emails/receiving/${encodeURIComponent(emailId)}`),
    );
    if (!email) throw new Error('resend_received_email_invalid');

    // Attachments: metadata in the webhook/retrieve payload, bytes behind a
    // per-attachment signed URL. Per-attachment failures never block
    // ingestion: the bytes are dropped and a marked placeholder record
    // (attachmentError) is kept, so downstream can tell "attachment lost"
    // apart from "mail had no attachment".
    const attachments: NonNullable<InboundEmail['attachments']> = [];
    let totalBytes = 0;
    for (const meta of email.attachments ?? data.attachments ?? []) {
      if (!meta.id) continue;
      const declared =
        typeof (meta as { size?: number }).size === 'number'
          ? (meta as { size?: number }).size!
          : 0;
      const remaining = MAX_INBOUND_ATTACH_BYTES - totalBytes;
      // Advisory pre-download skip: metadata `size` is UNTRUSTED (Resend's
      // webhook fallback omits it; a lying/understated value is also possible),
      // so this only short-circuits honestly-declared oversize attachments to
      // save a network round-trip. The HARD cap is enforced on actual bytes
      // during the streamed download below - never on `declared` alone.
      if (declared > remaining) {
        console.warn(
          `[resend inbound] attachment_declared_oversized declared=${declared} remaining=${remaining}`,
        );
        // Policy drop — keep a marked record so the inbox shows "attachment
        // existed but was rejected" instead of nothing at all.
        attachments.push({
          filename: meta.filename ?? 'attachment',
          contentType: meta.content_type,
          contentId: meta.content_id ?? undefined,
          inline: meta.content_disposition === 'inline',
          attachmentError: 'oversized',
        });
        continue;
      }
      try {
        const rawDownload = await this.apiGet(
          `/emails/receiving/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(meta.id)}`,
        );
        const downloadUrl =
          rawDownload &&
          typeof rawDownload === 'object' &&
          !Array.isArray(rawDownload) &&
          boundedString((rawDownload as Record<string, unknown>).download_url, 4_096)
            ? (rawDownload as Record<string, string>).download_url
            : null;
        if (!downloadUrl) throw new Error('resend_attachment_download_url_invalid');
        const parsedDownloadUrl = new URL(downloadUrl);
        if (
          parsedDownloadUrl.protocol !== 'https:' ||
          parsedDownloadUrl.hostname !== INBOUND_ATTACHMENT_HOST ||
          parsedDownloadUrl.port ||
          parsedDownloadUrl.username ||
          parsedDownloadUrl.password
        ) {
          throw new Error('resend_attachment_download_url_unsafe');
        }
        const result = await this.downloadCapped(parsedDownloadUrl.toString(), remaining);
        if (!result.ok) {
          if (result.reason === 'oversized') {
            console.warn(
              `[resend inbound] attachment_stream_oversized seen=${result.bytesSeen} cap=${remaining}`,
            );
            attachments.push({
              filename: meta.filename ?? 'attachment',
              contentType: meta.content_type,
              contentId: meta.content_id ?? undefined,
              inline: meta.content_disposition === 'inline',
              attachmentError: 'oversized',
            });
            continue;
          }
          throw new Error(`download http ${result.status ?? 'unknown'}`);
        }
        totalBytes += result.content.length;
        attachments.push({
          filename: meta.filename ?? 'attachment',
          content: result.content,
          contentType: meta.content_type,
          contentId: meta.content_id ?? undefined,
          inline: meta.content_disposition === 'inline',
        });
      } catch {
        // Never block ingestion on one bad download — but do not drop the
        // record silently: the marked placeholder lets the inbox tell
        // "attachment lost" apart from "mail had no attachment".
        console.error('[resend inbound] attachment_fetch_failed');
        attachments.push({
          filename: meta.filename ?? 'attachment',
          contentType: meta.content_type,
          contentId: meta.content_id ?? undefined,
          inline: meta.content_disposition === 'inline',
          attachmentError: 'fetch_failed',
        });
      }
    }

    const messageId =
      email.message_id ?? data.message_id ?? `<resend-${data.email_id}@inbox-ingest.local>`;
    const rawReceivedAt = email.created_at ?? data.created_at;
    const receivedAt = rawReceivedAt ? new Date(rawReceivedAt) : new Date();
    if (Number.isNaN(receivedAt.getTime())) {
      throw new Error('resend_received_at_invalid');
    }
    const inReplyTo = headerMessageIds(emailHeader(email.headers, 'in-reply-to'))[0];
    const references = headerMessageIds(emailHeader(email.headers, 'references'));
    return {
      threadKey: messageId,
      // The retrieve payload carries the bare address in `from`; the display
      // name (when present) lives in headers.from — the route re-parses.
      from: emailHeader(email.headers, 'from') ?? email.from ?? data.from ?? '',
      to: email.to ?? data.to ?? [],
      cc: email.cc ?? data.cc ?? [],
      subject: email.subject ?? data.subject ?? '',
      text: email.text ?? undefined,
      html: email.html ?? undefined,
      attachments,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length > 0 ? { references } : {}),
      ...(email.headers ? { headers: email.headers } : {}),
      receivedAt,
      providerMessageId: data.email_id,
    };
  }

  async doctor(): Promise<HealthResult> {
    const checkedAt = new Date();
    try {
      // Token validity probe — never sends mail.
      await this.apiGet('/domains');
      return { status: 'ok', checkedAt };
    } catch (err) {
      return { status: 'fail', checkedAt, error: (err as Error).message };
    }
  }
}
