import postgres from 'postgres';

const databaseUrl = process.env.PG_URL;
if (!databaseUrl) {
  console.error('PG_URL is required.');
  process.exit(2);
}

const parsed = new URL(databaseUrl);
const expectedMigrationHash = 'ff46ac32366dd7454e9627e71a7a19f26bfc3c15c05cacaa669164a3937c07c8';
const requiredColumns = [
  'dispatch_attempts',
  'dispatch_lease_owner',
  'dispatch_lease_token_hash',
  'dispatch_lease_expires_at',
] as const;
const requiredConstraints = [
  'coding_handoffs_dispatch_attempts_ck',
  'coding_handoffs_dispatch_lease_ck',
] as const;
const requiredIndexes = ['coding_handoffs_dispatch_queue'] as const;

function missing(required: readonly string[], actual: Iterable<string>): string[] {
  const present = new Set(actual);
  return required.filter((item) => !present.has(item));
}

const pg = postgres(databaseUrl, {
  max: 1,
  idle_timeout: 5,
  max_lifetime: 10,
  prepare: false,
});

try {
  const report = await pg.begin('read only', async (sql) => {
    const [ledger] = await sql<{ hash: string; created_at: string }[]>`
      SELECT hash, created_at
      FROM drizzle.__drizzle_migrations
      WHERE hash = ${expectedMigrationHash}
      ORDER BY id DESC
      LIMIT 1
    `;
    const columns = await sql<{ column_name: string }[]>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'coding_handoffs'
    `;
    const constraints = await sql<{ conname: string }[]>`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.coding_handoffs'::regclass
    `;
    const indexes = await sql<{ indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'coding_handoffs'
    `;
    const [violations] = await sql<
      {
        partial_leases: number;
        active_without_lease: number;
        inactive_with_lease: number;
      }[]
    >`
      SELECT
        count(*) FILTER (WHERE
          (dispatch_lease_owner IS NULL)::int
          + (dispatch_lease_token_hash IS NULL)::int
          + (dispatch_lease_expires_at IS NULL)::int NOT IN (0, 3)
        )::int AS partial_leases,
        count(*) FILTER (WHERE
          status IN ('dispatched', 'running')
          AND dispatch_lease_owner IS NULL
        )::int AS active_without_lease,
        count(*) FILTER (WHERE
          status NOT IN ('dispatched', 'running')
          AND dispatch_lease_owner IS NOT NULL
        )::int AS inactive_with_lease
      FROM coding_handoffs
    `;
    return {
      fingerprint: {
        host: parsed.hostname,
        port: parsed.port || '5432',
        database: parsed.pathname.replace(/^\//, ''),
        schema: parsed.searchParams.get('schema') || 'public',
      },
      migration_current: ledger?.hash === expectedMigrationHash,
      migration_created_at: ledger?.created_at ?? null,
      missing_columns: missing(
        requiredColumns,
        columns.map((row) => row.column_name),
      ),
      missing_constraints: missing(
        requiredConstraints,
        constraints.map((row) => row.conname),
      ),
      missing_indexes: missing(
        requiredIndexes,
        indexes.map((row) => row.indexname),
      ),
      invariant_violations: Object.fromEntries(
        Object.entries(violations ?? {}).filter(([, value]) => Number(value) !== 0),
      ),
    };
  });

  console.log(JSON.stringify(report, null, 2));
  process.exitCode =
    !report.migration_current ||
    report.missing_columns.length > 0 ||
    report.missing_constraints.length > 0 ||
    report.missing_indexes.length > 0 ||
    Object.keys(report.invariant_violations).length > 0
      ? 1
      : 0;
} finally {
  await pg.end({ timeout: 5 });
}
