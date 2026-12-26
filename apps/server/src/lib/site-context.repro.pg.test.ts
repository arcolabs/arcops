import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
const describePg = PG_URL ? describe : describe.skip;

// Regression coverage for the bug "saving a site profile after first Context
// access never creates the Product node". Self-contained: applies every
// migration from src/db/migrations against a throwaway Postgres so it runs on
// a truly fresh DB rather than assuming a pre-migrated schema. Uses the
// describe.skip-when-no-ARCOPS_TEST_PG_URL convention so a plain `bun test`
// stays green without a DB. Run via:
//
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/site-context.repro.pg.test.ts
describePg('ensureSiteContext product-node bootstrap (repro for bug_report.md)', () => {
  const orgId = `org_context_repro_${Date.now()}`;
  let sql: ReturnType<typeof postgres>;
  let siteCounter = 0;

  async function ensureMigrated(): Promise<void> {
    const { db } = await import('@/lib/db');
    // Wipe to a known empty state and apply every migration (0000 -> head).
    // drizzle's __drizzle_migrations bookkeeping lives in a dedicated `drizzle`
    // schema, so drop both or migrate sees everything as already applied.
    await sql`DROP SCHEMA IF EXISTS public CASCADE`;
    await sql`DROP SCHEMA IF EXISTS drizzle CASCADE`;
    await sql`CREATE SCHEMA public`;
    await migrate(db, { migrationsFolder: './src/db/migrations' });
  }

  async function newSite(): Promise<number> {
    siteCounter += 1;
    const domain = `${orgId}-${siteCounter}.example.test`;
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${domain}, ${`Repro ${siteCounter}`})
      RETURNING id
    `;
    return site.id;
  }

  type ProfileFields = {
    productName?: string;
    tagline?: string;
    oneLiner?: string;
    descriptionShort?: string;
    descriptionLong?: string;
    category?: string;
    pricingModel?: string;
    primaryUrl?: string;
    foundedYear?: number;
    notesMd?: string;
  };

  async function saveProfile(site: number, f: ProfileFields): Promise<void> {
    await sql`
      INSERT INTO site_profiles
        (site_id, product_name, tagline, one_liner, description_short, description_long,
         category, pricing_model, primary_url, founded_year, notes_md, updated_at)
      VALUES
        (${site}, ${f.productName ?? null}, ${f.tagline ?? null}, ${f.oneLiner ?? null},
         ${f.descriptionShort ?? null}, ${f.descriptionLong ?? null}, ${f.category ?? null},
         ${f.pricingModel ?? null}, ${f.primaryUrl ?? null}, ${f.foundedYear ?? null},
         ${f.notesMd ?? null}, now())
      ON CONFLICT (site_id) DO UPDATE SET
        product_name = EXCLUDED.product_name,
        tagline = EXCLUDED.tagline,
        one_liner = EXCLUDED.one_liner,
        description_short = EXCLUDED.description_short,
        description_long = EXCLUDED.description_long,
        category = EXCLUDED.category,
        pricing_model = EXCLUDED.pricing_model,
        primary_url = EXCLUDED.primary_url,
        founded_year = EXCLUDED.founded_year,
        notes_md = EXCLUDED.notes_md,
        updated_at = now()
    `;
  }

  async function appFns() {
    return await import('./site-context');
  }

  beforeAll(async () => {
    // Guard the destructive DROP SCHEMA below: refuse any non-disposable DB
    // (the 2026-09-01 incident — fixtures read ARCOPS_TEST_PG_URL but the app's
    // db layer reads DATABASE_URL; both must point at the same throwaway DB).
    assertDisposablePostgresUrl(PG_URL!, 'ARCOPS_TEST_PG_URL');
    assertDisposablePostgresUrl(process.env.DATABASE_URL ?? '', 'DATABASE_URL');
    sql = postgres(PG_URL!, { max: 4, prepare: false });
    await ensureMigrated();
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${orgId}, 'Context Repro', ${orgId}, now())`;

    await seedUnrelatedOwner(sql, orgId);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  // PRIMARY (the reported bug): root created before any profile exists, then a
  // profile is saved, then ensureSiteContext runs again — the product node
  // must now be lifted. Before the fix, the second call saw the root already
  // present and no-op'd, so the product node was never created. Also pins the
  // seeded node's shape (kind/slug/path/title) and profile-derived frontmatter.
  test('lifts a profile into a product node once the root already exists', async () => {
    const { ensureSiteContext, getNodes } = await appFns();
    const site = await newSite();

    await ensureSiteContext(site);
    let nodes = await getNodes(site);
    expect(nodes.find((n) => n.kind === 'root')).toBeDefined();
    expect(nodes.find((n) => n.path === 'product')).toBeUndefined();
    expect(nodes.find((n) => n.path === 'growth-memory')).toBeDefined();

    await saveProfile(site, {
      productName: 'Widget',
      tagline: 'Tag',
      oneLiner: 'One',
      descriptionShort: 'Desc',
      category: 'SaaS',
      pricingModel: 'paid',
      primaryUrl: 'https://widget.example',
      foundedYear: 2020,
    });

    await ensureSiteContext(site);
    nodes = await getNodes(site);
    const productAfter = nodes.find((n) => n.path === 'product');
    expect(productAfter).toBeDefined();
    expect(productAfter!.kind).toBe('domain');
    expect(productAfter!.slug).toBe('product');
    expect(productAfter!.path).toBe('product');
    expect(productAfter!.title).toBe('Product');
    expect(productAfter!.bodyMd).toContain('Tag');
    expect(productAfter!.bodyMd).toContain('One');
    expect(productAfter!.bodyMd).toContain('Desc');
    expect(productAfter!.frontmatter).toMatchObject({
      category: 'SaaS',
      pricingModel: 'paid',
      primaryUrl: 'https://widget.example',
      foundedYear: 2020,
    });
  });

  // Happy path (no regression): the profile exists at the first Context
  // access, so the original `if (!root)` seed lane still creates the product
  // node on the first call. The existing site-context.pg.test.ts never asserts
  // a product node, so this is the only coverage of the bootstrap happy path.
  test('seeds the product node on first call when a profile already exists', async () => {
    const { ensureSiteContext, getNodes } = await appFns();
    const site = await newSite();

    await saveProfile(site, { productName: 'Gizmo', tagline: 'G' });
    await ensureSiteContext(site);

    const nodes = await getNodes(site);
    const product = nodes.find((n) => n.path === 'product');
    expect(product).toBeDefined();
    expect(product!.bodyMd).toContain('G');
  });

  // By-design staleness boundary (the report's scope note: bootstrap only, no
  // re-sync): after the product node is bootstrapped, a later profile edit must
  // NOT be reflected in the node body. The node is owner-maintained via the
  // Context tab thereafter; re-syncing would silently overwrite Context tab
  // edits.
  test('does not re-sync subsequent profile edits into the existing product node', async () => {
    const { ensureSiteContext, getNodes } = await appFns();
    const site = await newSite();

    await ensureSiteContext(site);
    await saveProfile(site, { productName: 'Widget', tagline: 'Original tagline' });
    await ensureSiteContext(site);

    const before = (await getNodes(site)).find((n) => n.path === 'product');
    expect(before!.bodyMd).toContain('Original tagline');

    await saveProfile(site, { productName: 'Widget', tagline: 'Updated tagline' });
    await ensureSiteContext(site);

    const after = (await getNodes(site)).find((n) => n.path === 'product');
    expect(after!.id).toBe(before!.id);
    expect(after!.version).toBe(before!.version);
    expect(after!.bodyMd).toContain('Original tagline');
    expect(after!.bodyMd).not.toContain('Updated tagline');
  });

  // Concurrent bootstrap (two parallel ensureSiteContext calls after a profile
  // is saved): the unique (site_id, path) index plus unique-violation tolerance
  // must keep exactly one product node and not throw. This also pins the
  // isUniqueViolation cause-walking sub-fix — drizzle wraps the underlying 23505
  // under .cause, so a top-level `err.code` check would re-throw under contention.
  test('tolerates a concurrent bootstrap without double-creating the product node', async () => {
    const { ensureSiteContext, getNodes } = await appFns();
    const site = await newSite();

    await ensureSiteContext(site);
    await saveProfile(site, { productName: 'Widget', tagline: 'Concurrent' });

    const results = await Promise.allSettled([ensureSiteContext(site), ensureSiteContext(site)]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

    const nodes = await getNodes(site);
    expect(nodes.filter((n) => n.path === 'product')).toHaveLength(1);
  });
});
