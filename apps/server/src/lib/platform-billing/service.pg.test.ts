import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import type Stripe from 'stripe';

import { TenantDB } from '@/lib/db/tenant';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import type { PlatformBillingConfig } from './contracts';
import {
  assertWorkspaceCapability,
  confirmPlatformCheckoutSession,
  createPlatformCheckoutSession,
  createPlatformPortalSession,
  createPlatformTopupCheckoutSession,
  endTrialAfterFreeDeliverables,
  listPlatformBillingInvoices,
  PlatformBillingError,
  processPlatformBillingEvent,
  readPlatformBillingView,
  readPlatformExecutionGate,
  reconcilePlatformSubscriptions,
} from './service';
import { runNightlyCleanup } from '@/lib/stripe-cleanup';
import { platformAccessGrantPeriod } from './access-grants';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('Arcops platform billing ledger (PostgreSQL)', () => {
  const suffix = `${Date.now()}`;
  const orgId = `org_billing_${suffix}`;
  const otherOrgId = `org_billing_other_${suffix}`;
  const customerId = `cus_billing_${suffix}`;
  const otherCustomerId = `cus_billing_other_${suffix}`;
  const subscriptionId = `sub_billing_${suffix}`;
  const lifecycleSubscriptionId = `sub_billing_lifecycle_${suffix}`;
  const resubscribedSubscriptionId = `sub_billing_resubscribed_${suffix}`;
  const trialSubscriptionId = `sub_billing_trial_${suffix}`;
  const eventIds: string[] = [];
  let sql: ReturnType<typeof postgres>;
  let siteId = 0;
  let checkoutSiteId = 0;
  let confirmSiteId = 0;
  let conflictSiteId = 0;
  let grantSiteId = 0;
  let lifecycleSiteId = 0;
  let otherSiteId = 0;
  let currentStatus: Stripe.Subscription.Status = 'active';

  const config: PlatformBillingConfig = {
    checkoutEnabled: true,
    enforcementEnabled: true,
    automaticTaxEnabled: false,
    expectedLivemode: false,
    secretKey: 'sk_test_platform_billing',
    webhookSecret: 'whsec_platform_billing',
    growthMonthlyPriceId: 'price_growth_monthly',
    appUrl: 'https://arcops.test',
  };

  function subscription(
    overrides: Record<string, unknown> = {},
    identity: {
      siteId?: number;
      orgId?: string;
      customerId?: string;
      subscriptionId?: string;
    } = {},
  ): Stripe.Subscription {
    const now = Math.floor(Date.now() / 1_000);
    const targetSiteId = identity.siteId ?? siteId;
    const targetOrgId = identity.orgId ?? orgId;
    const targetCustomerId = identity.customerId ?? customerId;
    const targetSubscriptionId = identity.subscriptionId ?? subscriptionId;
    return {
      id: targetSubscriptionId,
      object: 'subscription',
      cancel_at_period_end: false,
      customer: targetCustomerId,
      items: {
        object: 'list',
        data: [
          {
            id: `si_${suffix}`,
            object: 'subscription_item',
            billing_thresholds: null,
            created: now,
            current_period_start: now - 3_600,
            current_period_end: now + 2_592_000,
            discounts: [],
            metadata: {},
            plan: {},
            price: {
              id: 'price_growth_monthly',
              object: 'price',
              active: true,
              currency: 'usd',
              livemode: false,
              metadata: {},
              recurring: {
                interval: 'month',
                interval_count: 1,
                meter: null,
                trial_period_days: null,
                usage_type: 'licensed',
              },
              type: 'recurring',
              unit_amount: 9_900,
            },
            quantity: 1,
            subscription: targetSubscriptionId,
            tax_rates: [],
          },
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
      livemode: false,
      metadata: {
        arcops_site_id: String(targetSiteId),
        arcops_org_id: targetOrgId,
        arcops_plan_code: 'growth_monthly',
      },
      status: currentStatus,
      trial_start: null,
      trial_end: null,
      ...overrides,
    } as unknown as Stripe.Subscription;
  }

  const stripe = {
    subscriptions: {
      retrieve: async () => subscription(),
    },
  } as unknown as Stripe;

  async function runAccessManager(args: string[]): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    const child = Bun.spawn(['bun', 'apps/server/scripts/manage-platform-access.ts', ...args], {
      cwd: new URL('../../../../..', import.meta.url).pathname,
      env: { ...process.env, PG_URL: PG_URL! },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  function event(
    type: string,
    id: string,
    created = Math.floor(Date.now() / 1_000),
    targetSubscriptionId = subscriptionId,
    livemode = false,
  ): Stripe.Event {
    eventIds.push(id);
    const object = type.startsWith('invoice.')
      ? { parent: { subscription_details: { subscription: targetSubscriptionId } } }
      : { id: targetSubscriptionId };
    return {
      id,
      object: 'event',
      api_version: '2026-06-30.basil',
      created,
      data: { object },
      livemode,
      pending_webhooks: 1,
      request: null,
      type,
    } as unknown as Stripe.Event;
  }

  async function insertVerifiedRelease(
    index: number,
    verifiedAt: Date,
    targetSiteId: number = siteId,
  ): Promise<void> {
    const pageUrl = `https://billing-${suffix}.example.test/growth-${index}`;
    const [opportunity] = await sql<{ id: number }[]>`
      INSERT INTO organic_opportunities (
        opportunity_uid, site_id, type, dedupe_key, query, page_url,
        score, confidence, evidence_json, status
      ) VALUES (
        ${`oop_billing_${suffix}_${index}`}, ${targetSiteId}, 'agent_discovered',
        ${`billing-release-${suffix}-${index}`}, ${`billing release ${index}`}, ${pageUrl},
        1, 'medium', ${JSON.stringify({ schemaVersion: 2 })}::jsonb, 'resolved'
      ) RETURNING id
    `;
    const [card] = await sql<{ id: number }[]>`
      INSERT INTO growth_work_cards (
        work_card_uid, site_id, opportunity_id, title, status, change_kind,
        page_url, primary_query, hypothesis, primary_metric, baseline_json,
        measurement_json, constraints_json, decision
      ) VALUES (
        ${`gwc_billing_${suffix}_${index}`}, ${targetSiteId}, ${opportunity.id},
        ${`Billing release ${index}`}, 'done', 'existing_page', ${pageUrl},
        ${`billing release ${index}`}, 'A bounded billing-period fixture.', 'organic_clicks',
        ${JSON.stringify({ schemaVersion: 2 })}::jsonb,
        ${JSON.stringify({ schemaVersion: 1 })}::jsonb,
        ${JSON.stringify({ schemaVersion: 1 })}::jsonb, 'keep'
      ) RETURNING id
    `;
    const [handoff] = await sql<{ id: number }[]>`
      INSERT INTO coding_handoffs (
        handoff_uid, site_id, work_card_id, bridge_type, status, task_json, receipt_json
      ) VALUES (
        ${`ch_billing_${suffix}_${index}`}, ${targetSiteId}, ${card.id},
        'employee_control', 'verified', ${JSON.stringify({})}::jsonb, ${JSON.stringify({})}::jsonb
      ) RETURNING id
    `;
    const [pullRequest] = await sql<{ id: number }[]>`
      INSERT INTO github_pull_request_receipts (
        request_uid, org_id, site_id, work_card_id, handoff_id, binding_version,
        repository_id, repository_full_name, base_branch, head_branch, patch_sha256,
        status, commit_sha, pull_request_number, pull_request_url
      ) VALUES (
        ${`gpr_billing_${suffix}_${index}`}, ${orgId}, ${targetSiteId}, ${card.id}, ${handoff.id}, 1,
        '42', 'arcolabs/billing-test', 'main', ${`arcops/billing-${suffix}-${index}`}, ${'f'.repeat(64)},
        'merged', ${'a'.repeat(40)}, ${index + 1},
        ${`https://github.com/arcolabs/billing-test/pull/${index + 1}`}
      ) RETURNING id
    `;
    await sql`
      INSERT INTO github_release_receipts (
        release_uid, org_id, site_id, work_card_id, pull_request_receipt_id,
        binding_version, repository_id, repository_full_name, base_branch,
        pre_merge_base_sha, change_commit_sha, merge_commit_sha, production_commit_sha,
        production_url, commit_header, status, merged_at, verified_at
      ) VALUES (
        ${`grr_billing_${suffix}_${index}`}, ${orgId}, ${targetSiteId}, ${card.id}, ${pullRequest.id},
        1, '42', 'arcolabs/billing-test', 'main', ${'b'.repeat(40)}, ${'a'.repeat(40)},
        ${'c'.repeat(40)}, ${'c'.repeat(40)}, ${pageUrl}, 'x-release-commit', 'verified',
        ${verifiedAt.toISOString()}::timestamptz, ${verifiedAt.toISOString()}::timestamptz
      )
    `;
  }

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 3, prepare: false });
    await migrate(drizzle(sql), { migrationsFolder: 'src/db/migrations' });
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Billing Test', ${orgId}, now())
    `;
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`billing-${suffix}.example.test`}, 'Billing Test')
      RETURNING id
    `;
    siteId = site.id;
    const [grantSite] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`grant-${suffix}.example.test`}, 'Grant Test')
      RETURNING id
    `;
    grantSiteId = grantSite.id;
    const [lifecycleSite] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`lifecycle-${suffix}.example.test`}, 'Lifecycle Test')
      RETURNING id
    `;
    lifecycleSiteId = lifecycleSite.id;
    await sql`
      INSERT INTO platform_billing_customers (org_id, stripe_customer_id, billing_email)
      VALUES (${orgId}, ${customerId}, ${`billing-${suffix}@example.test`})
    `;
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${otherOrgId}, 'Other Billing Test', ${otherOrgId}, now())
    `;
    const [otherSite] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${otherOrgId}, ${`billing-other-${suffix}.example.test`}, 'Other Billing Test')
      RETURNING id
    `;
    otherSiteId = otherSite.id;
    await sql`
      INSERT INTO platform_billing_customers (org_id, stripe_customer_id, billing_email)
      VALUES (${otherOrgId}, ${otherCustomerId}, ${`billing-other-${suffix}@example.test`})
    `;
  }, 120_000);

  afterAll(async () => {
    if (!sql) return;
    await sql`DELETE FROM platform_billing_events WHERE stripe_event_id = ANY(${sql.array(eventIds)})`;
    if (checkoutSiteId > 0) await sql`DELETE FROM sites WHERE id = ${checkoutSiteId}`;
    if (confirmSiteId > 0) await sql`DELETE FROM sites WHERE id = ${confirmSiteId}`;
    if (conflictSiteId > 0) await sql`DELETE FROM sites WHERE id = ${conflictSiteId}`;
    if (grantSiteId > 0) await sql`DELETE FROM sites WHERE id = ${grantSiteId}`;
    if (lifecycleSiteId > 0) await sql`DELETE FROM sites WHERE id = ${lifecycleSiteId}`;
    if (otherSiteId > 0) await sql`DELETE FROM sites WHERE id = ${otherSiteId}`;
    await sql`DELETE FROM sites WHERE id = ${siteId}`;
    await sql`DELETE FROM organization WHERE id = ${otherOrgId}`;
    await sql`DELETE FROM organization WHERE id = ${orgId}`;
    await sql.end({ timeout: 5 });
  });

  test('signed-event processing grants only the server-authored $99 subscription', async () => {
    const stripeEvent = event('invoice.paid', `evt_paid_${suffix}`);
    expect(
      await processPlatformBillingEvent({
        event: stripeEvent,
        payload: { id: stripeEvent.id },
        stripe,
        config,
      }),
    ).toEqual({ status: 'processed', duplicate: false });

    const [entitlement] = await sql<
      {
        subscription_status: string;
        stripe_subscription_id: string;
        stripe_price_id: string;
        pending_checkout_session_id: string | null;
      }[]
    >`
      SELECT subscription_status, stripe_subscription_id, stripe_price_id,
             pending_checkout_session_id
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${siteId}
    `;
    expect(entitlement).toEqual({
      subscription_status: 'active',
      stripe_subscription_id: subscriptionId,
      stripe_price_id: 'price_growth_monthly',
      pending_checkout_session_id: null,
    });
  });

  test('Checkout uses only the configured $99 Price and reuses one open payable Session', async () => {
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`checkout-${suffix}.example.test`}, 'Checkout Test')
      RETURNING id
    `;
    checkoutSiteId = site.id;
    let createCalls = 0;
    let createInput: Stripe.Checkout.SessionCreateParams | null = null;
    let createOptions: Stripe.RequestOptions | undefined;
    const openSession = {
      id: `cs_checkout_${suffix}`,
      status: 'open',
      url: 'https://checkout.stripe.test/session',
      expires_at: Math.floor(Date.now() / 1_000) + 1_800,
      metadata: {
        arcops_site_id: String(checkoutSiteId),
        arcops_org_id: orgId,
        arcops_plan_code: 'growth_monthly',
        arcops_price_id: 'price_growth_monthly',
      },
      line_items: {
        data: [{ price: { id: 'price_growth_monthly' } }],
      },
    } as unknown as Stripe.Checkout.Session;
    const checkoutStripe = {
      prices: { retrieve: async () => subscription().items.data[0]!.price },
      customers: {
        create: async () => {
          throw new Error('existing customer must be reused');
        },
      },
      checkout: {
        sessions: {
          create: async (
            input: Stripe.Checkout.SessionCreateParams,
            options?: Stripe.RequestOptions,
          ) => {
            createCalls += 1;
            createInput = input;
            createOptions = options;
            return openSession;
          },
          retrieve: async () => openSession,
        },
      },
    } as unknown as Stripe;

    const first = await createPlatformCheckoutSession({
      orgId,
      siteId: checkoutSiteId,
      billingEmail: `billing-${suffix}@example.test`,
      stripe: checkoutStripe,
      config,
    });
    const second = await createPlatformCheckoutSession({
      orgId,
      siteId: checkoutSiteId,
      billingEmail: `billing-${suffix}@example.test`,
      stripe: checkoutStripe,
      config,
    });

    expect(first).toMatchObject({ id: openSession.id, reused: false });
    expect(second).toMatchObject({ id: openSession.id, reused: true });
    expect(createCalls).toBe(1);
    expect(createOptions?.idempotencyKey).toBe(`arcops-platform-checkout:v3:${checkoutSiteId}:1`);
    expect(createInput).toMatchObject({
      mode: 'subscription',
      customer: customerId,
      payment_method_collection: 'always',
      line_items: [{ price: 'price_growth_monthly', quantity: 1 }],
      allow_promotion_codes: false,
      managed_payments: { enabled: false },
      automatic_tax: { enabled: false },
      consent_collection: { terms_of_service: 'required' },
      metadata: {
        arcops_site_id: String(checkoutSiteId),
        arcops_org_id: orgId,
        arcops_plan_code: 'growth_monthly',
      },
      subscription_data: {
        metadata: {
          arcops_site_id: String(checkoutSiteId),
          arcops_org_id: orgId,
          arcops_plan_code: 'growth_monthly',
        },
      },
      success_url: `https://arcops.test/w/${orgId}/sites/${checkoutSiteId}/calendar?billing=success&checkoutSession={CHECKOUT_SESSION_ID}`,
    });
  });

  test('Checkout return confirms the exact Product against Stripe before granting access', async () => {
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`confirm-${suffix}.example.test`}, 'Checkout Confirmation Test')
      RETURNING id
    `;
    confirmSiteId = site.id;
    const checkoutSessionId = `cs_confirm_${suffix}`;
    const confirmSubscriptionId = `sub_confirm_${suffix}`;
    const openSession = {
      id: checkoutSessionId,
      status: 'open',
      url: 'https://checkout.stripe.test/confirm',
      expires_at: Math.floor(Date.now() / 1_000) + 1_800,
    } as unknown as Stripe.Checkout.Session;
    await createPlatformCheckoutSession({
      orgId,
      siteId: confirmSiteId,
      billingEmail: `billing-${suffix}@example.test`,
      stripe: {
        prices: { retrieve: async () => subscription().items.data[0]!.price },
        customers: {
          create: async () => {
            throw new Error('existing customer must be reused');
          },
        },
        checkout: {
          sessions: { create: async () => openSession, retrieve: async () => openSession },
        },
      } as unknown as Stripe,
      config,
    });

    const completedSession = {
      id: checkoutSessionId,
      status: 'complete',
      mode: 'subscription',
      livemode: false,
      customer: customerId,
      subscription: confirmSubscriptionId,
      client_reference_id: String(confirmSiteId),
      metadata: {
        arcops_site_id: String(confirmSiteId),
        arcops_org_id: orgId,
        arcops_plan_code: 'growth_monthly',
      },
    } as unknown as Stripe.Checkout.Session;
    const confirmStripe = {
      checkout: { sessions: { retrieve: async () => completedSession } },
      subscriptions: {
        retrieve: async () =>
          subscription(
            {},
            {
              siteId: confirmSiteId,
              orgId,
              customerId,
              subscriptionId: confirmSubscriptionId,
            },
          ),
      },
    } as unknown as Stripe;

    await expect(
      confirmPlatformCheckoutSession({
        orgId,
        siteId: otherSiteId,
        checkoutSessionId,
        stripe: confirmStripe,
        config,
      }),
    ).rejects.toMatchObject({
      code: 'billing_checkout_confirmation_invalid',
      httpStatus: 409,
    });

    expect(
      await confirmPlatformCheckoutSession({
        orgId,
        siteId: confirmSiteId,
        checkoutSessionId,
        stripe: confirmStripe,
        config,
      }),
    ).toMatchObject({
      access: { source: 'subscription', access_state: 'active' },
      entitlement: { status: 'active' },
    });
  });

  test('a completed pending Checkout cannot create a second subscription Session', async () => {
    let createCalls = 0;
    const completedStripe = {
      prices: { retrieve: async () => subscription().items.data[0]!.price },
      customers: {
        create: async () => {
          throw new Error('existing customer must be reused');
        },
      },
      checkout: {
        sessions: {
          retrieve: async () => ({
            id: `cs_checkout_${suffix}`,
            status: 'complete',
            url: null,
            expires_at: Math.floor(Date.now() / 1_000) - 60,
          }),
          create: async () => {
            createCalls += 1;
            throw new Error('a completed Checkout must not create a replacement Session');
          },
        },
      },
    } as unknown as Stripe;

    await expect(
      createPlatformCheckoutSession({
        orgId,
        siteId: checkoutSiteId,
        billingEmail: `billing-${suffix}@example.test`,
        stripe: completedStripe,
        config,
      }),
    ).rejects.toMatchObject({
      code: 'billing_checkout_confirmation_pending',
      httpStatus: 409,
    });
    expect(createCalls).toBe(0);
  });

  test('a second live Subscription is rejected without replacing the Website entitlement', async () => {
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`conflict-${suffix}.example.test`}, 'Subscription Conflict Test')
      RETURNING id
    `;
    conflictSiteId = site.id;
    const firstSubscriptionId = `sub_conflict_first_${suffix}`;
    const secondSubscriptionId = `sub_conflict_second_${suffix}`;
    const firstEvent = event(
      'customer.subscription.created',
      `evt_conflict_first_${suffix}`,
      undefined,
      firstSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: firstEvent,
      payload: {},
      stripe: {
        subscriptions: {
          retrieve: async () =>
            subscription(
              {},
              {
                siteId: conflictSiteId,
                orgId,
                customerId,
                subscriptionId: firstSubscriptionId,
              },
            ),
        },
      } as unknown as Stripe,
      config,
    });

    const secondEvent = event(
      'customer.subscription.created',
      `evt_conflict_second_${suffix}`,
      undefined,
      secondSubscriptionId,
    );
    await expect(
      processPlatformBillingEvent({
        event: secondEvent,
        payload: {},
        stripe: {
          subscriptions: {
            retrieve: async () =>
              subscription(
                {},
                {
                  siteId: conflictSiteId,
                  orgId,
                  customerId,
                  subscriptionId: secondSubscriptionId,
                },
              ),
          },
        } as unknown as Stripe,
        config,
      }),
    ).rejects.toMatchObject({
      code: 'billing_product_already_subscribed',
      httpStatus: 409,
    });

    const [entitlement] = await sql<
      {
        stripe_subscription_id: string;
        subscription_status: string;
      }[]
    >`
      SELECT stripe_subscription_id, subscription_status
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${conflictSiteId}
    `;
    expect(entitlement).toEqual({
      stripe_subscription_id: firstSubscriptionId,
      subscription_status: 'active',
    });
    const [rejectedEvent] = await sql<{ status: string; error_code: string | null }[]>`
      SELECT status, error_code
      FROM platform_billing_events
      WHERE stripe_event_id = ${secondEvent.id}
    `;
    expect(rejectedEvent).toEqual({
      status: 'rejected',
      error_code: 'billing_product_already_subscribed',
    });
  });

  test('the first authoritative subscription starts one full-access Website trial', async () => {
    const now = Math.floor(Date.now() / 1_000);
    const trialing = subscription(
      {
        status: 'trialing',
        trial_start: now,
        trial_end: now + 30 * 24 * 60 * 60,
      },
      {
        siteId: checkoutSiteId,
        orgId,
        customerId,
        subscriptionId: trialSubscriptionId,
      },
    );
    const trialEvent = event(
      'customer.subscription.created',
      `evt_trial_created_${suffix}`,
      undefined,
      trialSubscriptionId,
    );

    await processPlatformBillingEvent({
      event: trialEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => trialing } } as unknown as Stripe,
      config,
    });

    const [row] = await sql<
      {
        subscription_status: string;
        trial_used_at: Date | string | null;
        trial_started_at: Date | string | null;
        trial_ends_at: Date | string | null;
      }[]
    >`
      SELECT subscription_status, trial_used_at, trial_started_at, trial_ends_at
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${checkoutSiteId}
    `;
    expect(row.subscription_status).toBe('trialing');
    expect(row.trial_used_at).not.toBeNull();
    expect(new Date(row.trial_started_at!).getTime()).toBe(now * 1_000);
    expect(new Date(row.trial_ends_at!).getTime()).toBe((now + 30 * 24 * 60 * 60) * 1_000);
    expect(
      await readPlatformExecutionGate(orgId, checkoutSiteId, new Date((now + 60) * 1_000), config),
    ).toMatchObject({ allowed: true, accessSource: 'subscription', accessState: 'trial' });
    expect(
      await readPlatformBillingView(orgId, checkoutSiteId, new Date((now + 60) * 1_000)),
    ).toMatchObject({
      trial_available: false,
      access: { source: 'subscription', access_state: 'trial' },
      entitlement: { status: 'trialing', access_state: 'trial' },
    });
  });

  test('the third verified release ends the trial early through Stripe', async () => {
    // checkoutSiteId is trialing from the test above; verified receipts are
    // created now, inside the trial window. This exercises the real
    // TenantDB.platformTrialEndReadState SQL with an injected Stripe client.
    const updates: Array<{ id: string; params: unknown; options: unknown }> = [];
    const fakeStripe = {
      subscriptions: {
        update: async (id: string, params: unknown, options: unknown) => {
          updates.push({ id, params, options });
          return {};
        },
      },
    } as unknown as Stripe;

    await insertVerifiedRelease(100, new Date(), checkoutSiteId);
    await insertVerifiedRelease(101, new Date(), checkoutSiteId);
    await endTrialAfterFreeDeliverables({ siteId: checkoutSiteId, stripe: fakeStripe, config });
    expect(updates).toEqual([]);

    await insertVerifiedRelease(102, new Date(), checkoutSiteId);
    await endTrialAfterFreeDeliverables({ siteId: checkoutSiteId, stripe: fakeStripe, config });
    expect(updates).toEqual([
      {
        id: trialSubscriptionId,
        params: { trial_end: 'now' },
        options: {
          idempotencyKey: `arcops-trial-end:${checkoutSiteId}:${trialSubscriptionId}`,
        },
      },
    ]);
  });

  test('a Website cannot receive a second trial after cancellation', async () => {
    const canceled = subscription(
      { status: 'canceled' },
      {
        siteId: checkoutSiteId,
        orgId,
        customerId,
        subscriptionId: trialSubscriptionId,
      },
    );
    const canceledEvent = event(
      'customer.subscription.deleted',
      `evt_trial_canceled_${suffix}`,
      undefined,
      trialSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: canceledEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => canceled } } as unknown as Stripe,
      config,
    });

    let createInput: Stripe.Checkout.SessionCreateParams | null = null;
    const checkoutStripe = {
      prices: { retrieve: async () => subscription().items.data[0]!.price },
      customers: {
        create: async () => {
          throw new Error('existing customer must be reused');
        },
      },
      checkout: {
        sessions: {
          create: async (input: Stripe.Checkout.SessionCreateParams) => {
            createInput = input;
            return {
              id: `cs_resubscribe_${suffix}`,
              status: 'open',
              url: 'https://checkout.stripe.test/resubscribe',
              expires_at: Math.floor(Date.now() / 1_000) + 1_800,
            };
          },
          retrieve: async () => {
            throw new Error('there is no reusable pending Session');
          },
        },
      },
    } as unknown as Stripe;

    await createPlatformCheckoutSession({
      orgId,
      siteId: checkoutSiteId,
      billingEmail: `billing-${suffix}@example.test`,
      stripe: checkoutStripe,
      config,
    });

    const capturedCreateInput = createInput as unknown as Stripe.Checkout.SessionCreateParams;
    expect(capturedCreateInput.subscription_data).toEqual({
      metadata: {
        arcops_site_id: String(checkoutSiteId),
        arcops_org_id: orgId,
        arcops_plan_code: 'growth_monthly',
        arcops_price_id: 'price_growth_monthly',
      },
    });
  });

  test('Customer Portal remains available for recovery while new Checkout is closed', async () => {
    let createCalls = 0;
    const portalStripe = {
      billingPortal: {
        sessions: {
          create: async () => {
            createCalls += 1;
            return { url: 'https://billing.stripe.test/recovery' };
          },
        },
      },
    } as unknown as Stripe;

    await expect(
      createPlatformPortalSession({
        orgId,
        siteId,
        stripe: portalStripe,
        config: { ...config, checkoutEnabled: false },
      }),
    ).resolves.toEqual({ url: 'https://billing.stripe.test/recovery' });
    expect(createCalls).toBe(1);
  });

  test('invoice history is scoped to the Website subscription instead of the workspace customer', async () => {
    let listInput: Stripe.InvoiceListParams | null = null;
    const created = Math.floor(Date.now() / 1_000);
    const invoiceStripe = {
      invoices: {
        list: async (input: Stripe.InvoiceListParams) => {
          listInput = input;
          return {
            object: 'list',
            has_more: false,
            url: '/v1/invoices',
            data: [
              {
                id: `in_${suffix}`,
                object: 'invoice',
                amount_due: 9_900,
                created,
                currency: 'usd',
                hosted_invoice_url: `https://invoice.stripe.test/${suffix}`,
                invoice_pdf: `https://invoice.stripe.test/${suffix}.pdf`,
                livemode: false,
                number: `ARCOPS-${suffix}`,
                status: 'paid',
              } as unknown as Stripe.Invoice,
            ],
          };
        },
      },
    } as unknown as Stripe;

    await expect(
      listPlatformBillingInvoices({
        orgId,
        siteId,
        stripe: invoiceStripe,
        config,
      }),
    ).resolves.toEqual([
      {
        id: `in_${suffix}`,
        number: `ARCOPS-${suffix}`,
        created_at: new Date(created * 1_000).toISOString(),
        amount_cents: 9_900,
        currency: 'usd',
        status: 'paid',
        hosted_invoice_url: `https://invoice.stripe.test/${suffix}`,
        invoice_pdf: `https://invoice.stripe.test/${suffix}.pdf`,
      },
    ]);
    const capturedListInput = listInput as unknown as Stripe.InvoiceListParams;
    expect(capturedListInput).toEqual({
      customer: customerId,
      subscription: subscriptionId,
      limit: 12,
    });
  });

  test('duplicate delivery is idempotent and uses one ledger row', async () => {
    const stripeEvent = event('customer.subscription.updated', `evt_duplicate_${suffix}`);
    await processPlatformBillingEvent({ event: stripeEvent, payload: {}, stripe, config });
    expect(
      await processPlatformBillingEvent({ event: stripeEvent, payload: {}, stripe, config }),
    ).toEqual({ status: 'processed', duplicate: true });
    const [{ count }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM platform_billing_events
      WHERE stripe_event_id = ${stripeEvent.id}
    `;
    expect(count).toBe(1);
  });

  test('a concurrent duplicate cannot process while the first delivery is in flight', async () => {
    const stripeEvent = event('customer.subscription.updated', `evt_concurrent_${suffix}`);
    let retrieveCalls = 0;
    const concurrentStripe = {
      subscriptions: {
        retrieve: async () => {
          retrieveCalls += 1;
          return subscription();
        },
      },
    } as unknown as Stripe;

    expect(
      await TenantDB.reservePlatformBillingEvent({
        stripeEventId: stripeEvent.id,
        eventType: stripeEvent.type,
        eventCreatedAt: new Date(stripeEvent.created * 1_000),
        livemode: stripeEvent.livemode,
        payload: {},
      }),
    ).toEqual({
      status: 'processing',
      duplicate: false,
    });

    await expect(
      processPlatformBillingEvent({
        event: stripeEvent,
        payload: {},
        stripe: concurrentStripe,
        config,
      }),
    ).rejects.toMatchObject({
      code: 'platform_billing_event_in_progress',
      httpStatus: 503,
      retryable: true,
    });
    expect(retrieveCalls).toBe(0);
    const [ledger] = await sql<{ status: string; attempts: number }[]>`
      SELECT status, attempts FROM platform_billing_events
      WHERE stripe_event_id = ${stripeEvent.id}
    `;
    expect(ledger).toEqual({ status: 'processing', attempts: 1 });
  });

  test('a crashed event attempt can be reclaimed after the processing lease expires', async () => {
    const stripeEvent = event('customer.subscription.updated', `evt_stale_${suffix}`);
    expect(
      await TenantDB.reservePlatformBillingEvent({
        stripeEventId: stripeEvent.id,
        eventType: stripeEvent.type,
        eventCreatedAt: new Date(stripeEvent.created * 1_000),
        livemode: stripeEvent.livemode,
        payload: {},
      }),
    ).toEqual({ status: 'processing', duplicate: false });
    await sql`
      UPDATE platform_billing_events
      SET received_at = now() - interval '6 minutes'
      WHERE stripe_event_id = ${stripeEvent.id}
    `;

    await expect(
      processPlatformBillingEvent({
        event: stripeEvent,
        payload: {},
        stripe,
        config,
      }),
    ).resolves.toEqual({ status: 'processed', duplicate: false });
    const [ledger] = await sql<{ status: string; attempts: number }[]>`
      SELECT status, attempts FROM platform_billing_events
      WHERE stripe_event_id = ${stripeEvent.id}
    `;
    expect(ledger).toEqual({ status: 'processed', attempts: 2 });
  });

  test('out-of-order events converge on the current Stripe readback', async () => {
    currentStatus = 'past_due';
    const failed = event('invoice.payment_failed', `evt_failed_${suffix}`);
    await processPlatformBillingEvent({ event: failed, payload: {}, stripe, config });
    let [row] = await sql<{ subscription_status: string; grace_until: Date | null }[]>`
      SELECT subscription_status, grace_until FROM platform_product_entitlements
      WHERE site_id = ${siteId}
    `;
    expect(row.subscription_status).toBe('past_due');
    expect(row.grace_until).not.toBeNull();
    const [paymentFailedEvent] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM outbound_events
      WHERE org_id = ${orgId} AND site_id = ${siteId}
        AND event_type = 'billing.payment.failed'
    `;
    expect(paymentFailedEvent.count).toBe(1);

    currentStatus = 'active';
    const older = event(
      'customer.subscription.updated',
      `evt_older_${suffix}`,
      failed.created - 3_600,
    );
    await processPlatformBillingEvent({ event: older, payload: {}, stripe, config });
    [row] = await sql<{ subscription_status: string; grace_until: Date | null }[]>`
      SELECT subscription_status, grace_until FROM platform_product_entitlements
      WHERE site_id = ${siteId}
    `;
    expect(row).toEqual({ subscription_status: 'active', grace_until: null });
  });

  test('payment failure creates one grace window but blocks new coding immediately', async () => {
    const identity = {
      siteId: lifecycleSiteId,
      orgId,
      customerId,
      subscriptionId: lifecycleSubscriptionId,
    };
    const active = subscription({ status: 'active' }, identity);
    const activeEvent = event(
      'customer.subscription.created',
      `evt_lifecycle_active_${suffix}`,
      undefined,
      lifecycleSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: activeEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => active } } as unknown as Stripe,
      config,
    });

    const pastDue = subscription({ status: 'past_due' }, identity);
    const failedEvent = event(
      'invoice.payment_failed',
      `evt_lifecycle_failed_${suffix}`,
      undefined,
      lifecycleSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: failedEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => pastDue } } as unknown as Stripe,
      config,
    });

    const [row] = await sql<
      {
        subscription_status: string;
        past_due_at: Date | string;
        grace_until: Date | string;
      }[]
    >`
      SELECT subscription_status, past_due_at, grace_until
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${lifecycleSiteId}
    `;
    const pastDueAt = new Date(row.past_due_at);
    const graceUntil = new Date(row.grace_until);
    expect(row.subscription_status).toBe('past_due');
    expect(graceUntil.getTime() - pastDueAt.getTime()).toBe(3 * 24 * 60 * 60 * 1_000);
    expect(
      await readPlatformExecutionGate(
        orgId,
        lifecycleSiteId,
        new Date(graceUntil.getTime() - 1_000),
        config,
      ),
    ).toMatchObject({
      allowed: false,
      code: 'billing_past_due',
      accessSource: 'subscription',
      accessState: 'grace',
    });
    const [{ count }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM outbound_events
      WHERE org_id = ${orgId} AND site_id = ${lifecycleSiteId}
        AND event_type = 'billing.payment.failed'
    `;
    expect(count).toBe(1);
  });

  test('payment failure sends exactly one notification email per past_due transition', async () => {
    const [notifySite] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`notify-${suffix}.example.test`}, 'Notify Test')
      RETURNING id
    `;
    const notifySiteId = notifySite.id;
    const notifySubscriptionId = `sub_billing_notify_${suffix}`;
    try {
      const identity = {
        siteId: notifySiteId,
        orgId,
        customerId,
        subscriptionId: notifySubscriptionId,
      };
      const sent: Array<{
        email: string;
        siteName: string;
        manageUrl: string;
        graceEndsAt: string | null;
        siteId: number;
      }> = [];
      const sendPaymentFailedEmail = async (email: (typeof sent)[number]) => {
        sent.push(email);
      };

      const active = subscription({ status: 'active' }, identity);
      await processPlatformBillingEvent({
        event: event(
          'customer.subscription.created',
          `evt_notify_active_${suffix}`,
          undefined,
          notifySubscriptionId,
        ),
        payload: {},
        stripe: { subscriptions: { retrieve: async () => active } } as unknown as Stripe,
        config,
        sendPaymentFailedEmail,
      });
      expect(sent).toHaveLength(0);

      const pastDue = subscription({ status: 'past_due' }, identity);
      await processPlatformBillingEvent({
        event: event(
          'invoice.payment_failed',
          `evt_notify_failed_${suffix}`,
          undefined,
          notifySubscriptionId,
        ),
        payload: {},
        stripe: { subscriptions: { retrieve: async () => pastDue } } as unknown as Stripe,
        config,
        sendPaymentFailedEmail,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        email: `billing-${suffix}@example.test`,
        siteName: 'Notify Test',
        siteId: notifySiteId,
      });
      expect(sent[0].manageUrl).toContain(`/w/${orgId}/settings/billing?site=${notifySiteId}`);
      expect(sent[0].graceEndsAt).not.toBeNull();

      // A repeated failure while already past_due must not resend.
      await processPlatformBillingEvent({
        event: event(
          'invoice.payment_failed',
          `evt_notify_failed_repeat_${suffix}`,
          undefined,
          notifySubscriptionId,
        ),
        payload: {},
        stripe: { subscriptions: { retrieve: async () => pastDue } } as unknown as Stripe,
        config,
        sendPaymentFailedEmail,
      });
      expect(sent).toHaveLength(1);
    } finally {
      await sql`DELETE FROM platform_product_entitlements WHERE site_id = ${notifySiteId}`;
      await sql`DELETE FROM outbound_events WHERE site_id = ${notifySiteId}`;
      await sql`DELETE FROM platform_billing_events WHERE site_id = ${notifySiteId}`;
      await sql`DELETE FROM sites WHERE id = ${notifySiteId}`;
    }
  });

  test('period-end cancellation preserves access and a later subscription restores it', async () => {
    const identity = {
      siteId: lifecycleSiteId,
      orgId,
      customerId,
      subscriptionId: lifecycleSubscriptionId,
    };
    const canceling = subscription({ status: 'active', cancel_at_period_end: true }, identity);
    const cancelingEvent = event(
      'customer.subscription.updated',
      `evt_lifecycle_canceling_${suffix}`,
      undefined,
      lifecycleSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: cancelingEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => canceling } } as unknown as Stripe,
      config,
    });
    const [cancelingRow] = await sql<
      {
        cancel_at_period_end: boolean;
        current_period_end: Date | string;
      }[]
    >`
      SELECT cancel_at_period_end, current_period_end
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${lifecycleSiteId}
    `;
    expect(cancelingRow.cancel_at_period_end).toBe(true);
    expect(
      await readPlatformExecutionGate(
        orgId,
        lifecycleSiteId,
        new Date(new Date(cancelingRow.current_period_end).getTime() - 1_000),
        config,
      ),
    ).toMatchObject({ allowed: true, accessSource: 'subscription', accessState: 'active' });

    const canceled = subscription({ status: 'canceled', cancel_at_period_end: false }, identity);
    const canceledEvent = event(
      'customer.subscription.deleted',
      `evt_lifecycle_canceled_${suffix}`,
      undefined,
      lifecycleSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: canceledEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => canceled } } as unknown as Stripe,
      config,
    });
    expect(
      await readPlatformExecutionGate(orgId, lifecycleSiteId, new Date(), config),
    ).toMatchObject({
      allowed: false,
      code: 'subscription_required',
      accessSource: 'subscription',
      accessState: 'required',
    });

    const resubscribed = subscription(
      { status: 'active' },
      {
        ...identity,
        subscriptionId: resubscribedSubscriptionId,
      },
    );
    const resubscribedEvent = event(
      'customer.subscription.created',
      `evt_lifecycle_resubscribed_${suffix}`,
      undefined,
      resubscribedSubscriptionId,
    );
    await processPlatformBillingEvent({
      event: resubscribedEvent,
      payload: {},
      stripe: { subscriptions: { retrieve: async () => resubscribed } } as unknown as Stripe,
      config,
    });
    const [restored] = await sql<
      {
        stripe_subscription_id: string;
        subscription_status: string;
        cancel_at_period_end: boolean;
      }[]
    >`
      SELECT stripe_subscription_id, subscription_status, cancel_at_period_end
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${lifecycleSiteId}
    `;
    expect(restored).toEqual({
      stripe_subscription_id: resubscribedSubscriptionId,
      subscription_status: 'active',
      cancel_at_period_end: false,
    });
    expect(
      await readPlatformExecutionGate(orgId, lifecycleSiteId, new Date(), config),
    ).toMatchObject({ allowed: true, accessSource: 'subscription', accessState: 'active' });
  });

  test('test/live mode and cross-tenant subscription identities fail closed in the ledger', async () => {
    let retrieveCalls = 0;
    const liveEvent = event(
      'customer.subscription.updated',
      `evt_lifecycle_live_${suffix}`,
      undefined,
      resubscribedSubscriptionId,
      true,
    );
    await expect(
      processPlatformBillingEvent({
        event: liveEvent,
        payload: {},
        stripe: {
          subscriptions: {
            retrieve: async () => {
              retrieveCalls += 1;
              return subscription();
            },
          },
        } as unknown as Stripe,
        config,
      }),
    ).rejects.toMatchObject({ code: 'billing_livemode_mismatch', httpStatus: 400 });
    expect(retrieveCalls).toBe(0);
    const [liveLedger] = await sql<{ status: string; error_code: string }[]>`
      SELECT status, error_code FROM platform_billing_events
      WHERE stripe_event_id = ${liveEvent.id}
    `;
    expect(liveLedger).toEqual({ status: 'rejected', error_code: 'billing_livemode_mismatch' });

    const crossSubscriptionId = `sub_billing_cross_${suffix}`;
    const crossTenant = subscription(
      { status: 'active' },
      {
        siteId: lifecycleSiteId,
        orgId: otherOrgId,
        customerId: otherCustomerId,
        subscriptionId: crossSubscriptionId,
      },
    );
    const crossEvent = event(
      'customer.subscription.updated',
      `evt_lifecycle_cross_${suffix}`,
      undefined,
      crossSubscriptionId,
    );
    await expect(
      processPlatformBillingEvent({
        event: crossEvent,
        payload: {},
        stripe: { subscriptions: { retrieve: async () => crossTenant } } as unknown as Stripe,
        config,
      }),
    ).rejects.toMatchObject({ code: 'billing_subscription_site_mismatch', httpStatus: 409 });
    const [crossLedger] = await sql<{ status: string; error_code: string }[]>`
      SELECT status, error_code FROM platform_billing_events
      WHERE stripe_event_id = ${crossEvent.id}
    `;
    expect(crossLedger).toEqual({
      status: 'rejected',
      error_code: 'billing_subscription_site_mismatch',
    });
    const [entitlement] = await sql<
      {
        stripe_subscription_id: string;
        subscription_status: string;
      }[]
    >`
      SELECT stripe_subscription_id, subscription_status
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${lifecycleSiteId}
    `;
    expect(entitlement).toEqual({
      stripe_subscription_id: resubscribedSubscriptionId,
      subscription_status: 'active',
    });
    const [{ count: otherEntitlements }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM platform_product_entitlements
      WHERE org_id = ${otherOrgId} OR site_id = ${otherSiteId}
    `;
    expect(otherEntitlements).toBe(0);

    let portalCalls = 0;
    await expect(
      createPlatformPortalSession({
        orgId,
        siteId: otherSiteId,
        stripe: {
          billingPortal: {
            sessions: {
              create: async () => {
                portalCalls += 1;
                return { url: 'https://billing.stripe.test/cross-tenant' };
              },
            },
          },
        } as unknown as Stripe,
        config,
      }),
    ).rejects.toMatchObject({ code: 'billing_customer_not_found', httpStatus: 404 });
    expect(portalCalls).toBe(0);
  });

  test('a mismatched amount fails closed without changing entitlement', async () => {
    const badStripe = {
      subscriptions: {
        retrieve: async () =>
          subscription({
            items: {
              ...subscription().items,
              data: [
                {
                  ...subscription().items.data[0],
                  price: { ...subscription().items.data[0]!.price, unit_amount: 10_000 },
                },
              ],
            },
          }),
      },
    } as unknown as Stripe;
    const badEvent = event('customer.subscription.updated', `evt_bad_price_${suffix}`);
    await expect(
      processPlatformBillingEvent({ event: badEvent, payload: {}, stripe: badStripe, config }),
    ).rejects.toMatchObject({
      code: 'billing_price_contract_mismatch',
    } satisfies Partial<PlatformBillingError>);
    const [ledger] = await sql<{ status: string; error_code: string }[]>`
      SELECT status, error_code FROM platform_billing_events WHERE stripe_event_id = ${badEvent.id}
    `;
    expect(ledger).toEqual({ status: 'rejected', error_code: 'billing_price_contract_mismatch' });
    const [entitlement] = await sql<{ subscription_status: string }[]>`
      SELECT subscription_status FROM platform_product_entitlements WHERE site_id = ${siteId}
    `;
    expect(entitlement.subscription_status).toBe('active');
  });

  test('verified release history never blocks paid daily execution', async () => {
    const [period] = await sql<
      {
        current_period_start: Date | string;
      }[]
    >`
      SELECT current_period_start
      FROM platform_product_entitlements
      WHERE org_id = ${orgId} AND site_id = ${siteId}
    `;
    const periodStart = new Date(period.current_period_start);
    const inside = new Date(periodStart.getTime() + 1_000);
    for (let index = 0; index < 5; index += 1) {
      await insertVerifiedRelease(index, new Date(inside.getTime() + index));
    }

    const gate = await readPlatformExecutionGate(
      orgId,
      siteId,
      new Date(periodStart.getTime() + 10_000),
      config,
    );
    expect(gate).toMatchObject({ allowed: true, accessSource: 'subscription' });
    expect(Object.keys((await readPlatformBillingView(orgId, siteId)).access)).not.toContain(
      'verified_releases_used',
    );
  });

  test('an explicit internal grant unlocks coding without fake Stripe state', async () => {
    const now = new Date();
    const startsAt = new Date(now.getTime() - 36 * 24 * 60 * 60 * 1_000);
    const expiresAt = new Date(startsAt.getTime() + 365 * 24 * 60 * 60 * 1_000);
    const targetUrl = new URL(PG_URL!);
    const target = [
      `${targetUrl.hostname}:${targetUrl.port || '5432'}`,
      targetUrl.pathname.replace(/^\//, ''),
      targetUrl.searchParams.get('schema') || 'public',
    ].join('/');
    const domain = `grant-${suffix}.example.test`;
    const grantArgs = [
      '--action',
      'grant',
      '--site',
      String(grantSiteId),
      '--kind',
      'internal',
      '--starts-at',
      startsAt.toISOString(),
      '--expires-at',
      expiresAt.toISOString(),
      '--actor',
      'test:paid-v1',
      '--reason',
      'Internal dogfood Product',
      '--confirm-domain',
      domain,
      '--confirm-target',
      target,
    ];
    const refused = await runAccessManager(grantArgs);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stderr)).toMatchObject({
      ok: false,
      error: 'platform_access_apply_required',
    });
    const [{ count: refusedCount }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM platform_product_access_grants
      WHERE site_id = ${grantSiteId}
    `;
    expect(refusedCount).toBe(0);

    const granted = await runAccessManager([...grantArgs, '--apply']);
    expect(granted.exitCode, granted.stderr).toBe(0);
    const grantedBody = JSON.parse(granted.stdout) as { grant: { uid: string } };
    const period = platformAccessGrantPeriod(
      {
        grantUid: grantedBody.grant.uid,
        kind: 'internal',
        startsAt,
        expiresAt,
      },
      now,
    )!;

    const view = await readPlatformBillingView(orgId, grantSiteId, now);
    expect(view.access).toEqual({
      source: 'internal',
      access_state: 'active',
      current_period_start: period.start.toISOString(),
      current_period_end: period.end.toISOString(),
    });
    expect(view.entitlement).toBeNull();
    expect(view.trial_available).toBe(false);

    expect(await readPlatformExecutionGate(orgId, grantSiteId, now, config)).toMatchObject({
      allowed: true,
      accessSource: 'internal',
      accessState: 'active',
    });

    const [stripeTruth] = await sql<{ customers: number; entitlements: number }[]>`
      SELECT
        (SELECT count(*)::int FROM platform_billing_customers
          WHERE org_id = ${orgId}) AS customers,
        (SELECT count(*)::int FROM platform_product_entitlements
          WHERE site_id = ${grantSiteId}) AS entitlements
    `;
    expect(stripeTruth).toEqual({ customers: 1, entitlements: 0 });

    let incompleteRevokeRejected = false;
    try {
      await sql`
        UPDATE platform_product_access_grants
        SET revoked_at = now()
        WHERE grant_uid = ${grantedBody.grant.uid}
      `;
    } catch (error) {
      const candidate = error as { constraint?: unknown; constraint_name?: unknown };
      incompleteRevokeRejected =
        (candidate.constraint ?? candidate.constraint_name) ===
        'platform_product_access_grants_revoke_ck';
    }
    expect(incompleteRevokeRejected).toBe(true);

    const revoked = await runAccessManager([
      '--action',
      'revoke',
      '--site',
      String(grantSiteId),
      '--grant',
      grantedBody.grant.uid,
      '--actor',
      'test:paid-v1',
      '--reason',
      'Grant lifecycle test complete',
      '--confirm-domain',
      domain,
      '--confirm-target',
      target,
      '--apply',
    ]);
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect(await readPlatformExecutionGate(orgId, grantSiteId, now, config)).toMatchObject({
      allowed: false,
      code: 'subscription_required',
      accessSource: 'none',
    });
  });

  test('retains platform event idempotency rows while pruning 30-day payloads', async () => {
    const oldEvent = event('customer.created', `evt_retention_${suffix}`);
    await processPlatformBillingEvent({
      event: oldEvent,
      payload: { private: 'payload' },
      stripe,
      config,
    });
    await sql`
      UPDATE platform_billing_events
      SET received_at = now() - interval '31 days'
      WHERE stripe_event_id = ${oldEvent.id}
    `;

    await runNightlyCleanup();

    const [row] = await sql<{ payload_json: unknown; status: string }[]>`
      SELECT payload_json, status FROM platform_billing_events
      WHERE stripe_event_id = ${oldEvent.id}
    `;
    expect(row).toEqual({ payload_json: null, status: 'ignored' });
  });

  test('Starter ($39/mo) checkout, webhook readback, upgrade to Pro ($99/mo), and cancellation synchronize organization planTier', async () => {
    const dualConfig: PlatformBillingConfig = {
      ...config,
      starterMonthlyPriceId: 'price_starter_monthly',
    };
    const starterSubId = `sub_starter_${suffix}`;
    let activePriceId = 'price_starter_monthly';
    let activeUnitAmount = 3_900;
    let activeSubStatus: Stripe.Subscription.Status = 'active';

    const starterStripe = {
      subscriptions: {
        retrieve: async () =>
          subscription(
            {
              status: activeSubStatus,
              items: {
                object: 'list',
                data: [
                  {
                    ...subscription().items.data[0]!,
                    price: {
                      ...(subscription().items.data[0]!.price as unknown as Record<
                        string,
                        unknown
                      >),
                      id: activePriceId,
                      unit_amount: activeUnitAmount,
                    },
                  },
                ],
                has_more: false,
                url: '/v1/subscription_items',
              },
            },
            {
              siteId: lifecycleSiteId,
              orgId,
              customerId,
              subscriptionId: starterSubId,
            },
          ),
      },
    } as unknown as Stripe;

    await sql`DELETE FROM platform_product_entitlements WHERE site_id = ${lifecycleSiteId}`;

    // 1. Starter ($39/mo) subscription activated via webhook
    const createdEvent = event(
      'customer.subscription.created',
      `evt_starter_created_${suffix}`,
      Math.floor(Date.now() / 1_000),
      starterSubId,
    );
    const first = await processPlatformBillingEvent({
      event: createdEvent,
      payload: { id: createdEvent.id },
      stripe: starterStripe,
      config: dualConfig,
    });
    expect(first).toEqual({ status: 'processed', duplicate: false });

    // Replay idempotency check
    const replay = await processPlatformBillingEvent({
      event: createdEvent,
      payload: { id: createdEvent.id },
      stripe: starterStripe,
      config: dualConfig,
    });
    expect(replay).toEqual({ status: 'processed', duplicate: true });

    const [orgStarter] = await sql<{ metadata: string | null }[]>`
      SELECT metadata FROM organization WHERE id = ${orgId}
    `;
    expect(JSON.parse(orgStarter!.metadata!)._arcops_billing.planTier).toBe('starter');

    // 2. Customer upgrades to Pro ($99/mo) in Customer Portal -> webhook updates to 'pro'
    activePriceId = 'price_growth_monthly';
    activeUnitAmount = 9_900;
    const upgradedEvent = event(
      'customer.subscription.updated',
      `evt_starter_upgraded_${suffix}`,
      Math.floor(Date.now() / 1_000) + 10,
      starterSubId,
    );
    await processPlatformBillingEvent({
      event: upgradedEvent,
      payload: { id: upgradedEvent.id },
      stripe: starterStripe,
      config: dualConfig,
    });
    const [orgPro] = await sql<{ metadata: string | null }[]>`
      SELECT metadata FROM organization WHERE id = ${orgId}
    `;
    expect(JSON.parse(orgPro!.metadata!)._arcops_billing.planTier).toBe('pro');

    // Seed an active routine on Pro and verify cancellation pauses it automatically
    const routineUid = `mroutine_cancel_${suffix}`;
    await sql`
      INSERT INTO mika_routines (routine_uid, org_id, site_id, title, instructions_prompt, kind, cadence, time_hm, enabled)
      VALUES (${routineUid}, ${orgId}, ${lifecycleSiteId}, 'Daily Ops', 'Check inbox', 'ops', 'daily', '09:00', true)
    `;

    // 3. Subscription canceled -> webhook rolls back org planTier to 'free_trial' and pauses routines
    await sql`
      UPDATE platform_product_entitlements
      SET subscription_status = 'canceled'
      WHERE org_id = ${orgId} AND site_id <> ${lifecycleSiteId}
    `;
    activeSubStatus = 'canceled';
    const canceledEvent = event(
      'customer.subscription.deleted',
      `evt_starter_canceled_${suffix}`,
      Math.floor(Date.now() / 1_000) + 20,
      starterSubId,
    );
    await processPlatformBillingEvent({
      event: canceledEvent,
      payload: { id: canceledEvent.id },
      stripe: starterStripe,
      config: dualConfig,
    });
    const [orgFree] = await sql<{ metadata: string | null }[]>`
      SELECT metadata FROM organization WHERE id = ${orgId}
    `;
    expect(JSON.parse(orgFree!.metadata!)._arcops_billing.planTier).toBe('free_trial');

    const [pausedRoutine] = await sql<{ enabled: boolean }[]>`
      SELECT enabled FROM mika_routines WHERE routine_uid = ${routineUid}
    `;
    expect(pausedRoutine?.enabled).toBe(false);

    // 4. One-time credit top-up webhook (mode: 'payment') idempotently credits balance
    const topupEventId = `evt_topup_paid_${suffix}`;
    eventIds.push(topupEventId, `topup_payment:cs_topup_${suffix}`);
    const topupEvent = {
      id: topupEventId,
      object: 'event',
      created: Math.floor(Date.now() / 1_000) + 30,
      livemode: false,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_topup_${suffix}`,
          object: 'checkout.session',
          mode: 'payment',
          status: 'complete',
          payment_status: 'paid',
          livemode: false,
          metadata: {
            arcops_kind: 'credit_topup',
            arcops_org_id: orgId,
            arcops_site_id: String(lifecycleSiteId),
            arcops_amount_cents: '2000',
          },
        },
      },
    } as unknown as Stripe.Event;

    const topupRes = await processPlatformBillingEvent({
      event: topupEvent,
      payload: { id: topupEvent.id },
      stripe: starterStripe,
      config: dualConfig,
    });
    expect(topupRes).toEqual({ status: 'processed', duplicate: false });

    const topupReplay = await processPlatformBillingEvent({
      event: topupEvent,
      payload: { id: topupEvent.id },
      stripe: starterStripe,
      config: dualConfig,
    });
    expect(topupReplay).toEqual({ status: 'processed', duplicate: true });

    const [orgAfterTopup] = await sql<{ metadata: string | null }[]>`
      SELECT metadata FROM organization WHERE id = ${orgId}
    `;
    expect(JSON.parse(orgAfterTopup!.metadata!)._arcops_billing.creditsBalanceCents).toBe(2000);
  });

  test('V2 annual checkout, legacy $99/mo grandfathering to studio_v2, and V2 top-up threat model (PG)', async () => {
    const v2OrgId = `org_billing_v2_${suffix}`;
    const v2CustomerId = `cus_billing_v2_${suffix}`;
    const v2SubId = `sub_billing_v2_annual_${suffix}`;
    const legacy99SubId = `sub_billing_legacy99_${suffix}`;

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${v2OrgId}, 'Billing V2 Test', ${v2OrgId}, now())
    `;
    const [v2Site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, name, domain)
      VALUES (${v2OrgId}, 'V2 Site', ${`v2-${suffix}.example.test`})
      RETURNING id
    `;
    const [legacySite] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, name, domain)
      VALUES (${v2OrgId}, 'Legacy 99 Site', ${`legacy99-${suffix}.example.test`})
      RETURNING id
    `;
    await sql`
      INSERT INTO platform_billing_customers (org_id, stripe_customer_id, billing_email)
      VALUES (${v2OrgId}, ${v2CustomerId}, 'v2@example.test')
    `;

    const v2Config: PlatformBillingConfig = {
      checkoutEnabled: true,
      enforcementEnabled: true,
      automaticTaxEnabled: false,
      expectedLivemode: false,
      secretKey: 'sk_test_v2',
      webhookSecret: 'whsec_v2',
      growthMonthlyPriceId: 'price_1U7bzKE9SxlX0Zblhb1vYGwB',
      starterMonthlyPriceId: 'price_1UUuFRE9SxlX0Zbl3Hu4uYiX',
      billingV2Enabled: true,
      starterV2MonthlyPriceId: 'price_starter_v2_m',
      starterV2AnnualPriceId: 'price_starter_v2_y',
      growthV2MonthlyPriceId: 'price_growth_v2_m',
      growthV2AnnualPriceId: 'price_growth_v2_y',
      studioV2MonthlyPriceId: 'price_studio_v2_m',
      studioV2AnnualPriceId: 'price_studio_v2_y',
      legacyStudioV2MonthlyPriceIds: ['price_1U7bzKE9SxlX0Zblhb1vYGwB'],
      appUrl: 'https://arcops.test',
    };

    const prevEnv = { ...process.env };
    try {
      process.env.ARCOPS_BILLING_V2 = '1';
      process.env.ARCOPS_CHECKOUT_ENABLED = '1';
      process.env.ARCOPS_STRIPE_PRICE_GROWTH_MONTHLY = 'price_1U7bzKE9SxlX0Zblhb1vYGwB';
      process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY = 'price_starter_v2_m';
      process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL = 'price_starter_v2_y';
      process.env.ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY = 'price_growth_v2_m';
      process.env.ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL = 'price_growth_v2_y';
      process.env.ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY = 'price_studio_v2_m';
      process.env.ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL = 'price_studio_v2_y';
      process.env.ARCOPS_STRIPE_PRICE_STUDIO_V2_LEGACY_MONTHLY = 'price_1U7bzKE9SxlX0Zblhb1vYGwB';

      // 1. Annual V2 subscription checkout stores arcops_interval=year, resolves exact annual Price ID,
      // and expires superseded open sessions before creating a replacement session.
      const createdCheckoutParams: any[] = [];
      const expiredSessionIds: string[] = [];
      let simulateCompleteOnExpire = false;
      const priceCatalog: Record<
        string,
        { unit_amount: number; interval: 'month' | 'year'; active: boolean }
      > = {
        price_starter_v2_m: { unit_amount: 1_900, interval: 'month', active: true },
        price_starter_v2_y: { unit_amount: 18_000, interval: 'year', active: true },
        price_starter_v2_legacy_29: { unit_amount: 2_900, interval: 'month', active: false },
        price_growth_v2_m: { unit_amount: 4_900, interval: 'month', active: true },
        price_growth_v2_y: { unit_amount: 46_800, interval: 'year', active: true },
        price_studio_v2_y: { unit_amount: 94_800, interval: 'year', active: true },
        price_1U7bzKE9SxlX0Zblhb1vYGwB: { unit_amount: 9_900, interval: 'month', active: false },
      };

      const subPeriodBaseSec = Math.floor(Date.now() / 1_000);
      const v2Stripe = {
        prices: {
          retrieve: async (id: string) => {
            const spec = priceCatalog[id]!;
            return {
              id,
              object: 'price',
              active: spec.active,
              currency: 'usd',
              livemode: false,
              type: 'recurring',
              unit_amount: spec.unit_amount,
              recurring: { interval: spec.interval, interval_count: 1 },
              product: 'prod_v2',
            };
          },
        },
        checkout: {
          sessions: {
            expire: async (sessionId: string) => {
              const found = createdCheckoutParams.find((item) => item.id === sessionId);
              if (simulateCompleteOnExpire && found) {
                found.status = 'complete';
                throw new Error('Checkout Session is already complete');
              }
              if (found) found.status = 'expired';
              expiredSessionIds.push(sessionId);
              return found ?? { id: sessionId, status: 'expired' };
            },
            retrieve: async (sessionId: string) => {
              const found = createdCheckoutParams.find((item) => item.id === sessionId);
              return (
                found ?? {
                  id: sessionId,
                  status: 'expired',
                }
              );
            },
            create: async (params: any) => {
              const id = `cs_v2_${createdCheckoutParams.length + 1}_${suffix}`;
              const sessionObj = {
                id,
                status: 'open',
                url: `https://checkout.stripe.com/c/pay/${id}`,
                expires_at: Math.floor(Date.now() / 1_000) + 3_600,
                metadata: params.metadata,
                line_items: {
                  data: params.line_items[0].price
                    ? [{ price: { id: params.line_items[0].price } }]
                    : [],
                },
              };
              createdCheckoutParams.push({ ...sessionObj, params });
              return sessionObj;
            },
          },
        },
        subscriptions: {
          retrieve: async (subId: string) => {
            if (subId === v2SubId) {
              return subscription(
                {
                  metadata: {
                    arcops_site_id: String(v2Site.id),
                    arcops_org_id: v2OrgId,
                    arcops_plan_code: 'cloud_v2_monthly',
                    arcops_plan_tier: 'studio_v2',
                    arcops_interval: 'year',
                  },
                  items: {
                    object: 'list',
                    data: [
                      {
                        ...subscription().items.data[0]!,
                        current_period_start: subPeriodBaseSec - 600,
                        current_period_end: subPeriodBaseSec + 365 * 24 * 3_600,
                        price: {
                          id: 'price_studio_v2_y',
                          object: 'price',
                          active: true,
                          currency: 'usd',
                          livemode: false,
                          type: 'recurring',
                          unit_amount: 94_800,
                          recurring: { interval: 'year', interval_count: 1 },
                        },
                      },
                    ],
                    has_more: false,
                    url: '/v1/subscription_items',
                  },
                },
                {
                  siteId: v2Site.id,
                  orgId: v2OrgId,
                  customerId: v2CustomerId,
                  subscriptionId: v2SubId,
                },
              );
            }
            return subscription(
              {
                metadata: {
                  arcops_site_id: String(legacySite.id),
                  arcops_org_id: v2OrgId,
                  arcops_plan_code: 'growth_monthly',
                },
                items: {
                  object: 'list',
                  data: [
                    {
                      ...subscription().items.data[0]!,
                      current_period_start: subPeriodBaseSec - 600,
                      current_period_end: subPeriodBaseSec + 30 * 24 * 3_600,
                      price: {
                        id: 'price_1U7bzKE9SxlX0Zblhb1vYGwB',
                        object: 'price',
                        active: false,
                        currency: 'usd',
                        livemode: false,
                        type: 'recurring',
                        unit_amount: 9_900,
                        recurring: { interval: 'month', interval_count: 1 },
                      },
                    },
                  ],
                  has_more: false,
                  url: '/v1/subscription_items',
                },
              },
              {
                siteId: legacySite.id,
                orgId: v2OrgId,
                customerId: v2CustomerId,
                subscriptionId: legacy99SubId,
              },
            );
          },
        },
      } as unknown as Stripe;

      const monthlySession = await createPlatformCheckoutSession({
        orgId: v2OrgId,
        siteId: v2Site.id,
        billingEmail: 'v2@example.test',
        plan: 'growth_v2',
        interval: 'month',
        stripe: v2Stripe,
        config: v2Config,
      });
      expect(monthlySession.reused).toBe(false);

      // Switching to annual expires the open monthly session before creating a new session
      const annualSession = await createPlatformCheckoutSession({
        orgId: v2OrgId,
        siteId: v2Site.id,
        billingEmail: 'v2@example.test',
        plan: 'growth_v2',
        interval: 'year',
        stripe: v2Stripe,
        config: v2Config,
      });
      expect(annualSession.reused).toBe(false);
      expect(annualSession.id).not.toBe(monthlySession.id);
      expect(expiredSessionIds).toEqual([monthlySession.id]);
      const annualCreated = createdCheckoutParams.find((item) => item.id === annualSession.id);
      expect(annualCreated.params.line_items).toEqual([
        { price: 'price_growth_v2_y', quantity: 1 },
      ]);
      expect(annualCreated.params.metadata.arcops_interval).toBe('year');

      // If the superseded open session completes in another tab during switch, block creating a second session
      simulateCompleteOnExpire = true;
      await expect(
        createPlatformCheckoutSession({
          orgId: v2OrgId,
          siteId: v2Site.id,
          billingEmail: 'v2@example.test',
          plan: 'growth_v2',
          interval: 'month',
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'billing_checkout_confirmation_pending', httpStatus: 409 });
      simulateCompleteOnExpire = false;

      // 2. Cloud Free org can buy V2 $10/$25/$100 top-up packs; webhook credits atomically and rejects tampered/cross-org events
      const topupSession = await createPlatformTopupCheckoutSession({
        orgId: v2OrgId,
        siteId: v2Site.id,
        billingEmail: 'v2@example.test',
        amountDollars: 25,
        stripe: v2Stripe,
        config: { ...v2Config, growthMonthlyPriceId: null },
      });
      expect(topupSession.url).toContain('checkout.stripe.com');

      const v2TopupSessionId = `cs_v2_topup_25_${suffix}`;
      const makeTopupEvent = (
        idSuffix: string,
        sessionOverrides: Record<string, unknown> = {},
        eventOverrides: Record<string, unknown> = {},
      ): Stripe.Event => {
        const evtId = `evt_v2_topup_${idSuffix}_${suffix}`;
        eventIds.push(evtId);
        return {
          id: evtId,
          object: 'event',
          created: Math.floor(Date.now() / 1_000),
          livemode: false,
          type: 'checkout.session.completed',
          data: {
            object: {
              id: v2TopupSessionId,
              object: 'checkout.session',
              mode: 'payment',
              status: 'complete',
              payment_status: 'paid',
              currency: 'usd',
              amount_total: 2_500,
              client_reference_id: String(v2Site.id),
              livemode: false,
              metadata: {
                arcops_kind: 'credit_topup',
                arcops_org_id: v2OrgId,
                arcops_site_id: String(v2Site.id),
                arcops_amount_cents: '2500',
                arcops_topup_pack_dollars: '25',
                arcops_billing_version: 'v2',
              },
              ...sessionOverrides,
            },
          },
          ...eventOverrides,
        } as unknown as Stripe.Event;
      };

      // Reject tampered amount_total, wrong currency, unpaid, livemode mismatch, and cross-org mismatch
      await expect(
        processPlatformBillingEvent({
          event: makeTopupEvent('tampered', { amount_total: 1_000 }),
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'topup_amount_mismatch', httpStatus: 409 });

      await expect(
        processPlatformBillingEvent({
          event: makeTopupEvent('currency', { currency: 'eur' }),
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'topup_currency_mismatch', httpStatus: 409 });

      await expect(
        processPlatformBillingEvent({
          event: makeTopupEvent('unpaid', { payment_status: 'unpaid' }),
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'topup_payment_not_paid', httpStatus: 409 });

      await expect(
        processPlatformBillingEvent({
          event: makeTopupEvent('livemode', {}, { livemode: true }),
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'billing_livemode_mismatch', httpStatus: 400 });

      await expect(
        processPlatformBillingEvent({
          event: makeTopupEvent('cross_org', {
            metadata: {
              arcops_kind: 'credit_topup',
              arcops_org_id: otherOrgId,
              arcops_site_id: String(v2Site.id),
              arcops_amount_cents: '2500',
              arcops_topup_pack_dollars: '25',
              arcops_billing_version: 'v2',
            },
          }),
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'billing_topup_org_mismatch', httpStatus: 409 });

      // Valid $25 top-up credits atomically, and replay returns duplicate: true with zero double-credit
      const validTopupEvt = makeTopupEvent('ok');
      eventIds.push(`topup_payment:${v2TopupSessionId}`);
      expect(
        await processPlatformBillingEvent({
          event: validTopupEvt,
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).toEqual({ status: 'processed', duplicate: false });

      expect(
        await processPlatformBillingEvent({
          event: validTopupEvt,
          payload: {},
          stripe: v2Stripe,
          config: v2Config,
        }),
      ).toEqual({ status: 'processed', duplicate: true });

      // Cross-org /confirm is rejected and same-session /confirm does not double-credit
      const confirmStripe = {
        ...v2Stripe,
        checkout: {
          sessions: {
            retrieve: async () => validTopupEvt.data.object as Stripe.Checkout.Session,
          },
        },
      } as unknown as Stripe;
      await expect(
        confirmPlatformCheckoutSession({
          orgId: otherOrgId,
          siteId: v2Site.id,
          checkoutSessionId: v2TopupSessionId,
          stripe: confirmStripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'billing_topup_org_mismatch', httpStatus: 409 });

      await confirmPlatformCheckoutSession({
        orgId: v2OrgId,
        siteId: v2Site.id,
        checkoutSessionId: v2TopupSessionId,
        stripe: confirmStripe,
        config: v2Config,
      });

      const [v2OrgAfterTopup] = await sql<{ metadata: string | null }[]>`
        SELECT metadata FROM organization WHERE id = ${v2OrgId}
      `;
      expect(JSON.parse(v2OrgAfterTopup!.metadata!)._arcops_billing.creditsBalanceCents).toBe(
        2_500,
      );

      // 3. Annual Studio V2 webhook readback maps to studio_v2 (interval=year, 30 products, $35 bundled credits)
      const annualSubEvt = event(
        'customer.subscription.created',
        `evt_v2_annual_sub_${suffix}`,
        Math.floor(Date.now() / 1_000),
        v2SubId,
      );
      await processPlatformBillingEvent({
        event: annualSubEvt,
        payload: {},
        stripe: v2Stripe,
        config: v2Config,
      });
      const annualView = await readPlatformBillingView(v2OrgId, v2Site.id);
      expect(annualView.v2?.active_tier).toBe('studio_v2');
      expect(annualView.v2?.active_interval).toBe('year');
      expect(annualView.v2?.topup_packs_enabled).toBe(true);
      expect(annualView.v2?.topup_pack_dollars).toEqual([10, 25, 100]);
      expect(annualView.workspace_usage?.plan_name).toBe('Studio');
      expect(annualView.workspace_usage?.product_limit).toBe(30);
      expect(annualView.workspace_usage?.plan_price_monthly_cents).toBe(7_900);

      // 4. Grandfathered legacy V1 $99/mo resolves to studio_v2 across webhook, view, and reconcile
      const legacyEvt = event(
        'customer.subscription.updated',
        `evt_legacy99_sub_${suffix}`,
        Math.floor(Date.now() / 1_000) + 10,
        legacy99SubId,
      );
      await processPlatformBillingEvent({
        event: legacyEvt,
        payload: {},
        stripe: v2Stripe,
        config: v2Config,
      });
      const legacyView = await readPlatformBillingView(v2OrgId, legacySite.id);
      expect(legacyView.v2?.active_tier).toBe('studio_v2');
      expect(legacyView.v2?.active_interval).toBe('month');
      expect(legacyView.workspace_usage?.plan_name).toBe('Studio');
      expect(legacyView.workspace_usage?.product_limit).toBe(30);

      const reconciled = await reconcilePlatformSubscriptions({
        limit: 50,
        stripe: v2Stripe,
        config: v2Config,
      });
      expect(reconciled.checked).toBeGreaterThanOrEqual(2);
      const legacyViewAfterReconcile = await readPlatformBillingView(v2OrgId, legacySite.id);
      expect(legacyViewAfterReconcile.v2?.active_tier).toBe('studio_v2');

      // 5. Annual V2 monthly bundled Tool Credits catch up idempotently across elapsed months
      // even when the DB batch cap (`limit: 1`) excludes the annual subscription, via paginated Stripe list
      const [orgBeforeCatchup] = await sql<{ metadata: string | null }[]>`
        SELECT metadata FROM organization WHERE id = ${v2OrgId}
      `;
      const balanceBeforeCatchup = JSON.parse(orgBeforeCatchup!.metadata!)._arcops_billing
        .creditsBalanceCents as number;
      const twoMonthsLater = new Date(Date.now() + 65 * 24 * 60 * 60 * 1_000);
      const studioAnnualSub = await (v2Stripe as any).subscriptions.retrieve(v2SubId);
      const paginatedStripe = {
        ...v2Stripe,
        subscriptions: {
          ...(v2Stripe as any).subscriptions,
          list: async (params: { price?: string; starting_after?: string }) => {
            if (params.price !== 'price_studio_v2_y') {
              return { data: [], has_more: false };
            }
            if (!params.starting_after) {
              // Page 1 contains an unrelated sibling product subscription -> must paginate to page 2
              return {
                data: [{ id: 'sub_sibling_ignored', metadata: { app: 'cronpulse' } }],
                has_more: true,
              };
            }
            return { data: [studioAnnualSub], has_more: false };
          },
        },
      } as unknown as Stripe;
      await reconcilePlatformSubscriptions({
        limit: 1,
        now: twoMonthsLater,
        stripe: paginatedStripe,
        config: v2Config,
      });
      const [orgAfterCatchup] = await sql<{ metadata: string | null }[]>`
        SELECT metadata FROM organization WHERE id = ${v2OrgId}
      `;
      const balanceAfterCatchup = JSON.parse(orgAfterCatchup!.metadata!)._arcops_billing
        .creditsBalanceCents as number;
      // 2 additional months of Studio bundled credits ($35 * 2 = 7000 cents)
      expect(balanceAfterCatchup - balanceBeforeCatchup).toBe(7_000);
      // Re-running reconcile at the same timestamp adds zero duplicate credits
      await reconcilePlatformSubscriptions({
        limit: 1,
        now: twoMonthsLater,
        stripe: paginatedStripe,
        config: v2Config,
      });
      const [orgAfterReplayCatchup] = await sql<{ metadata: string | null }[]>`
        SELECT metadata FROM organization WHERE id = ${v2OrgId}
      `;
      expect(JSON.parse(orgAfterReplayCatchup!.metadata!)._arcops_billing.creditsBalanceCents).toBe(
        balanceAfterCatchup,
      );

      // 6. assertWorkspaceCapability enforces V2 product limit (30 for Studio annual / grandfathered $99, not legacy 5)
      // and fails closed on entitlement lookup errors (never widens Starter Annual from 3 to Studio 30).
      for (let i = 0; i < 4; i += 1) {
        await sql`
          INSERT INTO sites (org_id, name, domain)
          VALUES (${v2OrgId}, ${`Extra Site ${i}`}, ${`extra-${i}-${suffix}.example.test`})
        `;
      }
      // Org now has 6 active products (> legacy 5 limit, < Studio 30 limit)
      const capStudio = await assertWorkspaceCapability(v2OrgId, 'add_product', {
        config: v2Config,
      });
      expect(capStudio.allowed).toBe(true);
      expect(capStudio.usage.plan_name).toBe('Studio');
      expect(capStudio.usage.product_limit).toBe(30);

      // Starter Annual at 3/3 products: blocked at 3, and DB lookup failure throws (fail-closed)
      const starterAnnualOrgId = `org_starter_annual_${suffix}`;
      const starterAnnualCusId = `cus_starter_annual_${suffix}`;
      const starterAnnualSubId = `sub_starter_annual_${suffix}`;
      try {
        await sql`
          INSERT INTO organization (id, name, slug, created_at)
          VALUES (${starterAnnualOrgId}, 'Starter Annual Org', ${starterAnnualOrgId}, now())
        `;
        const [saSite1] = await sql<{ id: number }[]>`
          INSERT INTO sites (org_id, name, domain)
          VALUES (${starterAnnualOrgId}, 'SA 1', ${`sa1-${suffix}.example.test`})
          RETURNING id
        `;
        await sql`
          INSERT INTO sites (org_id, name, domain)
          VALUES
            (${starterAnnualOrgId}, 'SA 2', ${`sa2-${suffix}.example.test`}),
            (${starterAnnualOrgId}, 'SA 3', ${`sa3-${suffix}.example.test`})
        `;
        await sql`
          INSERT INTO platform_billing_customers (org_id, stripe_customer_id, billing_email)
          VALUES (${starterAnnualOrgId}, ${starterAnnualCusId}, 'sa@example.test')
        `;
        const saStripe = {
          subscriptions: {
            retrieve: async () =>
              subscription(
                {
                  metadata: {
                    arcops_site_id: String(saSite1.id),
                    arcops_org_id: starterAnnualOrgId,
                    arcops_plan_code: 'cloud_v2_monthly',
                    arcops_plan_tier: 'starter_v2',
                    arcops_interval: 'year',
                  },
                  items: {
                    object: 'list',
                    data: [
                      {
                        ...subscription().items.data[0]!,
                        price: {
                          id: 'price_starter_v2_y',
                          object: 'price',
                          active: true,
                          currency: 'usd',
                          livemode: false,
                          type: 'recurring',
                          unit_amount: 18_000,
                          recurring: { interval: 'year', interval_count: 1 },
                        },
                      },
                    ],
                    has_more: false,
                    url: '/v1/subscription_items',
                  },
                },
                {
                  siteId: saSite1.id,
                  orgId: starterAnnualOrgId,
                  customerId: starterAnnualCusId,
                  subscriptionId: starterAnnualSubId,
                },
              ),
          },
        } as unknown as Stripe;
        await processPlatformBillingEvent({
          event: event(
            'customer.subscription.created',
            `evt_sa_yr_${suffix}`,
            Math.floor(Date.now() / 1_000),
            starterAnnualSubId,
          ),
          payload: {},
          stripe: saStripe,
          config: v2Config,
        });
        const capStarterAnnual = await assertWorkspaceCapability(
          starterAnnualOrgId,
          'add_product',
          { config: v2Config },
        );
        expect(capStarterAnnual.allowed).toBe(false);
        if (!capStarterAnnual.allowed) {
          expect(capStarterAnnual.code).toBe('product_limit_reached');
          expect(capStarterAnnual.usage.plan_name).toBe('Starter');
          expect(capStarterAnnual.usage.product_limit).toBe(3);
        }
        await expect(
          assertWorkspaceCapability(starterAnnualOrgId, 'add_product', {
            config: v2Config,
            resolveOrgV2PriceFn: async () => {
              throw new Error('simulated_entitlement_db_failure');
            },
          }),
        ).rejects.toThrow('simulated_entitlement_db_failure');
      } finally {
        await sql`DELETE FROM platform_billing_events WHERE org_id = ${starterAnnualOrgId}`;
        await sql`DELETE FROM platform_product_entitlements WHERE org_id = ${starterAnnualOrgId}`;
        await sql`DELETE FROM platform_billing_customers WHERE org_id = ${starterAnnualOrgId}`;
        await sql`DELETE FROM sites WHERE org_id = ${starterAnnualOrgId}`;
        await sql`DELETE FROM organization WHERE id = ${starterAnnualOrgId}`;
      }

      // 7. Legacy $29/mo Starter grandfathered subscription preserves $29 display price (2900 cents) and 3-product Starter limit
      const legacyStarterOrgId = `org_legacy_starter_${suffix}`;
      const legacyStarterCusId = `cus_legacy_starter_${suffix}`;
      const legacyStarterSubId = `sub_legacy_starter_${suffix}`;
      try {
        await sql`
          INSERT INTO organization (id, name, slug, created_at)
          VALUES (${legacyStarterOrgId}, 'Legacy Starter Org', ${legacyStarterOrgId}, now())
        `;
        const [lsSite1] = await sql<{ id: number }[]>`
          INSERT INTO sites (org_id, name, domain)
          VALUES (${legacyStarterOrgId}, 'LS 1', ${`ls1-${suffix}.example.test`})
          RETURNING id
        `;
        await sql`
          INSERT INTO sites (org_id, name, domain)
          VALUES
            (${legacyStarterOrgId}, 'LS 2', ${`ls2-${suffix}.example.test`}),
            (${legacyStarterOrgId}, 'LS 3', ${`ls3-${suffix}.example.test`})
        `;
        await sql`
          INSERT INTO platform_billing_customers (org_id, stripe_customer_id, billing_email)
          VALUES (${legacyStarterOrgId}, ${legacyStarterCusId}, 'ls@example.test')
        `;
        const legacyStarterConfig: PlatformBillingConfig = {
          ...v2Config,
          legacyStarterV2MonthlyPriceIds: ['price_starter_v2_legacy_29'],
        };
        process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_LEGACY_MONTHLY = 'price_starter_v2_legacy_29';
        const lsStripe = {
          subscriptions: {
            retrieve: async () =>
              subscription(
                {
                  metadata: {
                    arcops_site_id: String(lsSite1.id),
                    arcops_org_id: legacyStarterOrgId,
                    arcops_plan_code: 'cloud_v2_monthly',
                  },
                  items: {
                    object: 'list',
                    data: [
                      {
                        ...subscription().items.data[0]!,
                        price: {
                          id: 'price_starter_v2_legacy_29',
                          object: 'price',
                          active: false,
                          currency: 'usd',
                          livemode: false,
                          type: 'recurring',
                          unit_amount: 2_900,
                          recurring: { interval: 'month', interval_count: 1 },
                        },
                      },
                    ],
                    has_more: false,
                    url: '/v1/subscription_items',
                  },
                },
                {
                  siteId: lsSite1.id,
                  orgId: legacyStarterOrgId,
                  customerId: legacyStarterCusId,
                  subscriptionId: legacyStarterSubId,
                },
              ),
          },
        } as unknown as Stripe;
        const lsEvt = event(
          'customer.subscription.created',
          `evt_ls29_${suffix}`,
          Math.floor(Date.now() / 1_000),
          legacyStarterSubId,
        );
        await processPlatformBillingEvent({
          event: lsEvt,
          payload: {},
          stripe: lsStripe,
          config: legacyStarterConfig,
        });
        const lsView = await readPlatformBillingView(legacyStarterOrgId, lsSite1.id);
        expect(lsView.v2?.active_tier).toBe('starter_v2');
        expect(lsView.workspace_usage?.plan_name).toBe('Starter');
        expect(lsView.workspace_usage?.product_limit).toBe(3);
        expect(lsView.workspace_usage?.plan_price_monthly_cents).toBe(2_900);

        const capStarterAtLimit = await assertWorkspaceCapability(
          legacyStarterOrgId,
          'add_product',
          { config: legacyStarterConfig },
        );
        expect(capStarterAtLimit.allowed).toBe(false);
        if (!capStarterAtLimit.allowed) {
          expect(capStarterAtLimit.code).toBe('product_limit_reached');
          expect(capStarterAtLimit.usage.product_limit).toBe(3);
        }
      } finally {
        await sql`DELETE FROM platform_billing_events WHERE org_id = ${legacyStarterOrgId}`;
        await sql`DELETE FROM platform_product_entitlements WHERE org_id = ${legacyStarterOrgId}`;
        await sql`DELETE FROM platform_billing_customers WHERE org_id = ${legacyStarterOrgId}`;
        await sql`DELETE FROM sites WHERE org_id = ${legacyStarterOrgId}`;
        await sql`DELETE FROM organization WHERE id = ${legacyStarterOrgId}`;
      }
    } finally {
      process.env = prevEnv;
      await sql`DELETE FROM platform_billing_events WHERE org_id = ${v2OrgId}`;
      await sql`DELETE FROM platform_product_entitlements WHERE org_id = ${v2OrgId}`;
      await sql`DELETE FROM platform_billing_customers WHERE org_id = ${v2OrgId}`;
      await sql`DELETE FROM sites WHERE org_id = ${v2OrgId}`;
      await sql`DELETE FROM organization WHERE id = ${v2OrgId}`;
    }
  });
});
