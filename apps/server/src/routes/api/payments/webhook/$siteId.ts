import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import { jsonError } from '@/lib/api-error';
import { resolvePublicSitePaymentWebhookSource } from '@/lib/db/site-payments';
import { systemDb } from '@/lib/db/tenant';
import { isMaintenance } from '@/lib/maintenance-mode';
import { parsePaymentIngestPayload } from '@/lib/payments/contracts';
import { ingestPaymentBatch, verifyPaymentWebhookAuth } from '@/lib/payments/ingest';
import { getClientIp, rateLimit } from '@/lib/rate-limit';

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 512 * 1024) throw new Error('payload_too_large');
    chunks.push(buf);
  }
  if (chunks.length > 0) return Buffer.concat(chunks);
  if (req.body && typeof req.body === 'object') {
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return Buffer.alloc(0);
}

export const routeHandler = async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }
  if (process.env.NODE_ENV === 'production' && isMaintenance()) {
    return jsonError(res, {
      code: 'maintenance',
      message: 'Service is in maintenance.',
      httpStatus: 503,
    });
  }

  const rawSiteId = Array.isArray(req.query.siteId) ? req.query.siteId[0] : req.query.siteId;
  const siteId = Number(rawSiteId);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, {
      code: 'not_found',
      message: 'Webhook endpoint not found.',
      httpStatus: 404,
    });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return jsonError(res, {
      code: 'payload_too_large',
      message: 'Webhook payload exceeds size limit.',
      httpStatus: 413,
    });
  }

  const source = await resolvePublicSitePaymentWebhookSource(systemDb, siteId);
  const authenticated =
    Boolean(source) &&
    verifyPaymentWebhookAuth(
      rawBody,
      req.headers as Record<string, string | string[] | undefined>,
      source?.webhookSecret,
    );

  if (!authenticated || !source) {
    const abuse = rateLimit(`payments-webhook:ip:${getClientIp(req)}`, {
      limit: 30,
      windowMs: 60_000,
    });
    if (!abuse.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(abuse.resetMs / 1000))));
      return jsonError(res, {
        code: 'rate_limited',
        message: 'Webhook rate limit exceeded.',
        httpStatus: 429,
      });
    }
    return jsonError(res, {
      code: 'not_found',
      message: 'Webhook endpoint not found.',
      httpStatus: 404,
    });
  }

  const siteRate = rateLimit(`payments-webhook:site:${siteId}`, {
    limit: 600,
    windowMs: 60_000,
  });
  if (!siteRate.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(siteRate.resetMs / 1000))));
    return jsonError(res, {
      code: 'rate_limited',
      message: 'Webhook rate limit exceeded.',
      httpStatus: 429,
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return jsonError(res, {
      code: 'invalid_payload',
      message: 'Request body must be valid JSON.',
      httpStatus: 400,
    });
  }

  const parsed = parsePaymentIngestPayload(parsedJson, source.defaultProvider);
  if (!parsed.ok) {
    return jsonError(res, {
      code: parsed.code,
      message: parsed.message,
      detail: parsed.field ? { field: parsed.field } : undefined,
      httpStatus: 400,
    });
  }

  if (parsed.items.length === 0) {
    return res.status(200).json({
      ok: true,
      status: 'ignored',
      processed: 0,
      duplicates: 0,
      ignored: parsed.ignoredCount,
    });
  }

  try {
    const result = await ingestPaymentBatch(systemDb, siteId, parsed.items);
    return res.status(200).json({
      ok: true,
      status: 'processed',
      processed: result.processed,
      duplicates: result.duplicates,
      ignored: parsed.ignoredCount,
      results: result.results,
    });
  } catch (err) {
    console.error('[Payments Webhook] processing_failed', {
      siteId,
      error: (err as Error)?.name ?? 'unknown',
    });
    return jsonError(res, {
      code: 'processing_failed',
      message: 'The payment event could not be processed.',
      httpStatus: 500,
    });
  }
};

export const Route = createFileRoute('/api/payments/webhook/$siteId')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 512 * 1024 }) },
});
