import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import path from 'node:path';
import postgres from 'postgres';
import {
  siteAuthorityPlacements,
  siteGeoCitationGaps,
  siteGeoPromptRuns,
  siteGeoPrompts,
} from '@/db/schema';
import { TenantDB } from '@/lib/db/tenant';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { promoteCitationGapToPlacement, refreshCitationGapsForSite } from './service';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('geo phase 1 & 2 tenant isolation and gap promotion', () => {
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
        ('geo-org-a', 'GEO Org A', 'geo-a', now()),
        ('geo-org-b', 'GEO Org B', 'geo-b', now())
    `;
    const [user] = await sql`
      INSERT INTO users (email, name) VALUES ('geo@test.invalid', 'GEO Tester') RETURNING id
    `;
    const rows = await sql`
      INSERT INTO sites (domain, name, org_id, user_id) VALUES
        ('geo-a.invalid', 'Site A', 'geo-org-a', ${user.id}),
        ('geo-b.invalid', 'Site B', 'geo-org-b', ${user.id})
      RETURNING id
    `;
    siteA = rows[0].id;
    siteB = rows[1].id;
    const { db } = await import('@/db/client');
    appClient = (db as unknown as { $client: postgres.Sql }).$client;
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 5 });
    await sql?.end({ timeout: 5 });
  });

  test('computes citation gaps, enforces org isolation, and promotes to site_authority_placements', async () => {
    const { db } = await import('@/db/client');
    const [promptA] = await db
      .insert(siteGeoPrompts)
      .values({
        orgId: 'geo-org-a',
        siteId: siteA,
        promptText: 'best video api',
        normalizedHash: 'hash-a-1',
        funnelStage: 'bofu',
        competitorDomainsJson: ['comp.invalid'],
      })
      .returning();

    await db.insert(siteGeoPromptRuns).values({
      orgId: 'geo-org-a',
      siteId: siteA,
      promptId: promptA!.id,
      engine: 'deepseek_search',
      runDate: new Date().toISOString().slice(0, 10),
      status: 'ok',
      brandMentioned: false,
      ownDomainCited: false,
      competitorsMentionedJson: ['comp.invalid'],
      citedUrlsJson: [
        {
          url: 'https://geo-a.invalid/docs',
          normalizedUrl: 'https://geo-a.invalid/docs',
          domain: 'geo-a.invalid',
          authority: 2,
        },
        {
          url: 'https://comp.invalid/pricing',
          normalizedUrl: 'https://comp.invalid/pricing',
          domain: 'comp.invalid',
          authority: 3,
        },
        {
          url: 'https://github.com/awesome/video-apis',
          normalizedUrl: 'https://github.com/awesome/video-apis',
          domain: 'github.com',
          authority: 4,
        },
      ],
    });

    const refreshed = await refreshCitationGapsForSite('geo-org-a', siteA, 'geo-a.invalid');
    expect(refreshed.upserted).toBe(1);

    const gapsA = await db
      .select()
      .from(siteGeoCitationGaps)
      .where(
        and(eq(siteGeoCitationGaps.orgId, 'geo-org-a'), eq(siteGeoCitationGaps.siteId, siteA)),
      );
    expect(gapsA).toHaveLength(1);
    expect(gapsA[0]!.sourceDomain).toBe('github.com');
    expect(gapsA[0]!.urlClass).toBe('developer_registry');

    // Cross-org isolation: org B cannot see or promote org A's gap.
    const tdbB = TenantDB.forOrg('geo-org-b');
    await expect(promoteCitationGapToPlacement(tdbB, siteB, gapsA[0]!.id)).rejects.toThrow(
      'gap_not_found',
    );

    // Same-org promotion creates a planned site_authority_placements row.
    const tdbA = TenantDB.forOrg('geo-org-a');
    const promoted = await promoteCitationGapToPlacement(tdbA, siteA, gapsA[0]!.id);
    expect(promoted.placementId).toBeGreaterThan(0);

    const [placement] = await db
      .select()
      .from(siteAuthorityPlacements)
      .where(eq(siteAuthorityPlacements.id, promoted.placementId));
    expect(placement?.status).toBe('planned');
    expect(placement?.kind).toBe('registry');
    expect(placement?.sourceDomain).toBe('github.com');
  });
});
