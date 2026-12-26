import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

const EXPECTED_DATABASE = 'arcops_dev';
const REQUIRED_CONFIRMATION = 'rebuild-fresh-synthetic-baseline';
const DEFAULT_MIGRATIONS_FOLDER = './src/db/migrations';

export function assertArcopsDevRebuildTarget(input: {
  databaseUrl: string | undefined;
  confirmation: string | undefined;
  useSiblingDatabase?: boolean;
}): URL {
  if (!input.databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const parsed = new URL(input.databaseUrl);
  if (input.useSiblingDatabase) {
    parsed.pathname = `/${EXPECTED_DATABASE}`;
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (database !== EXPECTED_DATABASE) {
    throw new Error(
      `Refusing arcops_dev rebuild: DATABASE_URL targets database "${database || '(missing)'}"`,
    );
  }
  if (input.confirmation !== REQUIRED_CONFIRMATION) {
    throw new Error(
      `Refusing arcops_dev rebuild: set CONFIRM_ARCOPS_DEV_REBUILD=${REQUIRED_CONFIRMATION}`,
    );
  }

  return parsed;
}

type CountRow = { count: string };

async function rebuild(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const parsed = assertArcopsDevRebuildTarget({
    databaseUrl,
    confirmation: process.env.CONFIRM_ARCOPS_DEV_REBUILD,
    useSiblingDatabase: process.env.ARCOPS_DEV_USE_SIBLING_DATABASE === '1',
  });
  const sql = postgres(parsed.toString(), { max: 1 });

  try {
    if (process.env.ARCOPS_DEV_PREMIGRATED !== '1') {
      await migrate(drizzle(sql), {
        migrationsFolder: process.env.ARCOPS_MIGRATIONS_FOLDER ?? DEFAULT_MIGRATIONS_FOLDER,
      });
    }

    const result = await sql.begin(async (tx) => {
      await tx.unsafe("SELECT pg_advisory_xact_lock(hashtext('arcops_dev_fresh_baseline_v1'))");

      const tables = await tx<{ tablename: string }[]>`
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename <> 'directories'
        ORDER BY tablename
      `;
      if (tables.length === 0) {
        throw new Error('Refusing arcops_dev rebuild: no tenant tables found');
      }

      const quotedTables = tables
        .map(({ tablename }) => `"${tablename.replaceAll('"', '""')}"`)
        .join(', ');
      await tx.unsafe(`TRUNCATE TABLE ${quotedTables} RESTART IDENTITY CASCADE`);

      // postgres.js under the Bun production runtime does not consistently
      // serialize Date parameters for every timestamp OID. ISO text is
      // unambiguous for both timestamp and timestamptz columns.
      const now = new Date().toISOString();
      const userId = 'arcops-dev-synthetic-owner';
      const orgId = 'arcops-dev-synthetic-workspace';
      await tx`
        INSERT INTO "user" (
          id, name, email, email_verified, created_at, updated_at
        ) VALUES (
          ${userId}, 'Arcops Dev Owner', 'dev-owner@arcops.invalid', true, ${now}, ${now}
        )
      `;
      await tx`
        INSERT INTO organization (id, name, slug, created_at, metadata)
        VALUES (
          ${orgId},
          'Arcops Dev Workspace',
          'arcops-dev-synthetic',
          ${now},
          ${JSON.stringify({ synthetic: true, provenance: 'fresh-baseline-v1' })}
        )
      `;
      await tx`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES ('arcops-dev-synthetic-membership', ${orgId}, ${userId}, 'owner', ${now})
      `;
      const [site] = await tx<{ id: number }[]>`
        INSERT INTO sites (org_id, domain, name, created_at)
        VALUES (${orgId}, 'arcops-dev.invalid', 'Arcops Dev Sandbox', ${now})
        RETURNING id
      `;
      if (!site) throw new Error('arcops_dev site seed did not return an id');

      await tx`
        INSERT INTO site_profiles (
          site_id,
          product_name,
          tagline,
          one_liner,
          description_short,
          category,
          primary_url,
          pricing_model,
          target_audience,
          key_features,
          notes_md,
          updated_at
        ) VALUES (
          ${site.id},
          'Arcops Dev Sandbox',
          'A clean synthetic tenant for Arcops development',
          'A non-production baseline for reviewing tenant-safe Arcops flows.',
          'Synthetic data only. Rebuildable from the checked-in recovery command.',
          'Developer Tools',
          'https://arcops-dev.invalid',
          'free',
          'Arcops development and verification',
          ${JSON.stringify(['Tenant isolation', 'Work lifecycle', 'Deterministic recovery'])},
          'Fresh synthetic baseline v1. No production customer data was copied.',
          ${now}
        )
      `;

      const [counts] = await tx<
        {
          users: string;
          organizations: string;
          members: string;
          sites: string;
          profiles: string;
          directories: string;
          fixtureMarkers: string;
        }[]
      >`
        SELECT
          (SELECT count(*) FROM "user")::text AS users,
          (SELECT count(*) FROM organization)::text AS organizations,
          (SELECT count(*) FROM member)::text AS members,
          (SELECT count(*) FROM sites)::text AS sites,
          (SELECT count(*) FROM site_profiles)::text AS profiles,
          (SELECT count(*) FROM directories)::text AS directories,
          (
            (SELECT count(*) FROM organization
              WHERE slug LIKE 'ct-%' OR slug LIKE 'org-discovery-%' OR slug LIKE 'org-runtime-%')
            + (SELECT count(*) FROM sites WHERE domain LIKE '%.cross-tenant.test')
            + (SELECT count(*) FROM "user" WHERE email LIKE '%@cross-tenant.test')
          )::text AS "fixtureMarkers"
      `;
      if (!counts) throw new Error('arcops_dev baseline verification returned no row');
      if (
        counts.users !== '1' ||
        counts.organizations !== '1' ||
        counts.members !== '1' ||
        counts.sites !== '1' ||
        counts.profiles !== '1' ||
        Number(counts.directories) < 1 ||
        counts.fixtureMarkers !== '0'
      ) {
        throw new Error(`arcops_dev baseline verification failed: ${JSON.stringify(counts)}`);
      }

      return { siteId: site.id, ...counts };
    });

    const [migration] = await sql<{ hash: string; createdAt: string }[]>`
      SELECT hash, created_at::text AS "createdAt"
      FROM drizzle.__drizzle_migrations
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const [fingerprint] = await sql<
      {
        database: string;
        address: string;
        schema: string;
      }[]
    >`
      SELECT
        current_database() AS database,
        inet_server_addr()::text AS address,
        current_schema() AS schema
    `;

    console.log(
      JSON.stringify(
        {
          status: 'rebuilt',
          provenance: 'fresh-synthetic-baseline-v1',
          fingerprint,
          latestMigration: migration,
          baseline: result,
        },
        null,
        2,
      ),
    );
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  await rebuild();
}
