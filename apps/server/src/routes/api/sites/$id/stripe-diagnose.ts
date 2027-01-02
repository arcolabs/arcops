import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import Stripe from 'stripe';
import { db } from '@/lib/db';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuth } from '@/lib/withAuth';
import { decrypt } from '@/lib/crypto';
import { classifyCharge } from '@/lib/stripe-classify';
import { sql } from 'drizzle-orm';

// Comprehensive Stripe integration diagnostic.
// Combines three perspectives so any integration bug is visible from one page:
//   1. Config — what's set up, backfill state
//   2. DB stats — classification distribution, orphan rates, webhook backlog
//   3. Live Stripe — spot-check samples from the source of truth and diff
//      against what we stored (proves/disproves "we lost a field" hypotheses)
// Flags are derived from the above and ranked by severity so the root cause
// surfaces first. Read-only; safe to hit anytime.

const SAMPLE_SIZE = 8;

type Flag = { severity: 'error' | 'warn' | 'info'; code: string; message: string; hint?: string };

function mask(s: string | null | undefined): string | null {
  if (!s) return null;
  if (s.length <= 10) return '••••';
  return s.slice(0, 6) + '…' + s.slice(-4);
}

function pct(num: number, denom: number): number {
  if (!denom) return 0;
  return Math.round((num / denom) * 1000) / 10;
}

type SafeResult<T> = { ok: boolean; value: T | null; error: string | null };

