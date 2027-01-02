import crypto from 'node:crypto';
import { createFileRoute } from '@tanstack/react-router';
import { and, eq, isNull } from 'drizzle-orm';
import { simpleParser, type AddressObject } from 'mailparser';
import { z } from 'zod';

import { sites } from '@/db/schema';
import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import type {
  InboundAttachment,
  InboundRoute,
  ParsedInbound,
  handleInboundWebhook as handleInboundWebhookFn,
} from '@/lib/inbox';

type InboundResult = Awaited<ReturnType<typeof handleInboundWebhookFn>>;
import { extractInboundShieldHeaders, parseEmailHeader } from '@/lib/inbox-local-triage';
import { isMaintenance } from '@/lib/maintenance-mode';
import type { AuthContext } from '@/lib/resolve-api-key';

function apiKeyAllowsSite(apiKeyCtx: AuthContext, requestedSiteId: number): boolean {
  if (Array.isArray(apiKeyCtx.siteConstraints) && apiKeyCtx.siteConstraints.length > 0) {
    return apiKeyCtx.siteConstraints.includes(requestedSiteId);
  }
  return apiKeyCtx.siteConstraint == null || apiKeyCtx.siteConstraint === requestedSiteId;
}
import { allMethods } from '@/server/next-shim';

const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

const emailStringSchema = z.string().trim().min(3).max(320);

const attachmentJsonSchema = z.object({
  filename: z.string().max(1_000).nullable().optional(),
  contentType: z.string().max(200).nullable().optional(),
  content_type: z.string().max(200).nullable().optional(),
  content: z
    .string()
    .max(MAX_PAYLOAD_BYTES * 2)
    .optional(),
  contentId: z.string().max(1_000).nullable().optional(),
  content_id: z.string().max(1_000).nullable().optional(),
  disposition: z.enum(['inline', 'attachment']).nullable().optional(),
});

const genericInboundJsonSchema = z.object({
  siteId: z.coerce.number().int().positive().optional(),
  site_id: z.coerce.number().int().positive().optional(),
  envelopeTo: emailStringSchema.optional(),
  envelope_to: emailStringSchema.optional(),
  from: z
    .union([
      emailStringSchema,
      z.object({
        email: emailStringSchema,
        name: z.string().max(500).nullable().optional(),
      }),
    ])
    .optional(),
  to: z.union([emailStringSchema, z.array(emailStringSchema).max(100)]).optional(),
  cc: z.union([emailStringSchema, z.array(emailStringSchema).max(100)]).optional(),
  subject: z.string().max(2_000).nullable().optional(),
  text: z
    .string()
    .max(10 * 1024 * 1024)
    .nullable()
    .optional(),
  html: z
    .string()
    .max(10 * 1024 * 1024)
    .nullable()
    .optional(),
  raw: z.string().max(MAX_PAYLOAD_BYTES).optional(),
  messageId: z.string().max(1_000).nullable().optional(),
  message_id: z.string().max(1_000).nullable().optional(),
  inReplyTo: z.string().max(1_000).nullable().optional(),
  in_reply_to: z.string().max(1_000).nullable().optional(),
  references: z.union([z.string().max(10_000), z.array(z.string().max(1_000)).max(100)]).optional(),
  headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  attachments: z.array(attachmentJsonSchema).max(100).optional(),
});

export interface GenericWebhookDeps {
  handleInboundWebhook: (parsed: ParsedInbound, route?: InboundRoute) => Promise<InboundResult>;
  resolveApiKey: (bearer: string) => Promise<AuthContext | null>;
  loadActiveSiteOrgId: (siteId: number) => Promise<string | null>;
  isMaintenance: () => boolean;
}

async function defaultLoadActiveSiteOrgId(siteId: number): Promise<string | null> {
  const { systemDb } = await import('@/lib/db/tenant');
  const [row] = await systemDb
    .select({ orgId: sites.orgId })
    .from(sites)
    .where(and(eq(sites.id, siteId), isNull(sites.archivedAt)))
    .limit(1);
  return row?.orgId ?? null;
}

function defaultDeps(): GenericWebhookDeps {
  return {
    handleInboundWebhook: async (parsed, route) => {
      const { handleInboundWebhook } = await import('@/lib/inbox');
      return handleInboundWebhook(parsed, route);
    },
    resolveApiKey: async (bearer) => {
      const { resolveApiKey } = await import('@/lib/resolve-api-key');
      return resolveApiKey(bearer);
    },
    loadActiveSiteOrgId: defaultLoadActiveSiteOrgId,
    isMaintenance,
  };
}

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_PAYLOAD_BYTES) throw new Error('payload_too_large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function headerValue(req: NextApiRequest, name: string): string | null {
  const v = req.headers[name.toLowerCase()];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0] ?? null;
  return null;
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && bufA.length > 0 && crypto.timingSafeEqual(bufA, bufB);
}

