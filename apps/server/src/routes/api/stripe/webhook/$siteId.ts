import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import Stripe from 'stripe';
import { db } from '@/lib/db';
import { decrypt } from '@/lib/crypto';
import { resolveSiteStripeContext } from '@/lib/stripe-app-isolation';
import { dispatchEvent } from '@/lib/stripe-router';
import { finalizeStripeWebhookEvent, reserveStripeWebhookEvent } from '@/lib/stripe-webhook-events';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { isMaintenance } from '@/lib/maintenance-mode';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import {
  finalizeStripeWebhookEventV2,
  revalidateStripeRuntimeRoute,
  reserveStripeWebhookEventV2,
  resolveStripeRuntimeRoutesForSite,
  stripeLegacySiteRouteAllowed,
  stripeIntegrationV2Enabled,
  type StripeRuntimeRoute,
} from '@/lib/stripe-control-plane';

// Raw body is mandatory — Stripe signs the exact bytes. Any parser
// that re-serializes JSON would invalidate the signature.
async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    // Stripe's largest legitimate payload is ~1MB (invoice with many lines).
    // Reject anything past 2MB to bound memory per connection.
    if (size > 2 * 1024 * 1024) throw new Error('payload too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const routeHandler = async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (isMaintenance()) return res.status(503).json({ error: 'maintenance' });
  const rate = rateLimit(`stripe-webhook:${getClientIp(req)}`, { limit: 120, windowMs: 60_000 });
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(rate.resetMs / 1000))));
    return res.status(429).json({ error: 'Webhook rate limit exceeded' });
  }

  const siteId = Number(req.query.siteId);
  if (isNaN(siteId)) return res.status(400).json({ error: 'Invalid site id' });

  // V2 resolves the request site to the active global ownership generation
  // before reading any legacy credential. The flag is the rollback boundary:
  // off keeps the pre-v2 per-site path byte-for-byte compatible.
  if (stripeIntegrationV2Enabled()) {
    const routes = await resolveStripeRuntimeRoutesForSite(siteId);
    if (routes.length === 0) return res.status(404).json({ error: 'Webhook endpoint not found' });

    const signature = req.headers['stripe-signature'];
    if (typeof signature !== 'string')
      return res.status(404).json({ error: 'Webhook endpoint not found' });
    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req);
    } catch {
      return res.status(413).json({ error: 'Payload too large' });
    }

    let matchedRoute: StripeRuntimeRoute | null = null;
    let event: Stripe.Event | null = null;
    for (const candidate of routes) {
      const verifier = new Stripe(candidate.apiKey);
      try {
        event = await verifier.webhooks.constructEventAsync(
          rawBody,
          signature,
          candidate.webhookSecret,
        );
        matchedRoute = candidate;
        break;
      } catch {
        // Try next active binding's webhook secret (e.g. primary vs secondary_drain).
      }
    }
    if (!matchedRoute || !event) {
      // Signature failures are deliberately write-free. In particular, an
      // obsolete endpoint cannot consume the event ID reserved by the current
      // ownership generation.
      return res.status(404).json({ error: 'Webhook endpoint not found' });
    }

    const route = matchedRoute;
    const verifiedEvent = event;
    const dispatchClient = new Stripe(route.apiKey);
    const result = await db.transaction(async (tx) => {
      const locksProductIdentity =
        verifiedEvent.type === 'customer.created' || verifiedEvent.type === 'customer.updated';
      if (
        !(await revalidateStripeRuntimeRoute(tx, route, {
          lockProductIdentity: locksProductIdentity,
        }))
      ) {
        return { retired: true as const };
      }
      const reservation = await reserveStripeWebhookEventV2(tx, {
        ownershipId: route.ownershipId,
        stripeEventId: verifiedEvent.id,
        eventType: verifiedEvent.type,
        payloadJson: JSON.parse(rawBody.toString('utf8')),
      });
      if (reservation.action === 'duplicate') {
        return { duplicate: true as const, status: reservation.status };
      }
      const routeSiteStripeContext = await resolveSiteStripeContext(tx, route.siteId, {
        targetApiKey: route.apiKey,
      });
      const dispatch = await dispatchEvent(tx, route.siteId, verifiedEvent, dispatchClient, {
        ownershipId: route.ownershipId,
        siteStripeContext: routeSiteStripeContext,
      });
      const errorMsg =
        dispatch.status === 'failed'
          ? 'stripe_event_dispatch_failed'
          : dispatch.status === 'ignored'
            ? 'stripe_event_ignored'
            : null;
      await finalizeStripeWebhookEventV2(tx, {
        ownershipId: route.ownershipId,
        stripeEventId: verifiedEvent.id,
        status: dispatch.status,
        error: errorMsg ?? null,
      });
      return { duplicate: false as const, status: dispatch.status };
    });

    if ('retired' in result)
      return res.status(409).json({ error: 'Stripe binding generation retired' });
    if (result.duplicate)
      return res.status(200).json({ ok: true, duplicate: true, status: result.status });
    return res.status(200).json({ ok: true, status: result.status });
  }

  if (!(await stripeLegacySiteRouteAllowed(siteId))) {
    return res.status(404).json({ error: 'Webhook endpoint not found' });
  }

  const [site] = await db
    .select({
      id: sites.id,
      stripeSecretKey: sites.stripeSecretKey,
      stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
      stripeWebhookSecret: sites.stripeWebhookSecret,
      stripeWebhookSecretCiphertextKeyId: sites.stripeWebhookSecretCiphertextKeyId,
    })
    .from(sites)
    .where(eq(sites.id, siteId));

  if (!site || !site.stripeWebhookSecret)
    return res.status(404).json({ error: 'Webhook endpoint not found' });

  const secret = decrypt(site.stripeWebhookSecret, site.stripeWebhookSecretCiphertextKeyId);
  if (!secret) return res.status(404).json({ error: 'Webhook endpoint not found' });
  const apiKey = decrypt(site.stripeSecretKey, site.stripeSecretKeyCiphertextKeyId);

  const signature = req.headers['stripe-signature'];
  if (typeof signature !== 'string') {
    return res.status(404).json({ error: 'Webhook endpoint not found' });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(413).json({ error: 'Payload too large' });
  }

  // stripe-node v17+ rejects empty apiKey in the constructor, but webhooks.constructEvent
  // doesn't actually use it — pass the real key when we have it, placeholder otherwise.
  const stripe = new Stripe(apiKey || 'sk_placeholder');
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(rawBody, signature, secret);
  } catch {
    // Per plan: 400 with no DB write on signature mismatch. Do not expose
    // Stripe's parser/provider error text at a public boundary.
    return res.status(404).json({ error: 'Webhook endpoint not found' });
  }

  // Pass the site's API client so invoice handlers can re-fetch with
  // expand when the webhook payload omits `payments` (the only remaining
  // link to PaymentIntent on 2024-09+ API versions).
  const dispatchClient = apiKey ? new Stripe(apiKey) : undefined;
  const result = await db.transaction(async (tx) => {
    const reservation = await reserveStripeWebhookEvent(tx, {
      siteId: site.id,
      stripeEventId: event.id,
      eventType: event.type,
      payloadJson: JSON.parse(rawBody.toString('utf8')),
    });
    if (reservation.action === 'duplicate') {
      return { duplicate: true as const, status: reservation.status };
    }

    const routeSiteStripeContext = apiKey
      ? await resolveSiteStripeContext(tx, site.id, { targetApiKey: apiKey })
      : undefined;
    const dispatch = await dispatchEvent(tx, site.id, event, dispatchClient, {
      siteStripeContext: routeSiteStripeContext,
    });
    const errorMsg =
      dispatch.status === 'failed'
        ? 'stripe_event_dispatch_failed'
        : dispatch.status === 'ignored'
          ? 'stripe_event_ignored'
          : null;
    await finalizeStripeWebhookEvent(tx, site.id, event.id, {
      status: dispatch.status,
      error: errorMsg ?? null,
    });
    return { duplicate: false as const, status: dispatch.status };
  });

  if (result.duplicate) {
    return res.status(200).json({ ok: true, duplicate: true, status: result.status });
  }

  // Return 200 even on handler failure — Stripe retry won't help a code bug,
  // and the row in `stripe_webhook_events` carries the error for manual replay.
  // If we ever find a class of errors that ARE transient, this is where to
  // 500 selectively.
  return res.status(200).json({ ok: true, status: result.status });
};

export const Route = createFileRoute('/api/stripe/webhook/$siteId')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 3145728 }) },
});
