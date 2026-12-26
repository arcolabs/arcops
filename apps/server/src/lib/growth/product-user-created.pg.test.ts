// product.user.created emission (issue #81) — real Postgres invariants.
//
// The canonical product_users first-insert boundary is upsertProductIdentity;
// every caller (browser identify, tracked events with explicit identity,
// Stripe metadata handoff, PostHog ingest, trusted API upsert) funnels
// through it. These tests prove the outbound event contract on a real DB:
//   * exactly one event on first insert, expanded to matching endpoints
//   * zero events on repeated identify (idempotent)
//   * identity row + event commit/roll back atomically
//   * no cross-tenant delivery: site ownership resolves the org
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql as drizzleSql } from 'drizzle-orm';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('product.user.created — first-identify emission via the shared outbox', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let db: typeof import('@/db/client').db;
  let upsertProductIdentity: typeof import('./identity').upsertProductIdentity;
  let renderLarkCard: typeof import('@/lib/events/render/lark').renderLarkCard;
  const ORG_A = 'org-puc-a';
  const ORG_B = 'org-puc-b';
  let siteA: number;
  let siteB: number;
  const LARK_ALL = 'we_puc_lark_all'; // org A, lark, ['product.*'], all sites
  const WEBHOOK_FILTERED = 'we_puc_wh_filtered'; // org A, site_filter mismatch
  const ORG_B_ALL = 'we_puc_b_all'; // org B, ['*']

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = 'b'.repeat(64);
    if (!process.env.PROVIDER_FINGERPRINT_KEY)
      process.env.PROVIDER_FINGERPRINT_KEY = 'a'.repeat(64);
    sql = postgres(PG_URL!, { max: 2 });

    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../../db/migrations');
    const files = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG_A}, 'PUC Org A', 'puc-org-a', now()),
             (${ORG_B}, 'PUC Org B', 'puc-org-b', now())
    `;
    const [user] = await sql`
      INSERT INTO users (email, name)
      VALUES ('puc@test.dev', 'PUC Test')
      RETURNING id
    `;
    const sites = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES
        ('puc-a.dev', 'PUC A', ${ORG_A}, ${user.id}),
        ('puc-b.dev', 'PUC B', ${ORG_B}, ${user.id})
      RETURNING id, domain
    `;
    siteA = sites.find((site) => site.domain === 'puc-a.dev')!.id;
    siteB = sites.find((site) => site.domain === 'puc-b.dev')!.id;

    await sql`
      INSERT INTO notification_endpoints
        (endpoint_uid, org_id, transport, name, encrypted_config, enabled_events, site_filter, status)
      VALUES
        (${LARK_ALL}, ${ORG_A}, 'lark', 'Lark all product', 'test-ciphertext',
         ${JSON.stringify(['product.*'])}, NULL, 'active'),
        (${WEBHOOK_FILTERED}, ${ORG_A}, 'webhook', 'Filtered away', 'test-ciphertext',
         ${JSON.stringify(['*'])}, ${JSON.stringify([999999])}, 'active'),
        (${ORG_B_ALL}, ${ORG_B}, 'webhook', 'Org B all', 'test-ciphertext',
         ${JSON.stringify(['*'])}, NULL, 'active')
    `;

    const client = await import('@/db/client');
    db = client.db;
    appClient = (db as any).$client;
    ({ upsertProductIdentity } = await import('./identity'));
    ({ renderLarkCard } = await import('@/lib/events/render/lark'));
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  async function creationEvents(siteId?: number) {
    return siteId === undefined
      ? await sql`
          SELECT id, org_id, site_id, event_type, payload_json, event_uid
          FROM outbound_events
          WHERE event_type = 'product.user.created'
          ORDER BY id
        `
      : await sql`
          SELECT id, org_id, site_id, event_type, payload_json, event_uid
          FROM outbound_events
          WHERE event_type = 'product.user.created' AND site_id = ${siteId}
          ORDER BY id
        `;
  }

  async function deliveriesFor(eventId: number) {
    return sql`
      SELECT ne.endpoint_uid, ne.org_id, ne.transport, ed.status
      FROM event_deliveries ed
      JOIN notification_endpoints ne ON ne.id = ed.endpoint_id
      WHERE ed.event_id = ${eventId}
      ORDER BY ne.endpoint_uid
    `;
  }

  test('first identify emits exactly one product.user.created and expands matching deliveries', async () => {
    await upsertProductIdentity(
      db,
      siteA,
      {
        user: {
          id: 'usr-1',
          email: ' Founder@Example.com ',
          traits: { plan: 'pro', secret: 'must-not-leak' },
        },
        visitor_id: 'visitor-1',
        session_id: 'session-1',
      },
      { trusted: false, allowStripeLink: false },
    );

    const events = await creationEvents(siteA);
    expect(events.length).toBe(1);
    expect(events[0].org_id).toBe(ORG_A);
    expect(events[0].site_id).toBe(siteA);
    // Safe identifiers only: normalized email, first visitor/session ids, site user ordinal.
    // Exact match proves traits/sensitive fields stay out of the payload.
    expect(events[0].payload_json).toEqual({
      external_id: 'usr-1',
      email: 'founder@example.com',
      visitor_id: 'visitor-1',
      session_id: 'session-1',
      site_user_count: 1,
    });

    // Delivery expansion: the org A lark endpoint subscribed to 'product.*'
    // gets one pending row; the site_filter-mismatched org A endpoint and
    // every org B endpoint get none.
    const deliveries = await deliveriesFor(events[0].id);
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]).toMatchObject({
      endpoint_uid: LARK_ALL,
      org_id: ORG_A,
      transport: 'lark',
      status: 'pending',
    });
  });

  test('repeated identify for the same site + external user never re-emits', async () => {
    // Untrusted repeat (browser identify again from another session).
    await upsertProductIdentity(
      db,
      siteA,
      {
        user: { id: 'usr-1', email: 'other@example.com' },
        visitor_id: 'visitor-2',
        session_id: 'session-2',
      },
      { trusted: false, allowStripeLink: false },
    );
    // Trusted repeat (server-side profile update).
    await upsertProductIdentity(
      db,
      siteA,
      {
        user: { id: 'usr-1', email: 'updated@example.com', traits: { plan: 'enterprise' } },
      },
      { trusted: true, allowStripeLink: true },
    );

    const events = await creationEvents(siteA);
    expect(events.length).toBe(1);
    const deliveries = await deliveriesFor(events[0].id);
    expect(deliveries.length).toBe(1);

    // The identity row itself still updated (last_seen / trusted email).
    const [row] = await sql`
      SELECT email, last_seen_at, first_visitor_id
      FROM product_users
      WHERE site_id = ${siteA} AND external_id = 'usr-1'
    `;
    expect(row.email).toBe('updated@example.com');
    // First-touch identifiers are preserved.
    expect(row.first_visitor_id).toBe('visitor-1');
  });

  test('identify without email omits the email field from the payload', async () => {
    await upsertProductIdentity(
      db,
      siteA,
      {
        user: { id: 'usr-no-email' },
        visitor_id: 'visitor-3',
        session_id: 'session-3',
      },
      { trusted: false, allowStripeLink: false },
    );

    const events = await creationEvents(siteA);
    expect(events.length).toBe(2);
    expect(events[1].payload_json).toEqual({
      external_id: 'usr-no-email',
      visitor_id: 'visitor-3',
      session_id: 'session-3',
      site_user_count: 2,
    });
  });

  test('same external id on another org site emits its own event with no cross-tenant delivery', async () => {
    await upsertProductIdentity(
      db,
      siteB,
      {
        user: { id: 'usr-1', email: 'b@example.com' },
        visitor_id: 'visitor-b',
        session_id: 'session-b',
      },
      { trusted: false, allowStripeLink: false },
    );

    const eventsB = await creationEvents(siteB);
    expect(eventsB.length).toBe(1);
    expect(eventsB[0].org_id).toBe(ORG_B);
    expect(eventsB[0].payload_json.external_id).toBe('usr-1');
    expect(eventsB[0].payload_json.site_user_count).toBe(1);

    // Org B event expands only org B endpoints; org A's event deliveries
    // are untouched.
    const deliveries = await deliveriesFor(eventsB[0].id);
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]).toMatchObject({ endpoint_uid: ORG_B_ALL, org_id: ORG_B });

    const eventsA = await creationEvents(siteA);
    const deliveriesA = await deliveriesFor(eventsA[0].id);
    expect(deliveriesA.length).toBe(1);
    expect(deliveriesA[0].org_id).toBe(ORG_A);
  });

  test('identity row and outbound event roll back atomically on transaction failure', async () => {
    let threw = false;
    try {
      await db.transaction(async (tx) => {
        await upsertProductIdentity(
          tx,
          siteA,
          {
            user: { id: 'usr-rollback' },
            visitor_id: 'visitor-r',
            session_id: 'session-r',
          },
          { trusted: false, allowStripeLink: false },
        );
        throw new Error('forced rollback');
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    const users = await sql`
      SELECT id FROM product_users
      WHERE site_id = ${siteA} AND external_id = 'usr-rollback'
    `;
    const events = await sql`
      SELECT oe.id FROM outbound_events oe
      WHERE oe.event_type = 'product.user.created'
        AND oe.payload_json->>'external_id' = 'usr-rollback'
    `;
    expect(users.length).toBe(0);
    expect(events.length).toBe(0);
  });

  test('generic Lark renderer renders the envelope without a special-case card', async () => {
    const [event] = await creationEvents(siteA);
    const [site] = await sql`SELECT id, domain FROM sites WHERE id = ${event.site_id}`;
    const card = renderLarkCard({
      id: event.event_uid,
      type: 'product.user.created',
      api_version: '2026-07-17',
      created_at: new Date(),
      org_id: event.org_id,
      site: { id: site.id, domain: site.domain },
      data: event.payload_json,
    }) as any;

    expect(card).not.toBeNull();
    expect(card.msg_type).toBe('interactive');
    expect(card.card.header.title.content).toContain('product.user.created');
    expect(card.card.header.title.content).toContain('(#1)');
    const facts: string[] = card.card.elements[0].fields.map((field: any) => field.text.content);
    expect(facts).toContain('user_number: #1');
    expect(facts).toContain('external_id: usr-1');
    expect(facts).toContain('email: founder@example.com');
    // plain_text guardrail: payload facts never render as lark_md.
    for (const element of card.card.elements) {
      if (element.tag !== 'div') continue;
      for (const field of element.fields) {
        expect(field.text.tag).toBe('plain_text');
      }
    }
  });

  test('concurrent browser and trusted-API signups with distinct external IDs do not deadlock and receive sequential ordinals', async () => {
    const signups = [
      { id: 'usr-concurrent-1', trusted: false },
      { id: 'usr-concurrent-2', trusted: true },
      { id: 'usr-concurrent-3', trusted: false },
      { id: 'usr-concurrent-4', trusted: true },
    ];
    await Promise.all(
      signups.map((item, idx) =>
        db.transaction(async (tx) => {
          if (item.trusted) {
            await tx.execute(drizzleSql`
              SELECT id FROM sites
              WHERE id = ${siteA} AND org_id = ${ORG_A}
              FOR UPDATE
            `);
          }
          await upsertProductIdentity(
            tx,
            siteA,
            {
              user: { id: item.id, email: `${item.id}@example.com` },
              visitor_id: `visitor-c-${idx}`,
              session_id: `session-c-${idx}`,
            },
            { trusted: item.trusted, allowStripeLink: item.trusted },
          );
        }),
      ),
    );

    const concurrentIds = signups.map((s) => s.id);
    const events = await creationEvents(siteA);
    const concurrentEvents = events.filter((e: any) =>
      concurrentIds.includes(e.payload_json.external_id),
    );
    expect(concurrentEvents.length).toBe(4);
    const ordinals = concurrentEvents
      .map((e: any) => e.payload_json.site_user_count)
      .sort((a: number, b: number) => a - b);
    expect(ordinals).toEqual([3, 4, 5, 6]);
  });

  test('multi-customer backfill transaction overlapping a browser signup for a later user in the same page does not deadlock', async () => {
    let releaseAfterFirstCustomer!: () => void;
    const firstCustomerInserted = new Promise<void>((resolve) => {
      releaseAfterFirstCustomer = resolve;
    });

    const backfillPageTx = db.transaction(async (tx) => {
      await upsertProductIdentity(
        tx,
        siteA,
        {
          user: { id: 'usr-page-a', email: 'page-a@example.com' },
        },
        { trusted: true, allowStripeLink: false },
      );
      releaseAfterFirstCustomer();
      // Give the concurrent browser signup for usr-page-b a beat to enter its
      // transaction while this backfill page still holds the site advisory lock.
      await new Promise((r) => setTimeout(r, 25));
      await upsertProductIdentity(
        tx,
        siteA,
        {
          user: { id: 'usr-page-b', email: 'page-b@example.com' },
        },
        { trusted: true, allowStripeLink: false },
      );
    });

    const browserSignupTx = (async () => {
      await firstCustomerInserted;
      await db.transaction(async (tx) => {
        await upsertProductIdentity(
          tx,
          siteA,
          {
            user: { id: 'usr-page-b', email: 'page-b@example.com' },
            visitor_id: 'visitor-page-b',
            session_id: 'session-page-b',
          },
          { trusted: false, allowStripeLink: false },
        );
      });
    })();

    await Promise.all([backfillPageTx, browserSignupTx]);

    const events = await creationEvents(siteA);
    const pageEvents = events.filter((e: any) =>
      ['usr-page-a', 'usr-page-b'].includes(e.payload_json.external_id),
    );
    expect(pageEvents.length).toBe(2);
    expect(pageEvents.map((e: any) => e.payload_json.site_user_count)).toEqual([7, 8]);
  });

  test('account-only first customer in a backfill page overlapping a browser signup for the same account does not deadlock', async () => {
    let releaseAfterAccountOnlyCustomer!: () => void;
    const accountOnlyCustomerUpserted = new Promise<void>((resolve) => {
      releaseAfterAccountOnlyCustomer = resolve;
    });

    const backfillPageTx = db.transaction(async (tx) => {
      await upsertProductIdentity(
        tx,
        siteA,
        {
          account: { id: 'acct-page-shared', name: 'Shared Page Account' },
        },
        { trusted: true, allowStripeLink: false },
      );
      releaseAfterAccountOnlyCustomer();
      await new Promise((r) => setTimeout(r, 25));
      await upsertProductIdentity(
        tx,
        siteA,
        {
          user: { id: 'usr-page-after-acct', email: 'after-acct@example.com' },
        },
        { trusted: true, allowStripeLink: false },
      );
    });

    const browserSignupTx = (async () => {
      await accountOnlyCustomerUpserted;
      await db.transaction(async (tx) => {
        await upsertProductIdentity(
          tx,
          siteA,
          {
            user: { id: 'usr-browser-shared-acct', email: 'browser-acct@example.com' },
            account: { id: 'acct-page-shared', name: 'Shared Page Account' },
            visitor_id: 'visitor-shared-acct',
            session_id: 'session-shared-acct',
          },
          { trusted: false, allowStripeLink: false },
        );
      });
    })();

    await Promise.all([backfillPageTx, browserSignupTx]);

    const events = await creationEvents(siteA);
    const matched = events.filter((e: any) =>
      ['usr-page-after-acct', 'usr-browser-shared-acct'].includes(e.payload_json.external_id),
    );
    expect(matched.length).toBe(2);
    expect(
      matched.map((e: any) => e.payload_json.site_user_count).sort((a: number, b: number) => a - b),
    ).toEqual([9, 10]);
  });

  test('Stripe V2 backfill customer page overlapping concurrent bindStripeSite does not deadlock and preserves version check', async () => {
    const prevV2 = process.env.STRIPE_INTEGRATION_V2_ENABLED;
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '1';
    try {
      const { encrypt } = await import('@/lib/crypto');
      const {
        bindStripeSite,
        resolveStripeRuntimeRoute,
        revalidateStripeRuntimeRoute,
        stripeAccountFingerprint,
      } = await import('@/lib/stripe-control-plane');
      const { acquireProductIdentityLock } = await import('./identity');
      const { upsertCustomer } = await import('@/lib/stripe-router');

      const baUserId = 'puc-v2-owner';
      const baEmail = 'puc-v2-owner@test.dev';
      const connectionUid = 'puc-v2-conn';
      const bindingUid = 'puc-v2-binding';
      const fingerprint = stripeAccountFingerprint('acct_pucv2overlap');
      const encryptedApiToken = encrypt('sk_test_puc_v2_overlap');
      const encryptedWebhook = encrypt('whsec_puc_v2_initial');
      if (!encryptedApiToken || !encryptedWebhook) {
        throw new Error('Expected crypto key to encrypt test Stripe V2 credentials.');
      }

      await sql`
        INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${baUserId}, 'PUC V2 Owner', ${baEmail}, true, now(), now())
      `;
      await sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES ('puc-v2-member', ${ORG_A}, ${baUserId}, 'owner', now())
      `;
      const [ownership] = await sql<{ id: number }[]>`
        INSERT INTO stripe_account_ownership
          (provider_account_fingerprint, status, current_claim_version, claim_version)
        VALUES (${fingerprint}, 'claimed', 1, 1)
        RETURNING id
      `;
      await sql`
        INSERT INTO stripe_account_claim_generations
          (ownership_id, claim_version, org_id, active_site_id, status)
        VALUES (${ownership.id}, 1, ${ORG_A}, ${siteA}, 'active')
      `;
      const [connection] = await sql<{ id: number }[]>`
        INSERT INTO stripe_provider_connections
          (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
        VALUES (${connectionUid}, ${ORG_A}, 'api_token', ${encryptedApiToken}, ${fingerprint}, 'active', ${baUserId})
        RETURNING id
      `;
      await sql`
        INSERT INTO stripe_site_bindings
          (binding_uid, org_id, site_id, connection_id, ownership_id, claim_version, encrypted_webhook_secret, status, created_by_user_id)
        VALUES (${bindingUid}, ${ORG_A}, ${siteA}, ${connection.id}, ${ownership.id}, 1, ${encryptedWebhook}, 'active', ${baUserId})
      `;
      await sql`
        INSERT INTO stripe_account_mappings
          (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
        VALUES (${ORG_A}, ${siteA}, ${ownership.id}, 1, 'managed', ${connectionUid}, 'active')
      `;

      const initialRoute = await resolveStripeRuntimeRoute(siteA);
      expect(initialRoute).not.toBeNull();
      expect(initialRoute!.source).toBe('managed');
      if (initialRoute!.source !== 'managed') throw new Error('Expected managed route');
      expect(initialRoute!.bindingVersion).toBe(1);

      let releaseRebind!: () => void;
      const routeRevalidatedInBackfill = new Promise<void>((resolve) => {
        releaseRebind = resolve;
      });

      const backfillTx = db.transaction(async (tx) => {
        await acquireProductIdentityLock(tx, siteA);
        const valid = await revalidateStripeRuntimeRoute(tx, initialRoute!);
        expect(valid).toBe(true);
        releaseRebind();
        // Give concurrent bindStripeSite a beat to request the site/binding locks
        // while this backfill page tx finishes writing customer + identity rows.
        await new Promise((r) => setTimeout(r, 25));
        const res = await upsertCustomer(
          tx,
          siteA,
          {
            id: 'cus_v2_bind_overlap',
            email: 'v2-overlap@example.com',
            created: 1700000000,
            metadata: {
              app: 'puc-a',
              arcops_user_id: 'usr-v2-bind-overlap',
            },
          } as any,
          null,
        );
        expect(res.applied).toBe(true);
      });

      const rebindTx = (async () => {
        await routeRevalidatedInBackfill;
        return bindStripeSite({
          orgId: ORG_A,
          siteId: siteA,
          connectionUid,
          webhookSecret: 'whsec_puc_v2_rotated_secret',
          createdByUserId: baUserId,
          actor: {
            userId: null,
            email: baEmail,
          },
        });
      })();

      const [, rotated] = await Promise.all([backfillTx, rebindTx]);
      expect(rotated.bindingUid).toBe(bindingUid);

      const staleValid = await db.transaction((tx) =>
        revalidateStripeRuntimeRoute(tx, initialRoute!),
      );
      expect(staleValid).toBe(false);

      const events = await creationEvents(siteA);
      const overlapEvents = events.filter(
        (e: any) => e.payload_json.external_id === 'usr-v2-bind-overlap',
      );
      expect(overlapEvents.length).toBe(1);
      expect(overlapEvents[0].payload_json.site_user_count).toBe(11);

      const { prepareStripeClaimTransfer, disconnectStripeSite } =
        await import('@/lib/stripe-control-plane');
      const raceOutcomes = await Promise.allSettled([
        prepareStripeClaimTransfer({
          ownershipId: ownership.id,
          sourceOrgId: ORG_A,
          actor: {
            userId: null,
            baUserId,
            email: baEmail,
            platformAdmin: false,
          },
        }),
        disconnectStripeSite({
          orgId: ORG_A,
          siteId: siteA,
          actor: {
            userId: null,
            email: baEmail,
          },
        }),
      ]);
      // Neither transaction may abort with a Postgres deadlock (40P01); at least
      // one succeeds and the binding ends disabled, and any rejection must be
      // the expected domain error rather than an uncaught DB failure.
      const extractSqlState = (err: unknown): string | null => {
        let cur: any = err;
        while (cur && typeof cur === 'object') {
          if (typeof cur.code === 'string' && /^[0-9A-Z]{5}$/.test(cur.code)) {
            return cur.code;
          }
          cur = cur.cause;
        }
        return null;
      };
      const fulfilled = raceOutcomes.filter((r) => r.status === 'fulfilled');
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      for (const outcome of raceOutcomes) {
        if (outcome.status === 'rejected') {
          expect(extractSqlState(outcome.reason)).not.toBe('40P01');
          expect((outcome.reason as any)?.name).toBe('StripeControlPlaneError');
          expect([
            'stripe_account_unavailable',
            'site_binding_invalid',
            'provider_binding_retired',
          ]).toContain((outcome.reason as any)?.code);
        }
      }
      const [finalBinding] = await sql<{ status: string }[]>`
        SELECT status FROM stripe_site_bindings WHERE binding_uid = ${bindingUid}
      `;
      expect(finalBinding?.status).toBe('disabled');

      const prevAdminIds = process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS;
      process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS = 'puc-v2-platform-admin';
      try {
        const {
          recordLegacyStripeObservations,
          createStripeClaimIntent,
          stripeClaimCandidateSetDigest,
        } = await import('@/lib/stripe-control-plane');
        await sql`
          INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
          VALUES ('puc-v2-platform-admin', 'PUC Platform Admin', 'puc-platform@test.dev', true, now(), now())
        `;
        const conflictFp = stripeAccountFingerprint('acct_pucv2conflict');
        const [conflictOwnership] = await sql<{ id: number }[]>`
          INSERT INTO stripe_account_ownership
            (provider_account_fingerprint, status, current_claim_version, claim_version)
          VALUES (${conflictFp}, 'conflict', NULL, 2)
          RETURNING id
        `;
        const [candA] = await sql<{ id: number }[]>`
          INSERT INTO stripe_account_claim_candidates
            (ownership_id, org_id, site_id, source_kind, source_uid, observed_claim_version, status)
          VALUES (${conflictOwnership.id}, ${ORG_A}, ${siteA}, 'legacy', ${`legacy-site-${siteA}`}, 2, 'pending')
          RETURNING id
        `;
        const [candB] = await sql<{ id: number }[]>`
          INSERT INTO stripe_account_claim_candidates
            (ownership_id, org_id, site_id, source_kind, source_uid, observed_claim_version, status)
          VALUES (${conflictOwnership.id}, ${ORG_B}, ${siteB}, 'legacy', ${`legacy-site-${siteB}`}, 2, 'pending')
          RETURNING id
        `;
        const digest = stripeClaimCandidateSetDigest([
          { id: candA.id, orgId: ORG_A, observedClaimVersion: 2 },
          { id: candB.id, orgId: ORG_B, observedClaimVersion: 2 },
        ]);
        const [preflightRes, intentRes] = await Promise.all([
          recordLegacyStripeObservations([
            {
              orgId: ORG_A,
              siteId: siteA,
              sourceUid: `legacy-site-${siteA}`,
              providerAccountFingerprint: conflictFp,
              actor: {
                userId: null,
                baUserId,
                email: baEmail,
                platformAdmin: false,
              },
            },
          ]),
          createStripeClaimIntent({
            ownershipId: conflictOwnership.id,
            mode: 'resolve_conflict',
            expectedClaimVersion: 2,
            targetOrgId: ORG_A,
            targetSiteId: siteA,
            targetCandidateId: candA.id,
            candidateSetDigest: digest,
            expiresAt: new Date(Date.now() + 10 * 60_000),
            targetToken: 'conflict-target-token-123456',
            platformToken: 'conflict-platform-token-123456',
            candidateConfirmations: [
              { orgId: ORG_A, candidateId: candA.id, token: 'conflict-cand-a-token-123456' },
              { orgId: ORG_B, candidateId: candB.id, token: 'conflict-cand-b-token-123456' },
            ],
            actor: {
              userId: null,
              baUserId: 'puc-v2-platform-admin',
              email: 'puc-platform@test.dev',
              platformAdmin: true,
            },
          }),
        ]);
        expect(preflightRes).toEqual(['conflict']);
        expect(intentRes.intentUid).toMatch(/^stripe_intent_/);
      } finally {
        if (prevAdminIds === undefined) delete process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS;
        else process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS = prevAdminIds;
      }

      const [siteA2Row] = await sql<{ id: number }[]>`
        INSERT INTO sites (domain, name, org_id)
        VALUES ('puc-a2.dev', 'PUC A2', ${ORG_A})
        RETURNING id
      `;
      const siteA2 = siteA2Row.id;
      const fp2 = stripeAccountFingerprint('acct_pucv2twosites');
      const connUid2 = 'puc-v2-conn-2';
      const bindingUid2 = 'puc-v2-binding-2';
      const [ow2] = await sql<{ id: number }[]>`
        INSERT INTO stripe_account_ownership
          (provider_account_fingerprint, status, current_claim_version, claim_version)
        VALUES (${fp2}, 'claimed', 1, 1)
        RETURNING id
      `;
      await sql`
        INSERT INTO stripe_account_claim_generations
          (ownership_id, claim_version, org_id, active_site_id, status)
        VALUES (${ow2.id}, 1, ${ORG_A}, ${siteA}, 'active')
      `;
      const [conn2] = await sql<{ id: number }[]>`
        INSERT INTO stripe_provider_connections
          (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
        VALUES (${connUid2}, ${ORG_A}, 'api_token', ${encryptedApiToken}, ${fp2}, 'active', ${baUserId})
        RETURNING id
      `;
      await sql`
        INSERT INTO stripe_site_bindings
          (binding_uid, org_id, site_id, connection_id, ownership_id, claim_version, encrypted_webhook_secret, status, created_by_user_id)
        VALUES (${bindingUid2}, ${ORG_A}, ${siteA}, ${conn2.id}, ${ow2.id}, 1, ${encryptedWebhook}, 'active', ${baUserId})
      `;
      await sql`
        INSERT INTO stripe_account_mappings
          (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
        VALUES (${ORG_A}, ${siteA}, ${ow2.id}, 1, 'managed', ${connUid2}, 'active')
      `;

      // Non-customer Stripe V2 route revalidation (e.g. invoice webhook) must not
      // hold the signup advisory lock or block concurrent browser signups.
      const activeRoute2 = await resolveStripeRuntimeRoute(siteA);
      expect(activeRoute2?.source).toBe('managed');
      let releaseInvoice!: () => void;
      const invoiceHeld = new Promise<void>((resolve) => {
        releaseInvoice = resolve;
      });
      let markSignupDone!: () => void;
      const signupDone = new Promise<void>((resolve) => {
        markSignupDone = resolve;
      });
      await Promise.all([
        db.transaction(async (tx) => {
          const valid = await revalidateStripeRuntimeRoute(tx, activeRoute2!);
          expect(valid).toBe(true);
          releaseInvoice();
          await signupDone;
        }),
        (async () => {
          await invoiceHeld;
          await db.transaction(async (tx) => {
            await upsertProductIdentity(
              tx,
              siteA,
              {
                user: { id: 'usr-not-blocked-by-invoice', email: 'unblocked@example.com' },
                visitor_id: 'visitor-unblocked',
                session_id: 'session-unblocked',
              },
              { trusted: false, allowStripeLink: false },
            );
          });
          markSignupDone();
        })(),
      ]);
      const unblockedEvents = (await creationEvents(siteA)).filter(
        (e: any) => e.payload_json.external_id === 'usr-not-blocked-by-invoice',
      );
      expect(unblockedEvents.length).toBe(1);
      expect(unblockedEvents[0].payload_json.site_user_count).toBe(12);

      // Same-org two-site + same-connection concurrency: prepareStripeClaimTransfer
      // on siteA overlapping bindStripeSite on siteA2 must never deadlock.
      const [prepOutcome, bindOutcome] = await Promise.allSettled([
        prepareStripeClaimTransfer({
          ownershipId: ow2.id,
          sourceOrgId: ORG_A,
          actor: {
            userId: null,
            baUserId,
            email: baEmail,
            platformAdmin: false,
          },
        }),
        bindStripeSite({
          orgId: ORG_A,
          siteId: siteA2,
          connectionUid: connUid2,
          webhookSecret: 'whsec_site_a2_concurrent_1234',
          createdByUserId: baUserId,
          actor: {
            userId: null,
            email: baEmail,
          },
        }),
      ]);
      expect(prepOutcome.status).toBe('fulfilled');
      if (prepOutcome.status === 'fulfilled') {
        expect(prepOutcome.value.prepared).toBe(true);
      }
      expect(bindOutcome.status).toBe('rejected');
      if (bindOutcome.status === 'rejected') {
        expect(extractSqlState(bindOutcome.reason)).not.toBe('40P01');
        expect((bindOutcome.reason as any)?.name).toBe('StripeControlPlaneError');
        expect(['site_binding_invalid', 'stripe_account_unavailable']).toContain(
          (bindOutcome.reason as any)?.code,
        );
      }
      const [disabledBinding2] = await sql<{ status: string }[]>`
        SELECT status FROM stripe_site_bindings WHERE binding_uid = ${bindingUid2}
      `;
      expect(disabledBinding2?.status).toBe('disabled');
      const siteA2Bindings = await sql<{ id: number }[]>`
        SELECT id FROM stripe_site_bindings WHERE site_id = ${siteA2} AND status = 'active'
      `;
      expect(siteA2Bindings.length).toBe(0);
    } finally {
      if (prevV2 === undefined) delete process.env.STRIPE_INTEGRATION_V2_ENABLED;
      else process.env.STRIPE_INTEGRATION_V2_ENABLED = prevV2;
    }
  });
  describe('server-authoritative signups (issue #515)', () => {
    let siteS: number;
    const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    const DAY = 24 * 60 * 60 * 1000;

    beforeAll(async () => {
      const [owner] = await sql`SELECT id FROM users WHERE email = 'puc@test.dev'`;
      const [site] = await sql`
        INSERT INTO sites (domain, name, org_id, user_id)
        VALUES ('puc-server.dev', 'PUC Server', ${ORG_A}, ${owner.id})
        RETURNING id
      `;
      siteS = site.id;
    });

    async function trusted(id: string, signedUpAt?: string) {
      await db.transaction((tx) =>
        upsertProductIdentity(
          tx,
          siteS,
          {
            user: {
              id,
              email: `${id}@example.com`,
              ...(signedUpAt ? { signed_up_at: signedUpAt } : {}),
            },
          },
          { trusted: true, allowStripeLink: true },
        ),
      );
    }

    async function browser(id: string) {
      await db.transaction((tx) =>
        upsertProductIdentity(
          tx,
          siteS,
          { user: { id, email: `${id}@example.com` }, visitor_id: `v-${id}` },
          { trusted: false, allowStripeLink: false },
        ),
      );
    }

    test('backfilled accounts with old signup dates never announce', async () => {
      await trusted('old-1', iso(400 * DAY));
      await trusted('old-2', iso(300 * DAY));
      await trusted('old-3', iso(10 * DAY));
      expect((await creationEvents(siteS)).length).toBe(0);
      const [row] = await sql`
        SELECT count(*)::int AS n FROM product_users
        WHERE site_id = ${siteS} AND signed_up_at IS NOT NULL
      `;
      expect(row.n).toBe(3);
    });

    test('a returning user first seen by the browser does not announce', async () => {
      await browser('old-1');
      await browser('never-reported-by-server');
      expect((await creationEvents(siteS)).length).toBe(0);
    });

    test('a fresh server-reported signup announces once with its rank by signup time', async () => {
      await trusted('new-1', iso(60 * 1000));
      await trusted('new-1', iso(60 * 1000));
      await browser('new-1');
      const events = await creationEvents(siteS);
      expect(events.length).toBe(1);
      expect(events[0].payload_json.external_id).toBe('new-1');
      // Three backfilled accounts precede it; the browser-only row is not counted.
      expect(events[0].payload_json.site_user_count).toBe(4);
      expect(typeof events[0].payload_json.signed_up_at).toBe('string');
    });

    test('browser identify arriving before the server report still announces exactly once', async () => {
      await browser('new-2');
      expect(
        (await creationEvents(siteS)).filter((e: any) => e.payload_json.external_id === 'new-2'),
      ).toHaveLength(0);
      await trusted('new-2', iso(30 * 1000));
      const events = (await creationEvents(siteS)).filter(
        (e: any) => e.payload_json.external_id === 'new-2',
      );
      expect(events).toHaveLength(1);
      expect(events[0].payload_json.site_user_count).toBe(5);
    });

    test('trusted calls without signed_up_at (Stripe or payment handoffs) never announce', async () => {
      await trusted('payer-without-signup-date');
      expect(
        (await creationEvents(siteS)).filter(
          (e: any) => e.payload_json.external_id === 'payer-without-signup-date',
        ),
      ).toHaveLength(0);
    });

    test('a late report outside the announce window is recorded but silent', async () => {
      await trusted('late-1', iso(4 * DAY));
      expect(
        (await creationEvents(siteS)).filter((e: any) => e.payload_json.external_id === 'late-1'),
      ).toHaveLength(0);
      const [row] = await sql`
        SELECT signed_up_at FROM product_users WHERE site_id = ${siteS} AND external_id = 'late-1'
      `;
      expect(row.signed_up_at).not.toBeNull();
    });

    test('out-of-order reports still get unique, sequential numbers', async () => {
      await trusted('order-later', iso(10 * 1000));
      await trusted('order-earlier', iso(20 * 1000));
      const numbers = (await creationEvents(siteS))
        .filter((e: any) => String(e.payload_json.external_id).startsWith('order-'))
        .map((e: any) => e.payload_json.site_user_count);
      expect(numbers).toHaveLength(2);
      expect(new Set(numbers).size).toBe(2);
      expect(numbers[1]).toBe(numbers[0] + 1);
    });

    test('a user announced under the legacy model is not announced again after the switch', async () => {
      const [owner] = await sql`SELECT id FROM users WHERE email = 'puc@test.dev'`;
      const [site] = await sql`
        INSERT INTO sites (domain, name, org_id, user_id)
        VALUES ('puc-switch.dev', 'PUC Switch', ${ORG_A}, ${owner.id})
        RETURNING id
      `;
      const siteT = site.id as number;
      const call = (id: string, trustedCall: boolean, signedUpAt?: string) =>
        db.transaction((tx) =>
          upsertProductIdentity(
            tx,
            siteT,
            { user: { id, ...(signedUpAt ? { signed_up_at: signedUpAt } : {}) } },
            { trusted: trustedCall, allowStripeLink: false },
          ),
        );
      await call('switch-user', false);
      expect(await creationEvents(siteT)).toHaveLength(1);
      await call('switch-user', true, iso(60 * 60 * 1000));
      expect(await creationEvents(siteT)).toHaveLength(1);
    });

    test('a signup reported with a future timestamp is clamped and still announced', async () => {
      await trusted('future-1', new Date(Date.now() + 60 * 60 * 1000).toISOString());
      const events = (await creationEvents(siteS)).filter(
        (e: any) => e.payload_json.external_id === 'future-1',
      );
      expect(events).toHaveLength(1);
      expect(new Date(events[0].payload_json.signed_up_at).getTime()).toBeLessThanOrEqual(
        Date.now(),
      );
    });

    test('the browser path cannot set signed_up_at', async () => {
      await db.transaction((tx) =>
        upsertProductIdentity(
          tx,
          siteS,
          { user: { id: 'browser-claim', signed_up_at: iso(1000) } as any },
          { trusted: false, allowStripeLink: false },
        ),
      );
      const [row] = await sql`
        SELECT signed_up_at FROM product_users
        WHERE site_id = ${siteS} AND external_id = 'browser-claim'
      `;
      expect(row.signed_up_at).toBeNull();
    });
  });
});
