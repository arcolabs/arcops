import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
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
  process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
  process.env.EMAIL_PROVISIONING_WRITES_ENABLED = '1';
}

// Hard mirror of provider-api.ts CLOUDFLARE_WORKER_SOURCE so the mocked Worker
// readback reports sourceMatches=true without importing the private constant.
const CLOUDFLARE_WORKER_SOURCE = `export default {
  async email(message, env) {
    const rawAuth = message.headers?.get("authentication-results");
    const edgeAuth = rawAuth ? rawAuth.split(/,\\s*(?=[a-z0-9._-]+\\s*;)/i)[0].trim().slice(0, 2048) : "";
    const headers = {
      "Authorization": "Bearer " + env.ARCOPS_INBOX_SECRET,
      "x-envelope-to": message.to
    };
    if (edgeAuth) headers["x-arcops-auth-results"] = edgeAuth;
    const response = await fetch(env.ARCOPS_INBOX_URL, {
      method: "POST",
      headers,
      body: message.raw
    });
    if (!response.ok) throw new Error("arcops_ingest_" + response.status);
  }
};`;

type MockRule = {
  id: string;
  name: string;
  enabled: boolean;
  matchers: Array<{ type: string; field: string; value: string }>;
  actions: Array<{ type: string; value: string[] }>;
};

type CloudflareState = {
  zoneName: string;
  workerName: string;
  webhookUrl: string;
  rules: MockRule[];
  workerExists: boolean;
  secretExists: boolean;
  routingEnabled: boolean;
  routingStatus: string;
  routingDnsMissing: boolean;
  supportSubaddress?: boolean;
  subaddressReadbackStuck?: boolean;
  failRuleWriteFor?: string;
  createdRuleEnabled?: boolean;
  disableReadbackStuck?: boolean;
};

function cfResponse(result: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      success: status < 400,
      errors: status < 400 ? [] : [{ code: 10000, message: 'mock provider error' }],
      result,
    }),
    { status },
  );
}

function makeCloudflareFetch(state: CloudflareState): {
  fetchImpl: typeof fetch;
  requestedUrls: () => string[];
} {
  const requestedUrls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requestedUrls.push(url);
    const method = init?.method ?? 'GET';
    if (url.includes('/email/routing/dns')) {
      if (method === 'POST') {
        state.routingEnabled = true;
        state.routingStatus = 'ready';
        return cfResponse({
          id: 'routing-1',
          enabled: true,
          name: 'email routing',
          status: 'ready',
        });
      }
      return state.routingDnsMissing
        ? cfResponse({
            record: [],
            errors: [
              { missing: { type: 'MX', name: state.zoneName, value: 'route1.mx.cloudflare.net' } },
            ],
          })
        : cfResponse({
            record: [{ type: 'MX', name: state.zoneName, value: 'route1.mx.cloudflare.net' }],
            errors: [],
          });
    }
    if (url.includes('/email/routing') && !url.includes('/rules')) {
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { support_subaddress?: boolean };
        if (!state.subaddressReadbackStuck) {
          state.supportSubaddress = body.support_subaddress === true;
        }
      }
      return cfResponse({
        id: 'routing-1',
        enabled: state.routingEnabled,
        name: 'email routing',
        status: state.routingStatus,
        support_subaddress: state.supportSubaddress ?? true,
      });
    }
    if (url.includes('/email/routing/rules')) {
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          enabled: boolean;
          matchers: Array<{ type: string; field: string; value: string }>;
          actions: Array<{ type: string; value: string[] }>;
        };
        const address = body.matchers[0]?.value ?? '';
        if (state.failRuleWriteFor === address) return cfResponse({}, 502);
        const rule: MockRule = {
          id: `rule-${state.rules.length + 1}`,
          name: body.name,
          enabled: state.createdRuleEnabled ?? body.enabled,
          matchers: body.matchers,
          actions: body.actions,
        };
        state.rules.push(rule);
        return cfResponse(rule);
      }
      if (method === 'PUT') {
        const ruleId = url.split('/rules/')[1]?.split('?')[0] ?? '';
        const body = JSON.parse(String(init?.body)) as Partial<MockRule>;
        const existing = state.rules.find((rule) => rule.id === ruleId);
        if (!existing) return cfResponse({}, 404);
        if (state.failRuleWriteFor === existing.matchers[0]?.value) return cfResponse({}, 502);
        Object.assign(existing, {
          ...body,
          id: existing.id,
          matchers: body.matchers ?? existing.matchers,
          actions: body.actions ?? existing.actions,
        });
        if (body.enabled === false && state.disableReadbackStuck) {
          // The write "succeeds" but the readback still reports enabled - the
          // Cloudflare rule may keep delivering while Arcops must not assume
          // the disable landed.
          existing.enabled = true;
        }
        return cfResponse(existing);
      }
      return cfResponse(state.rules);
    }
    if (url.includes('/dns_records') && url.includes('type=MX')) {
      return cfResponse([
        {
          id: 'mx-1',
          name: state.zoneName,
          content: 'route1.mx.cloudflare.net',
          priority: 10,
        },
      ]);
    }
    if (url.endsWith('/zones/zone-1')) {
      return cfResponse({
        id: 'zone-1',
        name: state.zoneName,
        account: { id: 'account-1', name: 'Account 1' },
      });
    }
    if (url.includes('/workers/scripts/')) {
      if (url.includes('/settings')) {
        return state.workerExists
          ? cfResponse({
              bindings: [{ type: 'plain_text', name: 'ARCOPS_INBOX_URL', text: state.webhookUrl }],
            })
          : cfResponse({}, 404);
      }
      if (url.includes('/content/v2')) {
        return state.workerExists
          ? new Response(CLOUDFLARE_WORKER_SOURCE, {
              status: 200,
              headers: { 'content-type': 'application/javascript' },
            })
          : cfResponse({}, 404);
      }
      if (url.includes('/secrets/ARCOPS_INBOX_SECRET')) {
        return state.secretExists ? cfResponse({}) : cfResponse({}, 404);
      }
      if (url.includes('/secrets') && method === 'PUT') {
        state.secretExists = true;
        return cfResponse({ name: 'ARCOPS_INBOX_SECRET', type: 'secret_text' });
      }
      if (method === 'PUT') {
        state.workerExists = true;
        return cfResponse({ id: state.workerName, created_on: '2026-01-01' });
      }
      return cfResponse({});
    }
    throw new Error(`unexpected provider request: ${url}`);
  }) as typeof fetch;
  return { fetchImpl, requestedUrls: () => [...requestedUrls] };
}

