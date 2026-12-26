// Stripe v2 control-plane acceptance tests.
//
// These tests deliberately use a real Postgres schema. The claim ledger is a
// concurrency boundary, so mock repositories cannot prove the advisory-lock,
// row-lock, unique-reservation, and tombstone invariants.
//
// Run alone with:
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/stripe-control-plane.pg.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import Stripe from 'stripe';
import { currentCiphertextKeyId, encrypt } from '@/lib/crypto';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('Stripe v2 control-plane - real Postgres state machine', () => {
  let sql: postgres.Sql;
  let db: (typeof import('@/lib/db/tenant'))['systemDb'];
  let lib: typeof import('@/lib/stripe-control-plane');

  const SOURCE_ORG = 'stripe-s5-source-org';
  const TARGET_ORG = 'stripe-s5-target-org';
  const SOURCE_USER = 'stripe-s5-source-user';
  const TARGET_USER = 'stripe-s5-target-user';
  const PLATFORM_USER = 'stripe-s5-platform-user';
  const NON_ADMIN_USER = 'stripe-s5-member-user';
  const SOURCE_EMAIL = 'stripe-s5-source@test.dev';
  const TARGET_EMAIL = 'stripe-s5-target@test.dev';
  const PLATFORM_EMAIL = 'stripe-s5-platform@test.dev';
  const NON_ADMIN_EMAIL = 'stripe-s5-member@test.dev';
  const SOURCE_SITE = 9501;
  const TARGET_SITE = 9502;
  const CONFLICT_SOURCE_SITE = 9503;
  const CONFLICT_TARGET_SITE = 9504;
  const TOMBSTONE_SITE = 9505;
  const FINGERPRINT = createHmac('sha256', 'a'.repeat(64))
    .update('stripe:acct_s5transfer')
    .digest('hex');

  const sourceActor = () => ({
    userId: null,
    baUserId: SOURCE_USER,
    email: SOURCE_EMAIL,
    platformAdmin: false,
  });
  const targetActor = () => ({
    userId: null,
    baUserId: TARGET_USER,
    email: TARGET_EMAIL,
    platformAdmin: false,
  });
  const platformActor = () => ({
    userId: null,
    baUserId: PLATFORM_USER,
    email: PLATFORM_EMAIL,
    platformAdmin: true,
  });

  async function applyMigrations() {
    const dir = path.join(import.meta.dir, '../db/migrations');
    for (const file of readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
  }

  async function seed() {
    await sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        (${SOURCE_ORG}, 'Stripe S5 Source', 'stripe-s5-source', now()),
        (${TARGET_ORG}, 'Stripe S5 Target', 'stripe-s5-target', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES
        (${SOURCE_USER}, 'Stripe S5 Source', ${SOURCE_EMAIL}, true, now(), now()),
        (${TARGET_USER}, 'Stripe S5 Target', ${TARGET_EMAIL}, true, now(), now()),
        (${PLATFORM_USER}, 'Stripe S5 Platform', ${PLATFORM_EMAIL}, true, now(), now()),
        (${NON_ADMIN_USER}, 'Stripe S5 Member', ${NON_ADMIN_EMAIL}, true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        ('stripe-s5-source-member', ${SOURCE_ORG}, ${SOURCE_USER}, 'owner', now()),
        ('stripe-s5-source-member-2', ${SOURCE_ORG}, ${NON_ADMIN_USER}, 'member', now()),
        ('stripe-s5-target-member', ${TARGET_ORG}, ${TARGET_USER}, 'owner', now())
    `;
    await sql`
      INSERT INTO sites (id, org_id, domain, name)
      VALUES
        (${SOURCE_SITE}, ${SOURCE_ORG}, 'stripe-s5-source.test', 'Stripe S5 Source'),
        (${TARGET_SITE}, ${TARGET_ORG}, 'stripe-s5-target.test', 'Stripe S5 Target'),
        (${CONFLICT_SOURCE_SITE}, ${SOURCE_ORG}, 'stripe-s5-conflict-source.test', 'Stripe S5 Conflict Source'),
        (${CONFLICT_TARGET_SITE}, ${TARGET_ORG}, 'stripe-s5-conflict-target.test', 'Stripe S5 Conflict Target'),
        (${TOMBSTONE_SITE}, ${TARGET_ORG}, 'stripe-s5-tombstone.test', 'Stripe S5 Tombstone')
    `;

    const [ownership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${FINGERPRINT}, 'claimed', 1, 1)
      RETURNING id
    `;
    await sql`
      INSERT INTO stripe_account_claim_generations
        (ownership_id, claim_version, org_id, active_site_id, status)
      VALUES (${ownership.id}, 1, ${SOURCE_ORG}, ${SOURCE_SITE}, 'active')
    `;
    const [sourceConnection] = await sql<{ id: number }[]>`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
      VALUES ('stripe-s5-source-connection', ${SOURCE_ORG}, 'api_token', 'source-ciphertext', ${FINGERPRINT}, 'active', ${SOURCE_USER})
      RETURNING id
    `;
    await sql`
      INSERT INTO stripe_site_bindings
        (binding_uid, org_id, site_id, connection_id, ownership_id, claim_version, encrypted_webhook_secret, status, created_by_user_id)
      VALUES ('stripe-s5-source-binding', ${SOURCE_ORG}, ${SOURCE_SITE}, ${sourceConnection.id}, ${ownership.id}, 1, 'source-webhook-ciphertext', 'active', ${SOURCE_USER})
    `;
    await sql`
      INSERT INTO stripe_account_mappings
        (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
      VALUES (${SOURCE_ORG}, ${SOURCE_SITE}, ${ownership.id}, 1, 'managed', 'stripe-s5-source-connection', 'active')
    `;
    return ownership.id;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY = 'b'.repeat(64);
    process.env.PROVIDER_FINGERPRINT_KEY = 'a'.repeat(64);
    process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS = PLATFORM_USER;
    sql = postgres(PG_URL!, { max: 8, prepare: false });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await applyMigrations();
    await seed();
    db = (await import('@/lib/db/tenant')).systemDb;
    lib = await import('@/lib/stripe-control-plane');
  }, 30_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('revalidates an exported preflight write against the live BA membership', async () => {
    await expect(
      lib.recordLegacyStripeObservations([
        {
          orgId: SOURCE_ORG,
          siteId: SOURCE_SITE,
          sourceUid: 'legacy-site-preflight-member',
          providerAccountFingerprint: 'e'.repeat(64),
          actor: {
            userId: null,
            baUserId: NON_ADMIN_USER,
            email: NON_ADMIN_EMAIL,
            platformAdmin: false,
          },
        },
      ]),
    ).rejects.toMatchObject({ code: 'integration_admin_required' });
    const [candidateCount] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM stripe_account_claim_candidates
      WHERE source_uid = 'legacy-site-preflight-member'
    `;
    expect(candidateCount.count).toBe(0);
  });

  test('migrates a legacy route only for the same Stripe account and retires it atomically', async () => {
    const sameFingerprint = '8'.repeat(64);
    const mismatchFingerprint = '9'.repeat(64);
    const otherFingerprint = 'e'.repeat(64);
    const sameSite = 9506;
    const mismatchSite = 9507;
    await sql`
      INSERT INTO sites (id, org_id, domain, name)
      VALUES
        (${sameSite}, ${SOURCE_ORG}, 'stripe-s5-legacy-same.test', 'Stripe S5 Legacy Same'),
        (${mismatchSite}, ${SOURCE_ORG}, 'stripe-s5-legacy-mismatch.test', 'Stripe S5 Legacy Mismatch')
    `;

    const [sameOwnership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${sameFingerprint}, 'claimed', 1, 1)
      RETURNING id
    `;
    await sql`
      INSERT INTO stripe_account_claim_generations
        (ownership_id, claim_version, org_id, active_site_id, status)
      VALUES (${sameOwnership.id}, 1, ${SOURCE_ORG}, ${sameSite}, 'active')
    `;
    await sql`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
      VALUES ('stripe-s5-legacy-same-connection', ${SOURCE_ORG}, 'api_token', 'same-ciphertext', ${sameFingerprint}, 'active', ${SOURCE_USER})
    `;
    await sql`
      INSERT INTO stripe_account_mappings
        (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
      VALUES (${SOURCE_ORG}, ${sameSite}, ${sameOwnership.id}, 1, 'legacy', ${`legacy-site-${sameSite}`}, 'active')
    `;

    const migrated = await lib.bindStripeSite({
      orgId: SOURCE_ORG,
      siteId: sameSite,
      connectionUid: 'stripe-s5-legacy-same-connection',
      webhookSecret: 'legacy-same-webhook-secret-1234',
      createdByUserId: SOURCE_USER,
      actor: sourceActor(),
    });
    expect(migrated.bindingUid).toMatch(/^stripe_binding_/);
    const sameMappingRows = await sql<{ source_kind: string; status: string }[]>`
      SELECT source_kind, status FROM stripe_account_mappings
      WHERE org_id = ${SOURCE_ORG} AND site_id = ${sameSite}
      ORDER BY source_kind
    `;
    const sameMappings = Array.from(sameMappingRows);
    expect(sameMappings).toEqual([
      { source_kind: 'legacy', status: 'retired' },
      { source_kind: 'managed', status: 'active' },
    ]);

    const [mismatchOwnership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${mismatchFingerprint}, 'claimed', 1, 1)
      RETURNING id
    `;
    await sql`
      INSERT INTO stripe_account_claim_generations
        (ownership_id, claim_version, org_id, active_site_id, status)
      VALUES (${mismatchOwnership.id}, 1, ${SOURCE_ORG}, ${mismatchSite}, 'active')
    `;
    await sql`
      INSERT INTO stripe_account_mappings
        (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
      VALUES (${SOURCE_ORG}, ${mismatchSite}, ${mismatchOwnership.id}, 1, 'legacy', ${`legacy-site-${mismatchSite}`}, 'active')
    `;
    await sql`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
      VALUES ('stripe-s5-legacy-mismatch-connection', ${SOURCE_ORG}, 'api_token', 'mismatch-ciphertext', ${otherFingerprint}, 'active', ${SOURCE_USER})
    `;

    await expect(
      lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: mismatchSite,
        connectionUid: 'stripe-s5-legacy-mismatch-connection',
        webhookSecret: 'legacy-mismatch-webhook-secret-1234',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable', httpStatus: 409 });
    const [mismatchState] = await sql<{ legacy_status: string; managed_count: number }[]>`
      SELECT
        (SELECT status FROM stripe_account_mappings WHERE org_id = ${SOURCE_ORG} AND site_id = ${mismatchSite} AND source_kind = 'legacy') AS legacy_status,
        (SELECT count(*)::int FROM stripe_account_mappings WHERE org_id = ${SOURCE_ORG} AND site_id = ${mismatchSite} AND source_kind = 'managed') AS managed_count
    `;
    expect(mismatchState).toEqual({ legacy_status: 'active', managed_count: 0 });
  });

  test('keeps a managed site on its claimed Stripe account during rebinding', async () => {
    const otherFingerprint = 'f'.repeat(64);
    await lib.bindStripeSite({
      orgId: SOURCE_ORG,
      siteId: SOURCE_SITE,
      connectionUid: 'stripe-s5-source-connection',
      webhookSecret: 'managed-same-account-secret-1234',
      createdByUserId: SOURCE_USER,
      actor: sourceActor(),
    });

    const [otherConnection] = await sql<{ id: number }[]>`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
      VALUES ('stripe-s5-other-account-connection', ${SOURCE_ORG}, 'api_token', 'other-ciphertext', ${otherFingerprint}, 'active', ${SOURCE_USER})
      RETURNING id
    `;

    await expect(
      lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: SOURCE_SITE,
        connectionUid: 'stripe-s5-other-account-connection',
        webhookSecret: 'managed-other-account-secret-1234',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable', httpStatus: 409 });

    const [state] = await sql<
      {
        binding_connection_id: number;
        mapping_status: string;
        ownership_status: string;
        other_ownership_count: number;
      }[]
    >`
      SELECT
        (SELECT connection_id FROM stripe_site_bindings WHERE org_id = ${SOURCE_ORG} AND site_id = ${SOURCE_SITE} AND status = 'active') AS binding_connection_id,
        (SELECT status FROM stripe_account_mappings WHERE org_id = ${SOURCE_ORG} AND site_id = ${SOURCE_SITE} AND source_kind = 'managed' AND status = 'active') AS mapping_status,
        (SELECT status FROM stripe_account_ownership WHERE provider_account_fingerprint = ${FINGERPRINT}) AS ownership_status,
        (SELECT count(*)::int FROM stripe_account_ownership WHERE provider_account_fingerprint = ${otherFingerprint}) AS other_ownership_count
    `;
    expect(state).toEqual({
      binding_connection_id: (
        await sql<{ id: number }[]>`
        SELECT id FROM stripe_provider_connections WHERE connection_uid = 'stripe-s5-source-connection'
      `
      )[0].id,
      mapping_status: 'active',
      ownership_status: 'claimed',
      other_ownership_count: 0,
    });
    expect(otherConnection.id).toBeGreaterThan(0);
  });

  test('serializes managed transfer, rejects stale candidate targeting, and tombstones atomically', async () => {
    const ownershipId = (
      await sql<{ id: number }[]>`
      SELECT id FROM stripe_account_ownership WHERE provider_account_fingerprint = ${FINGERPRINT}
    `
    )[0].id;

    await lib.prepareStripeClaimTransfer({
      ownershipId,
      sourceOrgId: SOURCE_ORG,
      actor: sourceActor(),
    });
    const [prepared] = await sql<
      { binding_status: string; connection_status: string; candidate_status: string }[]
    >`
      SELECT
        (SELECT status FROM stripe_site_bindings WHERE binding_uid = 'stripe-s5-source-binding') AS binding_status,
        (SELECT status FROM stripe_provider_connections WHERE connection_uid = 'stripe-s5-source-connection') AS connection_status,
        (SELECT status FROM stripe_account_claim_candidates WHERE source_uid = 'stripe-s5-source-connection') AS candidate_status
    `;
    expect(prepared).toEqual({
      binding_status: 'disabled',
      connection_status: 'disconnected',
      candidate_status: 'selected',
    });

    const targetConnection = await lib.createStripeTransferCandidateConnection({
      ownershipId,
      orgId: TARGET_ORG,
      siteId: TARGET_SITE,
      apiToken: 'target-api-token-1234',
      createdByUserId: TARGET_USER,
      actor: targetActor(),
      identityProbe: async () => 'acct_s5transfer',
    });

    const candidates = await sql<
      { id: number; org_id: string; observed_claim_version: number; source_uid: string }[]
    >`
      SELECT id, org_id, observed_claim_version, source_uid FROM stripe_account_claim_candidates
      WHERE ownership_id = ${ownershipId} AND status IN ('pending', 'selected')
    `;
    const digest = lib.stripeClaimCandidateSetDigest(
      candidates.map((candidate) => ({
        id: candidate.id,
        orgId: candidate.org_id,
        observedClaimVersion: candidate.observed_claim_version,
      })),
    );
    const sourceCandidate = candidates.find(
      (candidate) => candidate.source_uid === 'stripe-s5-source-connection',
    )!;
    const targetCandidate = candidates.find(
      (candidate) => candidate.source_uid !== 'stripe-s5-source-connection',
    )!;
    const sourceToken = 'source-confirmation-token-1234';
    const targetToken = 'target-confirmation-token-1234';
    const platformToken = 'platform-confirmation-token-1234';
    const targetSecret = 'target-webhook-secret-1234';

    const expiredIntent = await lib.createStripeClaimIntent({
      ownershipId,
      mode: 'transfer',
      expectedClaimVersion: 1,
      sourceOrgId: SOURCE_ORG,
      targetOrgId: TARGET_ORG,
      targetSiteId: TARGET_SITE,
      targetCandidateId: targetCandidate.id,
      candidateSetDigest: digest,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      sourceToken: 'expired-source-confirmation-1234',
      targetToken: 'expired-target-confirmation-1234',
      platformToken: 'expired-platform-confirmation-1234',
      actor: platformActor(),
    });
    await sql`UPDATE stripe_account_claim_intents SET expires_at = now() - interval '1 minute' WHERE intent_uid = ${expiredIntent.intentUid}`;
    await expect(
      lib.confirmStripeClaimIntent({
        intentUid: expiredIntent.intentUid,
        orgId: SOURCE_ORG,
        role: 'source',
        rawToken: 'expired-source-confirmation-1234',
        actor: sourceActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable' });

    await expect(
      lib.createStripeClaimIntent({
        ownershipId,
        mode: 'transfer',
        expectedClaimVersion: 1,
        sourceOrgId: SOURCE_ORG,
        targetOrgId: TARGET_ORG,
        targetSiteId: TARGET_SITE,
        targetCandidateId: sourceCandidate.id,
        candidateSetDigest: digest,
        expiresAt: new Date(Date.now() + 10 * 60_000),
        sourceToken,
        targetToken,
        platformToken,
        actor: platformActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable' });

    const intent = await lib.createStripeClaimIntent({
      ownershipId,
      mode: 'transfer',
      expectedClaimVersion: 1,
      sourceOrgId: SOURCE_ORG,
      targetOrgId: TARGET_ORG,
      targetSiteId: TARGET_SITE,
      targetCandidateId: targetCandidate.id,
      candidateSetDigest: digest,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      sourceToken,
      targetToken,
      platformToken,
      actor: platformActor(),
    });

    const sourceConfirmation = () =>
      lib.confirmStripeClaimIntent({
        intentUid: intent.intentUid,
        orgId: SOURCE_ORG,
        role: 'source',
        rawToken: sourceToken,
        actor: sourceActor(),
      });
    const confirmationResults = await Promise.allSettled([
      sourceConfirmation(),
      sourceConfirmation(),
    ]);
    expect(confirmationResults.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(confirmationResults.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await lib.confirmStripeClaimIntent({
      intentUid: intent.intentUid,
      orgId: TARGET_ORG,
      role: 'target',
      rawToken: targetToken,
      actor: targetActor(),
    });
    await lib.confirmStripeClaimIntent({
      intentUid: intent.intentUid,
      orgId: TARGET_ORG,
      role: 'platform',
      rawToken: platformToken,
      actor: platformActor(),
    });

    // Recreate the source binding after the intent was created. Execution must
    // reject this stale claim rather than silently disabling a new binding.
    await sql`UPDATE stripe_provider_connections SET status = 'active', disconnected_at = NULL WHERE connection_uid = 'stripe-s5-source-connection'`;
    await sql`
      INSERT INTO stripe_site_bindings
        (binding_uid, org_id, site_id, connection_id, ownership_id, claim_version, encrypted_webhook_secret, status, created_by_user_id)
      SELECT 'stripe-s5-recreated-binding', ${SOURCE_ORG}, ${SOURCE_SITE}, id, ${ownershipId}, 1, 'recreated-webhook-ciphertext', 'active', ${SOURCE_USER}
      FROM stripe_provider_connections WHERE connection_uid = 'stripe-s5-source-connection'
    `;
    await expect(
      lib.executeStripeClaimIntent({
        intentUid: intent.intentUid,
        candidateSetDigest: digest,
        targetConnectionUid: targetConnection.connectionUid,
        targetWebhookSecret: targetSecret,
        actor: platformActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable' });
    await sql`UPDATE stripe_site_bindings SET status = 'disabled', binding_version = binding_version + 1, updated_at = now() WHERE binding_uid = 'stripe-s5-recreated-binding'`;
    await sql`UPDATE stripe_provider_connections SET status = 'disconnected', disconnected_at = now() WHERE connection_uid = 'stripe-s5-source-connection'`;

    const executionResults = await Promise.allSettled([
      lib.executeStripeClaimIntent({
        intentUid: intent.intentUid,
        candidateSetDigest: digest,
        targetConnectionUid: targetConnection.connectionUid,
        targetWebhookSecret: targetSecret,
        actor: platformActor(),
      }),
      lib.executeStripeClaimIntent({
        intentUid: intent.intentUid,
        candidateSetDigest: digest,
        targetConnectionUid: targetConnection.connectionUid,
        targetWebhookSecret: targetSecret,
        actor: platformActor(),
      }),
    ]);
    expect(executionResults.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(executionResults.filter((entry) => entry.status === 'rejected')).toHaveLength(1);
    const result = executionResults.find((entry) => entry.status === 'fulfilled')!;
    expect(result.status === 'fulfilled' && result.value.targetSiteId).toBe(TARGET_SITE);
    await expect(
      lib.executeStripeClaimIntent({
        intentUid: intent.intentUid,
        candidateSetDigest: digest,
        targetConnectionUid: targetConnection.connectionUid,
        targetWebhookSecret: targetSecret,
        actor: platformActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable' });

    const [state] = await sql<
      {
        old_mapping: string;
        old_generation: string;
        new_mapping: string;
        new_generation: string;
        target_binding: string;
        ownership_status: string;
      }[]
    >`
      SELECT
        (SELECT status FROM stripe_account_mappings WHERE source_uid = 'stripe-s5-source-connection') AS old_mapping,
        (SELECT status FROM stripe_account_claim_generations WHERE ownership_id = ${ownershipId} AND claim_version = 1) AS old_generation,
        (SELECT status FROM stripe_account_mappings WHERE source_uid = ${targetConnection.connectionUid}) AS new_mapping,
        (SELECT status FROM stripe_account_claim_generations WHERE ownership_id = ${ownershipId} AND claim_version = 2) AS new_generation,
        (SELECT status FROM stripe_site_bindings WHERE site_id = ${TARGET_SITE}) AS target_binding,
        (SELECT status FROM stripe_account_ownership WHERE id = ${ownershipId}) AS ownership_status
    `;
    expect(state).toEqual({
      old_mapping: 'retired',
      old_generation: 'retired',
      new_mapping: 'active',
      new_generation: 'active',
      target_binding: 'active',
      ownership_status: 'claimed',
    });
  });

  test('the mounted webhook boundary verifies before reserving and rejects the old endpoint', async () => {
    const oldFlag = process.env.STRIPE_INTEGRATION_V2_ENABLED;
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '1';
    try {
      const webhookRoute = (await import('@/routes/api/stripe/webhook/$siteId')).Route as any;
      const post = webhookRoute.options.server.handlers.POST;
      const event = JSON.stringify({
        id: 'evt_s5_route_boundary',
        type: 'customer.deleted',
        data: { object: {} },
      });
      const stripe = new Stripe('sk_test_route_fixture');
      const validSignature = await stripe.webhooks.generateTestHeaderStringAsync({
        payload: event,
        secret: 'target-webhook-secret-1234',
      });
      const invoke = async (siteId: number, signature: string) =>
        post({
          request: new Request(`http://localhost/api/stripe/webhook/${siteId}`, {
            method: 'POST',
            headers: { 'stripe-signature': signature, 'content-type': 'application/json' },
            body: event,
          }),
          params: { siteId: String(siteId) },
        });

      const invalid = await invoke(TARGET_SITE, 'bad-signature');
      expect(invalid.status).toBe(404);
      const [beforeValid] = await sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM stripe_webhook_event_reservations WHERE stripe_event_id = 'evt_s5_route_boundary'
      `;
      expect(beforeValid.count).toBe(0);

      const oldEndpoint = await invoke(SOURCE_SITE, validSignature);
      expect(oldEndpoint.status).toBe(404);
      const valid = await invoke(TARGET_SITE, validSignature);
      expect(valid.status).toBe(200);
      const duplicate = await invoke(TARGET_SITE, validSignature);
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toMatchObject({ duplicate: true });
      const [afterValid] = await sql<{ count: number; status: string }[]>`
        SELECT count(*)::int AS count, max(status) AS status
        FROM stripe_webhook_event_reservations WHERE stripe_event_id = 'evt_s5_route_boundary'
      `;
      expect(afterValid).toEqual({ count: 1, status: 'ignored' });
    } finally {
      if (oldFlag === undefined) delete process.env.STRIPE_INTEGRATION_V2_ENABLED;
      else process.env.STRIPE_INTEGRATION_V2_ENABLED = oldFlag;
    }
  });

  test('resolves a conflict only with every candidate and leaves the loser permanently fenced', async () => {
    const [ownership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${'c'.repeat(64)}, 'conflict', NULL, 2) RETURNING id
    `;
    const [sourceCandidate] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_claim_candidates
        (ownership_id, org_id, site_id, source_kind, source_uid, observed_claim_version, status)
      VALUES (${ownership.id}, ${SOURCE_ORG}, ${CONFLICT_SOURCE_SITE}, 'legacy', ${`legacy-site-${CONFLICT_SOURCE_SITE}`}, 2, 'pending')
      RETURNING id
    `;
    const [targetCandidate] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_claim_candidates
        (ownership_id, org_id, site_id, source_kind, source_uid, observed_claim_version, status)
      VALUES (${ownership.id}, ${TARGET_ORG}, ${CONFLICT_TARGET_SITE}, 'legacy', ${`legacy-site-${CONFLICT_TARGET_SITE}`}, 2, 'pending')
      RETURNING id
    `;
    const digest = lib.stripeClaimCandidateSetDigest([
      { id: sourceCandidate.id, orgId: SOURCE_ORG, observedClaimVersion: 2 },
      { id: targetCandidate.id, orgId: TARGET_ORG, observedClaimVersion: 2 },
    ]);
    const sourceToken = 'conflict-source-confirmation-1234';
    const targetToken = 'conflict-target-confirmation-1234';
    const platformToken = 'conflict-platform-confirmation-1234';
    const candidateInputs = [
      { orgId: SOURCE_ORG, candidateId: sourceCandidate.id, token: sourceToken },
      { orgId: TARGET_ORG, candidateId: targetCandidate.id, token: targetToken },
    ];

    await expect(
      lib.createStripeClaimIntent({
        ownershipId: ownership.id,
        mode: 'resolve_conflict',
        expectedClaimVersion: 2,
        targetOrgId: TARGET_ORG,
        targetSiteId: CONFLICT_TARGET_SITE,
        targetCandidateId: sourceCandidate.id,
        candidateSetDigest: digest,
        expiresAt: new Date(Date.now() + 10 * 60_000),
        targetToken,
        platformToken,
        candidateConfirmations: candidateInputs,
        actor: platformActor(),
      }),
    ).rejects.toMatchObject({ code: 'stripe_account_unavailable' });

    const intent = await lib.createStripeClaimIntent({
      ownershipId: ownership.id,
      mode: 'resolve_conflict',
      expectedClaimVersion: 2,
      targetOrgId: TARGET_ORG,
      targetSiteId: CONFLICT_TARGET_SITE,
      targetCandidateId: targetCandidate.id,
      candidateSetDigest: digest,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      targetToken,
      platformToken,
      candidateConfirmations: candidateInputs,
      actor: platformActor(),
    });
    await lib.confirmStripeClaimIntent({
      intentUid: intent.intentUid,
      orgId: SOURCE_ORG,
      role: 'candidate',
      candidateId: sourceCandidate.id,
      rawToken: sourceToken,
      actor: sourceActor(),
    });
    await lib.confirmStripeClaimIntent({
      intentUid: intent.intentUid,
      orgId: TARGET_ORG,
      role: 'candidate',
      candidateId: targetCandidate.id,
      rawToken: targetToken,
      actor: targetActor(),
    });
    await lib.confirmStripeClaimIntent({
      intentUid: intent.intentUid,
      orgId: TARGET_ORG,
      role: 'target',
      rawToken: targetToken,
      actor: targetActor(),
    });
    await lib.confirmStripeClaimIntent({
      intentUid: intent.intentUid,
      orgId: TARGET_ORG,
      role: 'platform',
      rawToken: platformToken,
      actor: platformActor(),
    });
    await lib.executeStripeClaimIntent({
      intentUid: intent.intentUid,
      candidateSetDigest: digest,
      actor: platformActor(),
    });

    const [state] = await sql<
      {
        ownership_status: string;
        current_version: number;
        loser_status: string;
        winner_status: string;
      }[]
    >`
      SELECT
        (SELECT status FROM stripe_account_ownership WHERE id = ${ownership.id}) AS ownership_status,
        (SELECT current_claim_version FROM stripe_account_ownership WHERE id = ${ownership.id}) AS current_version,
        (SELECT status FROM stripe_account_claim_candidates WHERE id = ${sourceCandidate.id}) AS loser_status,
        (SELECT status FROM stripe_account_claim_candidates WHERE id = ${targetCandidate.id}) AS winner_status
    `;
    expect(state).toEqual({
      ownership_status: 'claimed',
      current_version: 3,
      loser_status: 'loser',
      winner_status: 'selected',
    });
    expect(await lib.stripeLegacySiteRouteAllowed(CONFLICT_SOURCE_SITE)).toBe(false);
    expect(await lib.stripeLegacySiteRouteAllowed(CONFLICT_TARGET_SITE)).toBe(true);
  });

  test('disconnect retires the ownership tombstone and all local routes', async () => {
    const [ownership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${'b'.repeat(64)}, 'claimed', 1, 1) RETURNING id
    `;
    await sql`
      INSERT INTO stripe_account_claim_generations (ownership_id, claim_version, org_id, active_site_id, status)
      VALUES (${ownership.id}, 1, ${TARGET_ORG}, ${TOMBSTONE_SITE}, 'active')
    `;
    const [connection] = await sql<{ id: number }[]>`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, provider_account_fingerprint, status, created_by_user_id)
      VALUES ('stripe-s5-tombstone-connection', ${TARGET_ORG}, 'api_token', 'tombstone-ciphertext', ${'b'.repeat(64)}, 'active', ${TARGET_USER})
      RETURNING id
    `;
    const [binding] = await sql<{ binding_uid: string }[]>`
      INSERT INTO stripe_site_bindings
        (binding_uid, org_id, site_id, connection_id, ownership_id, claim_version, encrypted_webhook_secret, status, created_by_user_id)
      VALUES ('stripe-s5-tombstone-binding', ${TARGET_ORG}, ${TOMBSTONE_SITE}, ${connection.id}, ${ownership.id}, 1, 'tombstone-webhook-ciphertext', 'active', ${TARGET_USER})
      RETURNING binding_uid
    `;
    await sql`
      INSERT INTO stripe_account_mappings
        (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status)
      VALUES (${TARGET_ORG}, ${TOMBSTONE_SITE}, ${ownership.id}, 1, 'managed', 'stripe-s5-tombstone-connection', 'active')
    `;
    await lib.disconnectStripeSite({
      orgId: TARGET_ORG,
      siteId: TOMBSTONE_SITE,
      actor: { userId: null, email: TARGET_EMAIL },
    });
    const [state] = await sql<
      {
        ownership_status: string;
        binding_status: string;
        mapping_status: string;
        generation_status: string;
        connection_status: string;
      }[]
    >`
      SELECT
        (SELECT status FROM stripe_account_ownership WHERE id = ${ownership.id}) AS ownership_status,
        (SELECT status FROM stripe_site_bindings WHERE binding_uid = ${binding.binding_uid}) AS binding_status,
        (SELECT status FROM stripe_account_mappings WHERE source_uid = 'stripe-s5-tombstone-connection') AS mapping_status,
        (SELECT status FROM stripe_account_claim_generations WHERE ownership_id = ${ownership.id}) AS generation_status,
        (SELECT status FROM stripe_provider_connections WHERE connection_uid = 'stripe-s5-tombstone-connection') AS connection_status
    `;
    expect(state).toEqual({
      ownership_status: 'retired',
      binding_status: 'disabled',
      mapping_status: 'retired',
      generation_status: 'retired',
      connection_status: 'disconnected',
    });
  });

  test('uses the current legacy winner and reserves duplicate webhook events once', async () => {
    const [ownership] = await sql<{ id: number }[]>`
      INSERT INTO stripe_account_ownership
        (provider_account_fingerprint, status, current_claim_version, claim_version)
      VALUES (${'d'.repeat(64)}, 'claimed', 2, 2) RETURNING id
    `;
    await sql`
      INSERT INTO stripe_account_claim_generations (ownership_id, claim_version, org_id, active_site_id, status, retired_at)
      VALUES (${ownership.id}, 1, ${SOURCE_ORG}, ${SOURCE_SITE}, 'retired', now()),
             (${ownership.id}, 2, ${SOURCE_ORG}, ${SOURCE_SITE}, 'active', NULL)
    `;
    await sql`
      INSERT INTO stripe_account_mappings (org_id, site_id, ownership_id, claim_version, source_kind, source_uid, status, retired_at)
      VALUES (${SOURCE_ORG}, ${SOURCE_SITE}, ${ownership.id}, 1, 'legacy', ${`legacy-site-${SOURCE_SITE}`}, 'retired', now()),
             (${SOURCE_ORG}, ${SOURCE_SITE}, ${ownership.id}, 2, 'legacy', ${`legacy-site-${SOURCE_SITE}`}, 'active', NULL)
    `;
    expect(await lib.stripeLegacySiteRouteAllowed(SOURCE_SITE)).toBe(true);

    const actions = await Promise.all([
      db.transaction((tx) =>
        lib.reserveStripeWebhookEventV2(tx, {
          ownershipId: ownership.id,
          stripeEventId: 'evt_s5_duplicate',
          eventType: 'charge.succeeded',
          payloadJson: { ok: true },
        }),
      ),
      db.transaction((tx) =>
        lib.reserveStripeWebhookEventV2(tx, {
          ownershipId: ownership.id,
          stripeEventId: 'evt_s5_duplicate',
          eventType: 'charge.succeeded',
          payloadJson: { ok: true },
        }),
      ),
    ]);
    expect(actions.map((action) => action.action).sort()).toEqual(['duplicate', 'process']);
  });

  test('allows primary + secondary_drain active bindings on one site without retiring primary mapping', async () => {
    const multiSite = 9509;
    await sql`
      INSERT INTO sites (id, org_id, domain, name)
      VALUES (${multiSite}, ${SOURCE_ORG}, 'stripe-s5-multi.test', 'Stripe Multi Account')
    `;
    const encPrimary = encrypt('sk_test_multi_primary');
    const encDrain = encrypt('sk_test_multi_drain');
    const keyId = currentCiphertextKeyId();
    await sql`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, ciphertext_key_id, provider_account_fingerprint, status, created_by_user_id)
      VALUES
        ('stripe-s5-multi-primary-conn', ${SOURCE_ORG}, 'api_token', ${encPrimary}, ${keyId}, ${'1'.repeat(64)}, 'active', ${SOURCE_USER}),
        ('stripe-s5-multi-drain-conn', ${SOURCE_ORG}, 'api_token', ${encDrain}, ${keyId}, ${'2'.repeat(64)}, 'active', ${SOURCE_USER})
    `;

    const prevV2 = process.env.STRIPE_INTEGRATION_V2_ENABLED;
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '1';
    try {
      const primary = await lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: multiSite,
        connectionUid: 'stripe-s5-multi-primary-conn',
        webhookSecret: 'whsec-multi-primary-1234',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      });
      expect(primary.role).toBe('primary');

      const secondary = await lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: multiSite,
        connectionUid: 'stripe-s5-multi-drain-conn',
        webhookSecret: 'whsec-multi-drain-1234',
        role: 'secondary_drain',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      });
      expect(secondary.role).toBe('secondary_drain');

      // Rotating the secondary_drain binding must not retire primary's mapping.
      const rotated = await lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: multiSite,
        connectionUid: 'stripe-s5-multi-drain-conn',
        webhookSecret: 'whsec-multi-drain-rotated',
        role: 'secondary_drain',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      });
      expect(rotated.bindingUid).toBe(secondary.bindingUid);

      const routes = await lib.resolveStripeRuntimeRoutesForSite(multiSite);
      expect(routes.map((r) => ({ uid: r.bindingUid, role: r.role }))).toEqual([
        { uid: primary.bindingUid, role: 'primary' },
        { uid: secondary.bindingUid, role: 'secondary_drain' },
      ]);

      // Blank bindingUid must fail closed (422), never fall back to primary.
      await expect(
        lib.disconnectStripeSite({
          orgId: SOURCE_ORG,
          siteId: multiSite,
          bindingUid: '   ',
          actor: sourceActor(),
        }),
      ).rejects.toMatchObject({ code: 'site_binding_invalid', httpStatus: 422 });

      // Seed active subscriptions under both ownerships, then disconnect only secondary_drain.
      const [primaryOwnership, secondaryOwnership] = await sql<{ id: number }[]>`
        SELECT ownership_id AS id FROM stripe_site_bindings
        WHERE binding_uid IN (${primary.bindingUid}, ${secondary.bindingUid})
        ORDER BY CASE WHEN binding_uid = ${primary.bindingUid} THEN 0 ELSE 1 END
      `;
      await sql`
        INSERT INTO stripe_subscriptions (site_id, ownership_id, stripe_subscription_id, status, mrr_cents)
        VALUES
          (${multiSite}, ${primaryOwnership!.id}, 'sub_multi_primary_keep', 'active', 2900),
          (${multiSite}, ${secondaryOwnership!.id}, 'sub_multi_drain_detach', 'active', 1900)
      `;

      await lib.disconnectStripeSite({
        orgId: SOURCE_ORG,
        siteId: multiSite,
        bindingUid: secondary.bindingUid,
        actor: sourceActor(),
      });
      const remainingRoutes = await lib.resolveStripeRuntimeRoutesForSite(multiSite);
      expect(remainingRoutes.map((r) => r.bindingUid)).toEqual([primary.bindingUid]);

      const subStatuses = await sql<{ stripe_subscription_id: string; status: string }[]>`
        SELECT stripe_subscription_id, status FROM stripe_subscriptions
        WHERE site_id = ${multiSite}
        ORDER BY stripe_subscription_id
      `;
      expect(Array.from(subStatuses)).toEqual([
        { stripe_subscription_id: 'sub_multi_drain_detach', status: 'detached' },
        { stripe_subscription_id: 'sub_multi_primary_keep', status: 'active' },
      ]);
    } finally {
      if (prevV2 === undefined) delete process.env.STRIPE_INTEGRATION_V2_ENABLED;
      else process.env.STRIPE_INTEGRATION_V2_ENABLED = prevV2;
    }
  });

  test('skips undecryptable secondary_drain route and restricts omitted bindingUid unbind retry to primary', async () => {
    const faultSite = 9510;
    await sql`
      INSERT INTO sites (id, org_id, domain, name)
      VALUES (${faultSite}, ${SOURCE_ORG}, 'stripe-s5-fault.test', 'Stripe Fault Isolation')
    `;
    const encPrimary = encrypt('sk_test_fault_primary');
    const encDrain = encrypt('sk_test_fault_drain');
    const keyId = currentCiphertextKeyId();
    await sql`
      INSERT INTO stripe_provider_connections
        (connection_uid, org_id, auth_mode, encrypted_api_token, ciphertext_key_id, provider_account_fingerprint, status, created_by_user_id)
      VALUES
        ('stripe-s5-fault-primary-conn', ${SOURCE_ORG}, 'api_token', ${encPrimary}, ${keyId}, ${'3'.repeat(64)}, 'active', ${SOURCE_USER}),
        ('stripe-s5-fault-drain-conn', ${SOURCE_ORG}, 'api_token', ${encDrain}, ${keyId}, ${'4'.repeat(64)}, 'active', ${SOURCE_USER})
    `;

    const prevV2 = process.env.STRIPE_INTEGRATION_V2_ENABLED;
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '1';
    try {
      const primary = await lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: faultSite,
        connectionUid: 'stripe-s5-fault-primary-conn',
        webhookSecret: 'whsec-fault-primary-1234',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      });
      const secondary = await lib.bindStripeSite({
        orgId: SOURCE_ORG,
        siteId: faultSite,
        connectionUid: 'stripe-s5-fault-drain-conn',
        webhookSecret: 'whsec-fault-drain-1234',
        role: 'secondary_drain',
        createdByUserId: SOURCE_USER,
        actor: sourceActor(),
      });

      // Corrupt secondary_drain ciphertext and verify primary route still resolves cleanly.
      await sql`
        UPDATE stripe_provider_connections
        SET encrypted_api_token = 'corrupt-ciphertext-not-valid'
        WHERE connection_uid = 'stripe-s5-fault-drain-conn'
      `;
      const healthyRoutes = await lib.resolveStripeRuntimeRoutesForSite(faultSite);
      expect(healthyRoutes.map((r) => ({ uid: r.bindingUid, role: r.role }))).toEqual([
        { uid: primary.bindingUid, role: 'primary' },
      ]);

      // Omitting bindingUid unbinds primary; retrying without bindingUid fails 404 and leaves secondary_drain active.
      await lib.disconnectStripeSite({
        orgId: SOURCE_ORG,
        siteId: faultSite,
        actor: sourceActor(),
      });
      await expect(
        lib.disconnectStripeSite({
          orgId: SOURCE_ORG,
          siteId: faultSite,
          actor: sourceActor(),
        }),
      ).rejects.toMatchObject({ code: 'site_binding_invalid', httpStatus: 404 });

      const bindingRows = await sql<{ binding_uid: string; role: string; status: string }[]>`
        SELECT binding_uid, role, status
        FROM stripe_site_bindings
        WHERE site_id = ${faultSite}
        ORDER BY id
      `;
      expect(Array.from(bindingRows)).toEqual([
        { binding_uid: primary.bindingUid, role: 'primary', status: 'disabled' },
        { binding_uid: secondary.bindingUid, role: 'secondary_drain', status: 'active' },
      ]);
    } finally {
      if (prevV2 === undefined) delete process.env.STRIPE_INTEGRATION_V2_ENABLED;
      else process.env.STRIPE_INTEGRATION_V2_ENABLED = prevV2;
    }
  });
});
