// src/tests/cross-tenant-setup.ts
//
// §8.3.2 ① - fixtures for the cross-tenant privilege-escalation suite.
// Provisions a clean test database (DROP schema + drizzle migrate from zero)
// and seeds two orgs (A, B), each with legacy + Better Auth users, a signed
// browser session, a site, and one real row for every manifest resource kind.
// Org A also receives a real org-scoped BA send key and legacy compatibility
// keys. All paths resolve through production auth code; there is no auth mock.
//
// Env (set by cross-tenant.test.ts BEFORE this module is imported):
//   DATABASE_URL          - the throwaway test Postgres (== TEST_DATABASE_URL)
//   BETTER_AUTH_URL/SECRET - required by the lazy `auth` singleton if used.
//
// All fixtures carry the `cross-tenant` marker (org slugs / site domains /
// token names) so a re-run cleans up its own rows even if migrate is skipped.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
// systemDb is the sanctioned raw-db export (src/lib/db/tenant.ts) for system
// contexts - a test seeder is one. Using it keeps this file off the tenant-guard
// ratchet (no @/db/client / @/lib/db import); the seeder is org-explicit by
// construction (it stamps org_id on every row it writes).
import { systemDb as db } from '@/lib/db/tenant';
import { createToken } from '@/lib/api-tokens';
import {
  account as baAccount,
  agentConversations,
  agentJobs,
  agentMessages,
  agentRuns,
  agentRuntimes,
  auditEvents,
  bingProviderConnections,
  bingSiteBindings,
  bingSubmissions,
  indexNowSiteCredentials,
  campaigns,
  directories,
  events,
  emailProviderConnections,
  emailReceiveAddresses,
  emailSiteChannels,
  employeeThreadControls,
  employeeThreadReadStates,
  eventDeliveries,
  funnels,
  gscConnections,
  gscDaily,
  gscSiteConnections,
  gscSiteLinks,
  growthExperiments,
  growthWorkCards,
  growthWorkCardEvents,
  growthSignals,
  attentionRecords,
  inboxMessages,
  inboxDrafts,
  inboxOutboundDeliveries,
  inboxThreads,
  issueActions,
  legacyUserMap,
  legacyTokenOrg,
  member,
  lifecycleDefinitions,
  notificationEndpoints,
  opsIssues,
  siteGeoCitationGaps,
  siteGeoPrompts,
  organicOpportunities,
  organization,
  outboundEvents,
  productAccounts,
  productUsers,
  seoCalendarItems,
  seoCalendarPlans,
  session as baSession,
  sessions,
  siteContextNodes,
  siteDirectorySubmissions,
  siteLearnedRules,
  sites,
  stripeCharges,
  stripeCustomers,
  stripeProviderConnections,
  discordBots,
  telegramBots,
  user as baUser,
  users,
  yandexProviderConnections,
  yandexSiteBindings,
} from '@/db/schema';
import { encrypt } from '@/lib/crypto';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import type { TenantResourceKind } from './cross-tenant-resource-manifest';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import { utcDayKey } from '@/lib/utc-day';

export type TenantResourceFixtures = Record<TenantResourceKind, string | number>;

export type CrossTenantFixtures = {
  orgAId: string;
  orgBId: string;
  orgAUserId: number;
  orgBUserId: number;
  orgABaUserId: string;
  orgAMemberBaUserId: string;
  orgBBaUserId: string;
  orgASiteId: number;
  orgBSiteId: number;
  orgBSiteDomain: string;
  orgASiteDomain: string;
  // Real ts_ read-scope key bound to org A (low-privilege org key).
  orgAToken: string;
  // Send implies write/read, so it exercises tenant checks past scope gating.
  orgASendToken: string;
  // api_tokens.id for the send key (audit_logs.api_key_id stores String(id)).
  orgASendTokenId: number;
  // Real Better Auth browser sessions, each pinned to its own active org.
  orgASessionToken: string;
  orgAMemberSessionToken: string;
  orgBSessionToken: string;
  // Real org-scoped Better Auth API key (send scope) for the second auth harness.
  orgABaApiKey: string;
  orgABaApiKeyId: string;
  // Real Better Auth API key constrained to org A's primary site. This must
  // never widen to a workspace readback when a site query is malformed or
  // appended to a workspace Doctor route.
  orgASiteBaApiKey: string;
  orgBBaApiKeyId: string;
  orgBLegacyTokenId: number;
};

