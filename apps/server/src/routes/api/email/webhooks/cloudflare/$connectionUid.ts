import crypto from 'node:crypto';
import { simpleParser, type AddressObject, type Attachment } from 'mailparser';
import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import {
  extractInboundShieldHeaders,
  handleInboundWebhook,
  type InboundAttachment,
  type ParsedInbound,
} from '@/lib/inbox';
import { isMaintenance } from '@/lib/maintenance-mode';
import { findWebhookEmailConnection } from '@/lib/email-integrations/connections';
import { decryptEmailWebhookCredentials } from '@/lib/email-integrations/credentials';
import { resolveInboundEmailChannel } from '@/lib/email-integrations/channels';
import { emailAddressSchema, EmailIntegrationError } from '@/lib/email-integrations/contracts';

const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
const MAX_BODY_CHARS = 10 * 1024 * 1024;
const MAX_ADDRESSES = 100;
const MAX_ATTACHMENTS = 100;
const MAX_MESSAGE_IDS = 100;

class InvalidInboundPayload extends Error {}

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_PAYLOAD_BYTES) throw new Error('payload_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function header(req: NextApiRequest, name: string): string | null {
  const value = req.headers[name.toLowerCase()];
  return typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? null) : null;
}

function safeBearer(actual: string, secret: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(`Bearer ${secret}`);
  return (
    actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function boundedText(value: unknown, maxLength: number, field: string): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new InvalidInboundPayload(`invalid_${field}`);
  }
  return value;
}

function addresses(field: AddressObject | AddressObject[] | undefined): string[] {
  if (!field) return [];
  const values = Array.isArray(field) ? field : [field];
  const raw = values
    .flatMap((value) => value.value ?? [])
    .flatMap((value) => (value.address ? [value.address] : []));
  if (raw.length > MAX_ADDRESSES) throw new InvalidInboundPayload('too_many_addresses');
  const normalized = raw.map((value) => {
    const parsed = emailAddressSchema.safeParse(value);
    if (!parsed.success) throw new InvalidInboundPayload('invalid_address');
    return parsed.data.toLowerCase();
  });
  return [...new Set(normalized)];
}

function messageIds(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const ids = values.flatMap((item) => {
    if (typeof item !== 'string') return [];
    const bracketed = item.match(/<[^>]+>/g);
    return bracketed?.length ? bracketed : [item.trim()].filter(Boolean);
  });
  if (ids.length > MAX_MESSAGE_IDS) throw new InvalidInboundPayload('too_many_message_ids');
  if (ids.some((id) => id.length > 1_000 || /[\r\n]/.test(id))) {
    throw new InvalidInboundPayload('invalid_message_id');
  }
  return [...new Set(ids)];
}

function normalizedMessageId(value: unknown, raw: Buffer): string {
  if (value == null || value === '') {
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
    return `<sha256-${hash}@inbox-ingest.local>`;
  }
  if (typeof value !== 'string') throw new InvalidInboundPayload('invalid_message_id');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1_000 || /[\r\n]/.test(trimmed)) {
    throw new InvalidInboundPayload('invalid_message_id');
  }
  return trimmed.startsWith('<') ? trimmed : `<${trimmed}>`;
}

function inboundAttachments(mailAttachments: Attachment[]): InboundAttachment[] {
  if (mailAttachments.length > MAX_ATTACHMENTS) {
    throw new InvalidInboundPayload('too_many_attachments');
  }
  let totalBytes = 0;
  return mailAttachments.map((attachment) => {
    if (!Buffer.isBuffer(attachment.content)) {
      throw new InvalidInboundPayload('invalid_attachment_content');
    }
    totalBytes += attachment.content.length;
    if (totalBytes > MAX_PAYLOAD_BYTES) {
      throw new InvalidInboundPayload('attachments_too_large');
    }
    const filename = boundedText(attachment.filename, 1_000, 'attachment_filename');
    const contentType = boundedText(attachment.contentType, 200, 'attachment_content_type');
    const rawContentId = boundedText(attachment.cid, 1_000, 'attachment_content_id');
    if (rawContentId && /[\r\n]/.test(rawContentId)) {
      throw new InvalidInboundPayload('invalid_attachment_content_id');
    }
    return {
      filename,
      content_type: contentType,
      size: attachment.content.length,
      content_id: rawContentId ? `<${rawContentId.replace(/[<>]/g, '')}>` : null,
      disposition: attachment.contentDisposition === 'inline' ? 'inline' : 'attachment',
      storage_key: null,
      sha256: null,
      attachment_error: null,
      _content: attachment.content,
    };
  });
}

