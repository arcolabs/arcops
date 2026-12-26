import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import crypto from 'crypto';
import { simpleParser, type AddressObject } from 'mailparser';
import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import {
  extractInboundShieldHeaders,
  handleInboundWebhook,
  type InboundAttachment,
  type ParsedInbound,
} from '@/lib/inbox';
import { isMaintenance } from '@/lib/maintenance-mode';

// Ingest endpoint for the inbox-ingest Cloudflare Worker. Receives raw
// RFC 5322 MIME bytes, authenticated with a shared Bearer secret, parses
// with mailparser, and hands a normalized shape to handleInboundWebhook.
//
// We intentionally parse on the Node side rather than in the Worker —
// mailparser is the mature library for this, and Workers has no native
// MIME parsing. The Worker is kept to ~20 lines of pure proxy code.

const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;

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

function flattenAddresses(field: AddressObject | AddressObject[] | undefined): string[] {
  if (!field) return [];
  const arr = Array.isArray(field) ? field : [field];
  const out: string[] = [];
  for (const obj of arr) {
    for (const a of obj.value || []) {
      if (a.address) out.push(a.address.toLowerCase());
    }
  }
  return out;
}

function flattenMessageIds(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return values.flatMap((item) => {
    if (typeof item !== 'string') return [];
    const bracketed = item.match(/<[^>]+>/g);
    return bracketed?.length ? bracketed : [item.trim()].filter(Boolean);
  });
}

const routeHandler = async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (isMaintenance()) return res.status(503).json({ error: 'maintenance' });

  const secret = process.env.INBOX_INGEST_SECRET;
  if (!secret) {
    console.error('[inbox webhook] INBOX_INGEST_SECRET not set');
    return res.status(500).json({ error: 'secret_not_configured' });
  }
  const auth = headerValue(req, 'authorization') || '';
  const expected = `Bearer ${secret}`;
  // Constant-time compare to avoid timing-based secret extraction. Buffers
  // must be equal length — pad to a fixed length with the expected value.
  const authBuf = Buffer.from(auth);
  const expBuf = Buffer.from(expected);
  if (authBuf.length !== expBuf.length || !crypto.timingSafeEqual(authBuf, expBuf)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const envelopeTo = headerValue(req, 'x-envelope-to');
  if (!envelopeTo) {
    return res.status(400).json({ error: 'missing_envelope_to' });
  }

  let raw: Buffer;
  try {
    raw = await readRawBody(req);
  } catch {
    return res.status(413).json({ error: 'payload_too_large' });
  }

  let parsed;
  try {
    parsed = await simpleParser(raw);
  } catch (err) {
    console.error('[inbox webhook] mime parse failed:', (err as Error).message);
    return res.status(400).json({ error: 'mime_parse_failed' });
  }

  // Message-ID is required for idempotency. When the sender didn't set
  // one (rare), fall back to a deterministic hash of the raw bytes. Same
  // inbound bytes → same fallback ID → UNIQUE dedupe still works.
  let messageId = parsed.messageId || null;
  if (!messageId) {
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
    messageId = `<sha256-${hash}@inbox-ingest.local>`;
  } else if (!messageId.startsWith('<')) {
    // mailparser strips brackets in some builds; normalise so the threading
    // code's `startsWith('<')` check works consistently.
    messageId = `<${messageId}>`;
  }

  const attachments: InboundAttachment[] = (parsed.attachments || []).map((a) => ({
    filename: a.filename || null,
    content_type: a.contentType || null,
    size: typeof a.size === 'number' ? a.size : (a.content?.length ?? null),
    content_id: a.cid ? `<${a.cid.replace(/[<>]/g, '')}>` : null,
    disposition: a.contentDisposition === 'inline' ? ('inline' as const) : ('attachment' as const),
    storage_key: null,
    sha256: null,
    attachment_error: null,
    _content: a.content as Buffer,
  }));

  const inbound: ParsedInbound = {
    messageId,
    envelopeTo: envelopeTo.toLowerCase(),
    from: {
      email: parsed.from?.value?.[0]?.address?.toLowerCase() || '',
      name: parsed.from?.value?.[0]?.name || null,
    },
    to: flattenAddresses(parsed.to),
    cc: flattenAddresses(parsed.cc),
    subject: parsed.subject || null,
    text: parsed.text || null,
    html: typeof parsed.html === 'string' ? parsed.html : null,
    attachments,
    inReplyTo: typeof parsed.inReplyTo === 'string' ? parsed.inReplyTo : null,
    references: flattenMessageIds(parsed.references),
    headers: extractInboundShieldHeaders(parsed.headers, parsed.headerLines),
    trustedAuthResults: headerValue(req, 'x-arcops-auth-results'),
    // MIME Date is sender-controlled and may be arbitrarily far in the future.
    // Thread ordering and recency windows must use the trusted ingestion time.
    receivedAt: new Date().toISOString(),
  };

  if (!inbound.from.email) {
    return res.status(400).json({ error: 'no_from_address' });
  }

  try {
    const result = await handleInboundWebhook(inbound);
    return res.status(200).json({ ok: true, result });
  } catch (err) {
    // Return 5xx so the Worker throws and CF retries. Our API being down
    // is the only case we want retried — bad data won't retry-heal.
    console.error('[inbox webhook] handler failed:', (err as Error).message);
    return res.status(500).json({ ok: false, error: (err as Error).message });
  }
};

export const Route = createFileRoute('/api/inbox/webhook')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 27262976 }) },
});