// Wipe the test DB to a known empty state and apply every migration from
// src/db/migrations (0000 -> head, including the §8.3.2 audit_logs columns).
// drizzle-orm's migrator keeps its __drizzle_migrations bookkeeping table in a
// dedicated `drizzle` schema (NOT public), so both schemas must be dropped -
// otherwise migrate sees every migration as already-applied and skips the DDL,
// leaving the DB empty. Recreate `public`; migrate recreates `drizzle`.
export async function resetAndMigrate(): Promise<void> {
  assertDisposablePostgresUrl(process.env.DATABASE_URL ?? '', 'DATABASE_URL');
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE`);
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);
  await db.execute(sql`CREATE SCHEMA public`);
  await migrate(db, { migrationsFolder: './src/db/migrations' });
}

// Remove only rows this suite created (by marker), so a re-run that skips the
// full DROP/migrate (local dev iterating) still seeds cleanly. Safe to call
// before resetAndMigrate or on its own.
export async function cleanFixtures(): Promise<void> {
  await db.delete(sites).where(sql`domain LIKE '%.cross-tenant.test'`);
  await db.delete(directories).where(sql`slug LIKE 'ct-resource-%'`);
  await db.delete(gscConnections);
  await db.delete(legacyTokenOrg).where(sql`migration_run = 'cross-tenant-suite'`);
  await db.delete(users).where(sql`email LIKE '%@cross-tenant.test'`);
  await db.delete(baSession).where(sql`token LIKE 'ct-%'`);
  await db.delete(member).where(sql`id LIKE 'ct-%'`);
  await db.delete(baUser).where(sql`email LIKE '%@cross-tenant.test'`);
  await db.delete(organization).where(sql`slug LIKE 'ct-%'`);
}

export async function seedCrossTenant(): Promise<CrossTenantFixtures> {
  await cleanFixtures();

  // ── Org A ──────────────────────────────────────────────────────────────
  // organization.id/createdAt have no DB defaults (Better Auth generates them);
  // stamp explicitly so a raw drizzle insert matches the BA shape.
  const nowA = new Date();
  const [orgA] = await db
    .insert(organization)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Org A',
      slug: 'ct-org-a',
      createdAt: nowA,
    })
    .returning();
  const [userA] = await db
    .insert(users)
    .values({
      email: 'a@cross-tenant.test',
      name: 'CT User A',
    })
    .returning();
  await db.insert(legacyTokenOrg).values({
    tokenUserId: userA.id,
    orgId: orgA.id,
    migrationRun: 'cross-tenant-suite',
  });
  const [siteA] = await db
    .insert(sites)
    .values({
      domain: 'site-a.cross-tenant.test',
      name: 'CT Site A',
      orgId: orgA.id,
      userId: userA.id,
    })
    .returning();

  // ── Org B ──────────────────────────────────────────────────────────────
  const nowB = new Date();
  const [orgB] = await db
    .insert(organization)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Org B',
      slug: 'ct-org-b',
      createdAt: nowB,
    })
    .returning();
  const [userB] = await db
    .insert(users)
    .values({
      email: 'b@cross-tenant.test',
      name: 'CT User B',
    })
    .returning();
  await db.insert(legacyTokenOrg).values({
    tokenUserId: userB.id,
    orgId: orgB.id,
    migrationRun: 'cross-tenant-suite',
  });
  const [siteB] = await db
    .insert(sites)
    .values({
      domain: 'site-b.cross-tenant.test',
      name: 'CT Site B',
      orgId: orgB.id,
      userId: userB.id,
    })
    .returning();

  const baNow = new Date();
  const [baUserA] = await db
    .insert(baUser)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Browser User A',
      email: 'browser-a@cross-tenant.test',
      emailVerified: true,
      createdAt: baNow,
      updatedAt: baNow,
    })
    .returning();
  const [baUserB] = await db
    .insert(baUser)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Browser User B',
      email: 'browser-b@cross-tenant.test',
      emailVerified: true,
      createdAt: baNow,
      updatedAt: baNow,
    })
    .returning();
  const [baMemberA] = await db
    .insert(baUser)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Browser Member A',
      email: 'browser-member-a@cross-tenant.test',
      emailVerified: true,
      createdAt: baNow,
      updatedAt: baNow,
    })
    .returning();
  await db.insert(member).values([
    {
      id: `ct-${crypto.randomUUID()}`,
      organizationId: orgA.id,
      userId: baUserA.id,
      role: 'owner',
      createdAt: baNow,
    },
    {
      id: `ct-${crypto.randomUUID()}`,
      organizationId: orgB.id,
      userId: baUserB.id,
      role: 'owner',
      createdAt: baNow,
    },
    {
      id: `ct-${crypto.randomUUID()}`,
      organizationId: orgA.id,
      userId: baMemberA.id,
      role: 'member',
      createdAt: baNow,
    },
  ]);
  await db.insert(legacyUserMap).values([
    {
      legacyUserId: userA.id,
      betterAuthUserId: baUserA.id,
      migrationRun: 'cross-tenant-suite',
    },
    {
      legacyUserId: userB.id,
      betterAuthUserId: baUserB.id,
      migrationRun: 'cross-tenant-suite',
    },
  ]);
  const orgASessionToken = `ct-session-a-${crypto.randomUUID()}`;
  const orgBSessionToken = `ct-session-b-${crypto.randomUUID()}`;
  const orgAMemberSessionToken = `ct-session-member-a-${crypto.randomUUID()}`;
  await db.insert(baSession).values([
    {
      id: crypto.randomUUID(),
      token: orgASessionToken,
      userId: baUserA.id,
      activeOrganizationId: orgA.id,
      expiresAt: new Date(baNow.getTime() + 60 * 60 * 1000),
      createdAt: baNow,
      updatedAt: baNow,
    },
    {
      id: crypto.randomUUID(),
      token: orgBSessionToken,
      userId: baUserB.id,
      activeOrganizationId: orgB.id,
      expiresAt: new Date(baNow.getTime() + 60 * 60 * 1000),
      createdAt: baNow,
      updatedAt: baNow,
    },
    {
      id: crypto.randomUUID(),
      token: orgAMemberSessionToken,
      userId: baMemberA.id,
      activeOrganizationId: orgA.id,
      expiresAt: new Date(baNow.getTime() + 60 * 60 * 1000),
      createdAt: baNow,
      updatedAt: baNow,
    },
  ]);

  const { auth, API_KEY_SCOPES } = await import('@/lib/auth');
  const baKey = await auth.api.createApiKey({
    body: {
      name: 'cross-tenant-a-ba-send',
      organizationId: orgA.id,
      userId: baUserA.id,
      permissions: { arcops: [...API_KEY_SCOPES.send.arcops] },
      // Deliberately preserve the historical stored value. The matrix invokes
      // hundreds of routes, proving the plugin-level Arcops policy overrides
      // existing rows that were created with Better Auth's 10/day default.
      rateLimitEnabled: true,
    },
  });
  const baKeyB = await auth.api.createApiKey({
    body: {
      name: 'cross-tenant-b-ba-send',
      organizationId: orgB.id,
      userId: baUserB.id,
      permissions: { arcops: [...API_KEY_SCOPES.send.arcops] },
      rateLimitEnabled: false,
    },
  });
  const siteBaKey = await auth.api.createApiKey({
    body: {
      name: 'cross-tenant-a-ba-site-read',
      organizationId: orgA.id,
      userId: baUserA.id,
      permissions: { arcops: [...API_KEY_SCOPES.read.arcops] },
      metadata: { siteId: siteA.id },
      rateLimitEnabled: false,
    },
  });

  // Real ts_ read-scope key for org A's user. createToken inserts into
  // api_tokens (hash); verifyToken + legacyTokenOrgId resolve it to org A.
  const tokA = await createToken(userA.id, 'cross-tenant-a-read', 'read');
  const sendTokA = await createToken(userA.id, 'cross-tenant-a-send', 'send');
  const tokB = await createToken(userB.id, 'cross-tenant-b-read', 'read');

  return {
    orgAId: orgA.id,
    orgBId: orgB.id,
    orgAUserId: userA.id,
    orgBUserId: userB.id,
    orgABaUserId: baUserA.id,
    orgAMemberBaUserId: baMemberA.id,
    orgBBaUserId: baUserB.id,
    orgASiteId: siteA.id,
    orgBSiteId: siteB.id,
    orgASiteDomain: siteA.domain,
    orgBSiteDomain: siteB.domain,
    orgAToken: tokA.plaintext,
    orgASendToken: sendTokA.plaintext,
    orgASendTokenId: sendTokA.id,
    orgASessionToken,
    orgAMemberSessionToken,
    orgBSessionToken,
    orgABaApiKey: baKey.key,
    orgABaApiKeyId: baKey.id,
    orgASiteBaApiKey: siteBaKey.key,
    orgBBaApiKeyId: baKeyB.id,
    orgBLegacyTokenId: tokB.id,
  };
}

export async function seedEmailConnection(
  orgId: string,
  provider: 'resend' | 'cloudflare_email' = 'resend',
): Promise<string> {
  const connectionUid = `epc_${crypto.randomUUID().replaceAll('-', '')}`;
  await db.insert(emailProviderConnections).values({
    connectionUid,
    orgId,
    provider,
    authMode: 'oauth',
    // Migration 0033 requires active connections to carry encrypted
    // credentials. This is a synthetic, non-provider credential used only to
    // exercise tenant-bound resource reads; it is never sent to a provider.
    encryptedCredentials: encrypt('cross-tenant-test-credential'),
    status: 'active',
  });
  return connectionUid;
}

async function seedTenantResourceSet(input: {
  orgId: string;
  siteId: number;
  userId: number;
  apiTokenId: number;
  baApiKeyId: string;
  marker: 'A' | 'B';
}): Promise<TenantResourceFixtures> {
  const now = new Date();
  const marker = `ORG_${input.marker}_RESOURCE_MARKER`;
  const [site] = await db
    .select({ domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) throw new Error('cross_tenant_bing_site_fixture_missing');

  const [action] = await db
    .insert(issueActions)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      actionType: 'test.cross_tenant_probe',
      payloadJson: { marker },
      payloadPreview: marker,
      payloadHash: `hash-${input.marker}`,
      riskLevel: 'low',
      approvalState: 'required',
      executionState: 'pending',
    })
    .returning();
  const [campaign] = await db
    .insert(campaigns)
    .values({
      siteId: input.siteId,
      label: marker,
      destination: `https://site-${input.marker.toLowerCase()}.cross-tenant.test/landing`,
      utmSource: `ct-${input.marker.toLowerCase()}`,
    })
    .returning();
  const connection = await seedEmailConnection(input.orgId);
  const [emailConnection] = await db
    .select({ id: emailProviderConnections.id })
    .from(emailProviderConnections)
    .where(
      and(
        eq(emailProviderConnections.orgId, input.orgId),
        eq(emailProviderConnections.connectionUid, connection),
      ),
    )
    .limit(1);
  if (!emailConnection) throw new Error('cross_tenant_email_connection_fixture_missing');
  await db.insert(emailSiteChannels).values({
    channelUid: `email_channel_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
    orgId: input.orgId,
    siteId: input.siteId,
    direction: 'send',
    connectionId: emailConnection.id,
    address: `support@${site.domain}`,
    domain: site.domain,
    status: 'active',
  });
  const receiveChannelUid = `email_receive_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const [receiveChannel] = await db
    .insert(emailSiteChannels)
    .values({
      channelUid: receiveChannelUid,
      orgId: input.orgId,
      siteId: input.siteId,
      direction: 'receive',
      connectionId: emailConnection.id,
      address: `inbox@${site.domain}`,
      domain: site.domain,
      status: 'active',
    })
    .returning({ id: emailSiteChannels.id });
  const receiveAddressUid = `ear_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  await db.insert(emailReceiveAddresses).values({
    addressUid: receiveAddressUid,
    orgId: input.orgId,
    siteId: input.siteId,
    channelId: receiveChannel.id,
    address: `inbox@${site.domain}`,
    localPart: 'inbox',
    isPrimary: true,
    desiredEnabled: true,
    status: 'active',
  });
  const bingConnectionUid = `bing_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const bingPropertyUid =
    input.marker === 'A'
      ? 'bp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      : 'bp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const [bingConnection] = await db
    .insert(bingProviderConnections)
    .values({
      connectionUid: bingConnectionUid,
      orgId: input.orgId,
      authMode: 'api_token',
      encryptedCredentials: encrypt(
        JSON.stringify({
          authMode: 'api_token',
          apiKey: `ct-bing-${input.marker.toLowerCase()}-token`,
          tokenType: 'ApiKey',
          scope: ['webmaster.manage'],
        }),
      ),
      scopesJson: ['webmaster.manage'],
      providerAccountFingerprint: `ct-bing-fingerprint-${input.marker.toLowerCase()}`,
      status: 'active',
    })
    .returning({
      id: bingProviderConnections.id,
      connectionUid: bingProviderConnections.connectionUid,
    });
  if (!bingConnection) throw new Error('cross_tenant_bing_connection_fixture_missing');
  const stripeConnectionUid = `stripe_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const [stripeConnection] = await db
    .insert(stripeProviderConnections)
    .values({
      connectionUid: stripeConnectionUid,
      orgId: input.orgId,
      authMode: 'api_token',
      encryptedApiToken: encrypt(`sk_test_cross_tenant_${input.marker.toLowerCase()}_fixture`),
      providerAccountFingerprint: `ct-stripe-fingerprint-${input.marker.toLowerCase()}`,
      externalAccountJson: { label: `Cross-tenant Stripe ${input.marker}` },
      status: 'active',
    })
    .returning({ connectionUid: stripeProviderConnections.connectionUid });
  if (!stripeConnection) throw new Error('cross_tenant_stripe_connection_fixture_missing');
  await db.insert(bingSiteBindings).values({
    bindingUid: `bing_bind_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
    orgId: input.orgId,
    siteId: input.siteId,
    connectionId: bingConnection.id,
    bingSiteUrl: `https://${site.domain}`,
    status: 'active',
  });
  const yandexConnectionUid = `ydx_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const yandexPropertyUid =
    input.marker === 'A'
      ? 'yp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      : 'yp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const [yandexConnection] = await db
    .insert(yandexProviderConnections)
    .values({
      connectionUid: yandexConnectionUid,
      orgId: input.orgId,
      authMode: 'api_token',
      encryptedCredentials: encrypt(
        JSON.stringify({
          authMode: 'api_token',
          accessToken: `ct-yandex-${input.marker.toLowerCase()}-token`,
          yandexUserId: input.marker === 'A' ? '111111' : '222222',
          tokenType: 'OAuth',
          scope: ['webmaster:hostinfo', 'webmaster:verify'],
        }),
      ),
      scopesJson: ['webmaster:hostinfo', 'webmaster:verify'],
      providerAccountFingerprint: `ct-yandex-fingerprint-${input.marker.toLowerCase()}`,
      yandexUserId: input.marker === 'A' ? '111111' : '222222',
      status: 'active',
    })
    .returning({
      id: yandexProviderConnections.id,
      connectionUid: yandexProviderConnections.connectionUid,
    });
  if (!yandexConnection) throw new Error('cross_tenant_yandex_connection_fixture_missing');
  await db.insert(yandexSiteBindings).values({
    bindingUid: `ydx_bind_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
    orgId: input.orgId,
    siteId: input.siteId,
    connectionId: yandexConnection.id,
    yandexHostId: `https:${site.domain}:443`,
    yandexHostUrl: `https://${site.domain}/`,
    status: 'active',
  });
  const indexNowKey = input.marker === 'A' ? 'a1b2c3d4' : 'b1c2d3e4';
  await db.insert(indexNowSiteCredentials).values({
    credentialUid: `indexnow_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
    orgId: input.orgId,
    siteId: input.siteId,
    encryptedKey: encrypt(indexNowKey),
    verificationUrl: `https://${site.domain}/${indexNowKey}.txt`,
    ciphertextKeyId: 'test',
    credentialVersion: 1,
    authorizationVersion: 1,
    status: 'active',
    lastHealthStatus: 'ok',
    lastVerifiedAt: now,
  });
  const [contextNode] = await db
    .insert(siteContextNodes)
    .values({
      siteId: input.siteId,
      kind: 'root',
      slug: 'root',
      path: '',
      title: marker,
      bodyMd: marker,
    })
    .returning();
  const inbox = await seedInboxMessage(input.siteId, { marker });
  const [draft] = await db
    .insert(inboxDrafts)
    .values({
      siteId: input.siteId,
      threadId: inbox.threadId,
      authorUserId: input.userId,
      bodyText: marker,
    })
    .returning();
  const [telegramBot] = await db
    .insert(telegramBots)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      botUid: `90000${input.siteId}`,
      botUsername: `ct_${input.marker.toLowerCase()}_bot`,
      encryptedBotToken: encrypt(`90000${input.siteId}:cross_tenant_${input.marker}`)!,
      ciphertextKeyId: 'test',
      webhookSecret: `whsec_ct_${input.marker.toLowerCase()}`,
      ingestMode: 'webhook',
      status: 'paused',
    })
    .returning();
  const [discordBot] = await db
    .insert(discordBots)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      botUid: `8000000000000${String(input.siteId).padStart(5, '0')}`,
      botUsername: `ct_dc_${input.marker.toLowerCase()}`,
      guildId: `7000000000000${String(input.siteId).padStart(5, '0')}`,
      encryptedBotToken: encrypt(`dc_ct_${input.siteId}_${input.marker}`)!,
      ciphertextKeyId: 'test',
      status: 'paused',
    })
    .returning();
  const inboxDelivery = await seedOutboundDelivery(
    input.orgId,
    input.siteId,
    `provider-${input.marker.toLowerCase()}-marker`,
    marker,
  );
  const [funnel] = await db
    .insert(funnels)
    .values({
      siteId: input.siteId,
      label: marker,
      steps: ['/'],
    })
    .returning();

  const lifecycleConfig = {
    schemaVersion: 1 as const,
    scope: 'user' as const,
    activation: { event: 'activated' },
    retention: { event: 'retained', minCount: 1, windowDays: 7 },
    atRisk: { inactivityDays: 14 },
    conversionWindowDays: 30,
    acquisitionSignal: { minimumVisitors: 10, maximumActivationRate: 0.1, windowDays: 7 },
  };
  const [lifecycle] = await db
    .insert(lifecycleDefinitions)
    .values({
      siteId: input.siteId,
      version: 1,
      configJson: lifecycleConfig,
    })
    .returning();
  const experimentUid = `exp_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const [experiment] = await db
    .insert(growthExperiments)
    .values({
      experimentUid,
      siteId: input.siteId,
      lifecycleDefinitionId: lifecycle.id,
      name: marker,
      hypothesis: marker,
      target: 'activation',
      method: 'before_after',
      primaryMetric: 'activation_rate',
      guardrailsJson: [],
      baselineFrom: new Date(now.getTime() - 4 * 86_400_000),
      baselineTo: new Date(now.getTime() - 3 * 86_400_000),
      observationFrom: new Date(now.getTime() - 2 * 86_400_000),
      observationTo: new Date(now.getTime() - 86_400_000),
    })
    .returning();
  const signalUid = `sig_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const [signal] = await db
    .insert(growthSignals)
    .values({
      signalUid,
      siteId: input.siteId,
      type: 'activated_not_paid',
      subjectType: 'site',
      subjectKey: `site:${input.siteId}`,
      severity: 'warning',
      evidenceJson: { marker },
    })
    .returning();
  const evidence = {
    schemaVersion: 1 as const,
    source: {
      provider: 'google_search_console' as const,
      coverage: 'query_page_sampled' as const,
      freshness: 'fresh' as const,
      lastSyncedAt: now.toISOString(),
    },
    window: {
      from: new Date(now.getTime() - 28 * 86_400_000).toISOString(),
      to: now.toISOString(),
      dataThrough: now.toISOString(),
      days: 28,
    },
    query: `cross tenant ${input.marker.toLowerCase()}`,
    page: `https://${site.domain}/cross-tenant`,
    current: { impressions: 100, clicks: 2, ctr: 0.02, position: 6 },
    benchmark: {
      positionBand: '4-7' as const,
      ctr: 0.05,
      impressions: 100,
      estimatedClickGap: 3,
    },
  };
  const [opportunity] = await db
    .insert(organicOpportunities)
    .values({
      opportunityUid: `oop_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
      siteId: input.siteId,
      type: 'search_ctr_gap',
      dedupeKey: `cross-tenant-${input.marker.toLowerCase()}`,
      query: evidence.query,
      pageUrl: evidence.page,
      score: 1,
      confidence: 'high',
      evidenceJson: evidence,
      status: 'open',
    })
    .returning({
      id: organicOpportunities.id,
      opportunityUid: organicOpportunities.opportunityUid,
    });
  // Learned-rule fixture for the S5b DELETE route's cross-tenant probe; the
  // uid format matches the route's ^slr_[0-9a-f-]{36}$ gate.
  const [learnedRule] = await db
    .insert(siteLearnedRules)
    .values({
      uid: `slr_${crypto.randomUUID()}`,
      orgId: input.orgId,
      siteId: input.siteId,
      text: `Cross-tenant probe rule ${marker}`,
      source: 'manual',
      createdBy: 'cross_tenant_fixture',
    })
    .returning({ uid: siteLearnedRules.uid });
  const [employeeThread] = await db
    .insert(agentConversations)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      scope: 'site',
      origin: 'runtime_discovered',
      lifecycle: 'open',
      title: marker,
      meaningfulActivityAt: now,
      meaningfulActivityType: 'approval',
      createdByType: 'migration',
      createdByRef: 'cross_tenant_fixture',
      lastMessageAt: now,
      createdAt: now,
    })
    .returning({ id: agentConversations.id, threadUid: agentConversations.threadUid });
  const [workCard] = await db
    .insert(growthWorkCards)
    .values({
      workCardUid: `gwc_ct_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
      siteId: input.siteId,
      threadId: employeeThread.id,
      opportunityId: opportunity.id,
      title: marker,
      status: 'backlog',
      changeKind: 'snippet_metadata',
      pageUrl: evidence.page,
      primaryQuery: evidence.query,
      hypothesis: `${marker} hypothesis`,
      primaryMetric: 'search_ctr',
      baselineJson: evidence,
      measurementJson: {
        schemaVersion: 1,
        baselineDays: 28,
        observationDays: 14,
        dataLagDays: 3,
        primaryMetric: 'search_ctr',
        guardrails: [{ metric: 'average_position', operator: 'lte', value: 1 }],
      },
      constraintsJson: {
        schemaVersion: 1,
        allowed: ['title', 'meta description'],
        forbidden: ['unrelated content'],
      },
    })
    .returning({ workCardUid: growthWorkCards.workCardUid });
  // Durable attention/decision record fixture (DELIVERABLE 1): the resolve
  // route is probed with the OTHER org's recordUid by the cross-tenant suite.
  const [attentionRecord] = await db
    .insert(attentionRecords)
    .values({
      recordUid: `attn_ct_${input.marker.toLowerCase()}_${crypto.randomUUID()}`,
      orgId: input.orgId,
      siteId: input.siteId,
      kind: 'work_card_blocked',
      subjectType: 'growth_work_card',
      subjectId: workCard.workCardUid,
      occurrenceKey: `cross-tenant-probe:${marker}`,
      reason: `Cross-tenant probe fixture ${marker}`,
    })
    .returning({ recordUid: attentionRecords.recordUid });
  const [calendarRun] = await db
    .insert(agentRuns)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      threadId: employeeThread.id,
      workflowType: 'cross_tenant_calendar_fixture',
      status: 'succeeded',
      finishedAt: now,
    })
    .returning({ id: agentRuns.id });
  const [calendarPlan] = await db
    .insert(seoCalendarPlans)
    .values({
      planUid: `scp_${crypto.randomUUID().replaceAll('-', '')}`,
      orgId: input.orgId,
      siteId: input.siteId,
      generatedByRunId: calendarRun.id,
      status: 'active',
      summary: marker,
      businessContextJson: {
        schemaVersion: 1,
        productName: marker,
        oneLiner: marker,
        audience: marker,
        businessModel: 'subscription',
        valuePropositions: [marker],
        targetMarket: 'United States',
        language: 'English',
        confidence: 'inferred',
      },
      generatedAt: now,
    })
    .returning({ id: seoCalendarPlans.id });
  const [calendarItem] = await db
    .insert(seoCalendarItems)
    .values({
      itemUid: `sci_${crypto.randomUUID().replaceAll('-', '')}`,
      orgId: input.orgId,
      siteId: input.siteId,
      planId: calendarPlan.id,
      position: 1,
      scheduledFor: utcDayKey(now),
      actionFamily: 'existing_page',
      title: marker,
      targetPageUrl: evidence.page,
      primaryKeyword: evidence.query,
      whyNow: `${marker} why now`,
      expectedOutcome: `${marker} expected outcome`,
      evidenceRefsJson: [`eref_${input.marker.toLowerCase()}`],
    })
    .returning({ itemUid: seoCalendarItems.itemUid });

  const directorySlug = `ct-resource-${input.marker.toLowerCase()}`;
  const [directory] = await db
    .insert(directories)
    .values({
      slug: directorySlug,
      // Directories are platform-global. Keep their display name neutral so a
      // global directory listing does not look like an org-B data leak.
      name: 'Cross-tenant directory fixture',
      homepageUrl: `https://${directorySlug}.example.test`,
      source: 'manual',
    })
    .returning();
  const [submission] = await db
    .insert(siteDirectorySubmissions)
    .values({
      siteId: input.siteId,
      directoryId: directory.id,
      status: 'planned',
      notes: marker,
    })
    .returning();

  const eventUid = `evt_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const [event] = await db
    .insert(outboundEvents)
    .values({
      eventUid,
      orgId: input.orgId,
      siteId: input.siteId,
      eventType: 'test.cross_tenant_probe',
      payloadJson: { marker },
    })
    .returning();
  const endpointUid = `we_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`;
  const [endpoint] = await db
    .insert(notificationEndpoints)
    .values({
      endpointUid,
      orgId: input.orgId,
      transport: 'webhook',
      name: marker,
      encryptedConfig: encrypt(
        JSON.stringify({
          url: `https://hooks-${input.marker.toLowerCase()}.example.test/arcops`,
          secret: `whsec_${input.marker.toLowerCase()}_test_only`,
        }),
      )!,
      enabledEvents: ['test.*'],
    })
    .returning();
  const [eventDelivery] = await db
    .insert(eventDeliveries)
    .values({
      eventId: event.id,
      endpointId: endpoint.id,
      status: 'failed',
      nextAttemptAt: now,
      lastError: marker,
    })
    .returning();
  const [agentRuntime] = await db
    .insert(agentRuntimes)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      siteIdsJson: [input.siteId],
      ownershipScope: 'site',
      ownerUserId: null,
      dispatchPolicy: 'private',
      runtimeUid: `rt_${input.marker.toLowerCase()}_${crypto.randomUUID().slice(0, 8)}`,
      machineName: `ct-machine-${input.marker}`,
      capabilitiesJson: ['draft_reply', 'fix_issue'],
      boundDomainsJson: [site.domain],
      status: 'online',
    })
    .returning();
  const [agentJob] = await db
    .insert(agentJobs)
    .values({
      jobUid: `job_${input.marker.toLowerCase()}_${crypto.randomUUID().replaceAll('-', '')}`,
      orgId: input.orgId,
      siteId: input.siteId,
      kind: 'draft_reply',
      threadId: inbox.threadId,
      status: 'queued',
    })
    .returning();
  const [opsIssue] = await db
    .insert(opsIssues)
    .values({
      issueUid: `iss_${crypto.randomUUID()}`,
      orgId: input.orgId,
      siteId: input.siteId,
      kind: 'manual',
      severity: 'warning',
      status: 'open',
      fingerprint: `ct-${input.marker.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`,
      title: marker,
      summary: marker,
      evidenceJson: { marker },
      verificationMode: 'manual',
    })
    .returning();
  const [geoPrompt] = await db
    .insert(siteGeoPrompts)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      promptText: `${marker} prompt`,
      normalizedHash: `ct-${crypto.randomUUID().slice(0, 16)}`,
      funnelStage: 'bofu',
    })
    .returning();
  const [geoGap] = await db
    .insert(siteGeoCitationGaps)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      urlKey: `https://ct-${crypto.randomUUID().slice(0, 8)}.example/list`,
      citedUrl: `https://example.com/${marker.toLowerCase()}`,
      sourceDomain: 'example.com',
      urlClass: 'other',
      actionHint: 'editorial_outreach',
      citations30d: 1,
      enginesCount: 1,
      status: 'open',
    })
    .returning();

  return {
    organization: input.orgId,
    opportunity: opportunity.opportunityUid,
    ops_issue: opsIssue.id,
    geo_citation_gap: geoGap.id,
    geo_prompt: geoPrompt.id,
    learned_rule: learnedRule.uid,
    action: action.id,
    agent_job: agentJob.jobUid,
    agent_runtime: agentRuntime.id,
    attention_record: attentionRecord.recordUid,
    ba_api_key: input.baApiKeyId,
    api_token: input.apiTokenId,
    campaign: campaign.id,
    calendar_item: calendarItem.itemUid,
    connection,
    receive_address: receiveAddressUid,
    stripe_connection: stripeConnection.connectionUid,
    bing_connection: bingConnection.connectionUid,
    bing_property: bingPropertyUid,
    yandex_connection: yandexConnection.connectionUid,
    yandex_property: yandexPropertyUid,
    context_node: contextNode.id,
    draft: draft.id,
    event: eventUid,
    event_delivery: eventDelivery.id,
    experiment: experiment.experimentUid,
    funnel: funnel.id,
    grant: connection,
    inbox_delivery: inboxDelivery,
    inbox_message: inbox.messageId,
    inbox_thread: inbox.threadId,
    employee_thread: employeeThread.threadUid,
    signal: signal.signalUid,
    site: input.siteId,
    submission: submission.id,
    discord_bot: discordBot.id,
    telegram_bot: telegramBot.id,
    webhook_endpoint: endpointUid,
    work_card: workCard.workCardUid,
  };
}