const routeHandler = async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (isMaintenance()) return res.status(503).json({ error: 'maintenance' });
  const connectionUid = String(req.query.connectionUid || '');
  const connection = await findWebhookEmailConnection(connectionUid, 'cloudflare_email');
  if (!connection) return res.status(404).json({ error: 'not_provisioned' });
  const credentials = decryptEmailWebhookCredentials(
    connection.encryptedCredentials,
    connection.ciphertextKeyId,
  );
  if (!credentials.webhookSigningSecret) {
    console.error(`[cloudflare v2 webhook] signing secret missing connection=${connectionUid}`);
    return res.status(503).json({ error: 'signing_secret_missing' });
  }
  if (!safeBearer(header(req, 'authorization') || '', credentials.webhookSigningSecret)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const envelopeToResult = emailAddressSchema.safeParse(header(req, 'x-envelope-to'));
  if (!envelopeToResult.success) return res.status(400).json({ error: 'invalid_envelope_to' });
  const envelopeTo = envelopeToResult.data.toLowerCase();
  let channel;
  try {
    channel = await resolveInboundEmailChannel({
      orgId: connection.orgId,
      connectionId: connection.id,
      recipients: [envelopeTo],
    });
  } catch (error) {
    if (error instanceof EmailIntegrationError && error.code === 'inbound_channel_ambiguous') {
      return res.status(409).json({ error: error.code });
    }
    throw error;
  }
  if (!channel) return res.status(200).json({ ok: true, ignored: 'no_active_receive_channel' });
  // Cloudflare subaddressing: the envelope recipient may carry a `+tag` (e.g.
  // support+order-123@example.com) that matched the base address through
  // plus-fallback. The routing key for handleInboundWebhook stays the matched
  // base address (the channel's authoritative address), while the original
  // recipient - tag included - is preserved into the Inbox recipients.
  const originalRecipient = envelopeTo;
  let raw: Buffer;
  try {
    raw = await readRawBody(req);
  } catch {
    return res.status(413).json({ error: 'payload_too_large' });
  }
  try {
    const mail = await simpleParser(raw);
    const fromResult = emailAddressSchema.safeParse(mail.from?.value?.[0]?.address);
    if (!fromResult.success) throw new InvalidInboundPayload('invalid_from_address');
    const parsed: ParsedInbound = {
      messageId: normalizedMessageId(mail.messageId, raw),
      envelopeTo: channel.address,
      from: {
        email: fromResult.data.toLowerCase(),
        name: boundedText(mail.from?.value?.[0]?.name, 500, 'from_name'),
      },
      to: includeOriginalRecipient(addresses(mail.to), originalRecipient, channel.address),
      cc: addresses(mail.cc),
      subject: boundedText(mail.subject, 2_000, 'subject'),
      text: boundedText(mail.text, MAX_BODY_CHARS, 'text_body'),
      html: boundedText(
        typeof mail.html === 'string' ? mail.html : null,
        MAX_BODY_CHARS,
        'html_body',
      ),
      attachments: inboundAttachments(mail.attachments ?? []),
      inReplyTo: messageIds(mail.inReplyTo)[0] ?? null,
      references: messageIds(mail.references),
      headers: extractInboundShieldHeaders(mail.headers, mail.headerLines),
      trustedAuthResults: header(req, 'x-arcops-auth-results'),
      receivedAt: new Date().toISOString(),
    };
    const result = await handleInboundWebhook(parsed, {
      siteId: channel.siteId,
      expectedAddress: channel.address,
      orgId: connection.orgId,
      connectionId: connection.id,
      connectionUid: connection.connectionUid,
      authorizationVersion: connection.authorizationVersion,
      channelId: channel.id,
      channelUid: channel.channelUid,
      bindingVersion: channel.bindingVersion,
      addressUid: channel.addressUid,
    });
    return res.status(200).json({ ok: true, result });
  } catch (error) {
    if (error instanceof InvalidInboundPayload) {
      return res.status(400).json({ ok: false, error: 'invalid_inbound_payload' });
    }
    console.error(
      `[cloudflare v2 webhook] ingest failed connection=${connectionUid}: ${(error as Error).message}`,
    );
    return res.status(500).json({ ok: false, error: 'inbound_ingest_failed' });
  }
};

function includeOriginalRecipient(
  parsedTo: string[],
  originalRecipient: string,
  matchedAddress: string,
): string[] {
  const normalized = originalRecipient.toLowerCase();
  if (parsedTo.includes(normalized)) return parsedTo;
  if (normalized === matchedAddress.toLowerCase()) return parsedTo;
  return [...parsedTo, normalized];
}

export const Route = createFileRoute('/api/email/webhooks/cloudflare/$connectionUid')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 27262976 }) },
});
