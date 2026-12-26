import postgres from 'postgres';

const databaseUrl = process.env.PG_URL;
if (!databaseUrl) {
  console.error('PG_URL is required.');
  process.exit(2);
}

const parsed = new URL(databaseUrl);
const fingerprint = {
  host: parsed.hostname,
  port: parsed.port || '5432',
  database: parsed.pathname.replace(/^\//, ''),
  schema: parsed.searchParams.get('schema') || 'public',
};
const expectedMigrationHash = '92a5e2d15dc51a0dea40da4539a2ac13ce5792cceb05e19db963c09d7ec01cb6';
const requiredColumns = [
  'release_uid',
  'org_id',
  'site_id',
  'work_card_id',
  'pull_request_receipt_id',
  'binding_version',
  'repository_id',
  'repository_full_name',
  'base_branch',
  'pre_merge_base_sha',
  'change_commit_sha',
  'merge_commit_sha',
  'production_commit_sha',
  'rollback_commit_sha',
  'production_url',
  'commit_header',
  'status',
  'merge_attempt',
  'verification_attempt',
  'last_http_status',
  'last_error',
  'created_by_user_id',
  'merged_at',
  'verified_at',
  'rolled_back_at',
  'created_at',
  'updated_at',
] as const;
const requiredConstraints = [
  'github_release_receipts_org_site_fk',
  'github_release_receipts_site_card_fk',
  'github_release_receipts_pr_fk',
  'github_release_receipts_status_ck',
  'github_release_receipts_change_sha_ck',
  'github_release_receipts_state_fields_ck',
  'site_git_sources_release_contract_object_ck',
  'growth_work_card_events_type_ck',
] as const;
const requiredIndexes = [
  'github_release_receipts_uid_uq',
  'github_release_receipts_pr_uq',
  'github_release_receipts_site_id_uq',
  'github_release_receipts_site_status_idx',
] as const;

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
      WHERE table_schema = 'public' AND table_name = 'github_release_receipts'
    `;
    const constraints = await sql<{ conname: string }[]>`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid IN (
        'public.github_release_receipts'::regclass,
        'public.site_git_sources'::regclass,
        'public.growth_work_card_events'::regclass
      )
    `;
    const indexes = await sql<{ indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'github_release_receipts'
    `;
    const [violations] = await sql<Record<string, number>[]>`
      SELECT
        (SELECT count(*)::int
         FROM github_release_receipts release
         LEFT JOIN sites site ON site.id = release.site_id
         WHERE site.id IS NULL OR site.org_id IS DISTINCT FROM release.org_id)
          AS cross_workspace_releases,
        (SELECT count(*)::int
         FROM github_release_receipts release
         LEFT JOIN github_pull_request_receipts pull_request
           ON pull_request.id = release.pull_request_receipt_id
         WHERE pull_request.id IS NULL
           OR pull_request.site_id IS DISTINCT FROM release.site_id
           OR pull_request.work_card_id IS DISTINCT FROM release.work_card_id
           OR pull_request.repository_id IS DISTINCT FROM release.repository_id
           OR pull_request.commit_sha IS DISTINCT FROM release.change_commit_sha)
          AS release_pull_request_mismatches,
        (SELECT count(*)::int
         FROM site_git_sources source
         WHERE source.release_contract IS NOT NULL
           AND (
             source.release_contract->>'schemaVersion' <> '1'
             OR source.release_contract->>'mode' <> 'github_merge'
             OR COALESCE(source.release_contract->>'productionUrl', '') = ''
             OR COALESCE(source.release_contract->>'commitHeader', '') !~ '^[a-z0-9][a-z0-9-]{0,99}$'
           )) AS malformed_release_contracts
    `;
    const invariantViolations = {
      cross_workspace_releases: Number(violations?.cross_workspace_releases ?? 0),
      release_pull_request_mismatches: Number(violations?.release_pull_request_mismatches ?? 0),
      malformed_release_contracts: Number(violations?.malformed_release_contracts ?? 0),
    };
    return {
      fingerprint,
      migration_current: ledger?.hash === expectedMigrationHash,
      migration_created_at: ledger?.created_at ?? null,
      release_contract_column_present:
        (
          await sql<{ present: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'site_git_sources'
            AND column_name = 'release_contract'
        ) AS present
      `
        )[0]?.present === true,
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
        Object.entries(invariantViolations).filter(([, value]) => value !== 0),
      ),
    };
  });

  console.log(JSON.stringify(report, null, 2));
  process.exitCode =
    !report.migration_current ||
    !report.release_contract_column_present ||
    report.missing_columns.length > 0 ||
    report.missing_constraints.length > 0 ||
    report.missing_indexes.length > 0 ||
    Object.keys(report.invariant_violations).length > 0
      ? 1
      : 0;
} finally {
  await pg.end({ timeout: 5 });
}