export async function seedTenantResourceFixtures(
  fixtures: CrossTenantFixtures,
): Promise<{ orgA: TenantResourceFixtures; orgB: TenantResourceFixtures }> {
  // Keep resource fixtures off the primary sites. The pre-existing P0 growth
  // loop intentionally starts from a site with no lifecycle history, while
  // this manifest needs a lifecycle/experiment pair for nested-resource
  // probes. Both sites remain inside their respective orgs.
  const [resourceSiteA] = await db
    .insert(sites)
    .values({
      domain: `resource-a-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Resource Site A',
      orgId: fixtures.orgAId,
      userId: fixtures.orgAUserId,
    })
    .returning({ id: sites.id });
  const [resourceSiteB] = await db
    .insert(sites)
    .values({
      domain: `resource-b-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Resource Site B',
      orgId: fixtures.orgBId,
      userId: fixtures.orgBUserId,
    })
    .returning({ id: sites.id });
  return {
    orgA: await seedTenantResourceSet({
      orgId: fixtures.orgAId,
      siteId: resourceSiteA.id,
      userId: fixtures.orgAUserId,
      apiTokenId: fixtures.orgASendTokenId,
      baApiKeyId: fixtures.orgABaApiKeyId,
      marker: 'A',
    }),
    orgB: await seedTenantResourceSet({
      orgId: fixtures.orgBId,
      siteId: resourceSiteB.id,
      userId: fixtures.orgBUserId,
      apiTokenId: fixtures.orgBLegacyTokenId,
      baApiKeyId: fixtures.orgBBaApiKeyId,
      marker: 'B',
    }),
  };
}

