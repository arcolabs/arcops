// Best-effort Lark (Feishu) notifications — weekly review digest only.
//
// The inbound-email card (notifyLarkInbound) moved into the S8d events
// subsystem: the card body now lives in src/lib/events/render/lark.ts
// (verbatim) and delivery goes through notification_endpoints + the runner
// (src/lib/events/transports/lark.ts). The plain_text guardrail is unchanged:
// untrusted content (sender / subject / body) never renders as lark_md.

const FALLBACK_WEBHOOK_URL = process.env.LARK_INBOX_WEBHOOK_URL;
const TIMEOUT_MS = 5000;

// ─── Weekly review digest ───────────────────────────────────────────────
//
// One combined card to a single channel (owner digest, not per-site ops).
// Webhook: LARK_REVIEW_WEBHOOK_URL, falling back to the shared inbox bot so it
// works without extra config. Content is LLM-generated from our own facts and
// rendered as lark_md. Returns true on a successful post.

const REVIEW_WEBHOOK_URL = process.env.LARK_REVIEW_WEBHOOK_URL || FALLBACK_WEBHOOK_URL;
const REVIEW_CONTENT_MAX = 9000; // Feishu per-element content ceiling guard

export async function notifyLarkReview(markdown: string, weekLabel: string): Promise<boolean> {
  if (!REVIEW_WEBHOOK_URL) return false;

  const content =
    markdown.length > REVIEW_CONTENT_MAX
      ? markdown.slice(0, REVIEW_CONTENT_MAX - 1) + '…'
      : markdown;

  const card = {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'wathet',
        title: { tag: 'plain_text', content: `📊 Weekly review · ${weekLabel}` },
      },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content } }],
    },
  };

  try {
    const res = await fetch(REVIEW_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(card),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const j = (await res.json().catch(() => null)) as { code?: number; msg?: string } | null;
    if (!res.ok || (j && typeof j.code === 'number' && j.code !== 0)) {
      console.error(
        `[lark] review notify rejected: http=${res.status} code=${j?.code} msg=${j?.msg}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[lark] review notify failed: ${(err as Error).message}`);
    return false;
  }
}
