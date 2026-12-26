import postgres from 'postgres';

// Read-only verifier for migrations 0055-0056 (GitHub App + publish receipts).
// Run against the SAME endpoint the service uses:
//
//   PG_URL="$DATABASE_URL" bun run verify:github-migration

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

const requiredTables = [
  'github_install_sessions',
  'github_pull_request_receipts',
  'github_site_bindings',
  'github_webhook_deliveries',
  'github_workspace_connections',
] as const;
const requiredColumns = [
  'github_install_sessions.state_hash',
  'github_install_sessions.org_id',
  'github_install_sessions.user_id',
  'github_install_sessions.site_id',
  'github_install_sessions.expires_at',
  'github_install_sessions.consumed_at',
  'github_pull_request_receipts.request_uid',
  'github_pull_request_receipts.org_id',
  'github_pull_request_receipts.site_id',
  'github_pull_request_receipts.work_card_id',
  'github_pull_request_receipts.handoff_id',
  'github_pull_request_receipts.binding_version',
  'github_pull_request_receipts.repository_id',
  'github_pull_request_receipts.repository_full_name',
  'github_pull_request_receipts.base_branch',
  'github_pull_request_receipts.head_branch',
  'github_pull_request_receipts.patch_sha256',
  'github_pull_request_receipts.status',
  'github_pull_request_receipts.attempt',
  'github_pull_request_receipts.commit_sha',
  'github_pull_request_receipts.pull_request_number',
  'github_pull_request_receipts.pull_request_url',
  'github_site_bindings.site_id',
  'github_site_bindings.org_id',
  'github_site_bindings.connection_id',
  'github_site_bindings.repository_id',
  'github_site_bindings.repository_full_name',
  'github_site_bindings.repository_html_url',
  'github_site_bindings.default_branch',
  'github_site_bindings.status',
  'github_site_bindings.binding_version',
  'github_webhook_deliveries.delivery_id',
  'github_webhook_deliveries.event_name',
  'github_webhook_deliveries.installation_id',
  'github_webhook_deliveries.status',
  'github_webhook_deliveries.processed_at',
  'github_workspace_connections.id',
  'github_workspace_connections.connection_uid',
  'github_workspace_connections.org_id',
  'github_workspace_connections.installation_id',
  'github_workspace_connections.account_login',
  'github_workspace_connections.account_id',
  'github_workspace_connections.account_type',
  'github_workspace_connections.repository_selection',
  'github_workspace_connections.permissions',
  'github_workspace_connections.events',
  'github_workspace_connections.status',
  'github_workspace_connections.last_health_status',
] as const;
const requiredIndexes = [
  'github_install_sessions_expiry_idx',
  'github_install_sessions_org_user_idx',
  'github_pull_request_receipts_uid_uq',
  'github_pull_request_receipts_handoff_uq',
  'github_pull_request_receipts_site_status_idx',
  'github_site_bindings_org_connection_idx',
  'github_webhook_deliveries_installation_idx',
  'github_workspace_connections_uid_uq',
  'github_workspace_connections_installation_uq',
  'github_workspace_connections_org_id_uq',
  'github_workspace_connections_org_status_idx',
] as const;
const requiredConstraints = [
  'github_install_sessions_org_id_organization_id_fk',
  'github_install_sessions_user_id_user_id_fk',
  'github_install_sessions_org_site_fk',
  'github_pull_request_receipts_org_site_fk',
  'github_pull_request_receipts_site_card_fk',
  'github_pull_request_receipts_site_handoff_fk',
  'github_pull_request_receipts_status_ck',
  'github_pull_request_receipts_terminal_fields_ck',
  'github_site_bindings_org_site_fk',
  'github_site_bindings_org_connection_fk',
  'github_workspace_connections_org_id_organization_id_fk',
  'github_workspace_connections_created_by_user_id_user_id_fk',
  'github_workspace_connections_status_ck',
  'github_workspace_connections_permissions_object_ck',
  'github_site_bindings_status_ck',
  'github_webhook_deliveries_status_ck',
] as const;
const cascadeConstraints = [
  'github_install_sessions_org_id_organization_id_fk',
  'github_install_sessions_user_id_user_id_fk',
  'github_install_sessions_org_site_fk',
  'github_pull_request_receipts_org_site_fk',
  'github_pull_request_receipts_site_card_fk',
  'github_pull_request_receipts_site_handoff_fk',
  'github_site_bindings_org_site_fk',
  'github_site_bindings_org_connection_fk',
  'github_workspace_connections_org_id_organization_id_fk',
] as const;

