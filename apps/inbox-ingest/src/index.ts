// Cloudflare Email Routing Worker — accepts inbound email for any domain
// bound to this Worker and proxies the raw RFC 5322 MIME bytes to our
// ingest endpoint (apps/server, TanStack Start). Parsing, threading, and
// storage happen there.
//
// Deploy once per Cloudflare account that owns any of our inbox domains:
//   CLOUDFLARE_API_TOKEN=<acct-token> wrangler deploy
//
// Routing to this Worker is configured in the Cloudflare dashboard:
// Email → Email Routing → Routes → custom address → "Send to a Worker".
//
// This file has no DB, no queue, no dependencies — it exists solely to
// cross the trust boundary between Cloudflare's mail infra and our API.

export interface Env {
  INBOX_API_URL: string; // e.g. https://legacy-alias.example.invalid
  INBOX_INGEST_SECRET: string; // shared secret; must match the API
}

interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export default {
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    // Hard cap — matches mailparser's comfort zone and keeps a single
    // abusive sender from blowing up our ingest.
    if (message.rawSize > 25 * 1024 * 1024) {
      message.setReject('Message too large');
      return;
    }

    const rawAuth = message.headers?.get('authentication-results');
    // Fetch Headers.get() joins duplicate headers with ", "; keep only the outermost edge hop.
    const edgeAuth = rawAuth
      ? (rawAuth
          .split(/,\s*(?=[a-z0-9._-]+\s*;)/i)[0]
          ?.trim()
          .slice(0, 2048) ?? '')
      : '';
    const headers: Record<string, string> = {
      Authorization: `Bearer ${env.INBOX_INGEST_SECRET}`,
      'Content-Type': 'message/rfc822',
      'X-Envelope-From': message.from,
      'X-Envelope-To': message.to,
    };
    if (edgeAuth) {
      headers['X-Arcops-Auth-Results'] = edgeAuth;
    }

    const res = await fetch(new URL('/api/inbox/webhook', env.INBOX_API_URL), {
      method: 'POST',
      headers,
      body: message.raw,
    });

    if (!res.ok) {
      // 5xx from our API = transient. Let the sender's MTA retry by
      // rejecting with a transient SMTP error (setReject is a hard
      // reject, so instead we throw — CF will retry internally for a
      // short window before giving up).
      throw new Error(`ingest failed: ${res.status}`);
    }
  },
};
