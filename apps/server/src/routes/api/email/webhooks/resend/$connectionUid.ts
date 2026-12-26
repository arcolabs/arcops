import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import {
  extractInboundShieldHeaders,
  handleInboundWebhook,
  parseEmailHeader,
  type InboundAttachment,
  type ParsedInbound,
} from '@/lib/inbox';
import { isMaintenance } from '@/lib/maintenance-mode';
import { logAudit } from '@/lib/audit';
import { ResendEmailProvider } from '@/lib/integrations/email/resend';
import { VerifyError } from '@/lib/integrations/types';
import { decryptEmailWebhookCredentials } from '@/lib/email-integrations/credentials';
import {
  connectionAccessToken,
  findWebhookEmailConnection,
} from '@/lib/email-integrations/connections';
import { resolveInboundEmailChannel } from '@/lib/email-integrations/channels';
import { emailAddressSchema, EmailIntegrationError } from '@/lib/email-integrations/contracts';
import {
  parseResendWebhookEnvelope,
  recordResendDeliveryEvent,
  verifyResendWebhookSignature,
} from '@/lib/email-integrations/webhooks';

const MAX_PAYLOAD_BYTES = 1024 * 1024;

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

function validatedAddresses(values: string[]): string[] {
  const addresses = values.map((value) => {
    const parsed = emailAddressSchema.safeParse(value);
    if (!parsed.success) throw new Error('resend_inbound_address_invalid');
    return parsed.data.toLowerCase();
  });
  return [...new Set(addresses)];
}

const routeHandler = async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (isMaintenance()) return res.status(503).json({ error: 'maintenance' });
  const connectionUid = String(req.query.connectionUid || '');
  const connection = await findWebhookEmailConnection(connectionUid, 'resend');
  if (!connection) return res.status(404).json({ error: 'not_provisioned' });
  let raw: Buffer;
  try {
    raw = await readRawBody(req);
  } catch {
    return res.status(413).json({ error: 'payload_too_large' });
  }
  const credentials = decryptEmailWebhookCredentials(
    connection.encryptedCredentials,
    connection.ciphertextKeyId,
  );
  if (!credentials.webhookSigningSecret) {
    console.error(`[resend v2 webhook] signing secret missing connection=${connectionUid}`);
    return res.status(503).json({ error: 'signing_secret_missing' });
  }
  const signatureHeaders: Record<string, string> = {};
  for (const name of ['svix-id', 'svix-timestamp', 'svix-signature']) {
    const value = header(req, name);
    if (value) signatureHeaders[name] = value;
  }
  const bodyText = raw.toString('utf8');
  let signatureSource: 'current' | 'previous';
  try {
    signatureSource = verifyResendWebhookSignature(
      bodyText,
      signatureHeaders,
      credentials.webhookSigningSecret,
      credentials.previousWebhookSecrets,
    );
  } catch (error) {
    if (error instanceof VerifyError) return res.status(401).json({ error: 'invalid_signature' });
    throw error;
  }
  const envelope = parseResendWebhookEnvelope(raw);
  if (envelope.type !== 'email.received') {
    const result = await recordResendDeliveryEvent(connection.orgId, envelope, {
      eventId: header(req, 'svix-id') ?? undefined,
    });
    return res
      .status(200)
      .json({ ok: true, event: envelope.type ?? null, matched: result.matched });
  }
  if (signatureSource === 'previous') {
    return res.status(200).json({ ok: true, ignored: 'retired_provider_grant' });
  }
  let channel;
  try {
    channel = await resolveInboundEmailChannel({
      orgId: connection.orgId,
      connectionId: connection.id,
      recipients: envelope.data?.to ?? [],
    });
  } catch (error) {
    if (error instanceof EmailIntegrationError && error.code === 'inbound_channel_ambiguous') {
      console.error(`[resend v2 webhook] ambiguous recipient connection=${connectionUid}`);
      return res.status(409).json({ error: error.code });
    }
    throw error;
  }
  if (!channel) {
    void logAudit({
      req: { org: { orgId: connection.orgId } },
      action: 'email.webhook_ignored',
      targetType: 'email_provider_connection',
      targetId: connectionUid,
      metadata: { provider: 'resend', reason: 'no_active_receive_channel' },
    });
    return res.status(200).json({ ok: true, ignored: 'no_active_receive_channel' });
  }
  try {
    const access = await connectionAccessToken({ orgId: connection.orgId, connectionUid });
    const provider = new ResendEmailProvider({
      apiKey: access.accessToken,
      // Keep both verification passes on the same credential snapshot. A
      // concurrent provisioning readback may rotate the persisted secret
      // after the first signature check, but this accepted request must still
      // be parsed with the secret that authenticated it.
      signingSecret: credentials.webhookSigningSecret,
      fromDomain: channel.address.slice(channel.address.lastIndexOf('@') + 1),
    });
    const inbound = await provider.parseInboundWebhook(raw, signatureHeaders);
    const from = parseEmailHeader(inbound.from);
    const fromEmail = emailAddressSchema.safeParse(from.email);
    if (!fromEmail.success || (from.name?.length ?? 0) > 500) {
      return res.status(400).json({ error: 'invalid_from_address' });
    }
    let messageId = inbound.threadKey;
    if (/\r|\n/.test(messageId)) {
      return res.status(400).json({ error: 'invalid_message_id' });
    }
    if (!messageId.startsWith('<')) messageId = `<${messageId}>`;
    const attachments: InboundAttachment[] = (inbound.attachments ?? [])
      .filter((attachment) => Buffer.isBuffer(attachment.content) || attachment.attachmentError)
      .map((attachment) => ({
        filename: attachment.filename || null,
        content_type: attachment.contentType || null,
        size: Buffer.isBuffer(attachment.content) ? attachment.content.length : null,
        content_id: attachment.contentId ? `<${attachment.contentId.replace(/[<>]/g, '')}>` : null,
        disposition: attachment.inline ? 'inline' : 'attachment',
        storage_key: null,
        sha256: null,
        attachment_error: attachment.attachmentError ?? null,
        _content: Buffer.isBuffer(attachment.content) ? attachment.content : Buffer.alloc(0),
      }));
    const parsed: ParsedInbound = {
      messageId,
      envelopeTo: channel.address,
      from: { email: fromEmail.data.toLowerCase(), name: from.name },
      to: validatedAddresses(inbound.to),
      cc: validatedAddresses(inbound.cc ?? []),
      subject: inbound.subject || null,
      text: inbound.text ?? null,
      html: inbound.html ?? null,
      attachments,
      inReplyTo: inbound.inReplyTo ?? null,
      references: inbound.references ?? [],
      headers: extractInboundShieldHeaders(inbound.headers),
      receivedAt: inbound.receivedAt.toISOString(),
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
    if (error instanceof VerifyError) return res.status(401).json({ error: 'invalid_signature' });
    console.error(
      `[resend v2 webhook] ingest failed connection=${connectionUid}: ${(error as Error).message}`,
    );
    return res.status(502).json({ ok: false, error: 'inbound_ingest_failed' });
  }
};

export const Route = createFileRoute('/api/email/webhooks/resend/$connectionUid')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 1153433 }) },
});
