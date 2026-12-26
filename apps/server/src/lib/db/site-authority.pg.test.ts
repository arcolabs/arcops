import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import path from 'node:path';
import postgres from 'postgres';
import { TenantDB } from '@/lib/db/tenant';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

// This suite owns its disposable database and never targets a development DB.
describePg('authority snapshots tenant boundary', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql;
  let siteA: number;
  let siteB: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    const migrator = postgres(PG_URL!, { max: 1 });
    await migrator.unsafe(
      'DROP SCHEMA public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;',
    );
    await migrate(drizzle(migrator), {
      migrationsFolder: path.join(import.meta.dir, '../../db/migrations'),
    });
    await migrator.end({ timeout: 5 });
    sql = postgres(PG_URL!, { max: 2 });
    await sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        ('authority-org-a', 'Authority A', 'authority-a', now()),
        ('authority-org-b', 'Authority B', 'authority-b', now())
    `;
    const [user] = await sql`
      INSERT INTO users (email, name) VALUES ('authority@test.invalid', 'Authority') RETURNING id
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES ('authority-ba-owner', 'Authority Owner', 'authority-owner@test.invalid', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        ('authority-owner-a', 'authority-org-a', 'authority-ba-owner', 'owner', now()),
        ('authority-owner-b', 'authority-org-b', 'authority-ba-owner', 'owner', now())
    `;
    const rows = await sql`
      INSERT INTO sites (domain, name, org_id, user_id) VALUES
        ('authority-a.invalid', 'A', 'authority-org-a', ${user.id}),
        ('authority-b.invalid', 'B', 'authority-org-b', ${user.id})
      RETURNING id
    `;
    siteA = rows[0].id;
    siteB = rows[1].id;
    const { db } = await import('@/db/client');
    appClient = (db as unknown as { $client: postgres.Sql }).$client;
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('upserts one weekly row and never exposes another organization', async () => {
    const a = TenantDB.forOrg('authority-org-a');
    const b = TenantDB.forOrg('authority-org-b');
    const weekStart = new Date('2026-11-09T00:00:00Z');
    const fetchedAt = new Date('2026-11-13T00:00:00Z');
    await a.authoritySnapshot(siteA).upsert({ weekStart, fetchedAt, referringDomains: 3 });
    await a.authoritySnapshot(siteA).upsert({ weekStart, fetchedAt, referringDomains: 4 });
    expect((await a.authoritySnapshot(siteA).list()).map((row) => row.referringDomains)).toEqual([
      4,
    ]);
    expect((await a.authoritySnapshot(siteA).latest())?.siteId).toBe(siteA);
    expect(await b.authoritySnapshot(siteB).latest()).toBeNull();
    await expect(b.authoritySnapshot(siteA).latest()).rejects.toMatchObject({ httpStatus: 404 });
    await expect(b.authoritySnapshot(siteA).upsert({ weekStart, fetchedAt })).rejects.toMatchObject(
      { httpStatus: 404 },
    );
    expect((await a.authoritySnapshot(siteA).latest())?.referringDomains).toBe(4);
  });

  test('upserts placements, verifies live links, counts 28d referral sessions, and enforces tenant isolation', async () => {
    const a = TenantDB.forOrg('authority-org-a');
    const b = TenantDB.forOrg('authority-org-b');

    await sql`
      INSERT INTO sessions (id, site_id, visitor_id, started_at, last_activity, referrer_domain, utm_source)
      VALUES
        ('sess-devto-1', ${siteA}, 'vis-1', now() - interval '2 days', now() - interval '2 days', 'dev.to', NULL),
        ('sess-devto-2', ${siteA}, 'vis-2', now() - interval '1 day', now() - interval '1 day', 'www.dev.to', 'dev.to'),
        ('sess-toolverto-1', ${siteA}, 'vis-3', now() - interval '1 day', now() - interval '1 day', 'toolverto.com', 'toolverto')
    `;

    const upserted = await a.authorityPlacements(siteA).upsert([
      {
        kind: 'article',
        sourceDomain: 'dev.to',
        title: 'Production Architecture Article',
        listingUrl: 'https://dev.to/kai/test-article',
        targetUrls: ['https://authority-a.invalid/tools', 'https://authority-a.invalid/docs'],
        status: 'submitted',
        linkRel: 'unknown',
      },
      {
        kind: 'directory',
        sourceDomain: 'toolverto.com',
        title: 'Toolverto',
        status: 'submitted',
        linkRel: 'dofollow',
      },
    ]);
    expect(upserted.upsertedCount).toBe(2);

    // Simulate legacy /api/sites/:id/submissions updating status -> live and setting listing_url.
    await sql`
      UPDATE site_directory_submissions
      SET status = 'live',
          listing_url = 'https://toolverto.com/tool/authority-a',
          updated_at = now() + interval '5 seconds'
      WHERE site_id = ${siteA}
    `;

    const publicLookup = async () => [{ address: '151.101.1.195', family: 4 }];
    const verifyStats = await a.authorityPlacements(siteA).verifyLive({
      lookup: publicLookup,
      fetchImpl: (async (url: string) => {
        if (String(url).includes('dev.to')) {
          return new Response(
            '<article><a href="https://authority-a.invalid/tools" rel="noopener noreferrer">Tools</a></article>',
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch,
    });
    expect(verifyStats).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });

    const overviewA = await a.authorityPlacements(siteA).list();
    expect(overviewA.summary).toMatchObject({
      total: 2,
      live: 2,
      dofollowLive: 2,
      submitted: 0,
      referralSessions28d: 3,
    });
    const devtoPlacement = overviewA.placements.find((p) => p.sourceDomain === 'dev.to');
    expect(devtoPlacement).toMatchObject({
      kind: 'article',
      status: 'live',
      linkRel: 'dofollow',
      referralSessions28d: 2,
      targetUrls: ['https://authority-a.invalid/tools', 'https://authority-a.invalid/docs'],
    });
    const toolvertoPlacement = overviewA.placements.find((p) => p.sourceDomain === 'toolverto.com');
    expect(toolvertoPlacement).toMatchObject({
      kind: 'directory',
      status: 'live',
      listingUrl: 'https://toolverto.com/tool/authority-a',
      referralSessions28d: 1,
    });
    expect(devtoPlacement?.verifiedAt).not.toBeNull();
    expect(overviewA.unclaimedChannels.some((ch) => ch.sourceDomain === 'pkg.go.dev')).toBe(true);
    expect(overviewA.unclaimedChannels.some((ch) => ch.sourceDomain === 'dev.to')).toBe(false);

    // Verify read-only GET reflects a newer legacy site_directory_submissions update without
    // mutating site_authority_placements, then persist the canonical live listingUrl for verifyLive.
    const rawPlacementBeforeList = await sql<{ listing_url: string | null; status: string }[]>`
      SELECT listing_url, status FROM site_authority_placements
      WHERE site_id = ${siteA} AND source_domain = 'toolverto.com'
    `;
    expect(rawPlacementBeforeList[0]).toEqual({ listing_url: null, status: 'submitted' });

    await a.authorityPlacements(siteA).upsert([
      {
        kind: 'directory',
        sourceDomain: 'toolverto.com',
        title: 'Toolverto',
        listingUrl: 'https://toolverto.com/tool/authority-a',
        status: 'live',
        linkRel: 'dofollow',
      },
    ]);

    // Authority v2 uses a 2-consecutive-miss threshold before downgrading a live placement to lost:
    // 1st 404 increments consecutiveVerifyMisses and preserves live; 2nd consecutive 404 marks it lost.
    const firstMissVerify = await a.authorityPlacements(siteA).verifyLive({
      lookup: publicLookup,
      placementIds: toolvertoPlacement?.id != null ? [toolvertoPlacement.id] : [],
      fetchImpl: (async () => new Response('Gone', { status: 404 })) as unknown as typeof fetch,
    });
    expect(firstMissVerify).toEqual({ verifiedCount: 1, liveCount: 0, lostCount: 0 });
    const afterFirstMiss = await a.authorityPlacements(siteA).list();
    expect(afterFirstMiss.placements.find((p) => p.sourceDomain === 'toolverto.com')).toMatchObject(
      {
        status: 'live',
        consecutiveVerifyMisses: 1,
        lastVerifyHttpCode: 404,
      },
    );

    const secondVerify = await a.authorityPlacements(siteA).verifyLive({
      lookup: publicLookup,
      placementIds: toolvertoPlacement?.id != null ? [toolvertoPlacement.id] : [],
      fetchImpl: (async () => new Response('Gone', { status: 404 })) as unknown as typeof fetch,
    });
    expect(secondVerify).toEqual({ verifiedCount: 1, liveCount: 0, lostCount: 1 });
    const afterLostOverview = await a.authorityPlacements(siteA).list();
    const afterLostToolverto = afterLostOverview.placements.find(
      (p) => p.sourceDomain === 'toolverto.com',
    );
    expect(afterLostToolverto?.status).toBe('lost');
    expect(afterLostToolverto?.consecutiveVerifyMisses).toBe(2);
    // A lost placement already on the site must not simultaneously appear in unclaimedChannels.
    expect(
      afterLostOverview.unclaimedChannels.some((ch) => ch.sourceDomain === 'toolverto.com'),
    ).toBe(false);

    // Manually resetting a placement back to submitted with listingUrl: null clears verifiedAt and listingUrl.
    await a.authorityPlacements(siteA).upsert([
      {
        kind: 'directory',
        sourceDomain: 'toolverto.com',
        title: 'Toolverto',
        listingUrl: null,
        status: 'submitted',
      },
    ]);
    const afterResetOverview = await a.authorityPlacements(siteA).list();
    const afterResetToolverto = afterResetOverview.placements.find(
      (p) => p.sourceDomain === 'toolverto.com',
    );
    expect(afterResetToolverto).toMatchObject({
      status: 'submitted',
      listingUrl: null,
      verifiedAt: null,
    });

    // Blacklisted (is_active = false) directories claimed by a sibling site must never leak into unclaimedChannels.
    const [siblingSiteRows] = await sql<{ id: number }[]>`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('authority-a2.invalid', 'A2', 'authority-org-a', (SELECT user_id FROM sites WHERE id = ${siteA}))
      RETURNING id
    `;
    await a.authorityPlacements(siblingSiteRows.id).upsert([
      {
        kind: 'directory',
        sourceDomain: 'goodaitools.com',
        title: 'Good AI Tools',
        status: 'submitted',
      },
      {
        kind: 'directory',
        sourceDomain: 'private-sibling-dir.example',
        title: 'Private Sibling Directory',
        status: 'live',
      },
    ]);
    const afterBlacklistedSibling = await a.authorityPlacements(siteA).list();
    expect(
      afterBlacklistedSibling.unclaimedChannels.some((ch) => ch.sourceDomain === 'goodaitools.com'),
    ).toBe(false);
    expect(
      afterBlacklistedSibling.unclaimedChannels.some(
        (ch) => ch.sourceDomain === 'private-sibling-dir.example',
      ),
    ).toBe(true);

    // Share-link / site-constrained readOnly mode must not expose sibling-site channels or usage counts,
    // while still reflecting current legacy site_directory_submissions without writing to DB.
    await sql`
      INSERT INTO site_directory_submissions (site_id, directory_id, status, listing_url, updated_at)
      SELECT ${siteA}, id, 'live', 'https://poweredbyai.app/tool/authority-a', now() + interval '10 seconds'
      FROM directories
      WHERE slug = 'poweredbyai'
    `;
    const shareScopedOverview = await a
      .authorityPlacements(siteA)
      .list({ readOnly: true, includeSiblingChannels: false });
    expect(
      shareScopedOverview.placements.find((p) => p.sourceDomain === 'poweredbyai.app'),
    ).toMatchObject({
      status: 'live',
      listingUrl: 'https://poweredbyai.app/tool/authority-a',
    });
    expect(
      shareScopedOverview.unclaimedChannels.some(
        (ch) => ch.sourceDomain === 'private-sibling-dir.example',
      ),
    ).toBe(false);
    expect(shareScopedOverview.unclaimedChannels.every((ch) => ch.claimedBySiteCount === 0)).toBe(
      true,
    );

    // Truncated (>2 MiB) HTML without a match in the prefix must not downgrade a live placement to lost.
    await a.authorityPlacements(siteA).verifyLive({
      lookup: publicLookup,
      placementIds: devtoPlacement?.id != null ? [devtoPlacement.id] : [],
      fetchImpl: (async () =>
        new Response('x'.repeat(2 * 1024 * 1024 + 1024), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    const afterTruncatedVerify = await a.authorityPlacements(siteA).list();
    expect(afterTruncatedVerify.placements.find((p) => p.sourceDomain === 'dev.to')?.status).toBe(
      'live',
    );

    // SSRF guard: internal/non-HTTPS listingUrl is rejected at write time, and a redirect to an
    // internal IP during verifyLive is blocked before fetchImpl is invoked for the internal target.
    await expect(
      a.authorityPlacements(siteA).upsert([
        {
          kind: 'article',
          sourceDomain: 'example.com',
          title: 'Internal SSRF attempt',
          listingUrl: 'https://169.254.169.254/latest/meta-data',
        },
      ]),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'invalid_listing_url' });

    const fetchedUrls: string[] = [];
    await a.authorityPlacements(siteA).verifyLive({
      lookup: publicLookup,
      placementIds: devtoPlacement?.id != null ? [devtoPlacement.id] : [],
      fetchImpl: (async (url: string) => {
        fetchedUrls.push(String(url));
        return new Response(null, {
          status: 302,
          headers: { location: 'https://127.0.0.1/internal' },
        });
      }) as unknown as typeof fetch,
    });
    expect(fetchedUrls).toEqual(['https://dev.to/kai/test-article']);

    // Cross-site / cross-tenant utmCampaignId must be rejected with 422.
    const [foreignCampaign] = await sql<{ id: number }[]>`
      INSERT INTO campaigns (site_id, label, destination, utm_source, utm_medium, utm_campaign)
      VALUES (${siteB}, 'Foreign B Campaign', 'https://authority-b.invalid', 'devto', 'referral', 'b-launch')
      RETURNING id
    `;
    await expect(
      a.authorityPlacements(siteA).upsert([
        {
          kind: 'directory',
          sourceDomain: 'saashub.com',
          title: 'SaaSHub',
          utmCampaignId: foreignCampaign.id,
        },
      ]),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'invalid_utm_campaign' });

    // Cross-organization access must fail closed with 404.
    await expect(b.authorityPlacements(siteA).list()).rejects.toMatchObject({ httpStatus: 404 });
    await expect(
      b.authorityPlacements(siteA).upsert([
        {
          kind: 'directory',
          sourceDomain: 'saashub.com',
          title: 'SaaSHub',
        },
      ]),
    ).rejects.toMatchObject({ httpStatus: 404 });
    await expect(b.authorityPlacements(siteA).verifyLive()).rejects.toMatchObject({
      httpStatus: 404,
    });
  });
});
