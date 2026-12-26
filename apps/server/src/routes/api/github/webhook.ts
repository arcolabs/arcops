import { createFileRoute } from '@tanstack/react-router';

import { processGithubWebhook, type GithubWebhookPayload } from '@/lib/github-app';
import { verifyGithubWebhookSignature } from '@/lib/github-webhook-signature';
import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import { isMaintenance } from '@/lib/maintenance-mode';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { allMethods } from '@/server/next-shim';

const MAX_BODY_BYTES = 1024 * 1024;

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error('payload_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

const routeHandler = async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (isMaintenance()) return res.status(503).json({ error: 'maintenance' });
  const rate = rateLimit(`github-webhook:${getClientIp(req)}`, { limit: 300, windowMs: 60_000 });
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(rate.resetMs / 1000))));
    return res.status(429).json({ error: 'Webhook rate limit exceeded' });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(413).json({ error: 'Payload too large' });
  }
  const signature =
    typeof req.headers['x-hub-signature-256'] === 'string'
      ? req.headers['x-hub-signature-256']
      : undefined;
  if (!verifyGithubWebhookSignature(rawBody, signature)) {
    return res.status(404).json({ error: 'Webhook endpoint not found' });
  }
  const deliveryId =
    typeof req.headers['x-github-delivery'] === 'string' ? req.headers['x-github-delivery'] : '';
  const eventName =
    typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'] : '';
  if (!/^[A-Za-z0-9-]{1,100}$/.test(deliveryId) || !/^[a-z_]{1,100}$/.test(eventName)) {
    return res.status(400).json({ error: 'Invalid webhook headers' });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  const result = await processGithubWebhook({
    deliveryId,
    eventName,
    payload: payload as GithubWebhookPayload,
  });
  return res.status(200).json({ ok: true, duplicate: result.duplicate, status: result.status });
};

export const Route = createFileRoute('/api/github/webhook')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: MAX_BODY_BYTES }) },
});