// Snapshot the complete org-B fixture surface before a negative probe. The
// digest is intentionally opaque: tests compare it before/after each
// cross-tenant mutation and never print credential-bearing rows. This catches
// the dangerous class where a handler writes a victim row and only then emits
// a 404/403.
export async function snapshotTenantResourceState(
  resources: TenantResourceFixtures,
): Promise<string> {
  const rows = (await db.execute(sql`
    SELECT md5(jsonb_build_object(
      'sites', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM sites WHERE org_id = ${resources.organization}) x),
      'actions', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM issue_actions WHERE org_id = ${resources.organization}) x),
      'ba_keys', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM apikey WHERE reference_id = ${resources.organization}) x),
      'legacy_tokens', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (
          SELECT tokens.*
          FROM api_tokens tokens
          JOIN legacy_token_org bindings ON bindings.token_user_id = tokens.user_id
          WHERE bindings.org_id = ${resources.organization}
        ) x),
      'connections', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM email_provider_connections WHERE org_id = ${resources.organization}) x),
      'receive_addresses', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM email_receive_addresses WHERE org_id = ${resources.organization}) x),
      'bing_connections', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM bing_provider_connections WHERE org_id = ${resources.organization}) x),
      'stripe_connections', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM stripe_provider_connections WHERE org_id = ${resources.organization}) x),
      'bing_bindings', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM bing_site_bindings WHERE org_id = ${resources.organization}) x),
      'yandex_connections', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM yandex_provider_connections WHERE org_id = ${resources.organization}) x),
      'yandex_bindings', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM yandex_site_bindings WHERE org_id = ${resources.organization}) x),
      'indexnow_credentials', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM indexnow_site_credentials WHERE org_id = ${resources.organization}) x),
      'bing_submissions', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM bing_submissions WHERE org_id = ${resources.organization}) x),
      'channels', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM email_site_channels WHERE org_id = ${resources.organization}) x),
      'events', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM outbound_events WHERE org_id = ${resources.organization}) x),
      'endpoints', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM notification_endpoints WHERE org_id = ${resources.organization}) x),
      'deliveries', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM inbox_outbound_deliveries WHERE org_id = ${resources.organization}) x),
      'event_deliveries', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (
          SELECT deliveries.*
          FROM event_deliveries deliveries
          JOIN outbound_events events ON events.id = deliveries.event_id
          WHERE events.org_id = ${resources.organization}
        ) x),
      'campaigns', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM campaigns WHERE site_id = ${resources.site}) x),
      'funnels', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM funnels WHERE site_id = ${resources.site}) x),
      'context_nodes', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM site_context_nodes WHERE site_id = ${resources.site}) x),
      'context_versions', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (
          SELECT versions.*
          FROM site_context_node_versions versions
          JOIN site_context_nodes nodes ON nodes.id = versions.node_id
          WHERE nodes.site_id = ${resources.site}
        ) x),
      'threads', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM inbox_threads WHERE site_id = ${resources.site}) x),
      'messages', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM inbox_messages WHERE site_id = ${resources.site}) x),
      'drafts', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM inbox_drafts WHERE site_id = ${resources.site}) x),
      'experiments', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM growth_experiments WHERE site_id = ${resources.site}) x),
      'signals', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM growth_signals WHERE site_id = ${resources.site}) x),
      'organic_opportunities', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM organic_opportunities WHERE site_id = ${resources.site}) x),
      'growth_work_cards', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM growth_work_cards WHERE site_id = ${resources.site}) x),
      'growth_work_card_events', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM growth_work_card_events WHERE site_id = ${resources.site}) x),
      'seo_calendar_plans', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM seo_calendar_plans WHERE site_id = ${resources.site}) x),
      'seo_calendar_items', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM seo_calendar_items WHERE site_id = ${resources.site}) x),
      'coding_handoffs', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM coding_handoffs WHERE site_id = ${resources.site}) x),
      'submissions', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM site_directory_submissions WHERE site_id = ${resources.site}) x),
      'ops_issues', (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]'::jsonb)
        FROM (SELECT * FROM ops_issues WHERE org_id = ${resources.organization}) x)
    )::text) AS digest
  `)) as Array<{ digest: string }>;
  return rows[0]?.digest ?? '';
}

export async function seedApprovalAction(orgId: string, siteId: number): Promise<number> {
  const [action] = await db
    .insert(issueActions)
    .values({
      orgId,
      siteId,
      actionType: 'apply_context_update',
      payloadJson: { title: 'ORG-B-SECRET-ACTION' },
      payloadPreview: 'ORG-B-SECRET-ACTION',
      payloadHash: 'cross-tenant-action',
      riskLevel: 'low',
      approvalState: 'required',
      executionState: 'pending',
    })
    .returning({ id: issueActions.id });
  return action.id;
}

export async function forceTransactionalAuditFailure(input: {
  orgId: string;
  siteId: number;
}): Promise<{ before: string; after: string; failed: boolean }> {
  const [original] = await db
    .select({ name: sites.name })
    .from(sites)
    .where(and(eq(sites.orgId, input.orgId), eq(sites.id, input.siteId)))
    .limit(1);
  if (!original) throw new Error('cross_tenant_site_fixture_missing');

  let failed = false;
  try {
    await db.transaction(async (tx) => {
      await tx
        .update(sites)
        .set({ name: 'MUST_ROLL_BACK_AUDIT_FAILURE' })
        .where(and(eq(sites.orgId, input.orgId), eq(sites.id, input.siteId)));
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        // Guaranteed-missing legacy users.id forces the ledger insert itself
        // to fail after the local mutation has executed. Ledger detail is
        // best-effort, so the local mutation remains committed.
        actor: { userId: 2_147_483_647, email: 'owner@cross-tenant.test' },
        action: 'integration.binding.update',
        targetType: 'integration_binding',
        siteId: input.siteId,
      });
    });
  } catch {
    failed = true;
  }

  const [current] = await db
    .select({ name: sites.name })
    .from(sites)
    .where(and(eq(sites.orgId, input.orgId), eq(sites.id, input.siteId)))
    .limit(1);
  return { before: original.name, after: current?.name ?? '', failed };
}

export async function seedGrowthLoopSite(orgId: string, userId: number): Promise<number> {
  const [site] = await db
    .insert(sites)
    .values({
      domain: `growth-loop-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Growth Loop Site',
      orgId,
      userId,
    })
    .returning({ id: sites.id });
  return site.id;
}

export async function seedAccountDeletionPreviewFixture(
  _orgAId: string,
  _orgBId: string,
  legacyUserId: number,
): Promise<{ userId: string; secondOwnerId: string; orgAId: string; orgBId: string }> {
  const now = new Date();
  const userId = crypto.randomUUID();
  const secondOwnerId = crypto.randomUUID();
  const [previewOrgA] = await db
    .insert(organization)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Deletion Preview A',
      slug: `ct-deletion-a-${crypto.randomUUID()}`,
      createdAt: now,
    })
    .returning();
  const [previewOrgB] = await db
    .insert(organization)
    .values({
      id: crypto.randomUUID(),
      name: 'CT Deletion Preview B',
      slug: `ct-deletion-b-${crypto.randomUUID()}`,
      createdAt: now,
    })
    .returning();
  await db.insert(sites).values({
    domain: `deletion-preview-${crypto.randomUUID()}.cross-tenant.test`,
    name: 'CT Deletion Preview Site',
    orgId: previewOrgA.id,
    userId: legacyUserId,
  });
  await db.insert(baUser).values([
    {
      id: userId,
      name: 'Deletion Preview User',
      email: 'deletion-preview@cross-tenant.test',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: secondOwnerId,
      name: 'Second Owner',
      email: 'second-owner@cross-tenant.test',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await db.insert(member).values([
    {
      id: crypto.randomUUID(),
      organizationId: previewOrgA.id,
      userId,
      role: 'owner',
      createdAt: now,
    },
    {
      id: crypto.randomUUID(),
      organizationId: previewOrgB.id,
      userId,
      role: 'member',
      createdAt: now,
    },
    {
      id: crypto.randomUUID(),
      organizationId: previewOrgB.id,
      userId: secondOwnerId,
      role: 'owner',
      createdAt: now,
    },
  ]);
  await db.insert(baSession).values({
    id: crypto.randomUUID(),
    token: `ct-session-${crypto.randomUUID()}`,
    userId,
    activeOrganizationId: previewOrgA.id,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(baAccount).values({
    id: crypto.randomUUID(),
    accountId: `ct-google-${crypto.randomUUID()}`,
    providerId: 'google',
    userId,
    createdAt: now,
    updatedAt: now,
  });
  return { userId, secondOwnerId, orgAId: previewOrgA.id, orgBId: previewOrgB.id };
}

export async function addAccountDeletionSecondOwner(
  organizationId: string,
  secondOwnerId: string,
): Promise<void> {
  await db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId,
    userId: secondOwnerId,
    role: 'owner',
    createdAt: new Date(),
  });
}

export async function seedAgentMoveGraph(
  orgId: string,
  userId: number,
): Promise<{ siteId: number; actionId: number }> {
  const [site] = await db
    .insert(sites)
    .values({
      domain: `agent-move-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Agent Move Probe',
      orgId,
      userId,
    })
    .returning({ id: sites.id });
  const [source] = (await db.execute(sql`
    INSERT INTO agent_sources (org_id, site_id, type, name)
    VALUES (${orgId}, ${site.id}, 'test', 'move source')
    RETURNING id
  `)) as Array<{ id: number }>;
  const [event] = (await db.execute(sql`
    INSERT INTO agent_events (
      org_id, source_id, source_type, site_id, idempotency_key, payload_json
    ) VALUES (
      ${orgId}, ${source.id}, 'test', NULL,
      ${`move-event-${crypto.randomUUID()}`}, '{}'::jsonb
    )
    RETURNING id
  `)) as Array<{ id: number }>;
  const [run] = (await db.execute(sql`
    INSERT INTO agent_runs (org_id, event_id, workflow_type, site_id, status)
    VALUES (${orgId}, ${event.id}, 'test', NULL, 'succeeded')
    RETURNING id
  `)) as Array<{ id: number }>;
  const [action] = (await db.execute(sql`
    INSERT INTO issue_actions (
      org_id, created_by_run_id, action_type, payload_json, payload_hash,
      approval_state, execution_state
    ) VALUES (
      ${orgId}, ${run.id}, 'apply_context_update', '{}'::jsonb,
      'move-action', 'approved', 'pending'
    )
    RETURNING id
  `)) as Array<{ id: number }>;
  await db.execute(sql`
    INSERT INTO site_knowledge_refs (org_id, site_id, file_path, content_hash)
    VALUES (${orgId}, ${site.id}, ${`move/${site.id}.md`}, 'move-hash')
  `);
  await db.execute(sql`
    INSERT INTO agent_conversations (org_id, user_id, site_id, scope, title)
    VALUES (${orgId}, ${userId}, ${site.id}, 'site', 'move conversation')
  `);
  await db.execute(sql`
    INSERT INTO site_git_sources (
      site_id, org_id, repository_url, default_ref, ref_type,
      verification_commands, page_mappings
    ) VALUES (
      ${site.id}, ${orgId}, 'https://github.com/arcolabs/cross-tenant-fixture.git',
      'main', 'branch', '["bun test"]'::jsonb, '[]'::jsonb
    )
  `);
  return { siteId: site.id, actionId: action.id };
}

function postgresConstraintName(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    const name = candidate.constraint ?? candidate.constraint_name;
    if (typeof name === 'string') return name;
    current = candidate.cause;
  }
  return null;
}

async function captureConstraint(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return postgresConstraintName(error);
  }
}

