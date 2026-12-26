import postgres from 'postgres';

const databaseUrl = process.env.PG_URL;
if (!databaseUrl) {
  console.error('PG_URL is required.');
  process.exit(2);
}

const requiredTables = [
  'growth_experiments',
  'growth_readbacks',
  'growth_releases',
  'growth_signal_refreshes',
  'growth_signals',
  'lifecycle_definitions',
  'product_account_members',
  'product_accounts',
  'product_user_visitors',
  'product_users',
] as const;

const requiredColumns = [
  'events.product_account_id',
  'events.product_user_id',
  'growth_experiments.idempotency_fingerprint',
  'growth_experiments.idempotency_key',
  'growth_readbacks.idempotency_fingerprint',
  'growth_readbacks.idempotency_key',
  'growth_releases.idempotency_fingerprint',
  'growth_releases.idempotency_key',
  'growth_signal_refreshes.run_token',
  'lifecycle_definitions.idempotency_fingerprint',
  'lifecycle_definitions.idempotency_key',
  'stripe_customers.product_account_id',
  'stripe_customers.product_user_id',
] as const;

const requiredIndexes = [
  'growth_signals_active_subject_uq',
  'growth_experiments_site_idempotency_uq',
  'growth_readbacks_site_idempotency_uq',
  'growth_releases_site_idempotency_uq',
  'idx_customers_site_product_account',
  'idx_customers_site_product_user',
  'idx_events_site_product_account',
  'idx_events_site_product_user',
  'lifecycle_definitions_one_active_uq',
  'lifecycle_definitions_site_idempotency_uq',
  'product_accounts_site_external_uq',
  'product_users_site_external_uq',
] as const;

const requiredConstraints = [
  'events_site_product_account_fk',
  'events_site_product_user_fk',
  'growth_experiments_site_lifecycle_fk',
  'growth_experiments_idempotency_pair_ck',
  'growth_readbacks_idempotency_pair_ck',
  'growth_readbacks_site_experiment_fk',
  'growth_readbacks_site_lifecycle_fk',
  'growth_releases_idempotency_pair_ck',
  'growth_releases_site_experiment_fk',
  'lifecycle_definitions_idempotency_pair_ck',
  'product_account_members_site_account_fk',
  'product_account_members_site_user_fk',
  'product_user_visitors_site_user_fk',
  'stripe_customers_site_product_account_fk',
  'stripe_customers_site_product_user_fk',
] as const;

const requiredCascadeConstraints = [
  'growth_experiments_site_lifecycle_fk',
  'growth_readbacks_site_experiment_fk',
  'growth_readbacks_site_lifecycle_fk',
  'growth_releases_site_experiment_fk',
] as const;

const pg = postgres(databaseUrl, {
  max: 1,
  idle_timeout: 5,
  max_lifetime: 10,
  prepare: false,
});

function missing(required: readonly string[], actual: Iterable<string>): string[] {
  const present = new Set(actual);
  return required.filter((name) => !present.has(name));
}

