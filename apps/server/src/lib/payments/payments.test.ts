import crypto from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import {
  detectPaymentProviderFromChargeId,
  formatPaymentProviderLabel,
  parsePaymentIngestPayload,
  verifyPaymentWebhookAuth,
} from './contracts';

describe('payment ingestion contracts & OxaPay adapter', () => {
  it('normalizes canonical server-side payment ingest payload', () => {
    const parsed = parsePaymentIngestPayload({
      provider: 'oxapay',
      external_charge_id: 'ORD-exampleapp-001',
      amount_cents: 2500,
      product_type: 'topup',
      customer: {
        user_id: 'usr_exampleapp_42',
        email: 'Founder@partner.example.com',
      },
      occurred_at: '2026-10-27T08:30:00Z',
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ignoredCount).toBe(0);
    expect(parsed.items).toHaveLength(1);
    const item = parsed.items[0]!;
    expect(item.provider).toBe('oxapay');
    expect(item.kind).toBe('charge');
    expect(item.externalChargeId).toBe('ORD-exampleapp-001');
    expect(item.amountCents).toBe(2500);
    expect(item.currency).toBe('usd');
    expect(item.productType).toBe('topup');
    expect(item.customer.userExternalId).toBe('usr_exampleapp_42');
    expect(item.customer.email).toBe('founder@partner.example.com');
  });

  it('normalizes native OxaPay webhook Paid callback using USD invoice amount or fiat value', () => {
    const oxapayInvoiceWebhook = {
      status: 'Paid',
      track_id: '197218291',
      order_id: 'topup_oxa_9981',
      amount: 20,
      currency: 'USD',
      pay_amount: 73.638,
      pay_currency: 'TRX',
      email: 'dev@example.com',
      date: 1738492316,
    };

    const parsed = parsePaymentIngestPayload(oxapayInvoiceWebhook);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.items).toHaveLength(1);
    const item = parsed.items[0]!;
    expect(item.provider).toBe('oxapay');
    expect(item.externalChargeId).toBe('topup_oxa_9981');
    expect(item.amountCents).toBe(2000);
    expect(item.currency).toBe('usd');
    expect(item.originalCurrency).toBe('trx');
    expect(item.customer.email).toBe('dev@example.com');

    // Crypto-denominated callback where `value` carries the USD value
    const oxapayCryptoWebhook = {
      module_name: 'OxaPay',
      status: 'Paid',
      track_id: '197218999',
      amount: 10,
      value: 3.68,
      currency: 'POL',
      date: 1741500000,
      description: 'Topup for user buyer@domain.io',
    };
    const parsedCrypto = parsePaymentIngestPayload(oxapayCryptoWebhook);
    expect(parsedCrypto.ok).toBe(true);
    if (!parsedCrypto.ok) return;
    expect(parsedCrypto.items[0]?.amountCents).toBe(368);
    expect(parsedCrypto.items[0]?.customer.email).toBe('buyer@domain.io');
  });

  it('ignores non-terminal OxaPay webhook states (Waiting / Paying / Confirming / Expired)', () => {
    const parsed = parsePaymentIngestPayload({
      status: 'Paying',
      track_id: '197218291',
      order_id: 'topup_oxa_9981',
      amount: 20,
      currency: 'USD',
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.items).toHaveLength(0);
    expect(parsed.ignoredCount).toBe(1);
  });

  it('rejects unrecognized statuses and non-USD crypto amounts without USD value', () => {
    const unknownStatus = parsePaymentIngestPayload({
      provider: 'custom',
      external_charge_id: 'ORD-BAD-STATUS',
      amount_cents: 1000,
      product_type: 'one_time',
      occurred_at: '2026-12-01T00:00:00Z',
      status: 'chargeback_opened',
    });
    expect(unknownStatus.ok).toBe(false);
    if (!unknownStatus.ok) {
      expect(unknownStatus.code).toBe('unsupported_payment_status');
    }

    const cryptoWithoutUsdValue = parsePaymentIngestPayload({
      module_name: 'OxaPay',
      status: 'Paid',
      track_id: '197218999',
      amount: 3.68,
      currency: 'TRX',
      date: 1741500000,
    });
    expect(cryptoWithoutUsdValue.ok).toBe(false);
    if (!cryptoWithoutUsdValue.ok) {
      expect(cryptoWithoutUsdValue.code).toBe('invalid_amount');
    }
  });

  it('preserves multi-currency (EUR/CNY/GBP) and rejects missing product_type on non-OxaPay charges', () => {
    const eurCharge = parsePaymentIngestPayload({
      provider: 'waffo',
      kind: 'charge',
      external_charge_id: 'waffo_eur_1',
      amount_cents: 4999,
      currency: 'EUR',
      amount_usd_cents: 5400,
      product_type: 'one_time',
      occurred_at: '2026-12-01T12:00:00Z',
      email: 'eu@example.com',
    });
    expect(eurCharge.ok).toBe(true);
    if (!eurCharge.ok) return;
    expect(eurCharge.items[0]?.currency).toBe('eur');
    expect(eurCharge.items[0]?.originalCurrency).toBe('eur');
    expect(eurCharge.items[0]?.amountCents).toBe(4999);
    expect(eurCharge.items[0]?.amountUsdCents).toBe(5400);

    const missingProductType = parsePaymentIngestPayload({
      provider: 'waffo',
      kind: 'charge',
      external_charge_id: 'waffo_no_ptype',
      amount_cents: 2900,
      currency: 'CNY',
      occurred_at: '2026-12-01T12:00:00Z',
    });
    expect(missingProductType.ok).toBe(false);
    if (!missingProductType.ok) {
      expect(missingProductType.code).toBe('missing_product_type');
    }
  });

  it('normalizes subscription_active / subscription_canceled and requires external_refund_id for refunds', () => {
    const subActive = parsePaymentIngestPayload({
      provider: 'lemonsqueezy',
      kind: 'subscription_active',
      external_subscription_id: 'ls_sub_42',
      amount_cents: 24000,
      currency: 'GBP',
      amount_usd_cents: 30000,
      interval: 'year',
      interval_count: 1,
      occurred_at: '2026-12-01T00:00:00Z',
      current_period_start: '2026-12-01T00:00:00Z',
      current_period_end: '2027-12-01T00:00:00Z',
      email: 'sub@example.com',
    });
    expect(subActive.ok).toBe(true);
    if (!subActive.ok) return;
    expect(subActive.items[0]?.kind).toBe('subscription_active');
    expect(subActive.items[0]?.externalSubscriptionId).toBe('ls_sub_42');
    expect(subActive.items[0]?.interval).toBe('year');
    expect(subActive.items[0]?.intervalCount).toBe(1);
    expect(subActive.items[0]?.amountUsdCents).toBe(30000);

    const subCancel = parsePaymentIngestPayload({
      provider: 'lemonsqueezy',
      kind: 'subscription_canceled',
      external_subscription_id: 'ls_sub_42',
      cancel_at_period_end: true,
      occurred_at: '2026-12-05T00:00:00Z',
    });
    expect(subCancel.ok).toBe(true);
    if (!subCancel.ok) return;
    expect(subCancel.items[0]?.kind).toBe('subscription_canceled');
    expect(subCancel.items[0]?.cancelAtPeriodEnd).toBe(true);

    const missingRefundId = parsePaymentIngestPayload({
      provider: 'waffo',
      kind: 'refund',
      external_charge_id: 'waffo_chg_1',
      amount_cents: 500,
      currency: 'USD',
      occurred_at: '2026-12-02T00:00:00Z',
    });
    expect(missingRefundId.ok).toBe(false);
    if (!missingRefundId.ok) {
      expect(missingRefundId.code).toBe('missing_external_refund_id');
    }

    const partialRefunds = parsePaymentIngestPayload([
      {
        provider: 'waffo',
        kind: 'refund',
        external_charge_id: 'waffo_chg_1',
        external_refund_id: 'ref_part_1',
        amount_cents: 500,
        currency: 'USD',
        occurred_at: '2026-12-02T00:00:00Z',
      },
      {
        provider: 'waffo',
        kind: 'refund',
        external_charge_id: 'waffo_chg_1',
        external_refund_id: 'ref_part_2',
        amount_cents: 700,
        currency: 'USD',
        occurred_at: '2026-12-03T00:00:00Z',
      },
    ]);
    expect(partialRefunds.ok).toBe(true);
    if (!partialRefunds.ok) return;
    expect(partialRefunds.items).toHaveLength(2);
    expect(partialRefunds.items[0]?.externalRefundId).toBe('ref_part_1');
    expect(partialRefunds.items[1]?.externalRefundId).toBe('ref_part_2');
  });

  it('rejects missing or invalid occurred_at', () => {
    const missingTs = parsePaymentIngestPayload({
      provider: 'custom',
      external_charge_id: 'ord_no_ts',
      amount_cents: 1000,
      product_type: 'one_time',
    });
    expect(missingTs.ok).toBe(false);
    if (!missingTs.ok) expect(missingTs.code).toBe('missing_occurred_at');

    const badTs = parsePaymentIngestPayload({
      provider: 'custom',
      external_charge_id: 'ord_bad_ts',
      amount_cents: 1000,
      product_type: 'one_time',
      occurred_at: 'not-a-timestamp',
    });
    expect(badTs.ok).toBe(false);
    if (!badTs.ok) expect(badTs.code).toBe('invalid_occurred_at');
  });

  it('verifies Bearer secret, timestamped HMAC-SHA256 replay window, and OxaPay HMAC-SHA512 signatures', () => {
    const secret = 'oxa_merchant_secret_key_123';
    const rawBody = Buffer.from(JSON.stringify({ status: 'Paid', order_id: '123', amount: 10 }));

    // 1. Bearer token
    expect(verifyPaymentWebhookAuth(rawBody, { authorization: `Bearer ${secret}` }, secret)).toBe(
      true,
    );
    expect(verifyPaymentWebhookAuth(rawBody, { authorization: 'Bearer wrong' }, secret)).toBe(
      false,
    );

    // 2. HMAC-SHA256 requires x-arcops-timestamp within ±300s
    const nowMs = 1_750_000_000_000;
    const validTs = String(Math.floor(nowMs / 1000));
    const sigValid = crypto
      .createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${validTs}.`, 'utf8'), rawBody]))
      .digest('hex');
    expect(
      verifyPaymentWebhookAuth(
        rawBody,
        { 'x-arcops-signature': sigValid, 'x-arcops-timestamp': validTs },
        secret,
        { nowMs },
      ),
    ).toBe(true);

    // Missing timestamp must be rejected
    const legacySig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    expect(
      verifyPaymentWebhookAuth(rawBody, { 'x-arcops-signature': legacySig }, secret, { nowMs }),
    ).toBe(false);

    // Expired timestamp (>300s skew) must be rejected
    const expiredTs = String(Math.floor(nowMs / 1000) - 301);
    const sigExpired = crypto
      .createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${expiredTs}.`, 'utf8'), rawBody]))
      .digest('hex');
    expect(
      verifyPaymentWebhookAuth(
        rawBody,
        { 'x-arcops-signature': sigExpired, 'x-arcops-timestamp': expiredTs },
        secret,
        { nowMs },
      ),
    ).toBe(false);

    // 3. OxaPay HMAC-SHA512
    const sig512 = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
    expect(verifyPaymentWebhookAuth(rawBody, { hmac: sig512 }, secret)).toBe(true);
    expect(verifyPaymentWebhookAuth(Buffer.from('tampered'), { hmac: sig512 }, secret)).toBe(false);
  });

  it('detects provider prefix and formats human labels', () => {
    expect(detectPaymentProviderFromChargeId('ch_3Qxyz')).toBe('stripe');
    expect(detectPaymentProviderFromChargeId('oxapay:ORD-123')).toBe('oxapay');
    expect(detectPaymentProviderFromChargeId('waffo:topup_waffo_1')).toBe('waffo');
    expect(formatPaymentProviderLabel('oxapay')).toBe('OxaPay');
    expect(formatPaymentProviderLabel('waffo')).toBe('Waffo');
    expect(formatPaymentProviderLabel('stripe')).toBe('Stripe');
  });
});