export async function probeEmployeeThreadBoundaries(input: {
  orgAId: string;
  orgBId: string;
  siteAId: number;
  siteBId: number;
  userAId: string;
  memberAId: string;
  userBId: string;
}): Promise<{
  threadAId: number;
  perUserReadStates: number;
  constraints: {
    duplicatePrimaryWorkCard: string | null;
    crossSiteWorkCard: string | null;
    crossSiteRun: string | null;
    crossThreadReadCursor: string | null;
    crossSiteControl: string | null;
    crossThreadControlAck: string | null;
  };
}> {
  const now = new Date();
  const [threadA] = await db
    .insert(agentConversations)
    .values({
      orgId: input.orgAId,
      siteId: input.siteAId,
      scope: 'site',
      origin: 'user',
      lifecycle: 'open',
      title: 'Employee Thread A',
      createdByType: 'user',
      createdByUserId: input.userAId,
      lastMessageAt: now,
      createdAt: now,
    })
    .returning({ id: agentConversations.id });
  const [threadASecond] = await db
    .insert(agentConversations)
    .values({
      orgId: input.orgAId,
      siteId: input.siteAId,
      scope: 'site',
      origin: 'user',
      lifecycle: 'open',
      title: 'Employee Thread A second',
      createdByType: 'user',
      createdByUserId: input.userAId,
      lastMessageAt: now,
      createdAt: now,
    })
    .returning({ id: agentConversations.id });
  const [secondThreadEntry] = await db
    .insert(agentMessages)
    .values({
      conversationId: threadASecond.id,
      role: 'assistant',
      kind: 'progress',
      visibility: 'thread',
      meaningful: true,
      producerType: 'runtime',
      content: 'Scoped progress',
      createdAt: now,
    })
    .returning({ id: agentMessages.id });

  await db.insert(employeeThreadReadStates).values([
    {
      orgId: input.orgAId,
      siteId: input.siteAId,
      threadId: threadA.id,
      userId: input.userAId,
      lastReadAt: now,
    },
    {
      orgId: input.orgAId,
      siteId: input.siteAId,
      threadId: threadA.id,
      userId: input.memberAId,
      lastReadAt: now,
    },
  ]);

  const opportunityA1Uid = `oop_thread_a1_${crypto.randomUUID().replaceAll('-', '')}`;
  const opportunityA2Uid = `oop_thread_a2_${crypto.randomUUID().replaceAll('-', '')}`;
  const opportunityBUid = `oop_thread_b_${crypto.randomUUID().replaceAll('-', '')}`;
  const [opportunityA1] = (await db.execute(sql`
    INSERT INTO organic_opportunities (
      opportunity_uid, site_id, type, dedupe_key, query, page_url,
      score, confidence, evidence_json, status
    ) VALUES (
      ${opportunityA1Uid}, ${input.siteAId}, 'search_ctr_gap', ${opportunityA1Uid},
      'thread boundary a1', 'https://a.test/thread-a1', 1, 'high', '{}'::jsonb, 'open'
    ) RETURNING id
  `)) as Array<{ id: number }>;
  const [opportunityA2] = (await db.execute(sql`
    INSERT INTO organic_opportunities (
      opportunity_uid, site_id, type, dedupe_key, query, page_url,
      score, confidence, evidence_json, status
    ) VALUES (
      ${opportunityA2Uid}, ${input.siteAId}, 'search_ctr_gap', ${opportunityA2Uid},
      'thread boundary a2', 'https://a.test/thread-a2', 1, 'high', '{}'::jsonb, 'open'
    ) RETURNING id
  `)) as Array<{ id: number }>;
  const [opportunityB] = (await db.execute(sql`
    INSERT INTO organic_opportunities (
      opportunity_uid, site_id, type, dedupe_key, query, page_url,
      score, confidence, evidence_json, status
    ) VALUES (
      ${opportunityBUid}, ${input.siteBId}, 'search_ctr_gap', ${opportunityBUid},
      'thread boundary b', 'https://b.test/thread-b', 1, 'high', '{}'::jsonb, 'open'
    ) RETURNING id
  `)) as Array<{ id: number }>;

  await db.execute(sql`
    INSERT INTO growth_work_cards (
      work_card_uid, site_id, thread_id, opportunity_id, title, status,
      change_kind, page_url, primary_query, hypothesis, primary_metric,
      baseline_json, measurement_json, constraints_json
    ) VALUES (
      ${`gwc_thread_a1_${crypto.randomUUID().replaceAll('-', '')}`},
      ${input.siteAId}, ${threadA.id}, ${opportunityA1.id}, 'Thread card A1', 'backlog',
      'snippet_metadata', 'https://a.test/thread-a1', 'thread boundary a1',
      'bounded thread test', 'search_ctr', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
    )
  `);

  const duplicatePrimaryWorkCard = await captureConstraint(async () => {
    await db.execute(sql`
      INSERT INTO growth_work_cards (
        work_card_uid, site_id, thread_id, opportunity_id, title, status,
        change_kind, page_url, primary_query, hypothesis, primary_metric,
        baseline_json, measurement_json, constraints_json
      ) VALUES (
        ${`gwc_thread_a2_${crypto.randomUUID().replaceAll('-', '')}`},
        ${input.siteAId}, ${threadA.id}, ${opportunityA2.id}, 'Thread card A2', 'backlog',
        'snippet_metadata', 'https://a.test/thread-a2', 'thread boundary a2',
        'duplicate primary thread test', 'search_ctr', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      )
    `);
  });
  const crossSiteWorkCard = await captureConstraint(async () => {
    await db.execute(sql`
      INSERT INTO growth_work_cards (
        work_card_uid, site_id, thread_id, opportunity_id, title, status,
        change_kind, page_url, primary_query, hypothesis, primary_metric,
        baseline_json, measurement_json, constraints_json
      ) VALUES (
        ${`gwc_thread_b_${crypto.randomUUID().replaceAll('-', '')}`},
        ${input.siteBId}, ${threadASecond.id}, ${opportunityB.id}, 'Thread card B', 'backlog',
        'snippet_metadata', 'https://b.test/thread-b', 'thread boundary b',
        'cross site thread test', 'search_ctr', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      )
    `);
  });
  const crossSiteRun = await captureConstraint(async () => {
    await db.insert(agentRuns).values({
      orgId: input.orgBId,
      siteId: input.siteBId,
      threadId: threadA.id,
      workflowType: 'employee_thread_boundary_probe',
      status: 'running',
    });
  });
  const crossThreadReadCursor = await captureConstraint(async () => {
    await db
      .update(employeeThreadReadStates)
      .set({ lastReadEntryId: secondThreadEntry.id, updatedAt: now })
      .where(
        and(
          eq(employeeThreadReadStates.threadId, threadA.id),
          eq(employeeThreadReadStates.userId, input.userAId),
        ),
      );
  });
  const crossSiteControl = await captureConstraint(async () => {
    await db.insert(employeeThreadControls).values({
      orgId: input.orgBId,
      siteId: input.siteBId,
      threadId: threadA.id,
      type: 'pause',
      status: 'queued',
      requestedByType: 'user',
      requestedByUserId: input.userBId,
    });
  });
  const [secondThreadRun] = await db
    .insert(agentRuns)
    .values({
      orgId: input.orgAId,
      siteId: input.siteAId,
      threadId: threadASecond.id,
      workflowType: 'employee_thread_control_ack_probe',
      status: 'succeeded',
      finishedAt: now,
    })
    .returning({ id: agentRuns.id });
  const crossThreadControlAck = await captureConstraint(async () => {
    await db.insert(employeeThreadControls).values({
      orgId: input.orgAId,
      siteId: input.siteAId,
      threadId: threadA.id,
      type: 'pause',
      status: 'accepted',
      requestedByType: 'user',
      requestedByUserId: input.userAId,
      acknowledgedByRunId: secondThreadRun.id,
      acknowledgedAt: now,
    });
  });
  const [readCount] = (await db.execute(sql`
    SELECT count(*)::int AS count
    FROM employee_thread_read_states
    WHERE thread_id = ${threadA.id}
  `)) as Array<{ count: number }>;

  return {
    threadAId: threadA.id,
    perUserReadStates: Number(readCount.count),
    constraints: {
      duplicatePrimaryWorkCard,
      crossSiteWorkCard,
      crossSiteRun,
      crossThreadReadCursor,
      crossSiteControl,
      crossThreadControlAck,
    },
  };
}

export async function appendEmployeeThreadProjectionEvidence(input: {
  orgId: string;
  siteId: number;
  threadUid: string;
}): Promise<{ messageEntryUid: string; providerEntryUid: string }> {
  const [thread] = await db
    .select({ id: agentConversations.id })
    .from(agentConversations)
    .where(
      and(
        eq(agentConversations.orgId, input.orgId),
        eq(agentConversations.siteId, input.siteId),
        eq(agentConversations.threadUid, input.threadUid),
      ),
    )
    .limit(1);
  if (!thread) throw new Error('employee_thread_fixture_not_found');
  const now = new Date();
  const [message, provider] = await db
    .insert(agentMessages)
    .values([
      {
        conversationId: thread.id,
        role: 'assistant',
        kind: 'message',
        visibility: 'thread',
        meaningful: true,
        producerType: 'runtime',
        producerRef: 'cross_tenant_runtime',
        content:
          'The highest-leverage target is the signup page because it already matches the observed search intent.',
        createdAt: now,
      },
      {
        conversationId: thread.id,
        role: 'tool',
        kind: 'provider_activity',
        visibility: 'internal',
        meaningful: false,
        producerType: 'runtime',
        producerRef: 'cross_tenant_provider',
        content: 'raw provider payload marker',
        createdAt: now,
      },
    ])
    .returning({ entryUid: agentMessages.entryUid });
  await db
    .update(agentConversations)
    .set({
      meaningfulActivityAt: now,
      meaningfulActivityType: 'message',
      lastMessageAt: now,
    })
    .where(eq(agentConversations.id, thread.id));
  return { messageEntryUid: message.entryUid, providerEntryUid: provider.entryUid };
}

export async function appendWorkCardProjectionEvent(input: {
  siteId: number;
  workCardUid: string;
}): Promise<{ eventUid: string; createdAt: Date }> {
  const [card] = await db
    .select({ id: growthWorkCards.id })
    .from(growthWorkCards)
    .where(
      and(
        eq(growthWorkCards.siteId, input.siteId),
        eq(growthWorkCards.workCardUid, input.workCardUid),
      ),
    )
    .limit(1);
  if (!card) throw new Error('growth_work_card_fixture_not_found');
  const eventUid = `gwe_ct_${crypto.randomUUID().replaceAll('-', '')}`;
  const createdAt = new Date();
  await db.insert(growthWorkCardEvents).values({
    eventUid,
    siteId: input.siteId,
    workCardId: card.id,
    type: 'receipt_verified',
    fromStatus: 'in_progress',
    toStatus: 'human_review',
    actor: 'employee:runtime',
    reason: 'Cross-tenant semantic Work event fixture.',
    payloadJson: { schema_version: 1 },
    createdAt,
  });
  return { eventUid, createdAt };
}

export async function seedThreadlessWorkCard(siteId: number): Promise<{ workCardUid: string }> {
  const [site] = await db
    .select({ domain: sites.domain })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  if (!site) throw new Error('threadless_work_site_fixture_not_found');
  const marker = crypto.randomUUID().replaceAll('-', '');
  const now = new Date();
  const evidence = {
    schemaVersion: 1 as const,
    source: {
      provider: 'google_search_console' as const,
      coverage: 'query_page_sampled' as const,
      freshness: 'fresh' as const,
      lastSyncedAt: now.toISOString(),
    },
    window: {
      from: new Date(now.getTime() - 28 * 86_400_000).toISOString(),
      to: now.toISOString(),
      dataThrough: now.toISOString(),
      days: 28,
    },
    query: `threadless work ${marker}`,
    page: `https://${site.domain}/threadless-${marker}`,
    current: { impressions: 120, clicks: 2, ctr: 0.0167, position: 6 },
    benchmark: {
      positionBand: '4-7' as const,
      ctr: 0.05,
      impressions: 120,
      estimatedClickGap: 4,
    },
  };
  const [opportunity] = await db
    .insert(organicOpportunities)
    .values({
      opportunityUid: `oop_threadless_${marker}`,
      siteId,
      type: 'search_ctr_gap',
      dedupeKey: `threadless-${marker}`,
      query: evidence.query,
      pageUrl: evidence.page,
      score: 1,
      confidence: 'high',
      evidenceJson: evidence,
      status: 'selected',
    })
    .returning({ id: organicOpportunities.id });
  const workCardUid = `gwc_threadless_${marker}`;
  await db.insert(growthWorkCards).values({
    workCardUid,
    siteId,
    threadId: null,
    opportunityId: opportunity.id,
    title: 'Review a canonical Work without Chat',
    status: 'done',
    changeKind: 'snippet_metadata',
    pageUrl: evidence.page,
    primaryQuery: evidence.query,
    hypothesis: 'A canonical Work Card must not depend on a source Conversation.',
    primaryMetric: 'search_ctr',
    baselineJson: evidence,
    measurementJson: {
      schemaVersion: 1,
      baselineDays: 28,
      observationDays: 14,
      dataLagDays: 3,
      primaryMetric: 'search_ctr',
      guardrails: [{ metric: 'average_position', operator: 'lte', value: 1 }],
    },
    constraintsJson: {
      schemaVersion: 1,
      allowed: ['title', 'meta description'],
      forbidden: ['unrelated content'],
    },
    completedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return { workCardUid };
}

export async function agentMoveGraphState(
  siteId: number,
  actionId: number,
): Promise<{
  siteOrg: string | null;
  sourceOrg: string | null;
  eventOrg: string | null;
  runOrg: string | null;
  actionOrg: string | null;
  actionState: string;
  knowledgeOrg: string | null;
  conversationOrg: string | null;
  gitSourceOrg: string | null;
}> {
  const [row] = (await db.execute(sql`
    SELECT
      (SELECT org_id FROM sites WHERE id = ${siteId}) AS site_org,
      (SELECT org_id FROM agent_sources WHERE site_id = ${siteId} LIMIT 1) AS source_org,
      (SELECT e.org_id FROM agent_events e
        JOIN agent_sources s ON s.id = e.source_id
        WHERE s.site_id = ${siteId} LIMIT 1) AS event_org,
      (SELECT r.org_id FROM agent_runs r
        JOIN agent_events e ON e.id = r.event_id
        JOIN agent_sources s ON s.id = e.source_id
        WHERE s.site_id = ${siteId} LIMIT 1) AS run_org,
      (SELECT org_id FROM issue_actions WHERE id = ${actionId}) AS action_org,
      (SELECT execution_state FROM issue_actions WHERE id = ${actionId}) AS action_state,
      (SELECT org_id FROM site_knowledge_refs WHERE site_id = ${siteId} LIMIT 1) AS knowledge_org,
      (SELECT org_id FROM agent_conversations WHERE site_id = ${siteId} LIMIT 1) AS conversation_org,
      (SELECT org_id FROM site_git_sources WHERE site_id = ${siteId}) AS git_source_org
  `)) as Array<{
    site_org: string | null;
    source_org: string | null;
    event_org: string | null;
    run_org: string | null;
    action_org: string | null;
    action_state: string;
    knowledge_org: string | null;
    conversation_org: string | null;
    git_source_org: string | null;
  }>;
  return {
    siteOrg: row.site_org,
    sourceOrg: row.source_org,
    eventOrg: row.event_org,
    runOrg: row.run_org,
    actionOrg: row.action_org,
    actionState: row.action_state,
    knowledgeOrg: row.knowledge_org,
    conversationOrg: row.conversation_org,
    gitSourceOrg: row.git_source_org,
  };
}

export async function seedNullOrgExecutableAction(): Promise<number> {
  const [action] = (await db.execute(sql`
    INSERT INTO issue_actions (
      org_id, action_type, payload_json, payload_hash,
      approval_state, execution_state
    ) VALUES (
      NULL, 'apply_context_update', '{}'::jsonb, 'null-org-action',
      'approved', 'pending'
    )
    RETURNING id
  `)) as Array<{ id: number }>;
  return action.id;
}

export async function setAgentActionExecutionState(
  actionId: number,
  state: 'pending' | 'running' | 'failed' | 'succeeded' | 'canceled',
): Promise<void> {
  await db.execute(sql`
    UPDATE issue_actions SET execution_state = ${state}, updated_at = now()
    WHERE id = ${actionId}
  `);
}

const ACTION_CANCEL_BARRIER_KEY = 904_321_731;

export async function installActionCancelBarrier(): Promise<void> {
  await db.execute(sql`
    CREATE OR REPLACE FUNCTION ct_block_action_cancel() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      -- A statement-level trigger fires before UPDATE acquires any target-row
      -- locks. Limit the barrier to moveSiteToOrg's literal cancellation SQL;
      -- claimExecutableAction uses a parameterized UPDATE and must remain free
      -- to prove whether the earlier SELECT ... FOR UPDATE owns the row lock.
      IF current_query() ILIKE '%SET execution_state = ''canceled''%' THEN
        PERFORM pg_advisory_xact_lock(904321731);
      END IF;
      RETURN NULL;
    END;
    $$
  `);
  await db.execute(sql`
    CREATE TRIGGER ct_block_action_cancel_trigger
    BEFORE UPDATE ON issue_actions
    FOR EACH STATEMENT EXECUTE FUNCTION ct_block_action_cancel()
  `);
}

export async function removeActionCancelBarrier(): Promise<void> {
  await db.execute(sql`DROP TRIGGER IF EXISTS ct_block_action_cancel_trigger ON issue_actions`);
  await db.execute(sql`DROP FUNCTION IF EXISTS ct_block_action_cancel()`);
}

export function holdActionCancelBarrier(): {
  acquired: Promise<void>;
  release: () => void;
  finished: Promise<void>;
} {
  let signalAcquired!: () => void;
  let signalRelease!: () => void;
  const acquired = new Promise<void>((resolve) => {
    signalAcquired = resolve;
  });
  const released = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });
  const finished = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${ACTION_CANCEL_BARRIER_KEY})`);
    signalAcquired();
    await released;
  });
  return { acquired, release: signalRelease, finished };
}

export async function waitForMoveAtActionCancelBarrier(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = (await db.execute(sql`
      SELECT 1
      FROM pg_stat_activity
      WHERE wait_event_type = 'Lock'
        AND wait_event = 'advisory'
        AND query ILIKE '%UPDATE issue_actions%'
      LIMIT 1
    `)) as unknown as Array<{ '?column?': number }>;
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('site move did not reach the action-cancel barrier');
}

export async function waitForActionClaimRowLock(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = (await db.execute(sql`
      SELECT 1
      FROM pg_stat_activity
      WHERE wait_event_type = 'Lock'
        AND query ILIKE 'update "issue_actions"%'
        AND query NOT ILIKE '%canceled%'
      LIMIT 1
    `)) as unknown as Array<{ '?column?': number }>;
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('action claim was not blocked by the move row lock');
}

export async function seedAgentRunScopeConflict(
  orgId: string,
  userId: number,
): Promise<{ siteId: number; runId: number }> {
  const [site] = await db
    .insert(sites)
    .values({
      domain: `agent-conflict-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Agent Scope Conflict',
      orgId,
      userId,
    })
    .returning({ id: sites.id });
  const [event] = (await db.execute(sql`
    INSERT INTO agent_events (
      org_id, source_type, idempotency_key, payload_json
    ) VALUES (
      ${orgId}, 'test', ${`scope-event-${crypto.randomUUID()}`}, '{}'::jsonb
    )
    RETURNING id
  `)) as Array<{ id: number }>;
  const [run] = (await db.execute(sql`
    INSERT INTO agent_runs (org_id, event_id, workflow_type, site_id, status)
    VALUES (${orgId}, ${event.id}, 'test', ${site.id}, 'succeeded')
    RETURNING id
  `)) as Array<{ id: number }>;
  return { siteId: site.id, runId: run.id };
}

