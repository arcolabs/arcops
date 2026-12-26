export const CANONICAL_PAYMENT_PROVIDER_OPTIONS = [
  { value: 'oxapay', label: 'OxaPay' },
  { value: 'waffo', label: 'Waffo' },
  { value: 'lemonsqueezy', label: 'Lemon Squeezy' },
  { value: 'paddle', label: 'Paddle' },
  { value: 'polar', label: 'Polar' },
  { value: 'creem', label: 'Creem' },
  { value: 'stripe', label: 'Stripe' },
  { value: 'custom', label: 'Custom / Other' },
] as const;

export function parseStripeAppAliasesInput(raw: string): string[] {
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const clean = part.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    aliases.push(clean);
  }
  return aliases;
}

export function formatStripeAppAliases(aliases?: readonly string[] | null): string {
  if (!aliases || aliases.length === 0) return '';
  return aliases.join(', ');
}

export function resolveRuntimeOrigin(fallback = 'https://arcops.cc'): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return fallback;
}

export function buildCanonicalPaymentSnippet(opts: {
  webhookUrl: string;
  ingestUrl: string;
  provider: string;
  kind: 'charge' | 'subscription_active';
  secret?: string | null;
}): string {
  const provider = opts.provider.trim() || 'custom';
  const authToken = opts.secret?.trim() || '<WEBHOOK_SECRET>';
  const payload =
    opts.kind === 'subscription_active'
      ? {
          provider,
          kind: 'subscription_active',
          external_subscription_id: 'sub_12345',
          amount_cents: 1900,
          currency: 'USD',
          plan_interval: 'month',
          interval_count: 1,
          occurred_at: '2026-12-08T12:00:00Z',
          customer: { user_id: 'usr_123', email: 'buyer@example.com' },
        }
      : {
          provider,
          kind: 'charge',
          external_charge_id: 'ord_12345',
          amount_cents: 2900,
          currency: 'USD',
          product_type: 'topup',
          occurred_at: '2026-12-08T12:00:00Z',
          customer: { user_id: 'usr_123', email: 'buyer@example.com' },
        };

  return [
    `// Signed webhook push (${opts.webhookUrl}) or API token ingest (${opts.ingestUrl})`,
    `await fetch("${opts.webhookUrl}", {`,
    `  method: "POST",`,
    `  headers: {`,
    `    "Content-Type": "application/json",`,
    `    "Authorization": "Bearer ${authToken}"`,
    `  },`,
    `  body: JSON.stringify(${JSON.stringify(payload, null, 2).replace(/\n/g, '\n  ')})`,
    `});`,
  ].join('\n');
}