function safeEqualHex(actualHex: string, expectedHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(actualHex) || actualHex.length !== expectedHex.length) {
    return false;
  }
  const actual = Buffer.from(actualHex.toLowerCase(), 'hex');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'hex');
  return (
    actual.length === expected.length &&
    actual.length > 0 &&
    crypto.timingSafeEqual(actual, expected)
  );
}

export function parseSiteWebhookSecretsEnv(
  raw: string | undefined = process.env.INBOX_GENERIC_WEBHOOK_SITE_SECRETS,
): Map<number, string> {
  const map = new Map<number, string>();
  const trimmed = raw?.trim();
  if (!trimmed) return map;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const id = Number(k);
          if (Number.isInteger(id) && id > 0 && typeof v === 'string' && v.trim()) {
            map.set(id, v.trim());
          }
        }
      }
      return map;
    } catch {
      return map;
    }
  }

  for (const entry of trimmed.split(',')) {
    const colon = entry.indexOf(':');
    if (colon <= 0) continue;
    const id = Number(entry.slice(0, colon).trim());
    const secret = entry.slice(colon + 1).trim();
    if (Number.isInteger(id) && id > 0 && secret) {
      map.set(id, secret);
    }
  }
  return map;
}

export function verifyWebhookHmacSignature(input: {
  secret: string;
  signatureHeader: string;
  timestampHeader?: string | null;
  rawBody: Buffer;
  nowSec?: number;
}): boolean {
  const sig = input.signatureHeader.trim();
  if (!sig) return false;

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);

  // Format 1: t=<unix_seconds>,v1=<hmac_sha256_hex>
  if (sig.includes('t=') && sig.includes('v1=')) {
    const parts = new Map<string, string>();
    for (const kv of sig.split(',')) {
      const eq = kv.indexOf('=');
      if (eq > 0) parts.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
    const tRaw = parts.get('t');
    const v1 = parts.get('v1');
    const t = tRaw && /^\d+$/.test(tRaw) ? Number(tRaw) : Number.NaN;
    if (!Number.isFinite(t) || !v1 || Math.abs(nowSec - t) > SIGNATURE_TOLERANCE_SECONDS) {
      return false;
    }
    const expected = crypto
      .createHmac('sha256', input.secret)
      .update(`${t}.`)
      .update(input.rawBody)
      .digest('hex');
    return safeEqualHex(v1, expected);
  }

  // Format 2: sha256=<hex> or raw <hex> (optionally paired with X-Webhook-Timestamp)
  const hex = sig.startsWith('sha256=') ? sig.slice('sha256='.length).trim() : sig;
  const tsRaw = input.timestampHeader?.trim();
  if (tsRaw) {
    const t = /^\d+$/.test(tsRaw) ? Number(tsRaw) : Number.NaN;
    if (!Number.isFinite(t) || Math.abs(nowSec - t) > SIGNATURE_TOLERANCE_SECONDS) {
      return false;
    }
    const expectedTimestamped = crypto
      .createHmac('sha256', input.secret)
      .update(`${t}.`)
      .update(input.rawBody)
      .digest('hex');
    if (safeEqualHex(hex, expectedTimestamped)) return true;
  }

  const expectedRaw = crypto.createHmac('sha256', input.secret).update(input.rawBody).digest('hex');
  return safeEqualHex(hex, expectedRaw);
}

function extractBearer(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function verifySecretHeaders(input: {
  secret: string;
  bearer: string | null;
  signatureHeader: string | null;
  timestampHeader: string | null;
  rawBody: Buffer;
}): boolean {
  if (input.signatureHeader) {
    return verifyWebhookHmacSignature({
      secret: input.secret,
      signatureHeader: input.signatureHeader,
      timestampHeader: input.timestampHeader,
      rawBody: input.rawBody,
    });
  }
  if (input.bearer) {
    return safeEqualUtf8(input.bearer, input.secret);
  }
  return false;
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

function normalizeMessageId(rawId: string | null | undefined, rawBody: Buffer): string {
  const trimmed = rawId?.trim();
  if (!trimmed) {
    const hash = crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 32);
    return `<sha256-${hash}@inbox-ingest.local>`;
  }
  return trimmed.startsWith('<') ? trimmed : `<${trimmed}>`;
}

async function parseMimeToInbound(
  rawMime: Buffer,
  envelopeTo: string,
  rawForHash: Buffer,
): Promise<ParsedInbound> {
  const parsed = await simpleParser(rawMime);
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

  return {
    messageId: normalizeMessageId(parsed.messageId, rawForHash),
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
    receivedAt: new Date().toISOString(),
  };
}

function normalizeAddressList(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    const parsed = parseEmailHeader(item).email;
    if (parsed && parsed.includes('@') && !out.includes(parsed)) {
      out.push(parsed);
    }
  }
  return out;
}