export async function seedOrgLevelAgentSource(orgId: string): Promise<number> {
  const [source] = (await db.execute(sql`
    INSERT INTO agent_sources (org_id, site_id, type, name)
    VALUES (${orgId}, NULL, 'test', 'org-level source')
    RETURNING id
  `)) as Array<{ id: number }>;
  return source.id;
}

// Seed one inbox thread + one message in `siteId`, returning the message id.
// Nested-resource routes (…/inbox/messages/$messageId/body) need a REAL
// secondary id to probe - the suite's generic walk substitutes the site id
// for every $param, which can never reach the handler past the message
// ownership check, so a cross-org hole there would go unseen without this.
export async function seedInboxMessage(
  siteId: number,
  opts: { withBody?: boolean; marker?: string } = {},
): Promise<{ threadId: number; messageId: number }> {
  const now = new Date();
  const subjectPrefix = opts.marker ?? 'cross-tenant probe';
  const snippet = opts.marker ? `${opts.marker} snippet` : 'probe snippet';
  const fullBody = opts.marker
    ? `${opts.marker} full body`
    : 'ORG-SECRET-BODY cross-tenant probe full body';
  const [thread] = await db
    .insert(inboxThreads)
    .values({
      siteId,
      subject: `${subjectPrefix} thread`,
      lastMessageAt: now,
    })
    .returning();
  const [msg] = await db
    .insert(inboxMessages)
    .values({
      threadId: thread.id,
      siteId,
      direction: 'inbound',
      fromEmail: 'probe@cross-tenant.test',
      toEmailsJson: ['support@cross-tenant.test'],
      snippet,
      // withBody:false simulates a pre-backfill legacy row (body columns NULL).
      ...(opts.withBody === false
        ? {}
        : {
            bodyText: fullBody,
          }),
      receivedAt: now,
    })
    .returning();
  return { threadId: thread.id, messageId: msg.id };
}

export async function seedOutboundDelivery(
  orgId: string,
  siteId: number,
  providerMessageId: string | null,
  marker = 'cross-tenant probe',
  status: 'sent' | 'unknown' = 'sent',
): Promise<string> {
  const now = new Date();
  const [thread] = await db
    .insert(inboxThreads)
    .values({
      siteId,
      subject: `${marker} provider event ordering probe`,
      lastMessageAt: now,
      status: 'waiting',
      unreadForOps: false,
    })
    .returning();
  const [message] = await db
    .insert(inboxMessages)
    .values({
      threadId: thread.id,
      siteId,
      direction: 'outbound',
      fromEmail: 'support@cross-tenant.test',
      toEmailsJson: ['recipient@example.test'],
      subject: 'provider event ordering probe',
      bodyText: 'probe',
      receivedAt: now,
      sentByEmail: 'operator@cross-tenant.test',
    })
    .returning();
  const deliveryUid = `idl_${crypto.randomUUID().replaceAll('-', '')}`;
  await db.insert(inboxOutboundDeliveries).values({
    deliveryUid,
    orgId,
    siteId,
    threadId: thread.id,
    messageId: message.id,
    provider: 'resend',
    status,
    providerBindingKey: 'compatibility:cross-tenant-fixture',
    providerMessageId,
    acceptedByEmail: 'operator@cross-tenant.test',
    ...(status === 'sent' ? { sentAt: now } : { failedAt: now }),
  });
  return deliveryUid;
}

export async function outboundDeliveryStatus(deliveryUid: string): Promise<string> {
  const [row] = await db
    .select({ status: inboxOutboundDeliveries.status })
    .from(inboxOutboundDeliveries)
    .where(eq(inboxOutboundDeliveries.deliveryUid, deliveryUid));
  if (!row) throw new Error('delivery fixture missing');
  return row.status;
}

export async function outboundDeliveryProviderEvent(deliveryUid: string): Promise<{
  status: string | null;
  at: Date | null;
  providerMessageId: string | null;
  threadStatus: string;
  unreadForOps: boolean;
}> {
  const [row] = await db
    .select({
      status: inboxOutboundDeliveries.providerEventStatus,
      at: inboxOutboundDeliveries.providerEventAt,
      providerMessageId: inboxOutboundDeliveries.providerMessageId,
      threadStatus: inboxThreads.status,
      unreadForOps: inboxThreads.unreadForOps,
    })
    .from(inboxOutboundDeliveries)
    .innerJoin(inboxThreads, eq(inboxThreads.id, inboxOutboundDeliveries.threadId))
    .where(eq(inboxOutboundDeliveries.deliveryUid, deliveryUid));
  if (!row) throw new Error('delivery fixture missing');
  return row;
}

// Read audit_events for a site directly (bypassing the route, which doesn't
// expose org_id). Used by the e2e to assert the org and API-key attribution
// carried by a real ledger write.
export async function auditEventsForSite(siteId: number): Promise<
  Array<{
    action: string;
    org_id: string | null;
    api_key_id: string | null;
    scope: string | null;
    site_id: number | null;
  }>
> {
  const rows = (await db.execute(sql`
    SELECT action, org_id, payload_json, site_id
      FROM audit_events
     WHERE site_id = ${siteId}
     ORDER BY id DESC
     LIMIT 50
  `)) as Array<{
    action: string;
    org_id: string | null;
    payload_json: { apiKeyId?: string; scope?: string } | null;
    site_id: number | null;
  }>;
  return rows.map((row) => ({
    action: row.action,
    org_id: row.org_id,
    api_key_id: row.payload_json?.apiKeyId ?? null,
    scope: row.payload_json?.scope ?? null,
    site_id: row.site_id,
  }));
}

export async function countAuditMetadataMarker(marker: string): Promise<number> {
  const [row] = (await db.execute(sql`
    SELECT count(*)::int AS count
      FROM audit_logs
     WHERE metadata::text LIKE ${`%${marker}%`}
  `)) as Array<{ count: number }>;
  return row?.count ?? 0;
}

// Bulk-seed N audit_logs rows for a (orgId, siteId) pair in a single INSERT
// (drizzle multi-row values — no N round trips), so a route-level limit clamp
// can be asserted against a partition strictly larger than the 1000-row
// ceiling. This is the fixture for the negative-`?limit` regression: PG 17
// rejects a negative `LIMIT` with `LIMIT must not be negative`, so WITHOUT the
// route's lower-bound clamp a caller-supplied `?limit=-5` surfaces as an
// unhandled 500 (not a whole-partition dump — verified against
// postgres:17-alpine). `created_at` is left to the DB default (now()); the
// count assertions don't depend on row ordering, only on the clamped count.
export async function seedLedgerEvents(input: {
  orgId: string;
  siteId: number;
  count: number;
  action: string;
}): Promise<void> {
  // The audit route reads the ledger (audit_events) since P5 step 1, so a
  // fixture that seeds the archive would be invisible to it. `occurredAt`
  // descends so row 0 is the newest, which is the order the ledger pages in.
  const now = Date.now();
  await db.insert(auditEvents).values(
    Array.from({ length: input.count }, (_, i) => ({
      eventUid: `aud_cross_tenant_limit_${input.siteId}_${i}`,
      orgId: input.orgId,
      siteId: input.siteId,
      actor: 'server:cross_tenant',
      action: input.action,
      subjectType: 'site',
      subjectId: String(input.siteId),
      payloadJson: { seq: i, marker: input.action },
      idempotencyKey: `cross-tenant-limit-${input.siteId}-${i}`,
      occurredAt: new Date(now - i * 1000),
    })),
  );
}