try {
  await pg.begin('read only', async (sql) => {
    const tableRows = await sql<{ table_name: string }[]>`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
    `;
    const columnRows = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN (
          'events',
          'growth_experiments',
          'growth_readbacks',
          'growth_releases',
          'growth_signal_refreshes',
          'lifecycle_definitions',
          'stripe_customers'
        )
    `;
    const indexRows = await sql<{ indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
    `;
    const constraintRows = await sql<{ conname: string; confdeltype: string }[]>`
      SELECT conname, confdeltype
      FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace
    `;
    const [violations] = await sql<
      {
        active_lifecycle_duplicates: number;
        event_user_cross_site: number;
        event_account_cross_site: number;
        stripe_user_cross_site: number;
        stripe_account_cross_site: number;
        member_account_cross_site: number;
        member_user_cross_site: number;
        visitor_user_cross_site: number;
        experiment_lifecycle_cross_site: number;
        release_experiment_cross_site: number;
        readback_experiment_cross_site: number;
        readback_lifecycle_cross_site: number;
      }[]
    >`
      SELECT
        (
          SELECT count(*)::int
          FROM (
            SELECT site_id
            FROM lifecycle_definitions
            WHERE status = 'active'
            GROUP BY site_id
            HAVING count(*) > 1
          ) duplicate_active
        ) AS active_lifecycle_duplicates,
        (
          SELECT count(*)::int
          FROM events e
          JOIN product_users pu ON pu.id = e.product_user_id
          WHERE e.site_id != pu.site_id
        ) AS event_user_cross_site,
        (
          SELECT count(*)::int
          FROM events e
          JOIN product_accounts pa ON pa.id = e.product_account_id
          WHERE e.site_id != pa.site_id
        ) AS event_account_cross_site,
        (
          SELECT count(*)::int
          FROM stripe_customers sc
          JOIN product_users pu ON pu.id = sc.product_user_id
          WHERE sc.site_id != pu.site_id
        ) AS stripe_user_cross_site,
        (
          SELECT count(*)::int
          FROM stripe_customers sc
          JOIN product_accounts pa ON pa.id = sc.product_account_id
          WHERE sc.site_id != pa.site_id
        ) AS stripe_account_cross_site,
        (
          SELECT count(*)::int
          FROM product_account_members pam
          JOIN product_accounts pa ON pa.id = pam.account_id
          WHERE pam.site_id != pa.site_id
        ) AS member_account_cross_site,
        (
          SELECT count(*)::int
          FROM product_account_members pam
          JOIN product_users pu ON pu.id = pam.user_id
          WHERE pam.site_id != pu.site_id
        ) AS member_user_cross_site,
        (
          SELECT count(*)::int
          FROM product_user_visitors puv
          JOIN product_users pu ON pu.id = puv.product_user_id
          WHERE puv.site_id != pu.site_id
        ) AS visitor_user_cross_site,
        (
          SELECT count(*)::int
          FROM growth_experiments ge
          JOIN lifecycle_definitions ld ON ld.id = ge.lifecycle_definition_id
          WHERE ge.site_id != ld.site_id
        ) AS experiment_lifecycle_cross_site,
        (
          SELECT count(*)::int
          FROM growth_releases gr
          JOIN growth_experiments ge ON ge.id = gr.experiment_id
          WHERE gr.site_id != ge.site_id
        ) AS release_experiment_cross_site,
        (
          SELECT count(*)::int
          FROM growth_readbacks gr
          JOIN growth_experiments ge ON ge.id = gr.experiment_id
          WHERE gr.site_id != ge.site_id
        ) AS readback_experiment_cross_site,
        (
          SELECT count(*)::int
          FROM growth_readbacks gr
          JOIN lifecycle_definitions ld ON ld.id = gr.lifecycle_definition_id
          WHERE gr.site_id != ld.site_id
        ) AS readback_lifecycle_cross_site
    `;

    const report = {
      missing_tables: missing(
        requiredTables,
        tableRows.map((row) => row.table_name),
      ),
      missing_columns: missing(
        requiredColumns,
        columnRows.map((row) => `${row.table_name}.${row.column_name}`),
      ),
      missing_indexes: missing(
        requiredIndexes,
        indexRows.map((row) => row.indexname),
      ),
      missing_constraints: missing(
        requiredConstraints,
        constraintRows.map((row) => row.conname),
      ),
      non_cascade_constraints: constraintRows
        .filter(
          (row) =>
            requiredCascadeConstraints.includes(
              row.conname as (typeof requiredCascadeConstraints)[number],
            ) && row.confdeltype !== 'c',
        )
        .map((row) => row.conname),
      invariant_violations: Object.fromEntries(
        Object.entries(violations ?? {}).filter(([, count]) => Number(count) !== 0),
      ),
    };
    console.log(JSON.stringify(report, null, 2));
    if (
      report.missing_tables.length > 0 ||
      report.missing_columns.length > 0 ||
      report.missing_indexes.length > 0 ||
      report.missing_constraints.length > 0 ||
      report.non_cascade_constraints.length > 0 ||
      Object.keys(report.invariant_violations).length > 0
    ) {
      throw new Error('Growth migration verification failed.');
    }
  });
} finally {
  await pg.end();
}