export function createGenericWebhookHandler(depsFactory: () => GenericWebhookDeps = defaultDeps) {
  return async function handler(req: NextApiRequest, res: NextApiResponse) {
    const deps = depsFactory();
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    if (deps.isMaintenance()) {
      return res.status(503).json({ error: 'maintenance' });
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req);
    } catch {
      return res.status(413).json({ error: 'payload_too_large' });
    }

    const contentType = (headerValue(req, 'content-type') || '').toLowerCase();
    const isJson = contentType.includes('application/json');
    let jsonPayload: z.infer<typeof genericInboundJsonSchema> | null = null;

    if (isJson) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'invalid_json' });
      }
      const parsedJson = genericInboundJsonSchema.safeParse(decoded);
      if (!parsedJson.success) {
        return res.status(400).json({ error: 'invalid_payload' });
      }
      jsonPayload = parsedJson.data;
    }

    const signedBodySiteId = jsonPayload?.siteId ?? jsonPayload?.site_id ?? null;
    const externalSiteId =
      headerValue(req, 'x-arcops-site-id') ??
      (typeof req.query.siteId === 'string' ? req.query.siteId : null);
    // Signed JSON payload siteId takes precedence over unsigned routing headers/query.
    if (
      signedBodySiteId != null &&
      externalSiteId != null &&
      externalSiteId !== '' &&
      Number(signedBodySiteId) !== Number(externalSiteId)
    ) {
      return res.status(400).json({ error: 'site_id_mismatch' });
    }
    const rawSiteId = signedBodySiteId ?? externalSiteId ?? null;
    let requestedSiteId: number | null = null;
    if (rawSiteId != null && rawSiteId !== '') {
      const numeric = Number(rawSiteId);
      if (!Number.isInteger(numeric) || numeric <= 0) {
        return res.status(400).json({ error: 'bad_site_id' });
      }
      requestedSiteId = numeric;
    }

    const bearer = extractBearer(headerValue(req, 'authorization'));
    const signatureHeader =
      headerValue(req, 'x-arcops-signature') ?? headerValue(req, 'x-webhook-signature');
    const timestampHeader =
      headerValue(req, 'x-arcops-timestamp') ?? headerValue(req, 'x-webhook-timestamp');

    const globalSecret = process.env.INBOX_GENERIC_WEBHOOK_SECRET?.trim() || null;
    const siteSecrets = parseSiteWebhookSecretsEnv();
    const perSiteSecret =
      requestedSiteId != null ? (siteSecrets.get(requestedSiteId) ?? null) : null;

    let authenticated = false;
    let pinnedSiteId: number | null = requestedSiteId;

    if (
      perSiteSecret &&
      verifySecretHeaders({
        secret: perSiteSecret,
        bearer,
        signatureHeader,
        timestampHeader,
        rawBody,
      })
    ) {
      authenticated = true;
    } else if (
      globalSecret &&
      verifySecretHeaders({
        secret: globalSecret,
        bearer,
        signatureHeader,
        timestampHeader,
        rawBody,
      })
    ) {
      authenticated = true;
    } else if (bearer && requestedSiteId != null) {
      const apiKeyCtx = await deps.resolveApiKey(bearer);
      if (
        apiKeyCtx &&
        (apiKeyCtx.scope === 'write' || apiKeyCtx.scope === 'send') &&
        apiKeyAllowsSite(apiKeyCtx, requestedSiteId)
      ) {
        const siteOrgId = await deps.loadActiveSiteOrgId(requestedSiteId);
        if (siteOrgId && siteOrgId === apiKeyCtx.orgId) {
          authenticated = true;
          pinnedSiteId = requestedSiteId;
        }
      }
    }

    if (!authenticated) {
      if (!globalSecret && !perSiteSecret && !bearer) {
        return res.status(500).json({ error: 'secret_not_configured' });
      }
      if (!globalSecret && !perSiteSecret && requestedSiteId == null) {
        return res.status(500).json({ error: 'secret_not_configured' });
      }
      return res.status(401).json({ error: 'unauthorized' });
    }

    const headerEnvelopeTo =
      headerValue(req, 'x-envelope-to') ??
      (typeof req.query.envelopeTo === 'string' ? req.query.envelopeTo : null);

    let inbound: ParsedInbound;
    if (jsonPayload) {
      const toList = normalizeAddressList(jsonPayload.to);
      const rawEnvelopeTo =
        jsonPayload.envelopeTo ?? jsonPayload.envelope_to ?? headerEnvelopeTo ?? toList[0] ?? null;
      const envelopeTo = rawEnvelopeTo ? parseEmailHeader(rawEnvelopeTo).email : '';
      if (!envelopeTo || !envelopeTo.includes('@')) {
        return res.status(400).json({ error: 'missing_envelope_to' });
      }

      if (jsonPayload.raw && !jsonPayload.from) {
        try {
          inbound = await parseMimeToInbound(
            Buffer.from(jsonPayload.raw, 'utf8'),
            envelopeTo,
            rawBody,
          );
        } catch {
          return res.status(400).json({ error: 'mime_parse_failed' });
        }
      } else {
        if (!jsonPayload.from) {
          return res.status(400).json({ error: 'no_from_address' });
        }
        const from =
          typeof jsonPayload.from === 'string'
            ? parseEmailHeader(jsonPayload.from)
            : {
                email: parseEmailHeader(jsonPayload.from.email).email,
                name: jsonPayload.from.name?.trim() || null,
              };
        if (!from.email || !from.email.includes('@')) {
          return res.status(400).json({ error: 'no_from_address' });
        }

        const attachments: InboundAttachment[] = [];
        let totalAttachmentBytes = 0;
        for (const item of jsonPayload.attachments ?? []) {
          const contentBuf = item.content ? Buffer.from(item.content, 'base64') : Buffer.alloc(0);
          totalAttachmentBytes += contentBuf.length;
          if (totalAttachmentBytes > MAX_PAYLOAD_BYTES) {
            return res.status(413).json({ error: 'payload_too_large' });
          }
          const cid = item.contentId ?? item.content_id ?? null;
          attachments.push({
            filename: item.filename ?? null,
            content_type: item.contentType ?? item.content_type ?? null,
            size: contentBuf.length,
            content_id: cid ? `<${cid.replace(/[<>]/g, '')}>` : null,
            disposition: item.disposition === 'inline' ? 'inline' : 'attachment',
            storage_key: null,
            sha256: null,
            attachment_error: null,
            _content: contentBuf,
          });
        }

        inbound = {
          messageId: normalizeMessageId(jsonPayload.messageId ?? jsonPayload.message_id, rawBody),
          envelopeTo,
          from,
          to: toList.length > 0 ? toList : [envelopeTo],
          cc: normalizeAddressList(jsonPayload.cc),
          subject: jsonPayload.subject ?? null,
          text: jsonPayload.text ?? null,
          html: jsonPayload.html ?? null,
          attachments,
          inReplyTo: jsonPayload.inReplyTo ?? jsonPayload.in_reply_to ?? null,
          references: flattenMessageIds(jsonPayload.references),
          headers: extractInboundShieldHeaders(jsonPayload.headers),
          // Never accept gateway auth results from generic write/send API key or body-HMAC callers.
          trustedAuthResults: null,
          receivedAt: new Date().toISOString(),
        };
      }
    } else {
      const envelopeTo = headerEnvelopeTo ? parseEmailHeader(headerEnvelopeTo).email : '';
      if (!envelopeTo || !envelopeTo.includes('@')) {
        return res.status(400).json({ error: 'missing_envelope_to' });
      }
      try {
        inbound = await parseMimeToInbound(rawBody, envelopeTo, rawBody);
        inbound.trustedAuthResults = null;
      } catch {
        return res.status(400).json({ error: 'mime_parse_failed' });
      }
    }

    if (!inbound.from.email) {
      return res.status(400).json({ error: 'no_from_address' });
    }

    let route: InboundRoute | undefined;
    if (pinnedSiteId != null) {
      const siteOrgId = await deps.loadActiveSiteOrgId(pinnedSiteId);
      if (!siteOrgId) {
        return res.status(404).json({ error: 'site_not_found' });
      }
      route = { siteId: pinnedSiteId, expectedAddress: inbound.envelopeTo };
    }

    try {
      const result = await deps.handleInboundWebhook(inbound, route);
      return res.status(200).json({ ok: true, result });
    } catch (err) {
      console.error('[generic inbox webhook] handler failed:', (err as Error).message);
      return res.status(500).json({ ok: false, error: 'inbound_ingest_failed' });
    }
  };
}

export const routeHandler = createGenericWebhookHandler();

export const Route = createFileRoute('/api/inbox/webhook/generic')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 27262976 }) },
});
