import { createFileRoute } from '@tanstack/react-router';
import Stripe from 'stripe';

import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import {
  missingPlatformBillingConfig,
  readPlatformBillingConfig,
} from '@/lib/platform-billing/contracts';
import { sendPlatformBillingError } from '@/lib/platform-billing/http';
import { processPlatformBillingEvent } from '@/lib/platform-billing/service';
import { allMethods } from '@/server/next-shim';

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 2 * 1024 * 1024) throw new Error('payload_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function platformBillingWebhook(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res
      .status(405)
      .json({ error: { code: 'method_not_allowed', message: 'Method not allowed.' } });
  }
  const rate = rateLimit(`platform-billing-webhook:${getClientIp(req)}`, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(rate.resetMs / 1_000))));
    return res
      .status(429)
      .json({ error: { code: 'rate_limit_exceeded', message: 'Webhook rate limit exceeded.' } });
  }

  const config = readPlatformBillingConfig();
  if (missingPlatformBillingConfig(config, 'webhook').length > 0) {
    return res.status(503).json({
      error: {
        code: 'platform_billing_unconfigured',
        message: 'Arcops billing is not configured yet.',
      },
    });
  }
  const signature = req.headers['stripe-signature'];
  if (typeof signature !== 'string') {
    return res
      .status(400)
      .json({ error: { code: 'stripe_signature_missing', message: 'Stripe signature missing.' } });
  }
  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res
      .status(413)
      .json({ error: { code: 'payload_too_large', message: 'Webhook payload too large.' } });
  }

  const stripe = new Stripe(config.secretKey!, { maxNetworkRetries: 2, timeout: 10_000 });
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(rawBody, signature, config.webhookSecret!);
  } catch {
    // Signature failures are write-free and expose no provider parser detail.
    return res
      .status(400)
      .json({ error: { code: 'stripe_signature_invalid', message: 'Stripe signature invalid.' } });
  }
  try {
    const result = await processPlatformBillingEvent({
      event,
      payload: JSON.parse(rawBody.toString('utf8')),
      stripe,
      config,
    });
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    return sendPlatformBillingError(res, error);
  }
}

export const Route = createFileRoute('/api/billing/webhook')({
  server: { handlers: allMethods(platformBillingWebhook, { maxBodyBytes: 3 * 1024 * 1024 }) },
});
