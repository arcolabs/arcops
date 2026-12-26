import { describe, expect, test } from 'bun:test';
import {
  buildCanonicalPaymentSnippet,
  formatStripeAppAliases,
  parseStripeAppAliasesInput,
} from './payments-settings-state';

describe('payments-settings-state', () => {
  test('parseStripeAppAliasesInput normalizes, deduplicates, and splits commas/whitespace', () => {
    expect(parseStripeAppAliasesInput('  ClipForge , EXAMPLEREEL\nclipforge , my-app ')).toEqual([
      'clipforge',
      'examplereel',
      'my-app',
    ]);
    expect(parseStripeAppAliasesInput('   ')).toEqual([]);
  });

  test('formatStripeAppAliases renders comma-separated list', () => {
    expect(formatStripeAppAliases(['alpha', 'beta'])).toBe('alpha, beta');
    expect(formatStripeAppAliases(undefined)).toBe('');
  });

  test('buildCanonicalPaymentSnippet includes M2 currency, explicit product_type, and occurred_at', () => {
    const chargeSnippet = buildCanonicalPaymentSnippet({
      webhookUrl: 'https://selfhost.local/api/payments/webhook/7',
      ingestUrl: 'https://selfhost.local/api/sites/7/payments/ingest',
      provider: 'waffo',
      kind: 'charge',
      secret: 'sec_live_123',
    });
    expect(chargeSnippet).toContain('https://selfhost.local/api/payments/webhook/7');
    expect(chargeSnippet).toContain('"currency": "USD"');
    expect(chargeSnippet).toContain('"product_type": "topup"');
    expect(chargeSnippet).toContain('"occurred_at"');
    expect(chargeSnippet).toContain('Bearer sec_live_123');

    const subSnippet = buildCanonicalPaymentSnippet({
      webhookUrl: 'https://selfhost.local/api/payments/webhook/7',
      ingestUrl: 'https://selfhost.local/api/sites/7/payments/ingest',
      provider: 'paddle',
      kind: 'subscription_active',
    });
    expect(subSnippet).toContain('"kind": "subscription_active"');
    expect(subSnippet).toContain('"plan_interval": "month"');
    expect(subSnippet).toContain('"interval_count": 1');
  });
});