function missing(required: readonly string[], actual: Iterable<string>): string[] {
  const set = new Set(actual);
  return required.filter((item) => !set.has(item));
}

const pg = postgres(databaseUrl, { max: 1, idle_timeout: 5, max_lifetime: 10, prepare: false });
try {
  const report = await pg.begin('read only', async (sql) => {
    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY(${sql.array([...requiredTables])})
    `;
    const columns = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY(${sql.array([...requiredTables])})
    `;
    const indexes = await sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = ANY(${sql.array([...requiredTables])})
    `;
    const constraints = await sql<{ conname: string; confdeltype: string }[]>`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace
        AND conrelid = ANY(ARRAY[
          'public.github_install_sessions'::regclass,
          'public.github_pull_request_receipts'::regclass,
          'public.github_site_bindings'::regclass,
          'public.github_webhook_deliveries'::regclass,
          'public.github_workspace_connections'::regclass
        ])
    `;
    const [violations] = await sql<
      {
        cross_workspace_site_bindings: number;
        active_connections_without_contents: number;
        cross_workspace_publish_receipts: number;
        publish_receipt_handoff_mismatches: number;
      }[]
    >`
      SELECT
        (SELECT count(*)::int FROM github_site_bindings b
          LEFT JOIN github_workspace_connections c ON c.id = b.connection_id
          WHERE c.id IS NULL OR c.org_id IS DISTINCT FROM b.org_id) AS cross_workspace_site_bindings,
        (SELECT count(*)::int FROM github_workspace_connections
          WHERE status = 'active' AND COALESCE(permissions->>'contents', '') NOT IN ('read', 'write'))
          AS active_connections_without_contents,
        (SELECT count(*)::int FROM github_pull_request_receipts p
          LEFT JOIN sites s ON s.id = p.site_id
          WHERE s.id IS NULL OR s.org_id IS DISTINCT FROM p.org_id)
          AS cross_workspace_publish_receipts,
        (SELECT count(*)::int FROM github_pull_request_receipts p
          LEFT JOIN coding_handoffs h ON h.id = p.handoff_id
          WHERE h.id IS NULL OR h.site_id IS DISTINCT FROM p.site_id OR h.work_card_id IS DISTINCT FROM p.work_card_id)
          AS publish_receipt_handoff_mismatches
    `;
    const forbiddenCredentialColumns = columns
      .filter((row) => /(token|secret|private_key|ciphertext)/i.test(row.column_name))
      .map((row) => `${row.table_name}.${row.column_name}`);
    const constraintMap = new Map(constraints.map((row) => [row.conname, row]));
    return {
      fingerprint,
      missing_tables: missing(
        requiredTables,
        tables.map((row) => row.table_name),
      ),
      missing_columns: missing(
        requiredColumns,
        columns.map((row) => `${row.table_name}.${row.column_name}`),
      ),
      missing_indexes: missing(
        requiredIndexes,
        indexes.map((row) => row.indexname),
      ),
      missing_constraints: missing(
        requiredConstraints,
        constraints.map((row) => row.conname),
      ),
      invalid_delete_contracts: cascadeConstraints.filter(
        (name) => constraintMap.get(name)?.confdeltype !== 'c',
      ),
      forbidden_credential_columns: forbiddenCredentialColumns,
      invariant_violations: Object.fromEntries(
        Object.entries(violations ?? {}).filter(([, value]) => Number(value) !== 0),
      ),
    };
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = [
    report.missing_tables,
    report.missing_columns,
    report.missing_indexes,
    report.missing_constraints,
    report.invalid_delete_contracts,
    report.forbidden_credential_columns,
    Object.keys(report.invariant_violations),
  ].some((items) => items.length > 0)
    ? 1
    : 0;
} finally {
  await pg.end({ timeout: 5 });
}