// Seed only the external facts that the public growth APIs do not fabricate:
// tracker events and Stripe truth. Identity + lifecycle + ledger records are
// deliberately created through their real HTTP routes in the integration test.
export async function seedGrowthFacts(input: {
  siteId: number;
  userExternalId: string;
  accountExternalId: string;
  visitorId: string;
  sessionId: string;
}): Promise<{
  from: Date;
  to: Date;
  revenueCents: number;
}> {
  const now = new Date();
  const day = 86_400_000;
  const acquiredAt = new Date(now.getTime() - 6 * day);
  const signupAt = new Date(now.getTime() - 6 * day + 60 * 60_000);
  const activatedAt = new Date(now.getTime() - 5 * day);
  const retainedAt = new Date(now.getTime() - 4 * day);
  const capturedAt = new Date(now.getTime() - 4 * day);
  const freshAt = new Date(now.getTime() - 60 * 60_000);
  const revenueCents = 4_900;

  const [subject] = (await db.execute(sql`
    SELECT pu.id AS user_id, pa.id AS account_id
    FROM product_users pu
    JOIN product_accounts pa ON pa.site_id = pu.site_id
    WHERE pu.site_id = ${input.siteId}
      AND pu.external_id = ${input.userExternalId}
      AND pa.external_id = ${input.accountExternalId}
    LIMIT 1
  `)) as Array<{ user_id: number; account_id: number }>;
  if (!subject) throw new Error('Growth identity fixture was not created through the API.');

  await db.transaction(async (tx) => {
    await tx
      .update(productUsers)
      .set({ firstSeenAt: acquiredAt, updatedAt: now })
      .where(and(eq(productUsers.siteId, input.siteId), eq(productUsers.id, subject.user_id)));
    await tx
      .update(productAccounts)
      .set({ firstSeenAt: acquiredAt, updatedAt: now })
      .where(
        and(eq(productAccounts.siteId, input.siteId), eq(productAccounts.id, subject.account_id)),
      );
    await tx.insert(sessions).values({
      id: input.sessionId,
      siteId: input.siteId,
      visitorId: input.visitorId,
      startedAt: acquiredAt,
      lastActivity: freshAt,
      entryPage: '/signup',
      utmSource: 'docs',
      utmMedium: 'organic',
      utmCampaign: 'p0-loop',
      pageCount: 4,
      isBounce: false,
      duration: 300,
    });
    await tx.insert(events).values([
      {
        siteId: input.siteId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        productUserId: subject.user_id,
        productAccountId: subject.account_id,
        name: 'account_created',
        timestamp: signupAt,
      },
      {
        siteId: input.siteId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        productUserId: subject.user_id,
        productAccountId: subject.account_id,
        name: 'workspace_published',
        timestamp: activatedAt,
      },
      {
        siteId: input.siteId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        productUserId: subject.user_id,
        productAccountId: subject.account_id,
        name: 'project_edited',
        timestamp: retainedAt,
      },
      {
        siteId: input.siteId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        productUserId: subject.user_id,
        productAccountId: subject.account_id,
        name: 'workspace_published',
        timestamp: freshAt,
      },
      {
        siteId: input.siteId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        productUserId: subject.user_id,
        productAccountId: subject.account_id,
        name: 'project_edited',
        timestamp: freshAt,
      },
      {
        siteId: input.siteId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        productUserId: subject.user_id,
        productAccountId: subject.account_id,
        name: 'seat_invited',
        timestamp: freshAt,
      },
    ]);
    await tx.insert(stripeCustomers).values({
      siteId: input.siteId,
      stripeCustomerId: `cus_ct_growth_${input.siteId}`,
      email: 'growth@cross-tenant.test',
      productUserId: subject.user_id,
      productAccountId: subject.account_id,
      createdAt: acquiredAt,
      updatedAt: now,
    });
    await tx.insert(stripeCharges).values({
      siteId: input.siteId,
      stripeChargeId: `ch_ct_growth_${input.siteId}`,
      stripeCustomerId: `cus_ct_growth_${input.siteId}`,
      amountCents: revenueCents,
      currency: 'usd',
      productType: 'subscription_new',
      status: 'succeeded',
      capturedAt,
      createdAt: capturedAt,
      updatedAt: now,
    });
    await tx
      .update(sites)
      .set({
        allowedOrigins: 'https://site-a.cross-tenant.test',
        stripeSecretKey: 'test-encrypted-secret',
        stripeWebhookSecret: 'test-encrypted-webhook-secret',
        stripeBackfillStatus: 'completed',
        stripeLastReconciledAt: freshAt,
      })
      .where(eq(sites.id, input.siteId));
  });

  return {
    from: new Date(now.getTime() - 7 * day),
    to: now,
    revenueCents,
  };
}

export async function countGrowthTransitionEvents(
  siteId: number,
  eventType: 'growth.signal.opened' | 'growth.signal.resolved',
): Promise<number> {
  const [row] = (await db.execute(sql`
    SELECT count(*)::int AS count
    FROM outbound_events
    WHERE site_id = ${siteId} AND event_type = ${eventType}
  `)) as Array<{ count: number }>;
  return row?.count ?? 0;
}

export async function clearGrowthExpansionFact(siteId: number, visitorId: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM events
    WHERE site_id = ${siteId}
      AND visitor_id = ${visitorId}
      AND name = 'seat_invited'
  `);
}

export async function makeIdempotencyRecordStale(siteId: number, key: string): Promise<void> {
  const rows = (await db.execute(sql`
    UPDATE idempotency_records
    SET status = 'in_progress',
        response_status = NULL,
        response_body = NULL,
        created_at = now() - interval '10 minutes'
    WHERE site_id = ${siteId} AND key = ${key}
    RETURNING id
  `)) as Array<{ id: number }>;
  if (rows.length !== 1) {
    throw new Error(`Expected one idempotency record for ${siteId}/${key}, found ${rows.length}.`);
  }
}

export async function deleteIdempotencyRecord(siteId: number, key: string): Promise<void> {
  const rows = (await db.execute(sql`
    DELETE FROM idempotency_records
    WHERE site_id = ${siteId} AND key = ${key}
    RETURNING id
  `)) as Array<{ id: number }>;
  if (rows.length !== 1) {
    throw new Error(`Expected one idempotency record for ${siteId}/${key}, found ${rows.length}.`);
  }
}

export async function growthLedgerRowsForIdempotencyKey(
  siteId: number,
  key: string,
): Promise<{
  lifecycles: number;
  experiments: number;
  releases: number;
  readbacks: number;
}> {
  const [row] = (await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM lifecycle_definitions
        WHERE site_id = ${siteId} AND idempotency_key = ${key}) AS lifecycles,
      (SELECT count(*)::int FROM growth_experiments
        WHERE site_id = ${siteId} AND idempotency_key = ${key}) AS experiments,
      (SELECT count(*)::int FROM growth_releases
        WHERE site_id = ${siteId} AND idempotency_key = ${key}) AS releases,
      (SELECT count(*)::int FROM growth_readbacks
        WHERE site_id = ${siteId} AND idempotency_key = ${key}) AS readbacks
  `)) as Array<{
    lifecycles: number;
    experiments: number;
    releases: number;
    readbacks: number;
  }>;
  if (!row) throw new Error('Growth idempotency count query returned no row.');
  return row;
}

export async function countMcpToolCalls(input: {
  orgId: string;
  siteId: number;
  tool: string;
}): Promise<number> {
  const [row] = (await db.execute(sql`
    SELECT count(*)::int AS count
    FROM mcp_tool_calls
    WHERE org_id = ${input.orgId}
      AND site_id = ${input.siteId}
      AND tool = ${input.tool}
  `)) as Array<{ count: number }>;
  return row?.count ?? 0;
}