async function safeStripe<T>(fn: () => Promise<T>): Promise<SafeResult<T>> {
  try {
    return { ok: true, value: await fn(), error: null };
  } catch (e: any) {
    return { ok: false, value: null, error: e?.message || String(e) };
  }
}

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const siteId = Number(req.query.id);
  if (isNaN(siteId)) return res.status(400).json({ error: 'Invalid site id' });

  const orgId = req.org?.orgId;
  if (!orgId) return res.status(401).json({ error: 'Workspace is not resolved' });

  if (!(await requireCurrentOrgAdminActor(req))) {
    return workspaceAdminRequired(res);
  }

  const [site] = await db.execute(
    sql`SELECT * FROM sites WHERE id = ${siteId} AND org_id = ${orgId}`,
  );
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const apiKey = decrypt(
    (site as any).stripe_secret_key,
    (site as any).stripe_secret_key_ciphertext_key_id,
  );
  const webhookSecret = decrypt(
    (site as any).stripe_webhook_secret,
    (site as any).stripe_webhook_secret_ciphertext_key_id,
  );

  const flags: Flag[] = [];

  // ── Config ──────────────────────────────────────────────────────────────
  const backfillCursorRaw = (site as any).stripe_backfill_cursor;
  const config = {
    has_api_key: !!apiKey,
    has_webhook_secret: !!webhookSecret,
    api_key_masked: mask(apiKey),
    api_key_kind: apiKey
      ? apiKey.startsWith('rk_live_') || apiKey.startsWith('rk_test_')
        ? 'restricted'
        : apiKey.startsWith('sk_')
          ? 'secret'
          : 'unknown'
      : null,
    api_key_mode: apiKey
      ? apiKey.includes('_live_')
        ? 'live'
        : apiKey.includes('_test_')
          ? 'test'
          : 'unknown'
      : null,
    webhook_secret_masked: mask(webhookSecret),
    webhook_endpoint_url: `/api/stripe/webhook/${siteId}`,
    backfill_status: (site as any).stripe_backfill_status || null,
    backfill_progress: (site as any).stripe_backfill_progress || 0,
    backfill_cursor: backfillCursorRaw
      ? typeof backfillCursorRaw === 'string'
        ? JSON.parse(backfillCursorRaw)
        : backfillCursorRaw
      : null,
  };

  if (!apiKey)
    flags.push({
      severity: 'error',
      code: 'NO_API_KEY',
      message: 'No Stripe API key configured',
      hint: 'Set one in Settings → Stripe. Without a key, history + webhook-drop recovery is impossible.',
    });
  if (!webhookSecret)
    flags.push({
      severity: 'error',
      code: 'NO_WEBHOOK_SECRET',
      message: 'No webhook signing secret configured',
      hint: 'Without it, /api/stripe/webhook/[siteId] rejects every delivery as bad signature.',
    });
  if ((site as any).stripe_backfill_status === 'failed')
    flags.push({
      severity: 'error',
      code: 'BACKFILL_FAILED',
      message: 'Last backfill run failed',
      hint:
        'Check Zeabur logs for [Stripe Backfill] site=' +
        siteId +
        ' error=... — usually a missing Restricted Key scope.',
    });
  if (
    (site as any).stripe_backfill_status === 'pending' ||
    (site as any).stripe_backfill_status === 'running'
  )
    flags.push({
      severity: 'info',
      code: 'BACKFILL_INCOMPLETE',
      message: `Backfill ${(site as any).stripe_backfill_status} — numbers below may be partial`,
      hint: 'Revenue cards will stabilize once status=completed.',
    });

  // ── DB stats ────────────────────────────────────────────────────────────
  const [customersAgg] = await db.execute(sql`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN first_utm_source IS NULL THEN 1 ELSE 0 END) AS null_first_utm,
      SUM(CASE WHEN last_utm_source  IS NULL THEN 1 ELSE 0 END) AS null_last_utm,
      SUM(CASE WHEN email IS NULL THEN 1 ELSE 0 END) AS null_email,
      SUM(CASE WHEN first_visitor_id IS NULL THEN 1 ELSE 0 END) AS null_visitor,
      MIN(created_at) AS oldest,
      MAX(created_at) AS newest
    FROM stripe_customers WHERE site_id = ${siteId}
  `);

  const subsByStatus = await db.execute(sql`
    SELECT COALESCE(status, '(null)') AS status, COUNT(*) AS n, COALESCE(SUM(mrr_cents), 0) AS mrr_cents
    FROM stripe_subscriptions WHERE site_id = ${siteId}
    GROUP BY status ORDER BY n DESC
  `);

  const [subsHealth] = await db.execute(sql`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN stripe_customer_id IS NULL THEN 1 ELSE 0 END) AS null_customer,
      SUM(CASE WHEN mrr_cents IS NULL OR mrr_cents = 0 THEN 1 ELSE 0 END) AS null_or_zero_mrr,
      SUM(CASE WHEN plan_amount_cents IS NULL THEN 1 ELSE 0 END) AS null_plan_amount
    FROM stripe_subscriptions WHERE site_id = ${siteId}
  `);

  const invoicesByReason = await db.execute(sql`
    SELECT COALESCE(billing_reason, '(null)') AS billing_reason, COUNT(*) AS n
    FROM stripe_invoices WHERE site_id = ${siteId}
    GROUP BY billing_reason ORDER BY n DESC
  `);

  const [invoicesHealth] = await db.execute(sql`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN billing_reason IS NULL THEN 1 ELSE 0 END) AS null_billing_reason,
      SUM(CASE WHEN stripe_subscription_id IS NULL THEN 1 ELSE 0 END) AS null_subscription_id,
      SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_count,
      MIN(created_at) AS oldest,
      MAX(created_at) AS newest
    FROM stripe_invoices WHERE site_id = ${siteId}
  `);

  const chargesByType = await db.execute(sql`
    SELECT
      COALESCE(product_type, '(null)') AS product_type,
      COUNT(*) AS n,
      COALESCE(SUM(amount_cents), 0) AS amount_cents,
      SUM(CASE WHEN stripe_invoice_id IS NULL THEN 1 ELSE 0 END) AS null_invoice_id,
      SUM(CASE WHEN stripe_invoice_id IS NOT NULL THEN 1 ELSE 0 END) AS with_invoice_id
    FROM stripe_charges WHERE site_id = ${siteId}
    GROUP BY product_type ORDER BY n DESC
  `);

  const [chargesHealth] = await db.execute(sql`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN stripe_invoice_id IS NULL THEN 1 ELSE 0 END) AS null_invoice,
      SUM(CASE WHEN stripe_payment_intent_id IS NULL THEN 1 ELSE 0 END) AS null_pi,
      SUM(CASE WHEN stripe_customer_id IS NULL THEN 1 ELSE 0 END) AS null_customer,
      MIN(captured_at) AS oldest_captured,
      MAX(captured_at) AS newest_captured
    FROM stripe_charges WHERE site_id = ${siteId}
  `);

  // Status distribution — any `status != 'succeeded'` row that revenue
  // queries forgot to filter double-counts as income, so showing the split
  // makes bugs obvious without having to run ad-hoc SQL.
  const chargesByStatus = await db.execute(sql`
    SELECT COALESCE(status, '(null)') AS status,
           COUNT(*) AS n,
           COALESCE(SUM(amount_cents), 0) AS amount_cents
    FROM stripe_charges WHERE site_id = ${siteId}
    GROUP BY status ORDER BY n DESC
  `);

  // Orphans: charge points at invoice_id but no such invoice row exists
  const [orphanCharges] = await db.execute(sql`
    SELECT COUNT(*) AS n FROM stripe_charges c
    WHERE c.site_id = ${siteId} AND c.stripe_invoice_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM stripe_invoices i WHERE i.stripe_invoice_id = c.stripe_invoice_id AND i.site_id = c.site_id)
  `);

  const [orphanInvoices] = await db.execute(sql`
    SELECT COUNT(*) AS n FROM stripe_invoices i
    WHERE i.site_id = ${siteId} AND i.stripe_subscription_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM stripe_subscriptions s WHERE s.stripe_subscription_id = i.stripe_subscription_id AND s.site_id = i.site_id)
  `);

  const refundsByKind = await db.execute(sql`
    SELECT COALESCE(kind, '(null)') AS kind, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS amount_cents
    FROM stripe_refunds WHERE site_id = ${siteId} GROUP BY kind ORDER BY n DESC
  `);

  const webhookByStatus = await db.execute(sql`
    SELECT COALESCE(status, '(null)') AS status, COUNT(*) AS n
    FROM stripe_webhook_events WHERE site_id = ${siteId} GROUP BY status ORDER BY n DESC
  `);

  const webhookRecent = await db.execute(sql`
    SELECT stripe_event_id, event_type, status, error, received_at, processed_at
    FROM stripe_webhook_events WHERE site_id = ${siteId}
    ORDER BY received_at DESC LIMIT 20
  `);

  const webhookFailedRecent = await db.execute(sql`
    SELECT stripe_event_id, event_type, error, received_at
    FROM stripe_webhook_events WHERE site_id = ${siteId} AND status = 'failed'
    ORDER BY received_at DESC LIMIT 10
  `);

  const [webhookMeta] = await db.execute(sql`
    SELECT MIN(received_at) AS oldest, MAX(received_at) AS newest,
           MIN(CASE WHEN status = 'pending' THEN received_at END) AS oldest_pending
    FROM stripe_webhook_events WHERE site_id = ${siteId}
  `);

  const db_stats = {
    customers: customersAgg,
    subscriptions: { ...subsHealth, by_status: subsByStatus },
    invoices: { ...invoicesHealth, by_billing_reason: invoicesByReason },
    charges: {
      ...(chargesHealth as any),
      by_product_type: chargesByType,
      by_status: chargesByStatus,
      orphans: Number((orphanCharges as any).n),
    },
    refunds: { by_kind: refundsByKind },
    subscription_orphan_invoices: Number((orphanInvoices as any).n),
    webhook_events: {
      by_status: webhookByStatus,
      recent: webhookRecent,
      failed_recent: webhookFailedRecent,
      ...(webhookMeta as any),
    },
  };

  // ── Flag derivation from DB stats ──────────────────────────────────────
  const activeSubs = Number((subsByStatus.find((r: any) => r.status === 'active') as any)?.n || 0);
  const subRenewalCount = Number(
    (chargesByType.find((r: any) => r.product_type === 'subscription_renewal') as any)?.n || 0,
  );
  const subNewCount = Number(
    (chargesByType.find((r: any) => r.product_type === 'subscription_new') as any)?.n || 0,
  );
  const oneTimeCount = Number(
    (chargesByType.find((r: any) => r.product_type === 'one_time') as any)?.n || 0,
  );
  const unclassifiedCount = Number(
    (chargesByType.find((r: any) => r.product_type === 'unclassified') as any)?.n || 0,
  );

  const invoicesHealthAny = invoicesHealth as any;
  const customersAggAny = customersAgg as any;
  const chargesHealthAny = chargesHealth as any;

  if (activeSubs >= 10 && subRenewalCount === 0 && subNewCount === 0 && oneTimeCount > activeSubs) {
    flags.push({
      severity: 'error',
      code: 'SUBSCRIPTION_MISCLASSIFIED',
      message: `${activeSubs} active subs exist but 0 charges classified as subscription_* (${oneTimeCount} landed in one_time)`,
      hint: 'Almost certainly invoice linkage is broken. Check the live_stripe sample — if Stripe returns a charge with `.invoice` but DB row has stripe_invoice_id=NULL, backfill is dropping the field.',
    });
  }

  if (unclassifiedCount > 0) {
    flags.push({
      severity: 'warn',
      code: 'UNCLASSIFIED_CHARGES',
      message: `${unclassifiedCount} charges are unclassified`,
      hint: 'Steady-state should be zero. Usually a parent invoice/PI never arrived — reconcile will self-heal, but inspect these IDs if the count keeps growing.',
    });
  }

  if (
    Number(invoicesHealthAny.total) > 10 &&
    Number(invoicesHealthAny.null_billing_reason) / Number(invoicesHealthAny.total) > 0.2
  ) {
    flags.push({
      severity: 'error',
      code: 'INVOICE_MISSING_BILLING_REASON',
      message: `${pct(Number(invoicesHealthAny.null_billing_reason), Number(invoicesHealthAny.total))}% of invoices have null billing_reason`,
      hint: 'Classifier needs billing_reason. Check if upsertInvoice reads the right field on the Stripe API version in use.',
    });
  }

  const nonTopupRows = chargesByType.filter((r: any) => r.product_type !== 'topup');
  const nonTopupCharges = nonTopupRows.reduce((s: number, r: any) => s + Number(r.n), 0);
  const nonTopupNullInvoice = nonTopupRows.reduce(
    (s: number, r: any) => s + Number(r.null_invoice_id),
    0,
  );
  if (nonTopupCharges > 10 && nonTopupNullInvoice / Math.max(1, nonTopupCharges) > 0.3) {
    flags.push({
      severity: 'warn',
      code: 'CHARGE_MISSING_INVOICE_LINK',
      message: `${pct(nonTopupNullInvoice, nonTopupCharges)}% of non-topup charges have no invoice_id (${nonTopupNullInvoice} of ${nonTopupCharges})`,
      hint: "Stripe 2023+ API versions may not set charge.invoice even for subscription charges — the link is exposed via payment_intent.invoice. Check the sampled charges' pi.invoice to confirm.",
    });
  }

  if (Number((orphanCharges as any).n) > 0) {
    flags.push({
      severity: 'warn',
      code: 'ORPHAN_CHARGES',
      message: `${(orphanCharges as any).n} charges reference an invoice row that does not exist`,
      hint: 'Invoice stream of backfill may not have caught up. Usually self-heals.',
    });
  }

  if (
    Number(customersAggAny.total) > 10 &&
    Number(customersAggAny.null_first_utm) / Number(customersAggAny.total) > 0.9
  ) {
    flags.push({
      severity: 'info',
      code: 'ATTRIBUTION_MISSING',
      message: `${pct(Number(customersAggAny.null_first_utm), Number(customersAggAny.total))}% of customers have no first-touch UTM`,
      hint: 'Either public/t.js is not deployed, or the checkout flow is not carrying visitor_id into Stripe customer creation.',
    });
  }

  const webhookFailed = Number(
    (webhookByStatus.find((r: any) => r.status === 'failed') as any)?.n || 0,
  );
  const webhookPending = Number(
    (webhookByStatus.find((r: any) => r.status === 'pending') as any)?.n || 0,
  );
  if (webhookFailed > 0)
    flags.push({
      severity: 'error',
      code: 'WEBHOOK_FAILED',
      message: `${webhookFailed} webhook events in failed state`,
      hint: 'See failed_recent for reasons.',
    });
  if (webhookPending > 5)
    flags.push({
      severity: 'warn',
      code: 'WEBHOOK_BACKLOG',
      message: `${webhookPending} webhook events stuck in pending`,
      hint: 'Duplicate delivery of a pending event re-runs the handler; if stuck, a handler is crashing silently.',
    });

  // ── Live Stripe spot-check ─────────────────────────────────────────────
  let live_stripe: any = null;
  if (apiKey) {
    const stripe = new Stripe(apiKey);

    const accountResult = await safeStripe(() => stripe.accounts.retrieve());
    const chargesResult = await safeStripe(() =>
      stripe.charges.list({ limit: SAMPLE_SIZE, expand: ['data.payment_intent', 'data.invoice'] }),
    );
    const invoicesResult = await safeStripe(() => stripe.invoices.list({ limit: SAMPLE_SIZE }));
    const subsResult = await safeStripe(() => stripe.subscriptions.list({ limit: 3 }));

    const sample_charges: any[] = [];
    if (chargesResult.ok && chargesResult.value) {
      for (const ch of chargesResult.value.data) {
        const chAny = ch as any;
        const invoiceRef = chAny.invoice;
        const invoiceIdStripe = invoiceRef
          ? typeof invoiceRef === 'string'
            ? invoiceRef
            : invoiceRef.id
          : null;
        const piObj = typeof ch.payment_intent === 'object' ? ch.payment_intent : null;
        const invoiceObj = typeof invoiceRef === 'object' ? invoiceRef : null;

        const [dbRow] = await db.execute(sql`
          SELECT stripe_charge_id, stripe_invoice_id, stripe_payment_intent_id, product_type, status, amount_cents, captured_at
          FROM stripe_charges WHERE site_id = ${siteId} AND stripe_charge_id = ${ch.id}
        `);

        // PI-side invoice ref — Stripe 2023+ surfaces the invoice link via
        // payment_intent.invoice for subscription charges instead of
        // charge.invoice. Capturing both here proves/disproves the
        // misclassification root cause in one pass.
        const piInvoiceRef = (piObj as any)?.invoice ?? null;
        const piInvoiceId = piInvoiceRef
          ? typeof piInvoiceRef === 'string'
            ? piInvoiceRef
            : piInvoiceRef.id
          : null;

        // Stripe 2024-09+ dropped both `charge.invoice` AND `pi.invoice`; the
        // only surviving link is `stripe_invoices.stripe_payment_intent_id`
        // (captured via expand:['payments'] on invoice.list). Mirror the
        // same PI-based lookup upsertCharge uses so the expected
        // classification isn't a false-positive drift when we stored the
        // right answer via a different path.
        const piId =
          typeof ch.payment_intent === 'string' ? ch.payment_intent : (piObj?.id ?? null);

        const dbInvoiceByPiRows = piId
          ? await db.execute(
              sql`SELECT stripe_invoice_id FROM stripe_invoices WHERE site_id = ${siteId} AND stripe_payment_intent_id = ${piId}`,
            )
          : [];
        const dbInvoiceByPi = dbInvoiceByPiRows[0] as
          | { stripe_invoice_id: string | null }
          | undefined;

        const effectiveInvoiceId =
          invoiceIdStripe ?? piInvoiceId ?? dbInvoiceByPi?.stripe_invoice_id ?? null;

        const storedInvoiceRows = effectiveInvoiceId
          ? await db.execute(
              sql`SELECT billing_reason, stripe_subscription_id FROM stripe_invoices WHERE site_id = ${siteId} AND stripe_invoice_id = ${effectiveInvoiceId}`,
            )
          : [];
        const storedInvoice = (storedInvoiceRows[0] ?? null) as any;

        const expectedClassification = classifyCharge({
          invoice: invoiceObj,
          storedInvoice,
          paymentIntent: piObj,
        });

        // Raw-key dump so we can see exactly what Stripe returns on this API
        // version without guessing.
        const chargeKeys = Object.keys(chAny);
        const piKeys = piObj ? Object.keys(piObj) : null;
        const piAny = piObj as any;

        sample_charges.push({
          stripe_charge_id: ch.id,
          amount_cents: ch.amount,
          amount_captured: (ch as any).amount_captured ?? null,
          status: ch.status,
          created: new Date(ch.created * 1000).toISOString(),
          // What Stripe reports
          stripe: {
            has_invoice_field: invoiceRef != null,
            invoice_id: invoiceIdStripe,
            invoice_billing_reason: invoiceObj?.billing_reason ?? null,
            payment_intent_id:
              piObj?.id ?? (typeof ch.payment_intent === 'string' ? ch.payment_intent : null),
            pi_metadata_type: piObj?.metadata?.type ?? null,
            pi_has_invoice_field: piInvoiceRef != null,
            pi_invoice_id: piInvoiceId,
            db_invoice_id_via_pi: dbInvoiceByPi?.stripe_invoice_id ?? null,
            pi_stored_invoice_billing_reason: (storedInvoice as any)?.billing_reason ?? null,
            pi_stored_invoice_subscription_id:
              (storedInvoice as any)?.stripe_subscription_id ?? null,
          },
          // Raw shape dump — helps find hidden linkage fields
          raw_keys: {
            charge: chargeKeys,
            pi: piKeys,
          },
          // Candidate link fields — every place the invoice/charge link
          // might live in this Stripe API version.
          candidates: {
            'charge.invoice': chAny.invoice ?? null,
            'charge.invoice_id': chAny.invoice_id ?? null,
            'charge.receipt_number': chAny.receipt_number ?? null,
            'charge.description': chAny.description ?? null,
            'charge.metadata': chAny.metadata ?? null,
            'pi.invoice': piAny?.invoice ?? null,
            'pi.invoice_id': piAny?.invoice_id ?? null,
            'pi.latest_charge': piAny?.latest_charge ?? null,
            'pi.description': piAny?.description ?? null,
            'pi.metadata': piAny?.metadata ?? null,
          },
          // What we stored
          db: dbRow || null,
          // What we *would* classify it as now with live data
          expected_classification: expectedClassification,
          classification_matches: dbRow
            ? (dbRow as any).product_type === expectedClassification
            : null,
          invoice_id_matches: dbRow
            ? ((dbRow as any).stripe_invoice_id || null) === invoiceIdStripe
            : null,
        });
      }
    }

    const sample_invoices: any[] = [];
    if (invoicesResult.ok && invoicesResult.value) {
      for (const inv of invoicesResult.value.data) {
        const invAny = inv as any;
        const subId =
          invAny.parent?.subscription_details?.subscription ?? invAny.subscription ?? null;
        const subIdStr = subId ? (typeof subId === 'string' ? subId : subId.id) : null;
        const [dbRow] = await db.execute(sql`
          SELECT stripe_invoice_id, billing_reason, stripe_subscription_id, status, amount_paid_cents
          FROM stripe_invoices WHERE site_id = ${siteId} AND stripe_invoice_id = ${inv.id}
        `);

        sample_invoices.push({
          stripe_invoice_id: inv.id,
          stripe: {
            billing_reason: inv.billing_reason,
            subscription_id: subIdStr,
            status: inv.status,
            amount_paid: inv.amount_paid,
            created: new Date((inv as any).created * 1000).toISOString(),
            amount_due: (inv as any).amount_due,
          },
          // Raw shape dump — find where invoice links back to charge/PI
          raw_keys: Object.keys(invAny),
          parent_keys: invAny.parent ? Object.keys(invAny.parent) : null,
          candidates: {
            'invoice.charge': invAny.charge ?? null,
            'invoice.payment_intent': invAny.payment_intent ?? null,
            'invoice.payments': invAny.payments ?? null,
            'invoice.latest_payment_attempt': invAny.latest_payment_attempt ?? null,
            'invoice.last_payment_error': invAny.last_payment_error ?? null,
            'invoice.parent.payment_details': invAny.parent?.payment_details ?? null,
            'invoice.parent.quote_details': invAny.parent?.quote_details ?? null,
            'invoice.parent.type': invAny.parent?.type ?? null,
            'invoice.subscription': invAny.subscription ?? null,
            'invoice.parent.subscription_details': invAny.parent?.subscription_details ?? null,
          },
          db: dbRow || null,
          billing_reason_matches: dbRow
            ? (dbRow as any).billing_reason === inv.billing_reason
            : null,
          subscription_id_matches: dbRow
            ? ((dbRow as any).stripe_subscription_id || null) === subIdStr
            : null,
        });
      }
    }

    // Explicit retrieve with maximum expand on the first invoice — if any
    // field exposes the charge link, we'll see it here even if `list` strips
    // it. This is the "dump everything" fallback before we give up on the
    // object model and switch to stripe.invoicePayments.list.
    let invoice_deep_probe: any = null;
    const firstInvId = invoicesResult.ok && invoicesResult.value?.data[0]?.id;
    if (firstInvId) {
      const deep = await safeStripe(() =>
        stripe.invoices.retrieve(firstInvId, {
          expand: ['payments', 'payment_intent', 'charge', 'subscription'],
        } as any),
      );
      if (deep.ok && deep.value) {
        const d = deep.value as any;
        invoice_deep_probe = {
          id: d.id,
          raw_keys: Object.keys(d),
          parent_keys: d.parent ? Object.keys(d.parent) : null,
          payments_shape: d.payments
            ? {
                keys: Object.keys(d.payments),
                data_count: Array.isArray(d.payments.data) ? d.payments.data.length : null,
                first_payment:
                  Array.isArray(d.payments.data) && d.payments.data[0]
                    ? {
                        keys: Object.keys(d.payments.data[0]),
                        payment: d.payments.data[0],
                      }
                    : null,
              }
            : null,
          charge: d.charge ?? null,
          payment_intent: d.payment_intent
            ? typeof d.payment_intent === 'string'
              ? { id: d.payment_intent }
              : {
                  id: d.payment_intent.id,
                  keys: Object.keys(d.payment_intent),
                  latest_charge: d.payment_intent.latest_charge,
                  invoice: d.payment_intent.invoice,
                }
            : null,
        };
      } else {
        invoice_deep_probe = { error: deep.error };
      }
    }

    const sample_subscriptions: any[] = [];
    if (subsResult.ok && subsResult.value) {
      for (const sub of subsResult.value.data) {
        const items = sub.items?.data || [];
        const first = items[0];
        const [dbRow] = await db.execute(sql`
          SELECT stripe_subscription_id, status, mrr_cents, plan_amount_cents, plan_interval
          FROM stripe_subscriptions WHERE site_id = ${siteId} AND stripe_subscription_id = ${sub.id}
        `);
        sample_subscriptions.push({
          stripe_subscription_id: sub.id,
          stripe: {
            status: sub.status,
            items_count: items.length,
            first_item_plan_amount: first?.price?.unit_amount ?? null,
            first_item_interval: first?.price?.recurring?.interval ?? null,
          },
          db: dbRow || null,
          status_matches: dbRow ? (dbRow as any).status === sub.status : null,
        });
      }
    }

    const acct = accountResult.ok && accountResult.value ? accountResult.value : null;
    live_stripe = {
      reachable: accountResult.ok,
      account: acct
        ? {
            id: acct.id,
            email: acct.email,
            business_name: (acct as any).business_profile?.name || null,
            charges_enabled: (acct as any).charges_enabled,
          }
        : null,
      errors: {
        account: accountResult.ok ? null : accountResult.error,
        charges: chargesResult.ok ? null : chargesResult.error,
        invoices: invoicesResult.ok ? null : invoicesResult.error,
        subscriptions: subsResult.ok ? null : subsResult.error,
      },
      sample_charges,
      sample_invoices,
      sample_subscriptions,
      invoice_deep_probe,
    };

    // Note: account.retrieve needs rak_accounts_kyc_basic_read which isn't
    // required by the data pipeline. Surface as info only so it doesn't
    // crowd out real problems.
    if (!accountResult.ok)
      flags.push({
        severity: 'info',
        code: 'STRIPE_ACCOUNT_SCOPE_MISSING',
        message: 'accounts.retrieve failed — optional, not a blocker',
        hint: accountResult.error || undefined,
      });
    for (const [stream, r] of [
      ['charges', chargesResult],
      ['invoices', invoicesResult],
      ['subscriptions', subsResult],
    ] as const) {
      if (!r.ok)
        flags.push({
          severity: 'error',
          code: `STRIPE_SCOPE_MISSING_${stream.toUpperCase()}`,
          message: `Stripe ${stream}.list failed`,
          hint: r.error || undefined,
        });
    }

    // Cross-check flag: if a sampled charge has charge.invoice in Stripe but not in DB
    const chargesWithInvStripe = sample_charges.filter((c) => c.stripe.has_invoice_field);
    const chargesInvLost = chargesWithInvStripe.filter((c) => c.db && !c.db.stripe_invoice_id);
    if (chargesWithInvStripe.length > 0 && chargesInvLost.length > 0) {
      flags.push({
        severity: 'error',
        code: 'LIVE_VS_DB_INVOICE_FIELD_LOST',
        message: `${chargesInvLost.length} of ${chargesWithInvStripe.length} sampled charges have invoice in Stripe but null in DB`,
        hint: 'Root cause: backfill/reconcile is ingesting charges without the invoice field. Fix: add `data.invoice` to the expand list on charges.list, then re-run backfill.',
      });
    }

    // Cross-check flag: charge.invoice is null but payment_intent.invoice IS populated.
    // This is the 2023+ API shape — the fix is for the classifier / ingest to
    // read pi.invoice when charge.invoice is missing.
    const piOnlyInvoice = sample_charges.filter(
      (c) => !c.stripe.has_invoice_field && c.stripe.pi_has_invoice_field,
    );
    if (piOnlyInvoice.length > 0) {
      const linkedToDbInvoice = piOnlyInvoice.filter(
        (c) => c.stripe.pi_stored_invoice_billing_reason,
      ).length;
      flags.push({
        severity: 'error',
        code: 'INVOICE_LINK_VIA_PI_ONLY',
        message: `${piOnlyInvoice.length} of ${sample_charges.length} sampled charges have no charge.invoice but payment_intent.invoice IS set${linkedToDbInvoice > 0 ? ` (${linkedToDbInvoice} of those already exist in stripe_invoices)` : ''}`,
        hint: 'Stripe 2023+ API: subscription charges link to invoice via payment_intent.invoice, not charge.invoice. Fix ingest to read pi.invoice as a fallback, then reclassify existing charges.',
      });
    }
    // Only flag drift when the expected classification is a *more specific*
    // answer than what's stored AND the stored answer wasn't already the
    // non-specific fallback (`unclassified` / null). Upgrading one_time →
    // subscription_renewal is interesting; stored=subscription_renewal but
    // expected=unclassified (because the ad-hoc probe can't resolve the
    // parent) is a false positive we do NOT want to surface.
    const reclassifyWins = sample_charges.filter(
      (c) =>
        c.classification_matches === false &&
        c.expected_classification !== 'unclassified' &&
        c.expected_classification !== c.db?.product_type &&
        (c.db?.product_type === 'unclassified' ||
          c.db?.product_type === null ||
          c.db?.product_type === 'one_time'),
    );
    if (reclassifyWins.length > 0) {
      flags.push({
        severity: 'warn',
        code: 'RECLASSIFY_DRIFT',
        message: `${reclassifyWins.length} sampled charges would classify differently now than when stored`,
        hint: 'Parent objects may have arrived after the charge. A reconcile pass should fix these — if it does not, inspect reclassifyFromInvoice.',
      });
    }

    // Failed charges shouldn't contribute to revenue. Surface the split so
    // the operator can see at a glance whether any revenue query forgot to
    // filter `status = 'succeeded'`.
    const failedCharges = chargesByStatus.find((r: any) => r.status === 'failed') as any;
    if (failedCharges && Number(failedCharges.n) > 0) {
      flags.push({
        severity: 'info',
        code: 'FAILED_CHARGES_PRESENT',
        message: `${failedCharges.n} failed charges on file (${(Number(failedCharges.amount_cents) / 100).toFixed(2)} ${(site as any).currency || 'USD'} of attempted amount)`,
        hint: "Normal for any site with dunning. Revenue queries must filter status = 'succeeded' — see db_stats.charges.by_status.",
      });
    }
  }

  flags.sort((a, b) => {
    const order = { error: 0, warn: 1, info: 2 };
    return order[a.severity] - order[b.severity];
  });

  return res.status(200).json({
    site: { id: (site as any).id, name: (site as any).name, domain: (site as any).domain },
    generated_at: new Date().toISOString(),
    flags,
    config,
    db_stats,
    live_stripe,
  });
});

export const Route = createFileRoute('/api/sites/$id/stripe-diagnose')({
  server: { handlers: allMethods(routeHandler) },
});
