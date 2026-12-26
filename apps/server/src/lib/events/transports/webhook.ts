// webhook transport (design §3/§5): the product-facing generic destination.
// POSTs the §3 envelope as the raw JSON body with the Stripe-style
// timestamped signature in `arcops-signature` — the consumer verifies
// hex(hmac_sha256(secret, "{t}.{raw_body}")) against the raw body bytes and
// rejects replays outside ±5min.
//
// HTTP discipline (§4, shared with every transport): 10s timeout, 2xx only,
// no redirect following, at most 1KB of the response body into the failure
// record, and the failing status code verbatim (CF can eat 502/504 bodies —
// last_http_status is the diagnostic source of truth). The URL passes the
// SSRF guard again at delivery time (it was already validated at create /
// update) so a config written before a guard tightening still can't reach
// internal ranges.
import type { OutboundEnvelope, WebhookConfig } from '../types';
import { assertDeliveryUrlAllowed, urlHost } from '../url-guard';
import { buildSignatureHeader } from '../signature';
import { DeliveryFailure } from './failure';

const TIMEOUT_MS = 10_000;

// The exact bytes sent as the POST body — the signature binds to this string,
// so serialization must be single-sourced here (never JSON.stringify twice
// with different key orders).
export function envelopeBody(envelope: OutboundEnvelope): string {
  return JSON.stringify({
    id: envelope.id,
    type: envelope.type,
    api_version: envelope.api_version,
    created_at: envelope.created_at.toISOString(),
    org_id: envelope.org_id,
    site: envelope.site,
    data: envelope.data,
  });
}

export async function deliverWebhook(
  envelope: OutboundEnvelope,
  config: WebhookConfig,
): Promise<void> {
  await assertDeliveryUrlAllowed(config.url);

  const body = envelopeBody(envelope);
  let res: Response;
  try {
    res = await fetch(config.url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'arcops-event-id': envelope.id,
        'arcops-event-type': envelope.type,
        'arcops-signature': buildSignatureHeader(config.secret, body),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeliveryFailure(
      `webhook fetch failed host=${urlHost(config.url)}: ${(err as Error).message}`,
    );
  }

  const bodyText = (await res.text().catch(() => '')).slice(0, 1024);
  if (!res.ok) {
    throw new DeliveryFailure(
      `webhook rejected host=${urlHost(config.url)}: status=${res.status} body=${bodyText}`,
      { httpStatus: res.status },
    );
  }
}
