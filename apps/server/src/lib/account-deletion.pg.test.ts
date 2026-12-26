import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

type DeletionLib = typeof import('@/lib/account-deletion');
type BaUser = import('@/lib/ba-session').BaSessionUser;

describePg('account deletion - real PostgreSQL', () => {
  let sql: postgres.Sql;
  let deletion: DeletionLib;
  let sequence = 0;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL = 'http://localhost:8080';
    process.env.BETTER_AUTH_SECRET = 'account-deletion-test-secret-0001';

    sql = postgres(PG_URL!, { max: 8, prepare: false });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const migrationDir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(migrationDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(migrationDir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
    deletion = await import('@/lib/account-deletion');
  }, 20_000);

  beforeEach(async () => {
    delete process.env.ACCOUNT_DELETION_ENABLED;
    await sql`TRUNCATE TABLE account_deletion_requests, organization, "user", users CASCADE`;
  });

  afterAll(async () => {
    if (sql) await sql.end();
  });

  async function seedUser(
    options: {
      role?: 'owner' | 'member';
      secondOwner?: boolean;
      stale?: boolean;
      orgCount?: number;
      legacy?: boolean;
    } = {},
  ): Promise<{
    user: BaUser;
    userId: string;
    otherOwnerId: string;
    orgIds: string[];
    legacyUserId: number | null;
  }> {
    const n = ++sequence;
    const userId = `delete-user-${n}`;
    const otherOwnerId = `delete-other-owner-${n}`;
    const email = `delete-${n}@test.dev`;
    const sessionId = `delete-session-${n}`;
    const createdAt = new Date(Date.now() - (options.stale ? 20 * 60_000 : 60_000));
    const orgCount = options.orgCount ?? 1;

    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, 'Delete Me', ${email}, true, now(), now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${otherOwnerId}, 'Other Owner', ${`owner-${n}@test.dev`}, true, now(), now())
    `;
    await sql`
      INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
      VALUES (${sessionId}, ${`session-token-${n}`}, ${userId}, now() + interval '1 day', ${createdAt}, now())
    `;
    await sql`
      INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
      VALUES (${`provider-${n}`}, ${email}, 'google', ${userId}, now(), now())
    `;

    const orgIds: string[] = [];
    for (let i = 0; i < orgCount; i += 1) {
      const orgId = `delete-org-${n}-${i}`;
      orgIds.push(orgId);
      await sql`
        INSERT INTO organization (id, name, slug, created_at)
        VALUES (${orgId}, ${`Delete Org ${n}-${i}`}, ${`delete-org-${n}-${i}`}, now())
      `;
      const targetRole = options.role ?? 'member';
      if (targetRole === 'owner') {
        await sql`
          INSERT INTO member (id, organization_id, user_id, role, created_at)
          VALUES (${`member-target-${n}-${i}`}, ${orgId}, ${userId}, 'owner', now())
        `;
        if (options.secondOwner) {
          await sql`
            INSERT INTO member (id, organization_id, user_id, role, created_at)
            VALUES (${`member-owner-${n}-${i}`}, ${orgId}, ${otherOwnerId}, 'owner', now())
          `;
        }
      } else {
        await sql`
          INSERT INTO member (id, organization_id, user_id, role, created_at)
          VALUES (${`member-owner-${n}-${i}`}, ${orgId}, ${otherOwnerId}, 'owner', now())
        `;
        await sql`
          INSERT INTO member (id, organization_id, user_id, role, created_at)
          VALUES (${`member-target-${n}-${i}`}, ${orgId}, ${userId}, 'member', now())
        `;
      }
    }

    let legacyUserId: number | null = null;
    if (options.legacy) {
      const [legacy] = await sql<{ id: number }[]>`
        INSERT INTO users (email, name, password_hash)
        VALUES (${email}, 'Legacy Delete Me', 'dead-password-hash')
        RETURNING id
      `;
      legacyUserId = legacy.id;
      await sql`
        INSERT INTO legacy_user_map (legacy_user_id, better_auth_user_id, migration_run)
        VALUES (${legacyUserId}, ${userId}, 'account-deletion-test')
      `;
      await sql`
        INSERT INTO legacy_token_org (token_user_id, org_id, migration_run)
        VALUES (${legacyUserId}, ${orgIds[0]}, 'account-deletion-test')
      `;
      await sql`
        INSERT INTO api_tokens (user_id, name, token_hash, scope)
        VALUES (${legacyUserId}, 'legacy key', ${`legacy-token-hash-${n}`}, 'send')
      `;
    }

    return {
      user: {
        baUserId: userId,
        sessionId,
        sessionCreatedAt: createdAt,
        email,
        name: 'Delete Me',
        userId: legacyUserId,
        viaToken: null,
        viaSession: true,
        activeOrganizationId: orgIds[0] ?? null,
      },
      userId,
      otherOwnerId,
      orgIds,
      legacyUserId,
    };
  }

  function keyHash(label: string): string {
    return deletion.accountDeletionIdempotencyHash(`${label}-${'x'.repeat(48)}`);
  }

  function mockRes() {
    const response: any = { statusCode: 0, body: null, headers: {} };
    response.status = (statusCode: number) => {
      response.statusCode = statusCode;
      return response;
    };
    response.json = (body: unknown) => {
      response.body = body;
      return response;
    };
    response.setHeader = (name: string, value: string) => {
      response.headers[name] = value;
    };
    return response;
  }

  test('disabled kill switch performs zero mutations', async () => {
    const fixture = await seedUser({ role: 'member' });
    await expect(
      deletion.deletePersonalAccount({
        user: fixture.user,
        idempotencyKeyHash: keyHash('disabled'),
      }),
    ).rejects.toMatchObject({ code: 'account_deletion_disabled' });
    const [counts] = await sql<{ users: number; members: number; ledgers: number }[]>`
      SELECT
        (SELECT count(*)::int FROM "user" WHERE id = ${fixture.userId}) AS users,
        (SELECT count(*)::int FROM member WHERE user_id = ${fixture.userId}) AS members,
        (SELECT count(*)::int FROM account_deletion_requests) AS ledgers
    `;
    expect(counts).toEqual({ users: 1, members: 1, ledgers: 0 });
  });

  test('stale sessions and sole owners fail with no partial ledger', async () => {
    process.env.ACCOUNT_DELETION_ENABLED = '1';
    const stale = await seedUser({ role: 'member', stale: true });
    await expect(
      deletion.deletePersonalAccount({
        user: stale.user,
        idempotencyKeyHash: keyHash('stale'),
      }),
    ).rejects.toMatchObject({ code: 'fresh_session_required' });

    const soleOwner = await seedUser({ role: 'owner' });
    await expect(
      deletion.deletePersonalAccount({
        user: soleOwner.user,
        idempotencyKeyHash: keyHash('sole-owner'),
      }),
    ).rejects.toMatchObject({ code: 'ownership_transfer_required' });

    const [row] = await sql<{ ledger_count: number; owner_exists: boolean }[]>`
      SELECT
        (SELECT count(*)::int FROM account_deletion_requests) AS ledger_count,
        EXISTS(SELECT 1 FROM "user" WHERE id = ${soleOwner.userId}) AS owner_exists
    `;
    expect(row).toEqual({ ledger_count: 0, owner_exists: true });
  });

  test('a regular member can leave one workspace without changing workspace ownership', async () => {
    process.env.ACCOUNT_DELETION_ENABLED = '1';
    const fixture = await seedUser({ role: 'member' });
    const receipt = await deletion.deletePersonalAccount({
      user: fixture.user,
      idempotencyKeyHash: keyHash('member-success'),
    });
    expect(receipt).toMatchObject({ state: 'completed', preservedWorkspaceCount: 1 });

    const [state] = await sql<
      { user_count: number; membership_count: number; owner_count: number }[]
    >`
      SELECT
        (SELECT count(*)::int FROM "user" WHERE id = ${fixture.userId}) AS user_count,
        (SELECT count(*)::int FROM member WHERE user_id = ${fixture.userId}) AS membership_count,
        (
          SELECT count(*)::int FROM member
          WHERE organization_id = ${fixture.orgIds[0]} AND role = 'owner'
        ) AS owner_count
    `;
    expect(state).toEqual({ user_count: 0, membership_count: 0, owner_count: 1 });
  });

  test('deletes personal access atomically while preserving workspace facts and provenance', async () => {
    process.env.ACCOUNT_DELETION_ENABLED = '1';
    const fixture = await seedUser({
      role: 'owner',
      secondOwner: true,
      orgCount: 2,
      legacy: true,
    });
    const siteId = 990000 + sequence;
    await sql`
      INSERT INTO sites (id, user_id, org_id, domain, name)
      VALUES (${siteId}, ${fixture.legacyUserId}, ${fixture.orgIds[0]}, ${`preserved-${sequence}.test`}, 'Preserved Site')
    `;
    await sql`
      INSERT INTO apikey (id, config_id, name, reference_id, key, created_at, updated_at)
      VALUES (${`org-key-${sequence}`}, 'default', 'Preserved Org Key', ${fixture.orgIds[0]}, ${`key-hash-${sequence}`}, now(), now())
    `;
    await sql`
      INSERT INTO audit_logs (user_id, user_email, action, metadata, org_id, site_id)
      VALUES (
        ${fixture.legacyUserId},
        ${fixture.user.email},
        'preserved.action',
        ${JSON.stringify({ google_email: fixture.user.email })}::jsonb,
        ${fixture.orgIds[0]},
        ${siteId}
      )
    `;
    await sql`
      INSERT INTO invitation (id, email, status, expires_at, inviter_id)
      VALUES
        (${`pending-${sequence}`}, ${fixture.user.email}, 'pending', now() + interval '1 day', ${fixture.userId}),
        (${`provenance-${sequence}`}, ${`invitee-${sequence}@test.dev`}, 'accepted', now() + interval '1 day', ${fixture.userId}),
        (${`target-provenance-${sequence}`}, ${fixture.user.email}, 'accepted', now() + interval '1 day', ${fixture.otherOwnerId})
    `;
    await sql`
      INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
      VALUES
        (${`verification-plain-${sequence}`}, ${fixture.user.email}, 'value', now() + interval '1 day', now(), now()),
        (${`verification-otp-${sequence}`}, ${`sign-in-otp-${fixture.user.email}`}, 'value', now() + interval '1 day', now(), now())
    `;

    const rawIdempotencyKey = `success-${'x'.repeat(48)}`;
    const hash = deletion.accountDeletionIdempotencyHash(rawIdempotencyKey);
    const first = await deletion.deletePersonalAccount({
      user: fixture.user,
      idempotencyKeyHash: hash,
    });
    const replay = await deletion.findCompletedAccountDeletion(hash);
    expect(replay).toEqual(first);
    expect(first).toMatchObject({ state: 'completed', preservedWorkspaceCount: 2 });

    const confirmRoute = await import('@/routes/api/auth/account-deletion/confirm');
    const replayResponse = mockRes();
    await confirmRoute.routeHandler(
      {
        method: 'POST',
        headers: { 'idempotency-key': rawIdempotencyKey },
        body: { confirmation: 'intentionally absent on exact replay' },
      },
      replayResponse,
    );
    expect(replayResponse.statusCode).toBe(200);
    expect(replayResponse.body).toEqual({ deletion: first });

    const [state] = await sql<Record<string, number | boolean | string | null>[]>`
      SELECT
        (SELECT count(*)::int FROM "user" WHERE id = ${fixture.userId}) AS ba_users,
        (SELECT count(*)::int FROM session WHERE user_id = ${fixture.userId}) AS sessions,
        (SELECT count(*)::int FROM account WHERE user_id = ${fixture.userId}) AS accounts,
        (SELECT count(*)::int FROM member WHERE user_id = ${fixture.userId}) AS memberships,
        (SELECT count(*)::int FROM organization WHERE id = ANY(${fixture.orgIds})) AS workspaces,
        (SELECT count(*)::int FROM sites WHERE id = ${siteId}) AS sites,
        (SELECT count(*)::int FROM apikey WHERE reference_id = ${fixture.orgIds[0]}) AS org_keys,
        (SELECT count(*)::int FROM invitation WHERE id = ${`pending-${sequence}`}) AS pending_invites,
        (SELECT count(*)::int FROM invitation WHERE id = ${`provenance-${sequence}`} AND inviter_id IS NULL) AS preserved_invites,
        (SELECT count(*)::int FROM api_tokens WHERE user_id = ${fixture.legacyUserId} AND revoked_at IS NOT NULL) AS revoked_tokens,
        (SELECT count(*)::int FROM legacy_token_org WHERE token_user_id = ${fixture.legacyUserId}) AS token_bindings,
        (SELECT count(*)::int FROM legacy_user_map WHERE better_auth_user_id = ${fixture.userId}) AS legacy_maps,
        (SELECT user_email FROM audit_logs WHERE action = 'preserved.action') AS audit_email,
        (SELECT metadata IS NULL FROM audit_logs WHERE action = 'preserved.action') AS audit_metadata_redacted,
        (SELECT count(*)::int FROM verification WHERE lower(identifier) LIKE '%' || lower(${fixture.user.email})) AS verification_rows,
        (
          SELECT count(*)::int
          FROM invitation
          WHERE id = ${`target-provenance-${sequence}`}
            AND email LIKE 'deleted+%@users.invalid'
        ) AS target_invites_redacted,
        (SELECT email FROM users WHERE id = ${fixture.legacyUserId}) AS legacy_email,
        (SELECT name IS NULL AND password_hash IS NULL FROM users WHERE id = ${fixture.legacyUserId}) AS legacy_redacted
    `;
    expect(state).toMatchObject({
      ba_users: 0,
      sessions: 0,
      accounts: 0,
      memberships: 0,
      workspaces: 2,
      sites: 1,
      org_keys: 1,
      pending_invites: 0,
      preserved_invites: 1,
      revoked_tokens: 1,
      token_bindings: 0,
      legacy_maps: 0,
      audit_email: null,
      audit_metadata_redacted: true,
      verification_rows: 0,
      target_invites_redacted: 1,
      legacy_redacted: true,
    });
    expect(String(state.legacy_email)).toMatch(/^deleted\+[0-9a-f-]+@users\.invalid$/);
  });

  test('anonymizes the org billing contact and previews paid subscription exposure', async () => {
    process.env.ACCOUNT_DELETION_ENABLED = '1';
    const fixture = await seedUser({ role: 'member', legacy: true });
    const siteId = 980000 + sequence;
    await sql`
      INSERT INTO sites (id, user_id, org_id, domain, name)
      VALUES (${siteId}, ${fixture.legacyUserId}, ${fixture.orgIds[0]}, ${`billing-${sequence}.test`}, 'Billing Site')
    `;
    await sql`
      INSERT INTO platform_billing_customers (org_id, stripe_customer_id, billing_email)
      VALUES (${fixture.orgIds[0]}, ${`cus_deletion_${sequence}`}, ${fixture.user.email})
    `;
    await sql`
      INSERT INTO platform_product_entitlements (site_id, org_id, stripe_customer_id, stripe_subscription_id, subscription_status)
      VALUES (${siteId}, ${fixture.orgIds[0]}, ${`cus_deletion_${sequence}`}, ${`sub_deletion_${sequence}`}, 'active')
    `;

    const preview = await deletion.buildAccountDeletionPreview(fixture.userId);
    expect(preview?.memberships[0]).toMatchObject({
      activePaidSubscriptionCount: 1,
      usesYourBillingEmail: true,
    });

    const receipt = await deletion.deletePersonalAccount({
      user: fixture.user,
      idempotencyKeyHash: keyHash('billing-anonymize'),
    });
    expect(receipt.state).toBe('completed');

    const [billing] = await sql<{ billing_email: string | null; entitlements: number }[]>`
      SELECT
        (SELECT billing_email FROM platform_billing_customers WHERE org_id = ${fixture.orgIds[0]}) AS billing_email,
        (SELECT count(*)::int FROM platform_product_entitlements WHERE org_id = ${fixture.orgIds[0]}) AS entitlements
    `;
    // The org keeps its subscription facts; only the person's email is gone.
    expect(billing).toEqual({ billing_email: null, entitlements: 1 });
  });

  test('stripe.connection_created audit row is redacted for a BA-only browser admin', async () => {
    // The Stripe connection route writes `audit_logs.user_email` through
    // `insertTransactionalCredentialAudit`. For a BA-only browser admin there
    // is no legacy_user_map row, so `audit_logs.user_id` is NULL and account
    // deletion can redact the row ONLY by `lower(user_email) =
    // lower(identity.email)`. The route must therefore store the acting
    // human's real email (the fixed `req.user?.email || actor.baUserId`
    // shape), never the `browser:ba-user:<baUserId>` audit identifier, which
    // is not an email and would survive deletion unredacted. This is the
    // flipped (post-fix) form of the reproduction in the bug report: the row
    // now carries the real email, so deletion redacts it.
    process.env.ACCOUNT_DELETION_ENABLED = '1';
    const fixture = await seedUser({ role: 'owner', secondOwner: true, legacy: false });
    await sql`
      INSERT INTO audit_logs (user_id, user_email, action, org_id)
      VALUES (NULL, ${fixture.user.email}, 'stripe.connection_created', ${fixture.orgIds[0]})
    `;
    const result = await deletion.deletePersonalAccount({
      user: fixture.user,
      idempotencyKeyHash: keyHash('stripe-ba-only-redaction'),
    });
    expect(result.state).toBe('completed');
    const [row] = await sql<{ user_email: string | null }[]>`
      SELECT user_email FROM audit_logs WHERE action = 'stripe.connection_created'
    `;
    expect(row.user_email).toBeNull();
  });

  test('deletion racing the other owner demotion cannot commit a zero-owner workspace', async () => {
    process.env.ACCOUNT_DELETION_ENABLED = '1';
    const fixture = await seedUser({ role: 'owner', secondOwner: true });
    const lockId = 8472631;
    const blocker = postgres(PG_URL!, { max: 1, prepare: false });
    await blocker`SELECT pg_advisory_lock(${lockId})`;
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION pause_account_deletion_test() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${lockId});
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER pause_account_deletion_test
      BEFORE INSERT ON account_deletion_requests
      FOR EACH ROW EXECUTE FUNCTION pause_account_deletion_test();
    `);

    try {
      const deletePromise = deletion.deletePersonalAccount({
        user: fixture.user,
        idempotencyKeyHash: keyHash('concurrent'),
      });

      for (let i = 0; i < 100; i += 1) {
        const [waiting] = await sql<{ blocked: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock'
              AND query LIKE '%INSERT INTO account_deletion_requests%'
          ) AS blocked
        `;
        if (waiting.blocked) break;
        await Bun.sleep(10);
      }

      const demotionPromise = sql.begin(async (tx) => {
        await tx`
          UPDATE member
          SET role = 'member'
          WHERE organization_id = ${fixture.orgIds[0]}
            AND user_id = ${fixture.otherOwnerId}
        `;
      });
      await blocker`SELECT pg_advisory_unlock(${lockId})`;

      const deleted = await deletePromise;
      expect(deleted.state).toBe('completed');
      await expect(demotionPromise).rejects.toMatchObject({ code: '23514' });

      const [owners] = await sql<{ count: number }[]>`
        SELECT count(*)::int AS count
        FROM member
        WHERE organization_id = ${fixture.orgIds[0]} AND role = 'owner'
      `;
      expect(owners.count).toBe(1);
    } finally {
      await blocker`SELECT pg_advisory_unlock_all()`;
      await blocker.end();
      await sql.unsafe(
        'DROP TRIGGER IF EXISTS pause_account_deletion_test ON account_deletion_requests; DROP FUNCTION IF EXISTS pause_account_deletion_test();',
      );
    }
  });
});
