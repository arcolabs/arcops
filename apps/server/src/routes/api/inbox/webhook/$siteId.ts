import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import {
  extractInboundShieldHeaders,
  handleInboundWebhook,
  parseEmailHeader,
  resolveInboundRecipientSiteId,
  type InboundAttachment,
  type ParsedInbound,
} from '@/lib/inbox';
import { resolveCompatibilityEmailIntegration } from '@/lib/integrations/email/resolve';
import { VerifyError } from '@/lib/integrations/types';
import { isMaintenance } from '@/lib/maintenance-mode';

// Resend inbound webhook (S8b, design §3.1): per-site endpoint
// POST /api/inbox/webhook/[siteId]. The site_integrations email row for the
// site holds the Resend signing secret + apiKey; verification is svix
// (HMAC-SHA256 over `svix-id.svix-timestamp.body`). The payload is
// metadata-only — the provider fetches text/html/attachments from the
// Received Emails API before we hand a canonical ParsedInbound to the same
// handleInboundWebhook the CF path uses (same idempotency + threading).
//
// Provisioning state: no active resend integration row for the site => this
// endpoint is not set up => 404 (existence of a site's provider config is
// not leaked to unauthenticated callers). Real credentials/cutover are a
// deploy-window concern (M5); this route is the code-side landing.

const MAX_PAYLOAD_BYTES = 1 * 1024 * 1024; // metadata-only payload

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_PAYLOAD_BYTES) throw new Error('payload too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function headerValue(req: NextApiRequest, name: string): string | null {
  const v = req.headers[name.toLowerCase()];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0] || null;
  return null;
}

export function createResendCompatWebhookHandler(
  deps: {
    resolveIntegration?: typeof resolveCompatibilityEmailIntegration;
    resolveRecipientSiteId?: typeof resolveInboundRecipientSiteId;
    ingestInbound?: typeof handleInboundWebhook;
  } = {},
) {
  const resolveIntegration = deps.resolveIntegration ?? resolveCompatibilityEmailIntegration;
  const resolveRecipientSiteId = deps.resolveRecipientSiteId ?? resolveInboundRecipientSiteId;
  const ingestInbound = deps.ingestInbound ?? handleInboundWebhook;

  return async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    if (isMaintenance()) return res.status(503).json({ error: 'maintenance' });

    const siteId = Number(req.query.siteId);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'bad_site_id' });
    }

    const provider = await resolveIntegration(siteId).catch((err: Error) => {
      // A row that exists but fails decrypt/zod is a 500 (ops problem), not a
      // 404 — the site IS provisioned, just broken.
      console.error(`[resend webhook] integration resolve failed site=${siteId}: ${err.message}`);
      return null;
    });
    if (!provider || provider.provider !== 'resend') {
      return res.status(404).json({ error: 'not_provisioned' });
    }

    let raw: Buffer;
    try {
      raw = await readRawBody(req);
    } catch {
      return res.status(413).json({ error: 'payload_too_large' });
    }

    const headers: Record<string, string> = {};
    for (const name of ['svix-id', 'svix-timestamp', 'svix-signature']) {
      const v = headerValue(req, name);
      if (v) headers[name] = v;
    }

    let inbound;
    try {
      inbound = await provider.parseInboundWebhook(raw, headers);
    } catch (err) {
      if (err instanceof VerifyError) {
        return res.status(401).json({ error: 'invalid_signature' });
      }
      // Content fetch / parse failures: 5xx so Resend retries.
      console.error(`[resend webhook] parse failed site=${siteId}: ${(err as Error).message}`);
      return res.status(502).json({ ok: false, error: 'inbound_parse_failed' });
    }

    const from = parseEmailHeader(inbound.from);
    if (!from.email) return res.status(400).json({ error: 'no_from_address' });

    const envelopeTo = (inbound.to[0] ?? '').toLowerCase();
    if (!envelopeTo) return res.status(400).json({ error: 'missing_envelope_to' });

    let messageId = inbound.threadKey;
    if (!messageId.startsWith('<')) messageId = `<${messageId}>`;

    const attachments: InboundAttachment[] = (inbound.attachments ?? [])
      .filter((a) => a.content || a.attachmentError)
      .map((a) => ({
        filename: a.filename || null,
        content_type: a.contentType || null,
        size: a.content ? a.content.length : null,
        content_id: a.contentId ? `<${a.contentId.replace(/[<>]/g, '')}>` : null,
        disposition: a.inline ? ('inline' as const) : ('attachment' as const),
        storage_key: null,
        sha256: null,
        attachment_error: a.attachmentError ?? null,
        _content: (a.content ?? Buffer.alloc(0)) as Buffer,
      }));

    const parsed: ParsedInbound = {
      messageId,
      envelopeTo,
      from,
      to: inbound.to.map((e) => e.toLowerCase()),
      cc: (inbound.cc ?? []).map((e) => e.toLowerCase()),
      subject: inbound.subject || null,
      text: inbound.text ?? null,
      html: inbound.html ?? null,
      attachments,
      headers: extractInboundShieldHeaders(inbound.headers),
      receivedAt: inbound.receivedAt.toISOString(),
    };

    try {
      // Independently verify that `envelopeTo` belongs to the exact URL `siteId`
      // before pinning delivery: blocks both cross-site injection (Site A secret
      // targeting Site B) and shared-Resend-account leakage (Site B mail arriving
      // on Site A's compatibility webhook).
      const resolvedRecipient = await resolveRecipientSiteId(envelopeTo);
      if ('skipped' in resolvedRecipient) {
        return res.status(200).json({ ok: true, result: resolvedRecipient });
      }
      if (resolvedRecipient.siteId !== siteId) {
        return res.status(200).json({
          ok: true,
          result: { skipped: true, reason: 'recipient_site_mismatch' },
        });
      }
      const result = await ingestInbound(parsed, {
        siteId,
        expectedAddress: envelopeTo,
      });
      return res.status(200).json({ ok: true, result });
    } catch (err) {
      // 5xx so Resend retries — same contract as the CF route.
      console.error(`[resend webhook] handler failed site=${siteId}: ${(err as Error).message}`);
      return res.status(500).json({ ok: false, error: 'inbound_ingest_failed' });
    }
  };
}

const routeHandler = createResendCompatWebhookHandler();

export const Route = createFileRoute('/api/inbox/webhook/$siteId')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 1153433 }) },
});