export async function seedDisposableGrowthSite(orgId: string, userId: number): Promise<number> {
  const [site] = await db
    .insert(sites)
    .values({
      domain: `growth-delete-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Growth Delete Probe',
      orgId,
      userId,
    })
    .returning({ id: sites.id });
  if (!site) throw new Error('Disposable growth site was not created.');
  return site.id;
}

export async function seedSiteMoveOwnedProviderGraph(
  orgId: string,
  userId: number,
): Promise<{
  siteId: number;
  gscProperty: string;
  indexNowCredentialId: number;
}> {
  const [site] = await db
    .insert(sites)
    .values({
      domain: `move-owned-${crypto.randomUUID()}.cross-tenant.test`,
      name: 'CT Site Move Owned Provider Graph',
      orgId,
      userId,
    })
    .returning({ id: sites.id });
  const [actor] = (await db.execute(sql`
    SELECT user_id
    FROM member
    WHERE organization_id = ${orgId}
    ORDER BY created_at
    LIMIT 1
  `)) as Array<{ user_id: string }>;
  if (!site || !actor)
    throw new Error('Site move provider fixture prerequisites were not created.');

  const gscProperty = `sc-domain:move-owned-${site.id}.cross-tenant.test`;
  await db.execute(sql`
    INSERT INTO gsc_site_links (
      site_id, org_id, workspace_connection_id, gsc_property, status
    ) VALUES (
      ${site.id}, ${orgId}, NULL, ${gscProperty}, 'active'
    )
  `);
  await db.execute(sql`
    INSERT INTO gsc_oauth_sessions (
      state_hash, org_id, user_id, site_id, authorization_version,
      redirect_uri, expires_at
    ) VALUES (
      ${`gsc-move-${crypto.randomUUID()}`}, ${orgId}, ${actor.user_id}, ${site.id}, 1,
      'http://localhost/gsc/callback', now() + interval '1 hour'
    )
  `);
  await db.execute(sql`
    INSERT INTO bing_oauth_sessions (
      state_hash, org_id, user_id, site_id, encrypted_code_verifier,
      credential_version, redirect_uri, expires_at
    ) VALUES (
      ${`bing-move-${crypto.randomUUID()}`}, ${orgId}, ${actor.user_id}, ${site.id},
      'encrypted-test-verifier', 1, 'http://localhost/bing/callback', now() + interval '1 hour'
    )
  `);
  await db.execute(sql`
    INSERT INTO github_install_sessions (
      state_hash, org_id, user_id, site_id, expires_at
    ) VALUES (
      ${`github-move-${crypto.randomUUID()}`}, ${orgId}, ${actor.user_id}, ${site.id},
      now() + interval '1 hour'
    )
  `);
  const [credential] = (await db.execute(sql`
    INSERT INTO indexnow_site_credentials (
      credential_uid, org_id, site_id, credential_version,
      authorization_version, status
    ) VALUES (
      ${`inc_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId}, ${site.id}, 1, 1, 'disabled'
    )
    RETURNING id
  `)) as Array<{ id: number }>;
  await db.execute(sql`
    INSERT INTO indexnow_submissions (
      org_id, site_id, credential_id, authorization_version,
      credential_version, urls_json, url_count, status, attempt_count
    ) VALUES (
      ${orgId}, ${site.id}, ${credential.id}, 1, 1,
      ${JSON.stringify([`https://move-owned-${site.id}.cross-tenant.test/page`])}::jsonb,
      1, 'accepted', 1
    )
  `);
  return { siteId: site.id, gscProperty, indexNowCredentialId: credential.id };
}

export async function siteMoveOwnedProviderState(siteId: number): Promise<{
  siteOrg: string;
  gscOrg: string;
  gscProperty: string;
  indexNowCredentialId: number;
  indexNowCredentialOrg: string;
  indexNowSubmissionOrg: string;
  indexNowSubmissionStatus: string;
  indexNowSubmissionCount: number;
  oauthSessions: number;
}> {
  const [row] = (await db.execute(sql`
    SELECT
      (SELECT org_id FROM sites WHERE id = ${siteId}) AS site_org,
      (SELECT org_id FROM gsc_site_links WHERE site_id = ${siteId}) AS gsc_org,
      (SELECT gsc_property FROM gsc_site_links WHERE site_id = ${siteId}) AS gsc_property,
      (SELECT id FROM indexnow_site_credentials WHERE site_id = ${siteId}) AS indexnow_credential_id,
      (SELECT org_id FROM indexnow_site_credentials WHERE site_id = ${siteId}) AS indexnow_credential_org,
      (SELECT org_id FROM indexnow_submissions WHERE site_id = ${siteId} LIMIT 1) AS indexnow_submission_org,
      (SELECT status FROM indexnow_submissions WHERE site_id = ${siteId} LIMIT 1) AS indexnow_submission_status,
      (SELECT count(*)::int FROM indexnow_submissions WHERE site_id = ${siteId}) AS indexnow_submission_count,
      (
        (SELECT count(*) FROM gsc_oauth_sessions WHERE site_id = ${siteId})
        + (SELECT count(*) FROM bing_oauth_sessions WHERE site_id = ${siteId})
        + (SELECT count(*) FROM github_install_sessions WHERE site_id = ${siteId})
      )::int AS oauth_sessions
  `)) as Array<{
    site_org: string;
    gsc_org: string;
    gsc_property: string;
    indexnow_credential_id: number;
    indexnow_credential_org: string;
    indexnow_submission_org: string;
    indexnow_submission_status: string;
    indexnow_submission_count: number;
    oauth_sessions: number;
  }>;
  return {
    siteOrg: row.site_org,
    gscOrg: row.gsc_org,
    gscProperty: row.gsc_property,
    indexNowCredentialId: row.indexnow_credential_id,
    indexNowCredentialOrg: row.indexnow_credential_org,
    indexNowSubmissionOrg: row.indexnow_submission_org,
    indexNowSubmissionStatus: row.indexnow_submission_status,
    indexNowSubmissionCount: row.indexnow_submission_count,
    oauthSessions: row.oauth_sessions,
  };
}

export async function setSiteMoveIndexNowSubmissionStatus(
  siteId: number,
  status: string,
): Promise<void> {
  await db.execute(sql`
    UPDATE indexnow_submissions
    SET status = ${status}
    WHERE site_id = ${siteId}
  `);
}

export async function seedSiteMoveWorkspaceProviderBlocker(
  orgId: string,
  userId: number,
  provider: 'gsc' | 'bing' | 'yandex' | 'github' | 'stripe',
): Promise<number> {
  const [site] = await db
    .insert(sites)
    .values({
      domain: `move-${provider}-${crypto.randomUUID()}.cross-tenant.test`,
      name: `CT Site Move ${provider} Blocker`,
      orgId,
      userId,
    })
    .returning({ id: sites.id });
  if (provider === 'gsc') {
    const [connection] = (await db.execute(sql`
      INSERT INTO gsc_workspace_connections (
        connection_uid, org_id, status, credential_version, authorization_version
      ) VALUES (
        ${`gwc_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId}, 'disconnected', 1, 1
      )
      RETURNING id
    `)) as Array<{ id: number }>;
    await db.execute(sql`
      INSERT INTO gsc_site_links (
        site_id, org_id, workspace_connection_id, gsc_property, status
      ) VALUES (
        ${site.id}, ${orgId}, ${connection.id}, ${`sc-domain:move-gsc-${site.id}.test`}, 'disabled'
      )
    `);
  } else if (provider === 'bing') {
    const [connection] = (await db.execute(sql`
      INSERT INTO bing_provider_connections (
        connection_uid, org_id, auth_mode, scopes_json, status,
        authorization_version, credential_version
      ) VALUES (
        ${`bpc_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId}, 'api_token', '[]'::jsonb,
        'disconnected', 1, 1
      )
      RETURNING id
    `)) as Array<{ id: number }>;
    await db.execute(sql`
      INSERT INTO bing_site_bindings (
        binding_uid, org_id, site_id, connection_id, bing_site_url,
        binding_version, status
      ) VALUES (
        ${`bsb_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId}, ${site.id}, ${connection.id},
        ${`https://move-bing-${site.id}.test/`}, 1, 'disabled'
      )
    `);
  } else if (provider === 'yandex') {
    const [connection] = (await db.execute(sql`
      INSERT INTO yandex_provider_connections (
        connection_uid, org_id, auth_mode, scopes_json, status,
        authorization_version, credential_version
      ) VALUES (
        ${`ydx_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId}, 'api_token', '[]'::jsonb,
        'disconnected', 1, 1
      )
      RETURNING id
    `)) as Array<{ id: number }>;
    await db.execute(sql`
      INSERT INTO yandex_site_bindings (
        binding_uid, org_id, site_id, connection_id, yandex_host_id, yandex_host_url,
        binding_version, status
      ) VALUES (
        ${`ydxb_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId}, ${site.id}, ${connection.id},
        ${`https:move-yandex-${site.id}.test:443`}, ${`https://move-yandex-${site.id}.test/`}, 1, 'active'
      )
    `);
  } else if (provider === 'github') {
    const [connection] = (await db.execute(sql`
      INSERT INTO github_workspace_connections (
        connection_uid, org_id, installation_id, account_login, account_id,
        account_type, repository_selection, permissions, events, status
      ) VALUES (
        ${`ghwc_move_${crypto.randomUUID().replaceAll('-', '')}`}, ${orgId},
        ${String(crypto.randomUUID().replaceAll('-', '').slice(0, 20))}, 'cross-tenant-owner',
        ${String(crypto.randomUUID().replaceAll('-', '').slice(0, 20))}, 'Organization', 'selected',
        '{"contents":"read"}'::jsonb, '[]'::jsonb, 'active'
      )
      RETURNING id
    `)) as Array<{ id: number }>;
    await db.execute(sql`
      INSERT INTO github_site_bindings (
        site_id, org_id, connection_id, repository_id, repository_full_name,
        repository_html_url, default_branch, status
      ) VALUES (
        ${site.id}, ${orgId}, ${connection.id},
        ${String(crypto.randomUUID().replaceAll('-', '').slice(0, 20))},
        'arcolabs/cross-tenant-fixture',
        'https://github.com/arcolabs/cross-tenant-fixture', 'main', 'active'
      )
    `);
  } else {
    const [ownership] = (await db.execute(sql`
      INSERT INTO stripe_account_ownership (
        provider_account_fingerprint, status, current_claim_version, claim_version
      ) VALUES (
        ${`stripe-move-${crypto.randomUUID()}`}, 'claimed', 1, 1
      )
      RETURNING id
    `)) as Array<{ id: number }>;
    await db.execute(sql`
      INSERT INTO stripe_account_claim_generations (
        ownership_id, claim_version, org_id, active_site_id, status
      ) VALUES (
        ${ownership.id}, 1, ${orgId}, ${site.id}, 'retired'
      )
    `);
  }
  return site.id;
}

export async function siteOrgId(siteId: number): Promise<string | null> {
  const [row] = (await db.execute(sql`
    SELECT org_id
    FROM sites
    WHERE id = ${siteId}
  `)) as Array<{ org_id: string }>;
  return row?.org_id ?? null;
}

export async function siteMoveCompositeConstraintNames(): Promise<string[]> {
  const rows = (await db.execute(sql`
    SELECT constraint_name
    FROM information_schema.referential_constraints
    WHERE unique_constraint_name = 'sites_org_id_id_uq'
    ORDER BY constraint_name
  `)) as Array<{ constraint_name: string }>;
  return rows.map((row) => row.constraint_name);
}

export async function deleteSiteAndCountGrowthResidue(siteId: number): Promise<{
  deleted: number;
  residue: number;
}> {
  const deleted = (await db.execute(sql`
    DELETE FROM sites WHERE id = ${siteId} RETURNING id
  `)) as Array<{ id: number }>;
  const [row] = (await db.execute(sql`
    SELECT (
      (SELECT count(*) FROM lifecycle_definitions WHERE site_id = ${siteId})
      + (SELECT count(*) FROM growth_experiments WHERE site_id = ${siteId})
      + (SELECT count(*) FROM growth_releases WHERE site_id = ${siteId})
      + (SELECT count(*) FROM growth_readbacks WHERE site_id = ${siteId})
      + (SELECT count(*) FROM growth_signals WHERE site_id = ${siteId})
      + (SELECT count(*) FROM growth_signal_refreshes WHERE site_id = ${siteId})
    )::int AS residue
  `)) as Array<{ residue: number }>;
  return { deleted: deleted.length, residue: row?.residue ?? -1 };
}

// ── GSC tenant-boundary fixtures (KEH-363) ──────────────────────────────────
// Seeds the GSC trust graph the boundary suite probes:
//   * the legacy workspace singleton grant (gsc_connections id=1) - the
//     fail-open fallback source the fix removes;
//   * org B's site with its OWN per-site grant + property link;
//   * org A's site with a property link but NO per-site grant (the legacy
//     "borrows the singleton" state production sites may be in);
//   * a real Better Auth user who is OWNER of org A, with a real session row
//     (activeOrganizationId = org A) so routes behind `withAuth` authenticate
//     through the real BA session path - no auth mocking;
//   * a second owner + session for org B, so own-site routes can be driven
//     into their upstream-failure paths for the log/response hygiene checks.
// Marker emails/tokens keep re-runs clean via cleanFixtures().
export const GSC_GLOBAL_GRANT_EMAIL = 'gsc-global-owner@cross-tenant.test';
export const GSC_ORG_B_GRANT_EMAIL = 'gsc-b-owner@cross-tenant.test';

export type GscTenantFixtures = {
  orgABaUserId: string;
  orgASessionToken: string;
  orgBSessionToken: string;
  orgBProperty: string;
  orgAProperty: string;
};

export async function seedGscTenantFixtures(input: {
  orgAId: string;
  orgBId: string;
  orgASiteId: number;
  orgBSiteId: number;
  orgASiteDomain: string;
  orgBSiteDomain: string;
}): Promise<GscTenantFixtures> {
  const now = new Date();

  const [baUserA] = await db
    .insert(baUser)
    .values({
      id: crypto.randomUUID(),
      name: 'CT GSC User A',
      email: 'gsc-a@cross-tenant.test',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await db.insert(member).values({
    id: `ct-${crypto.randomUUID()}`,
    organizationId: input.orgAId,
    userId: baUserA.id,
    role: 'owner',
    createdAt: now,
  });
  const sessionToken = `ct-gsc-session-${crypto.randomUUID()}`;
  await db.insert(baSession).values({
    id: crypto.randomUUID(),
    token: sessionToken,
    userId: baUserA.id,
    activeOrganizationId: input.orgAId,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
  });

  // Legacy singleton: one Google account's grant, historically borrowed by any
  // site without its own per-site row.
  await db.insert(gscConnections).values({
    id: 1,
    googleEmail: GSC_GLOBAL_GRANT_EMAIL,
    refreshToken: encrypt('ct-global-refresh-token') as string,
  });

  // Org B: fully self-connected (own grant + own property link).
  const orgBProperty = `sc-domain:${input.orgBSiteDomain}`;
  await db.insert(gscSiteConnections).values({
    siteId: input.orgBSiteId,
    googleEmail: GSC_ORG_B_GRANT_EMAIL,
    refreshToken: encrypt('ct-org-b-refresh-token') as string,
  });
  await db.insert(gscSiteLinks).values({
    orgId: input.orgBId,
    siteId: input.orgBSiteId,
    gscProperty: orgBProperty,
    status: 'active',
  });
  await db.insert(gscDaily).values({
    siteId: input.orgBSiteId,
    date: '2026-07-30',
    query: 'org-b-secret-query',
    clicks: 5,
    impressions: 50,
  });

  // Org A: linked property but NO per-site grant - the legacy fallback state.
  const orgAProperty = `sc-domain:${input.orgASiteDomain}`;
  await db.insert(gscSiteLinks).values({
    orgId: input.orgAId,
    siteId: input.orgASiteId,
    gscProperty: orgAProperty,
    status: 'active',
  });

  // Org B owner + session - drives the OWN-site routes into their upstream
  // failure paths so the suite can assert 500 responses and logs stay free of
  // account/property identifiers (KEH-363 log hygiene).
  const [baUserB] = await db
    .insert(baUser)
    .values({
      id: crypto.randomUUID(),
      name: 'CT GSC User B',
      email: 'gsc-b@cross-tenant.test',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await db.insert(member).values({
    id: `ct-${crypto.randomUUID()}`,
    organizationId: input.orgBId,
    userId: baUserB.id,
    role: 'owner',
    createdAt: now,
  });
  const orgBSessionToken = `ct-gsc-session-${crypto.randomUUID()}`;
  await db.insert(baSession).values({
    id: crypto.randomUUID(),
    token: orgBSessionToken,
    userId: baUserB.id,
    activeOrganizationId: input.orgBId,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
  });

  return {
    orgABaUserId: baUserA.id,
    orgASessionToken: sessionToken,
    orgBSessionToken,
    orgBProperty,
    orgAProperty,
  };
}

// Re-seed the exact GSC rows the legacy global `deleteConnection()` used to
// wipe cross-tenant (the singleton, BOTH sites' property links, and org B's
// cached daily row). Tests that prove the cross-tenant wipe run mid-suite;
// calling this in a `finally` keeps later tests deterministic no matter
// whether the code under test still wipes. Idempotent: deletes only the
// marker rows it recreates, and upserts the singleton by primary key.
// Deliberately does NOT go through src/lib/gsc.ts save helpers - fixtures must
// not depend on the semantics of the code under test.
export async function restoreGscTenantState(input: {
  orgAId: string;
  orgBId: string;
  orgASiteId: number;
  orgBSiteId: number;
  orgAProperty: string;
  orgBProperty: string;
}): Promise<void> {
  await db
    .insert(gscConnections)
    .values({
      id: 1,
      googleEmail: GSC_GLOBAL_GRANT_EMAIL,
      refreshToken: encrypt('ct-global-refresh-token') as string,
    })
    .onConflictDoUpdate({
      target: gscConnections.id,
      set: {
        googleEmail: GSC_GLOBAL_GRANT_EMAIL,
        refreshToken: encrypt('ct-global-refresh-token') as string,
      },
    });
  await db
    .delete(gscSiteLinks)
    .where(inArray(gscSiteLinks.siteId, [input.orgASiteId, input.orgBSiteId]));
  await db.insert(gscSiteLinks).values([
    {
      orgId: input.orgAId,
      siteId: input.orgASiteId,
      gscProperty: input.orgAProperty,
      status: 'active',
    },
    {
      orgId: input.orgBId,
      siteId: input.orgBSiteId,
      gscProperty: input.orgBProperty,
      status: 'active',
    },
  ]);
  await db.delete(gscDaily).where(eq(gscDaily.siteId, input.orgBSiteId));
  await db.insert(gscDaily).values({
    siteId: input.orgBSiteId,
    date: '2026-07-30',
    query: 'org-b-secret-query',
    clicks: 5,
    impressions: 50,
  });
}