describePg('email receive addresses - real Postgres invariants', () => {
  let sql: postgres.Sql;
  const orgId = 'org-receive-addresses-pg';
  const baUserId = 'user-receive-addresses-pg';
  const orgBId = 'org-receive-addresses-pg-b';
  const connectionUid = 'epc_receive_addresses_pg';
  const channelUid = 'esc_receive_addresses_pg';
  let siteId: number;
  let connectionId: number;
  let channelId: number;
  const workerName = 'arcops-inbox-receive_addresses_pg';
  const webhookUrl = `http://localhost/api/email/webhooks/cloudflare/${connectionUid}`;
  const zoneName = 'receive-addresses.test';
  const domain = 'receive-addresses.test';
  const supportAddress = `support@${domain}`;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 4 });
    // The drizzle migrator runs migrations through its own client; sharing the
    // test client here breaks postgres.js `sql.json` serialization afterwards,
    // so keep migration strictly on a separate connection.
    const migrationSql = postgres(PG_URL!, { max: 2 });
    await migrationSql.unsafe(
      'DROP SCHEMA public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;',
    );
    await migrate(drizzle(migrationSql), {
      migrationsFolder: './src/db/migrations',
    });
    await migrationSql.end({ timeout: 5 });
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Receive Addresses', 'receive-addresses-pg', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${baUserId}, 'Receive Addresses', 'receive-addresses@test.dev', true, now(), now())
    `;
    const [legacyUser] = await sql`
      INSERT INTO users (email, name)
      VALUES ('receive-addresses-legacy@test.dev', 'Receive Addresses')
      RETURNING id
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES (${domain}, 'Receive Addresses', ${orgId}, ${legacyUser.id})
      RETURNING id
    `;
    siteId = site.id;
    const { currentCiphertextKeyId } = await import('@/lib/crypto');
    const { encryptEmailCredentials } = await import('./credentials');
    const encrypted = encryptEmailCredentials({
      accessToken: 'access-token',
      tokenType: 'Bearer',
      scope: ['cloudflare_email'],
      webhookSigningSecret: 'worker-secret',
    });
    const [connection] = await sql`
      INSERT INTO email_provider_connections (
        connection_uid, org_id, provider, auth_mode, encrypted_credentials,
        ciphertext_key_id, scopes_json, external_account_json, authorization_version,
        credential_version, status
      ) VALUES (
        ${connectionUid}, ${orgId}, 'cloudflare_email', 'oauth',
        ${encrypted}, ${currentCiphertextKeyId()}, '["cloudflare_email"]'::jsonb,
        ${sql.json({ accounts: [{ id: 'account-1', name: 'Account 1' }] })}, 1, 1,
        'active'
      )
      RETURNING id
    `;
    connectionId = connection.id;
    const [channel] = await sql`
      INSERT INTO email_site_channels (
        channel_uid, org_id, site_id, direction, connection_id,
        address, domain, binding_version, status, provider_resource_json,
        created_at, updated_at
      ) VALUES (
        ${channelUid}, ${orgId}, ${siteId}, 'receive', ${connectionId},
        ${supportAddress}, ${domain}, 1, 'active',
        ${sql.json({
          accountId: 'account-1',
          zoneId: 'zone-1',
          workerName,
          workerSecretAuthorizationVersion: 1,
        })},
        ${new Date()}, ${new Date()}
      )
      RETURNING id
    `;
    channelId = channel.id;
    await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES (
        'ear_support_pg', ${orgId}, ${siteId}, ${channelId},
        ${supportAddress}, 'support', true, true, 'active'
      )
    `;
  }, 300_000);

  beforeEach(async () => {
    await sql`
      DELETE FROM email_receive_addresses
      WHERE org_id = ${orgId} AND channel_id = ${channelId}
    `;
    await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES (
        'ear_support_pg', ${orgId}, ${siteId}, ${channelId},
        ${supportAddress}, 'support', true, true, 'active'
      )
    `;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  test('existing active channel keeps an active primary address (backfill contract)', async () => {
    const { listReceiveAddressesForChannel } = await import('./addresses');
    const addresses = await listReceiveAddressesForChannel(orgId, channelId);
    expect(addresses).toHaveLength(1);
    expect(addresses[0].address).toBe(`support@${domain}`);
    expect(addresses[0].localPart).toBe('support');
    expect(addresses[0].isPrimary).toBe(true);
    expect(addresses[0].status).toBe('active');
    expect(addresses[0].desiredEnabled).toBe(true);
  });

  test('adding a second and third prefix creates independent drafts', async () => {
    const { addReceiveAddress, listReceiveAddressesForChannel } = await import('./addresses');
    const second = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'legal',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    expect(second.address).toBe(`legal@${domain}`);
    expect(second.status).toBe('draft');
    expect(second.desired_enabled).toBe(true);
    expect(second.is_primary).toBe(false);
    await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'founder',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const all = await listReceiveAddressesForChannel(orgId, channelId);
    expect(all).toHaveLength(3);
    expect(all.find((address) => address.localPart === 'support')?.status).toBe('active');
  });

  test('duplicate address in the same workspace is rejected', async () => {
    const { addReceiveAddress } = await import('./addresses');
    await expect(
      addReceiveAddress({
        orgId,
        siteId,
        channelId,
        connectionId,
        localPart: 'support',
        auditActor: { email: 'receive-addresses@test.dev' },
      }),
    ).rejects.toMatchObject({ code: 'receive_address_in_use', httpStatus: 409 });
  });

  test('a disabled historical row cannot be re-enabled after the address is re-added', async () => {
    const { addReceiveAddress, setReceiveAddressDesired } = await import('./addresses');
    await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES (
        'ear_reused_disabled_pg', ${orgId}, ${siteId}, ${channelId},
        ${`reused@${domain}`}, 'reused', false, false, 'disabled'
      )
    `;
    const replacement = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'reused',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    expect(replacement.status).toBe('draft');
    let code: string | null = null;
    try {
      await setReceiveAddressDesired({
        orgId,
        siteId,
        channelId,
        connectionId,
        addressUid: 'ear_reused_disabled_pg',
        desiredEnabled: true,
        auditActor: { email: 'receive-addresses@test.dev' },
      });
    } catch (error) {
      code = (error as { code?: string }).code ?? null;
    }
    expect(code).toBe('receive_address_in_use');
  });

  test('re-adding a disabled address provisions the replacement without reviving the historical row', async () => {
    const { addReceiveAddress, listReceiveAddressesForChannel } = await import('./addresses');
    await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES (
        'ear_reprovision_disabled_pg', ${orgId}, ${siteId}, ${channelId},
        ${`reprovision@${domain}`}, 'reprovision', false, false, 'disabled'
      )
    `;
    const replacement = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'reprovision',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { checkEmailChannelHealth, getEmailProvisionPlan, provisionEmailChannel } =
        await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      await checkEmailChannelHealth({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });

      const rows = (await listReceiveAddressesForChannel(orgId, channelId)).filter(
        (row) => row.localPart === 'reprovision',
      );
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.addressUid === 'ear_reprovision_disabled_pg')).toMatchObject({
        desiredEnabled: false,
        status: 'disabled',
      });
      expect(rows.find((row) => row.addressUid === replacement.address_uid)).toMatchObject({
        desiredEnabled: true,
        status: 'active',
      });
      expect(
        state.rules.filter((rule) => rule.matchers[0]?.value === `reprovision@${domain}`),
      ).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('cross-site domain injection is rejected when saving the channel', async () => {
    const { saveEmailChannelDraft } = await import('./channels');
    await expect(
      saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: 'support@other.test',
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      }),
    ).rejects.toMatchObject({ code: 'email_domain_not_site', httpStatus: 422 });
  });

  test('cross-workspace access to a receive channel is denied', async () => {
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgBId}, 'Other Org', 'other-pg', now())
      ON CONFLICT (id) DO NOTHING
    `;
    const { resolveReceiveChannelForSite, listReceiveAddressesForChannel } =
      await import('./addresses');
    await expect(resolveReceiveChannelForSite(orgBId, siteId)).rejects.toMatchObject({
      code: 'email_channel_not_found',
      httpStatus: 404,
    });
    await expect(listReceiveAddressesForChannel(orgBId, channelId)).resolves.toEqual([]);
  });

  test('plus-addressed inbound mail resolves to the base address', async () => {
    const { resolveInboundEmailChannel } = await import('./channels');
    const match = await resolveInboundEmailChannel({
      orgId,
      connectionId,
      recipients: [`support+order-123@${domain}`],
    });
    expect(match).not.toBeNull();
    expect(match?.address).toBe(`support@${domain}`);
    expect(match?.matchedBy).toBe('plus_fallback');
    expect(match?.addressUid).toMatch(/^ear_/);
  });

  test('an active secondary address persists inbound mail without matching the primary channel projection', async () => {
    const legalAddress = `legal@${domain}`;
    await sql`
      INSERT INTO email_receive_addresses (
        address_uid, org_id, site_id, channel_id, address, local_part,
        is_primary, desired_enabled, status
      ) VALUES (
        'ear_legal_inbound_pg', ${orgId}, ${siteId}, ${channelId},
        ${legalAddress}, 'legal', false, true, 'active'
      )
    `;
    const { resolveInboundEmailChannel } = await import('./channels');
    const channel = await resolveInboundEmailChannel({
      orgId,
      connectionId,
      recipients: [legalAddress],
    });
    expect(channel).not.toBeNull();

    const messageId = '<secondary-address-inbound@receive-addresses.test>';
    const { handleInboundWebhook } = await import('@/lib/inbox');
    const result = await handleInboundWebhook(
      {
        messageId,
        envelopeTo: legalAddress,
        from: { email: 'customer@example.com', name: 'Customer' },
        to: [legalAddress],
        cc: [],
        subject: 'Secondary address delivery',
        text: 'This must reach the shared Inbox.',
        html: null,
        attachments: [],
        receivedAt: new Date().toISOString(),
      },
      {
        siteId: channel!.siteId,
        expectedAddress: channel!.address,
        orgId,
        connectionId,
        connectionUid,
        authorizationVersion: 1,
        channelId: channel!.id,
        channelUid: channel!.channelUid,
        bindingVersion: channel!.bindingVersion,
        addressUid: channel!.addressUid,
      },
    );

    expect(result).toMatchObject({ siteId });
    const [stored] = await sql`
      SELECT external_id, to_emails_json
      FROM inbox_messages
      WHERE site_id = ${siteId} AND external_id = ${messageId}
    `;
    expect(stored).toEqual({ external_id: messageId, to_emails_json: [legalAddress] });
  });

  test('desired disable keeps the effective route live until an apply', async () => {
    const { addReceiveAddress, setReceiveAddressDesired, listReceiveAddressesForChannel } =
      await import('./addresses');
    const added = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'legal',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const updated = await setReceiveAddressDesired({
      orgId,
      siteId,
      channelId,
      connectionId,
      addressUid: added.address_uid,
      desiredEnabled: false,
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    expect(updated.desired_enabled).toBe(false);
    expect(updated.status).toBe('draft'); // effective state unchanged
    const { listReceiveAddressesForChannel: list } = await import('./addresses');
    const support = (await list(orgId, channelId)).find(
      (address) => address.localPart === 'support',
    );
    expect(support?.desiredEnabled).toBe(true);
  });

  test('plan and apply create per-address literal rules without catch-all calls', async () => {
    const { addReceiveAddress } = await import('./addresses');
    await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'legal',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'founder',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    const { fetchImpl, requestedUrls } = makeCloudflareFetch(state);
    globalThis.fetch = fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      const creates = plan.plan.proposed_writes
        .filter((write) => write.operation === 'cloudflare.email_routing.rule.create')
        .map((write) => write.target)
        .sort();
      // support is live from the backfill but has no Cloudflare rule in this
      // fresh mock, so it joins founder; legal is a desired-enabled draft.
      expect(creates).toEqual([`founder@${domain}`, `legal@${domain}`, `support@${domain}`]);
      const result = await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      expect(result.channel.status).toBe('active');
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const byLocal = new Map(addresses.map((address) => [address.localPart, address]));
      expect(byLocal.get('support')?.status).toBe('active');
      expect(byLocal.get('legal')?.status).toBe('active');
      expect(byLocal.get('founder')?.status).toBe('active');
      const ruleAddresses = state.rules.map((rule) => rule.matchers[0]?.value).sort();
      expect(ruleAddresses).toEqual([`founder@${domain}`, `legal@${domain}`, `support@${domain}`]);
      expect(state.rules.every((rule) => rule.matchers[0]?.type === 'literal')).toBe(true);
      expect(requestedUrls().some((url) => url.includes('catch_all'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('stale plan is rejected when an address changes after review', async () => {
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const { addReceiveAddress } = await import('./addresses');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await addReceiveAddress({
        orgId,
        siteId,
        channelId,
        connectionId,
        localPart: 'billing',
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      await expect(
        provisionEmailChannel({
          orgId,
          siteId,
          direction: 'receive',
          baseUrl: 'http://localhost',
          planHash: plan.plan_hash,
          planExpiresAt: plan.plan.expires_at,
        }),
      ).rejects.toMatchObject({ code: 'email_plan_stale', httpStatus: 409 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('readback not satisfied after a write never marks the address active', async () => {
    const { addReceiveAddress } = await import('./addresses');
    const added = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'ops',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      createdRuleEnabled: false, // write succeeds but readback reports disabled
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const ops = addresses.find((address) => address.addressUid === added.address_uid);
      expect(ops?.status).not.toBe('active');
      expect(['pending_provider', 'error']).toContain(ops?.status ?? '');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('one address failing does not block the others', async () => {
    const { addReceiveAddress } = await import('./addresses');
    await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'analyst',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      failRuleWriteFor: `analyst@${domain}`,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const byLocal = new Map(addresses.map((address) => [address.localPart, address]));
      expect(byLocal.get('support')?.status).toBe('active');
      expect(byLocal.get('analyst')?.status).toBe('error');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('disable provider-write failure keeps the old address effective', async () => {
    const { addReceiveAddress, setReceiveAddressDesired } = await import('./addresses');
    const added = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'supportops',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    // First apply makes the address live (rule created + readback satisfied).
    const liveState: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(liveState).fetchImpl;
    const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
    const firstPlan = await getEmailProvisionPlan({
      orgId,
      siteId,
      direction: 'receive',
      baseUrl: 'http://localhost',
    });
    await provisionEmailChannel({
      orgId,
      siteId,
      direction: 'receive',
      baseUrl: 'http://localhost',
      planHash: firstPlan.plan_hash,
      planExpiresAt: firstPlan.plan.expires_at,
    });
    // Desired-disable, then apply: the provider write fails, so the address
    // must stay at its prior effective state (active) - not silently dropped.
    await setReceiveAddressDesired({
      orgId,
      siteId,
      channelId,
      connectionId,
      addressUid: added.address_uid,
      desiredEnabled: false,
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-supportops',
          name: `Arcops inbox · supportops@${domain}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: `supportops@${domain}` }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
        {
          id: 'rule-support',
          name: `Arcops inbox · support@${domain}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: `support@${domain}` }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      failRuleWriteFor: `supportops@${domain}`,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const supportops = addresses.find((address) => address.addressUid === added.address_uid);
      expect(supportops?.status).toBe('active');
      expect(supportops?.desiredEnabled).toBe(false);
      expect(supportops?.lastHealthStatus).toBe('fail');
      expect(supportops?.lastHealthError).not.toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('fresh Cloudflare apex onboarding plans the full enable + rule create path', async () => {
    const { addReceiveAddress } = await import('./addresses');
    await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'fresh',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: false,
      secretExists: false,
      routingEnabled: false,
      routingStatus: 'unconfigured',
      routingDnsMissing: true,
      supportSubaddress: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      const ops = new Set(plan.plan.proposed_writes.map((write) => write.operation));
      expect(ops.has('cloudflare.email_routing.enable')).toBe(true);
      expect(ops.has('cloudflare.email_routing.subaddress.enable')).toBe(true);
      expect(ops.has('cloudflare.worker.upsert')).toBe(true);
      expect(ops.has('cloudflare.worker.secret.upsert')).toBe(true);
      expect(ops.has('cloudflare.email_routing.rule.create')).toBe(true);
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const fresh = addresses.find((address) => address.localPart === 'fresh');
      expect(fresh?.status).toBe('active');
      expect(state.supportSubaddress).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('enables plus addressing explicitly before marking an existing receive channel active', async () => {
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      supportSubaddress: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      expect(plan.plan.proposed_writes).toContainEqual({
        operation: 'cloudflare.email_routing.subaddress.enable',
        target: domain,
        input: { support_subaddress: true },
      });
      expect(plan.plan.provider_revision.ready).toBe(false);

      const result = await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      expect(state.supportSubaddress).toBe(true);
      expect(result.channel.status).toBe('active');
      expect(
        state.rules.some((rule) => rule.matchers.some((matcher) => matcher.type === 'all')),
      ).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('keeps the channel pending when plus-addressing readback is not confirmed', async () => {
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      supportSubaddress: false,
      subaddressReadbackStuck: true,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      const result = await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      expect(state.supportSubaddress).toBe(false);
      expect(result.channel.status).toBe('pending_provider');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('apex ready with a missing receiving subdomain still plans the enable step', async () => {
    // Apex routing is ready but the receiving subdomain DNS is missing.
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: true,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      const ops = plan.plan.proposed_writes.map((write) => write.operation);
      expect(ops).toContain('cloudflare.email_routing.enable');
      expect(ops).toContain('cloudflare.email_routing.rule.create');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('single-address channel save keeps the primary projection in sync', async () => {
    const { saveEmailChannelDraft } = await import('./channels');
    const { listReceiveAddressesForChannel } = await import('./addresses');
    const saved = await saveEmailChannelDraft({
      orgId,
      siteId,
      direction: 'receive',
      value: {
        connection_uid: connectionUid,
        address: `support@${domain}`,
        account_id: 'account-1',
        zone_id: 'zone-1',
      },
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    expect(saved.address).toBe(`support@${domain}`);
    const addresses = await listReceiveAddressesForChannel(orgId, channelId);
    const primary = addresses.find((address) => address.isPrimary);
    expect(primary?.address).toBe(`support@${domain}`);
    expect(primary?.status).toBe('active'); // unchanged re-save never resets it
  });

  test('saving a disabled receive channel re-enables the same primary address on apply', async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: false,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const {
        disableEmailChannel,
        getEmailProvisionPlan,
        provisionEmailChannel,
        saveEmailChannelDraft,
      } = await import('./channels');
      const { listReceiveAddressesForChannel } = await import('./addresses');

      await disableEmailChannel(orgId, siteId, 'receive');
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: supportAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });

      const [savedPrimary] = await listReceiveAddressesForChannel(orgId, channelId);
      expect(savedPrimary.status).toBe('disabled');
      expect(savedPrimary.desiredEnabled).toBe(true);

      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });

      const [activePrimary] = await listReceiveAddressesForChannel(orgId, channelId);
      expect(activePrimary.status).toBe('active');
      expect(activePrimary.desiredEnabled).toBe(true);
      expect(state.rules[0]?.enabled).toBe(true);
      const [channel] = await sql`
        SELECT status FROM email_site_channels
        WHERE org_id = ${orgId} AND id = ${channelId}
      `;
      expect(channel.status).toBe('active');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('reconfiguring the primary retires the prior CF rule on the next apply', async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    await sql`
      UPDATE email_receive_addresses
      SET status = 'active',
        provider_resource_json = ${sql.json({ ruleId: 'rule-support' })},
        updated_at = now()
      WHERE org_id = ${orgId} AND channel_id = ${channelId} AND is_primary
    `;
    const newPrimaryAddress = `billing@${domain}`;
    const { saveEmailChannelDraft, getEmailProvisionPlan, provisionEmailChannel } =
      await import('./channels');
    const { listReceiveAddressesForChannel } = await import('./addresses');
    // Re-save with a new primary local-part. The prior CF rule for support@
    // is live and enabled, routing to our worker.
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: newPrimaryAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      // After save the primary row is rewritten in place to the new address.
      const saved = await listReceiveAddressesForChannel(orgId, channelId);
      expect(saved).toHaveLength(1);
      expect(saved[0].address).toBe(newPrimaryAddress);
      expect(saved[0].status).toBe('draft');
      // The prior {address, ruleId} is persisted on the sidecar so the
      // save -> review -> apply workflow can retire the orphan CF rule.
      expect(saved[0].pendingDisableRuleJson).toEqual({
        address: supportAddress,
        ruleId: 'rule-support',
      });

      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      // The plan emits a disable op for the orphan support@ rule AND a
      // create op for the new billing@ address.
      const ops = plan.plan.proposed_writes.map((write) => write.operation);
      expect(ops).toContain('cloudflare.email_routing.rule.disable');
      expect(ops).toContain('cloudflare.email_routing.rule.create');
      const pendingDisable = plan.plan.provider_revision.addresses?.[saved[0].addressUid] as {
        pending_disable?: { address: string; rule_id: string; op?: string };
      };
      expect(pendingDisable?.pending_disable).toMatchObject({
        address: supportAddress,
        rule_id: 'rule-support',
        op: 'cloudflare.email_routing.rule.disable',
      });

      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });

      // The orphan CF rule is disabled with readback confirmation.
      const supportRule = state.rules.find((rule) => rule.id === 'rule-support');
      expect(supportRule?.enabled).toBe(false);
      // A new rule was created for billing@ and is enabled.
      const billingRule = state.rules.find((rule) => rule.matchers[0]?.value === newPrimaryAddress);
      expect(billingRule?.enabled).toBe(true);
      // The sidecar is cleared once the disable readback is confirmed.
      const after = await listReceiveAddressesForChannel(orgId, channelId);
      expect(after).toHaveLength(1);
      expect(after[0].address).toBe(newPrimaryAddress);
      expect(after[0].status).toBe('active');
      expect(after[0].pendingDisableRuleJson).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('reconfigure preserves the sidecar with lastError when the disable readback is unconfirmed', async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    await sql`
      UPDATE email_receive_addresses
      SET status = 'active',
        provider_resource_json = ${sql.json({ ruleId: 'rule-support' })},
        updated_at = now()
      WHERE org_id = ${orgId} AND channel_id = ${channelId} AND is_primary
    `;
    const newAddress = `billing@${domain}`;
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      disableReadbackStuck: true,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { saveEmailChannelDraft, getEmailProvisionPlan, provisionEmailChannel } =
        await import('./channels');
      const { listReceiveAddressesForChannel } = await import('./addresses');
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: newAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      // The disable write "succeeded" but the readback still reports the rule
      // enabled - the orphan may still deliver. The sidecar is preserved with
      // lastError so the next reviewed apply retries, and the new billing@
      // address is NOT flipped to error (preserve-delivery semantics).
      const after = await listReceiveAddressesForChannel(orgId, channelId);
      expect(after).toHaveLength(1);
      expect(after[0].address).toBe(newAddress);
      expect(after[0].status).not.toBe('error');
      expect(after[0].pendingDisableRuleJson).toMatchObject({
        address: supportAddress,
        ruleId: 'rule-support',
        lastError: 'disable_readback_unconfirmed',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('reconfigure disable transport failure preserves the sidecar with lastError', async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    await sql`
      UPDATE email_receive_addresses
      SET status = 'active',
        provider_resource_json = ${sql.json({ ruleId: 'rule-support' })},
        updated_at = now()
      WHERE org_id = ${orgId} AND channel_id = ${channelId} AND is_primary
    `;
    const newAddress = `billing@${domain}`;
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      failRuleWriteFor: supportAddress,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { saveEmailChannelDraft, getEmailProvisionPlan, provisionEmailChannel } =
        await import('./channels');
      const { listReceiveAddressesForChannel } = await import('./addresses');
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: newAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      // The disable write itself threw (502 on the PUT). The sidecar is
      // preserved with the provider error code so the next apply retries,
      // and the new billing@ address state is not flipped to error.
      const after = await listReceiveAddressesForChannel(orgId, channelId);
      expect(after).toHaveLength(1);
      expect(after[0].address).toBe(newAddress);
      expect(after[0].status).not.toBe('error');
      expect(after[0].pendingDisableRuleJson).toMatchObject({
        address: supportAddress,
        ruleId: 'rule-support',
      });
      expect(after[0].pendingDisableRuleJson?.lastError).toBeTruthy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('reconfigure clears the sidecar when the orphan rule was already retired', async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    await sql`
      UPDATE email_receive_addresses
      SET status = 'active',
        provider_resource_json = ${sql.json({ ruleId: 'rule-support' })},
        updated_at = now()
      WHERE org_id = ${orgId} AND channel_id = ${channelId} AND is_primary
    `;
    const newAddress = `billing@${domain}`;
    // The orphan CF rule for support@ was already disabled out of band, so
    // the plan op is `keep` and the apply no-ops + clears the sidecar.
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: false,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { saveEmailChannelDraft, getEmailProvisionPlan, provisionEmailChannel } =
        await import('./channels');
      const { listReceiveAddressesForChannel } = await import('./addresses');
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: newAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      // The orphan rule is already disabled, so the plan emits no disable op
      // for support@ (it falls through to `keep`).
      const pendingDisable = plan.plan.provider_revision.addresses?.[
        (await listReceiveAddressesForChannel(orgId, channelId))[0]!.addressUid
      ] as { pending_disable?: { op?: string } };
      expect(pendingDisable?.pending_disable?.op).toBe('keep');
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const after = await listReceiveAddressesForChannel(orgId, channelId);
      expect(after).toHaveLength(1);
      expect(after[0].pendingDisableRuleJson).toBeNull();
      const supportRule = state.rules.find((rule) => rule.id === 'rule-support');
      expect(supportRule?.enabled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('same-address re-save does not stash a pending disable sidecar', async () => {
    const { saveEmailChannelDraft } = await import('./channels');
    const { listReceiveAddressesForChannel } = await import('./addresses');
    await saveEmailChannelDraft({
      orgId,
      siteId,
      direction: 'receive',
      value: {
        connection_uid: connectionUid,
        address: supportAddress,
        account_id: 'account-1',
        zone_id: 'zone-1',
      },
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    const primary = (await listReceiveAddressesForChannel(orgId, channelId)).find(
      (address) => address.isPrimary,
    );
    expect(primary?.address).toBe(supportAddress);
    expect(primary?.pendingDisableRuleJson).toBeNull();
  });

  test("rename then revert (without an apply) clears the sidecar and the next apply keeps the row's own rule live", async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = now()
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    await sql`
      UPDATE email_receive_addresses
      SET status = 'active',
        provider_resource_json = ${sql.json({ ruleId: 'rule-support' })},
        pending_disable_rule_json = null,
        updated_at = now()
      WHERE org_id = ${orgId} AND channel_id = ${channelId} AND is_primary
    `;
    const renamedAddress = `billing@${domain}`;
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { saveEmailChannelDraft, getEmailProvisionPlan, provisionEmailChannel } =
        await import('./channels');
      const { listReceiveAddressesForChannel } = await import('./addresses');

      // Step 1: rename A -> B without applying. The prior {support, rule-support}
      // sidecar is stashed so the orphan CF rule can be retired on the next apply.
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: renamedAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      const afterRename = await listReceiveAddressesForChannel(orgId, channelId);
      expect(afterRename).toHaveLength(1);
      expect(afterRename[0].address).toBe(renamedAddress);
      expect(afterRename[0].pendingDisableRuleJson).toEqual({
        address: supportAddress,
        ruleId: 'rule-support',
      });

      // Step 2: revert B -> A without applying. The user reclaims support@, so
      // the sidecar's rule is the row's own live rule again - the sidecar must
      // be dropped so the next apply never disables it.
      await saveEmailChannelDraft({
        orgId,
        siteId,
        direction: 'receive',
        value: {
          connection_uid: connectionUid,
          address: supportAddress,
          account_id: 'account-1',
          zone_id: 'zone-1',
        },
        auditActor: { email: 'receive-addresses@test.dev' },
      });
      const afterRevert = await listReceiveAddressesForChannel(orgId, channelId);
      expect(afterRevert).toHaveLength(1);
      expect(afterRevert[0].address).toBe(supportAddress);
      expect(afterRevert[0].status).toBe('draft');
      expect(afterRevert[0].providerResourceJson).toBeNull();
      expect(afterRevert[0].pendingDisableRuleJson).toBeNull();

      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      // No disable op should appear: support@ keeps its own live rule.
      const ops = plan.plan.proposed_writes.map((write) => write.operation);
      expect(ops).not.toContain('cloudflare.email_routing.rule.disable');
      const revision = plan.plan.provider_revision.addresses?.[afterRevert[0]!.addressUid] as {
        op?: string;
        pending_disable?: { address?: string; rule_id?: string } | null;
      };
      expect(revision?.op).toBe('keep');
      expect(revision?.pending_disable).toBeNull();

      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });

      // The row's own CF rule stays enabled and the row stays active - the
      // rename-revert self-disable sequence does not retire the live route.
      const supportRule = state.rules.find((rule) => rule.id === 'rule-support');
      expect(supportRule?.enabled).toBe(true);
      const after = await listReceiveAddressesForChannel(orgId, channelId);
      expect(after).toHaveLength(1);
      expect(after[0].address).toBe(supportAddress);
      expect(after[0].status).toBe('active');
      expect(after[0].providerResourceJson?.ruleId).toBe('rule-support');
      expect(after[0].pendingDisableRuleJson).toBeNull();
      const [channel] = await sql`
        SELECT status FROM email_site_channels
        WHERE org_id = ${orgId} AND id = ${channelId}
      `;
      expect(channel.status).toBe('active');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a stale sidecar whose address matches the row's own address is cleared instead of disabling the row's own rule", async () => {
    await sql`
      UPDATE email_site_channels
      SET status = 'active', updated_at = ${new Date()}
      WHERE org_id = ${orgId} AND id = ${channelId}
    `;
    // Simulate the buggy pre-fix post-revert state directly: the row reclaims
    // support@ (its own live rule rule-support) yet carries a stale sidecar
    // {support, rule-support}. The apply guard must keep the rule enabled and
    // clear the sidecar instead of disabling the row's own route.
    await sql`
      UPDATE email_receive_addresses
      SET status = 'active',
        provider_resource_json = ${sql.json({ ruleId: 'rule-support' })},
        pending_disable_rule_json = ${sql.json({ address: supportAddress, ruleId: 'rule-support' })},
        updated_at = ${new Date()}
      WHERE org_id = ${orgId} AND channel_id = ${channelId} AND is_primary
    `;
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-support',
          name: `Arcops inbox · ${supportAddress}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: supportAddress }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan, provisionEmailChannel } = await import('./channels');
      const { listReceiveAddressesForChannel } = await import('./addresses');

      const seeded = await listReceiveAddressesForChannel(orgId, channelId);
      expect(seeded[0]?.address).toBe(supportAddress);
      expect(seeded[0]?.pendingDisableRuleJson).toEqual({
        address: supportAddress,
        ruleId: 'rule-support',
      });

      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      // The planner still surfaces the stale sidecar (planning has no guard);
      // the apply guard is what must suppress the disable.
      const revision = plan.plan.provider_revision.addresses?.[seeded[0]!.addressUid] as {
        op?: string;
        pending_disable?: { address?: string; rule_id?: string; op?: string };
      };
      expect(revision?.op).toBe('keep');
      expect(revision?.pending_disable).toMatchObject({
        address: supportAddress,
        rule_id: 'rule-support',
        op: 'cloudflare.email_routing.rule.disable',
      });

      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });

      // The row's own CF rule stays enabled and the row stays active; the
      // stale sidecar is cleared without disabling the live route.
      const supportRule = state.rules.find((rule) => rule.id === 'rule-support');
      expect(supportRule?.enabled).toBe(true);
      const after = await listReceiveAddressesForChannel(orgId, channelId);
      expect(after).toHaveLength(1);
      expect(after[0].address).toBe(supportAddress);
      expect(after[0].status).toBe('active');
      expect(after[0].providerResourceJson?.ruleId).toBe('rule-support');
      expect(after[0].pendingDisableRuleJson).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('inbound resolution fails closed for a disconnected Workspace grant', async () => {
    const { resolveInboundEmailChannel } = await import('./channels');
    // Active by default - resolves.
    const before = await resolveInboundEmailChannel({
      orgId,
      connectionId,
      recipients: [`support@${domain}`],
    });
    expect(before?.address).toBe(`support@${domain}`);
    // After disconnect the grant must never ingest new mail.
    await sql`
      UPDATE email_provider_connections
      SET status = 'disconnected', updated_at = now()
      WHERE id = ${connectionId}
    `;
    const after = await resolveInboundEmailChannel({
      orgId,
      connectionId,
      recipients: [`support@${domain}`],
    });
    expect(after).toBeNull();
    await sql`
      UPDATE email_provider_connections
      SET status = 'active', updated_at = now()
      WHERE id = ${connectionId}
    `;
  });

  test('disable apply with an unconfirmed readback keeps the address active', async () => {
    const { addReceiveAddress, setReceiveAddressDesired } = await import('./addresses');
    const added = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'readbackops',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    // First apply makes it live (rule created + readback satisfied).
    const liveState: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(liveState).fetchImpl;
    const { checkEmailChannelHealth, getEmailProvisionPlan, provisionEmailChannel } =
      await import('./channels');
    const firstPlan = await getEmailProvisionPlan({
      orgId,
      siteId,
      direction: 'receive',
      baseUrl: 'http://localhost',
    });
    await provisionEmailChannel({
      orgId,
      siteId,
      direction: 'receive',
      baseUrl: 'http://localhost',
      planHash: firstPlan.plan_hash,
      planExpiresAt: firstPlan.plan.expires_at,
    });
    // Simulate a local state that had not yet converged even though this fresh
    // provider read observes the exact Arcops rule enabled.
    await sql`
      UPDATE email_receive_addresses
      SET status = 'pending_provider', updated_at = now()
      WHERE address_uid = ${added.address_uid}
    `;
    await setReceiveAddressDesired({
      orgId,
      siteId,
      channelId,
      connectionId,
      addressUid: added.address_uid,
      desiredEnabled: false,
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    // Disable write "succeeds" but the readback still reports the rule enabled.
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-readbackops',
          name: `Arcops inbox · readbackops@${domain}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: `readbackops@${domain}` }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
        {
          id: 'rule-support',
          name: `Arcops inbox · support@${domain}`,
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: `support@${domain}` }],
          actions: [{ type: 'worker', value: [workerName] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
      disableReadbackStuck: true,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const readbackops = addresses.find((address) => address.addressUid === added.address_uid);
      // The effective status must NOT move to disabled (or error) while the
      // provider readback is inconclusive - the resolver keeps accepting the
      // address so mail is not silently dropped.
      expect(readbackops?.status).toBe('active');
      expect(readbackops?.desiredEnabled).toBe(false);
      expect(readbackops?.lastHealthStatus).toBe('fail');
      expect(readbackops?.lastHealthError).toBe('disable_readback_unconfirmed');
      await checkEmailChannelHealth({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      const afterHealth = (await listReceiveAddressesForChannel(orgId, channelId)).find(
        (address) => address.addressUid === added.address_uid,
      );
      expect(afterHealth?.status).toBe('active');
      expect(afterHealth?.lastHealthStatus).toBe('fail');
      expect(afterHealth?.lastHealthError).toBe('disable_readback_unconfirmed');

      // A transport/provider error is also ambiguous: the disable may not
      // have landed, so an older pending local status must not make the
      // resolver discard mail from the still-enabled Arcops rule.
      await sql`
        UPDATE email_receive_addresses
        SET status = 'pending_provider', updated_at = now()
        WHERE address_uid = ${added.address_uid}
      `;
      state.disableReadbackStuck = false;
      state.failRuleWriteFor = `readbackops@${domain}`;
      const failedWritePlan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: failedWritePlan.plan_hash,
        planExpiresAt: failedWritePlan.plan.expires_at,
      });
      const afterFailedWrite = (await listReceiveAddressesForChannel(orgId, channelId)).find(
        (address) => address.addressUid === added.address_uid,
      );
      expect(afterFailedWrite?.status).toBe('active');
      expect(afterFailedWrite?.desiredEnabled).toBe(false);
      expect(afterFailedWrite?.lastHealthStatus).toBe('fail');
      expect(afterFailedWrite?.lastHealthError).toBe('cloudflare_transient_error');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('desired-disabled address never plans a replacement or enables a foreign rule', async () => {
    const { addReceiveAddress, setReceiveAddressDesired } = await import('./addresses');
    const added = await addReceiveAddress({
      orgId,
      siteId,
      channelId,
      connectionId,
      localPart: 'foreignops',
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    await setReceiveAddressDesired({
      orgId,
      siteId,
      channelId,
      connectionId,
      addressUid: added.address_uid,
      desiredEnabled: false,
      auditActor: { email: 'receive-addresses@test.dev' },
    });
    // The address's Cloudflare rule points at a foreign destination - Arcops
    // must never replace it or enable its own route while the address is
    // desired-disabled.
    const state: CloudflareState = {
      zoneName,
      workerName,
      webhookUrl,
      rules: [
        {
          id: 'rule-foreign',
          name: 'Customer service · foreignops',
          enabled: true,
          matchers: [{ type: 'literal', field: 'to', value: `foreignops@${domain}` }],
          actions: [{ type: 'worker', value: ['customer-service-worker'] }],
        },
      ],
      workerExists: true,
      secretExists: true,
      routingEnabled: true,
      routingStatus: 'ready',
      routingDnsMissing: false,
    };
    globalThis.fetch = makeCloudflareFetch(state).fetchImpl;
    try {
      const { getEmailProvisionPlan } = await import('./channels');
      const plan = await getEmailProvisionPlan({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
      });
      const foreignOpsWrites = plan.plan.proposed_writes.filter((write) =>
        String(write.target).includes('foreignops'),
      );
      expect(foreignOpsWrites).toEqual([]);
      expect(
        plan.plan.conflicts.some(
          (conflict) =>
            conflict.code === 'cloudflare_address_rule_conflict' &&
            String(conflict.details?.address ?? '').includes('foreignops'),
        ),
      ).toBe(false);
      const { provisionEmailChannel } = await import('./channels');
      await provisionEmailChannel({
        orgId,
        siteId,
        direction: 'receive',
        baseUrl: 'http://localhost',
        planHash: plan.plan_hash,
        planExpiresAt: plan.plan.expires_at,
      });
      const { listReceiveAddressesForChannel } = await import('./addresses');
      const addresses = await listReceiveAddressesForChannel(orgId, channelId);
      const foreignOps = addresses.find((address) => address.addressUid === added.address_uid);
      expect(foreignOps?.status).toBe('disabled');
      expect(state.rules.find((rule) => rule.id === 'rule-foreign')).toMatchObject({
        enabled: true,
        actions: [{ type: 'worker', value: ['customer-service-worker'] }],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

const originalFetch = globalThis.fetch;
