import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

if (PG_URL) {
  process.env.DATABASE_URL = PG_URL;
  process.env.ENCRYPTION_KEY ||= 'c'.repeat(64);
}

describePg('email OAuth in-place reauthorization — real Postgres invariants', () => {
  let sql: postgres.Sql;
  const orgId = 'org-email-reauthorization-pg';
  const baUserId = 'user-email-reauthorization-pg';
  let siteId: number;
  let connectionId: number;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 2 });
    if (process.env.ARCOPS_TEST_PG_PREMIGRATED !== '1') {
      await sql.unsafe(
        'DROP SCHEMA public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;',
      );
      await migrate(drizzle(sql), {
        migrationsFolder: path.join(import.meta.dir, '../../db/migrations'),
      });
    }
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Email Reauthorization', 'email-reauthorization-pg', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${baUserId}, 'Email Reauthorization', 'email-reauthorization@test.dev', true, now(), now())
    `;
    const [legacyUser] = await sql`
      INSERT INTO users (email, name)
      VALUES ('email-reauthorization-legacy@test.dev', 'Email Reauthorization')
      RETURNING id
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('email-reauthorization.test', 'Email Reauthorization', ${orgId}, ${legacyUser.id})
      RETURNING id
    `;
    siteId = site.id;

    const { currentCiphertextKeyId } = await import('@/lib/crypto');
    const { encryptEmailCredentials } = await import('./credentials');
    const encrypted = encryptEmailCredentials({
      accessToken: 'old-access-token',
      refreshToken: 'old-refresh-token',
      tokenType: 'Bearer',
      scope: ['old.scope'],
      webhookSigningSecret: 'stable-worker-secret',
    });
    const [connection] = await sql`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        ciphertext_key_id, scopes_json, authorization_version,
        credential_version, status, created_by_user_id
      ) VALUES (
        'epc_email_reauthorization_pg', ${orgId}, 'cloudflare_email', 'oauth',
        ${encrypted}, ${currentCiphertextKeyId()}, '["old.scope"]'::jsonb, 4, 8,
        'reconnect_required', ${baUserId}
      )
      RETURNING id
    `;
    connectionId = connection.id;
    await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, binding_version, status, provider_resource_json
      ) VALUES (
        'esc_email_reauthorization_pg', ${orgId}, ${siteId}, 'receive', ${connectionId},
        'support@email-reauthorization.test', 'email-reauthorization.test', 7, 'active',
        ${JSON.stringify({
          accountId: 'account-1',
          zoneId: 'zone-1',
          workerName: 'arcops-inbox-test',
          workerSecretAuthorizationVersion: 4,
        })}
      )
    `;
  }, 300_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  test('replaces credentials without replacing the grant or Site binding', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/memberships')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ status: 'accepted', account: { id: 'account-1', name: 'Account 1' } }],
            result_info: { page: 1, total_pages: 1 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/zones?')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [
              {
                id: 'zone-1',
                name: 'email-reauthorization.test',
                account: { id: 'account-1', name: 'Account 1' },
              },
            ],
            result_info: { page: 1, total_pages: 1 },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected provider request: ${url}`);
    }) as unknown as typeof fetch;
    try {
      const { consumeEmailOAuthSession, createEmailOAuthSession } = await import('./oauth-state');
      const session = await createEmailOAuthSession({
        provider: 'cloudflare_email',
        orgId,
        userId: baUserId,
        returnTo: '/settings/integrations/email',
        connectionUid: 'epc_email_reauthorization_pg',
        req: {
          url: 'http://localhost/api/email/connections/cloudflare_email/connect',
          headers: {},
        },
      });
      const consumed = await consumeEmailOAuthSession({
        provider: 'cloudflare_email',
        rawState: session.state,
        cookieState: session.state,
        orgId,
        userId: baUserId,
        redirectUri: session.redirectUri,
      });
      expect(consumed.authorizationVersion).toBe(4);
      expect(consumed.targetConnectionUid).toBe('epc_email_reauthorization_pg');
      await expect(
        consumeEmailOAuthSession({
          provider: 'cloudflare_email',
          rawState: session.state,
          cookieState: session.state,
          orgId,
          userId: baUserId,
          redirectUri: session.redirectUri,
        }),
      ).rejects.toMatchObject({ code: 'oauth_state_expired' });

      const { saveOAuthEmailConnection } = await import('./connections');
      const row = await saveOAuthEmailConnection({
        orgId,
        userId: baUserId,
        provider: 'cloudflare_email',
        bundle: {
          accessToken: 'new-access-token',
          refreshToken: 'new-refresh-token',
          tokenType: 'Bearer',
          scope: ['old.scope', 'new.scope'],
        },
        expectedAuthorizationVersion: 4,
        targetConnectionUid: consumed.targetConnectionUid,
        auditActorEmail: 'email-reauthorization@test.dev',
      });
      expect(row.id).toBe(connectionId);
      expect(row.connectionUid).toBe('epc_email_reauthorization_pg');
      expect(row.authorizationVersion).toBe(5);
      expect(row.credentialVersion).toBe(9);
      expect(row.status).toBe('active');

      const [channel] = await sql`
        SELECT connection_id, binding_version, status, provider_resource_json
        FROM email_site_channels
        WHERE channel_uid = 'esc_email_reauthorization_pg'
      `;
      expect(channel.connection_id).toBe(connectionId);
      expect(channel.binding_version).toBe(7);
      expect(channel.status).toBe('active');
      expect(channel.provider_resource_json.workerSecretAuthorizationVersion).toBe(5);

      const { decryptEmailCredentials } = await import('./credentials');
      const credentials = decryptEmailCredentials(row.encryptedCredentials, row.ciphertextKeyId);
      expect(credentials.accessToken).toBe('new-access-token');
      expect(credentials.webhookSigningSecret).toBe('stable-worker-secret');

      const [audit] = await sql`
        SELECT action, payload_json
        FROM audit_events
        WHERE org_id = ${orgId}
          AND action = 'email.connection_reauthorized'
        ORDER BY id DESC
        LIMIT 1
      `;
      expect(audit.action).toBe('email.connection_reauthorized');
      expect(audit.payload_json.old_authorization_version).toBe(4);
      expect(audit.payload_json.new_authorization_version).toBe(5);

      await expect(
        createEmailOAuthSession({
          provider: 'cloudflare_email',
          orgId,
          userId: baUserId,
          returnTo: '/settings/integrations/email',
          connectionUid: 'epc_email_reauthorization_pg',
          req: {
            url: 'http://localhost/api/email/connections/cloudflare_email/connect',
            headers: {},
          },
        }),
      ).rejects.toMatchObject({ code: 'connection_disconnect_required' });

      // Adding another account WITHOUT connectionUid is allowed while active connections exist.
      const addSession = await createEmailOAuthSession({
        provider: 'cloudflare_email',
        orgId,
        userId: baUserId,
        returnTo: '/settings/integrations/email',
        req: {
          url: 'http://localhost/api/email/connections/cloudflare_email/connect',
          headers: {},
        },
      });
      expect(addSession.state.length).toBeGreaterThan(0);

      await sql`
        UPDATE email_provider_connections
        SET status = 'reconnect_required'
        WHERE id = ${connectionId}
      `;
      await expect(
        saveOAuthEmailConnection({
          orgId,
          userId: baUserId,
          provider: 'cloudflare_email',
          bundle: {
            accessToken: 'stale-access-token',
            refreshToken: 'stale-refresh-token',
            tokenType: 'Bearer',
            scope: ['old.scope', 'new.scope'],
          },
          expectedAuthorizationVersion: 4,
          targetConnectionUid: 'epc_email_reauthorization_pg',
          auditActorEmail: 'email-reauthorization@test.dev',
        }),
      ).rejects.toMatchObject({ code: 'oauth_callback_stale' });
      const [afterStaleCallback] = await sql`
        SELECT connection_uid, authorization_version, credential_version, status
        FROM email_provider_connections
        WHERE id = ${connectionId}
      `;
      expect(afterStaleCallback).toMatchObject({
        connection_uid: 'epc_email_reauthorization_pg',
        authorization_version: 5,
        credential_version: 9,
        status: 'reconnect_required',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 60_000);

  test('allows distinct Google accounts concurrently while serializing same-email callbacks', async () => {
    const concurrentOrgId = 'org-gsc-first-connect-race-pg';
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${concurrentOrgId}, 'GSC First Connect Race', 'gsc-first-connect-race-pg', now())
    `;
    const { saveWorkspaceConnection } = await import('@/lib/gsc');
    const attempts = await Promise.allSettled([
      saveWorkspaceConnection({
        orgId: concurrentOrgId,
        refreshToken: 'first-concurrent-refresh',
        googleEmail: 'same@example.test',
        visibleProperties: [],
        createdByUserId: baUserId,
        auditActorEmail: 'email-reauthorization@test.dev',
        expectedAuthorizationVersion: 0,
      }),
      saveWorkspaceConnection({
        orgId: concurrentOrgId,
        refreshToken: 'second-concurrent-refresh',
        googleEmail: 'SAME@example.test',
        visibleProperties: [],
        createdByUserId: baUserId,
        auditActorEmail: 'email-reauthorization@test.dev',
        expectedAuthorizationVersion: 0,
      }),
      saveWorkspaceConnection({
        orgId: concurrentOrgId,
        refreshToken: 'distinct-concurrent-refresh',
        googleEmail: 'distinct@example.test',
        visibleProperties: [],
        createdByUserId: baUserId,
        auditActorEmail: 'email-reauthorization@test.dev',
        expectedAuthorizationVersion: 0,
      }),
    ]);

    expect(attempts.every((attempt) => attempt.status === 'fulfilled')).toBe(true);
    const rows = await sql`
      SELECT google_email, authorization_version, credential_version, status
      FROM gsc_workspace_connections
      WHERE org_id = ${concurrentOrgId}
      ORDER BY id
    `;
    expect(rows).toHaveLength(2);
    const sameRow = rows.find((r) => r.google_email?.toLowerCase() === 'same@example.test');
    const distinctRow = rows.find((r) => r.google_email === 'distinct@example.test');
    expect(sameRow).toMatchObject({
      authorization_version: 2,
      credential_version: 2,
      status: 'active',
    });
    expect(distinctRow).toMatchObject({
      google_email: 'distinct@example.test',
      authorization_version: 1,
      credential_version: 1,
      status: 'active',
    });
  }, 60_000);

  test('reauthorizes GSC without replacing the grant or property binding', async () => {
    const { currentCiphertextKeyId, encrypt } = await import('@/lib/crypto');
    const [connection] = await sql`
      INSERT INTO gsc_workspace_connections (
        connection_uid, org_id, google_email, encrypted_refresh_token,
        ciphertext_key_id, authorization_version, credential_version, status,
        created_by_user_id
      ) VALUES (
        'gsc_email_reauthorization_pg', ${orgId}, 'owner@example.test',
        ${encrypt('old-gsc-refresh')}, ${currentCiphertextKeyId()}, 3, 6,
        'reconnect_required', ${baUserId}
      )
      RETURNING id
    `;
    await sql`
      INSERT INTO gsc_site_links (
        site_id, org_id, workspace_connection_id, gsc_property,
        status, binding_version
      ) VALUES (
        ${siteId}, ${orgId}, ${connection.id}, 'sc-domain:email-reauthorization.test',
        'active', 9
      )
    `;

    const {
      consumeGscOAuthSession,
      createGscOAuthSession,
      linkSiteProperty,
      saveWorkspaceConnection,
    } = await import('@/lib/gsc');
    const oauthState = 'gsc-reauthorization-state';
    const redirectUri = 'https://arcops.cc/api/auth/google/callback';
    await createGscOAuthSession({
      state: oauthState,
      orgId,
      userId: baUserId,
      siteId,
      connectionUid: 'gsc_email_reauthorization_pg',
      redirectUri,
    });
    const consumed = await consumeGscOAuthSession({
      state: oauthState,
      orgId,
      userId: baUserId,
      siteId,
      redirectUri,
    });
    expect(consumed?.authorizationVersion).toBe(3);
    expect(consumed?.targetConnectionUid).toBe('gsc_email_reauthorization_pg');
    expect(
      await consumeGscOAuthSession({
        state: oauthState,
        orgId,
        userId: baUserId,
        siteId,
        redirectUri,
      }),
    ).toBeNull();

    const row = await saveWorkspaceConnection({
      orgId,
      refreshToken: 'new-gsc-refresh',
      googleEmail: 'OWNER@example.test',
      visibleProperties: ['sc-domain:email-reauthorization.test'],
      createdByUserId: baUserId,
      siteId,
      targetConnectionUid: consumed!.targetConnectionUid,
      auditActorEmail: 'email-reauthorization@test.dev',
      expectedAuthorizationVersion: consumed!.authorizationVersion,
    });
    expect(row.id).toBe(connection.id);
    expect(row.connectionUid).toBe('gsc_email_reauthorization_pg');
    expect(row.authorizationVersion).toBe(4);
    expect(row.credentialVersion).toBe(7);
    expect(row.status).toBe('active');

    await expect(
      createGscOAuthSession({
        state: 'active-gsc-authorization-is-blocked',
        orgId,
        userId: baUserId,
        siteId,
        connectionUid: 'gsc_email_reauthorization_pg',
        redirectUri,
      }),
    ).rejects.toMatchObject({ code: 'connection_disconnect_required' });

    // Adding another Google account WITHOUT connectionUid is allowed while active grants exist.
    await expect(
      createGscOAuthSession({
        state: 'add-another-google-account-allowed',
        orgId,
        userId: baUserId,
        siteId,
        redirectUri,
      }),
    ).resolves.toBeUndefined();

    const [link] = await sql`
      SELECT workspace_connection_id, gsc_property, status, binding_version
      FROM gsc_site_links
      WHERE site_id = ${siteId}
    `;
    expect(link).toMatchObject({
      workspace_connection_id: connection.id,
      gsc_property: 'sc-domain:email-reauthorization.test',
      status: 'active',
      binding_version: 9,
    });

    await expect(
      linkSiteProperty({
        siteId,
        orgId,
        property: 'sc-domain:email-reauthorization.test',
        workspaceConnectionId: connection.id,
        expectedAuthorizationVersion: 3,
        auditActorEmail: 'email-reauthorization@test.dev',
      }),
    ).rejects.toMatchObject({ code: 'provider_binding_retired' });

    const [audit] = await sql`
      SELECT action, payload_json
      FROM audit_events
      WHERE org_id = ${orgId}
        AND action = 'gsc.workspace_reauthorized'
      ORDER BY id DESC
      LIMIT 1
    `;
    expect(audit.payload_json).toMatchObject({
      old_authorization_version: 3,
      new_authorization_version: 4,
      old_credential_version: 6,
      new_credential_version: 7,
    });

    await sql`
      UPDATE gsc_workspace_connections
      SET status = 'reconnect_required'
      WHERE id = ${connection.id}
    `;
    await expect(
      saveWorkspaceConnection({
        orgId,
        refreshToken: 'incompatible-gsc-refresh',
        googleEmail: 'owner@example.test',
        visibleProperties: [],
        createdByUserId: baUserId,
        siteId,
        targetConnectionUid: 'gsc_email_reauthorization_pg',
        auditActorEmail: 'email-reauthorization@test.dev',
        expectedAuthorizationVersion: 4,
      }),
    ).rejects.toMatchObject({ code: 'grant_binding_mismatch' });

    const [unchanged] = await sql`
      SELECT authorization_version, credential_version, status
      FROM gsc_workspace_connections
      WHERE id = ${connection.id}
    `;
    expect(unchanged).toMatchObject({
      authorization_version: 4,
      credential_version: 7,
      status: 'reconnect_required',
    });
  }, 60_000);
});
