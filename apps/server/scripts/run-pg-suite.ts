// Runs one database-backed suite against a deterministic database state.
//
// Why this exists (2026-09-12): 18 database-backed suites were named nowhere in
// CI - they skipped in the unit job (which has no database) and never ran in the
// tenant-isolation job (which named its files explicitly). Green either way.
// When they were finally run, half of them failed immediately, and the reason
// was state, not product code: some suites migrate or DDL their own schema and
// therefore need an EMPTY database, while others assume an already-migrated one
// and insert fixtures into it. Sharing one database between them means whichever
// ran first decided whether the next one passed.
//
// The fix is that each suite states what it needs and gets it:
//
//   bun scripts/run-pg-suite.ts <suite> empty     public + drizzle dropped, public recreated
//   bun scripts/run-pg-suite.ts <suite> migrate   the same, then every migration applied
//
// The runner also refuses a green-but-vacuous run: a `*.pg.test.ts` suite that
// guards on TEST_DATABASE_URL / ARCOPS_TEST_PG_URL SKIPS when the variable is
// absent, and a skip prints exactly like a pass. Any skipped case fails here.

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const [suitePath, mode] = Bun.argv.slice(2);
const MODES = ['empty', 'migrate'] as const;
type Mode = (typeof MODES)[number];

if (!suitePath || !MODES.includes(mode as Mode)) {
  console.error(
    'Usage: bun scripts/run-pg-suite.ts <suite-path> <empty|migrate>\n' +
      '  empty   - drop public + drizzle, recreate public (the suite builds its own schema)\n' +
      '  migrate - the same, then apply src/db/migrations (the suite assumes the app schema)',
  );
  process.exit(2);
}

const databaseUrl =
  process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error(
    'run-pg-suite: no test database URL in ARCOPS_TEST_PG_URL / TEST_DATABASE_URL / DATABASE_URL',
  );
  process.exit(2);
}
// Same allowlist the suites use: never point this at a database someone cares
// about, because the first thing it does is drop schemas.
assertDisposablePostgresUrl(databaseUrl, 'run-pg-suite');

const sql = postgres(databaseUrl, { max: 1, prepare: false });
let provisioned: { database: string; tables: number };
try {
  await sql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
  await sql.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
  await sql.unsafe('CREATE SCHEMA public');
  if (mode === 'migrate') {
    await migrate(drizzle(sql), { migrationsFolder: './src/db/migrations' });
  }
  // Printed so a run against the wrong database (or a database that vanished
  // under a tunnel) is visible in the log rather than only in a suite failure.
  const [state] = await sql<{ database: string; tables: number }[]>`
    SELECT current_database() AS database,
           (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS tables
  `;
  provisioned = state;
} finally {
  await sql.end({ timeout: 5 });
}
console.log(
  `run-pg-suite: ${suitePath} provisioned "${provisioned!.database}" (${mode}, ` +
    `${provisioned!.tables} tables in public)`,
);

const env = {
  ...process.env,
  ARCOPS_TEST_PG_URL: databaseUrl,
  TEST_DATABASE_URL: databaseUrl,
  DATABASE_URL: databaseUrl,
};

const started = Date.now();
const proc = Bun.spawnSync(['bun', 'test', suitePath], {
  env,
  stdout: 'pipe',
  stderr: 'pipe',
});
const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
process.stdout.write(output);

const skipped = /^ *[1-9][0-9]* skip/m.test(output);
const seconds = ((Date.now() - started) / 1000).toFixed(1);
if (skipped) {
  console.error(
    `\nrun-pg-suite: ${suitePath} skipped cases against a real database - ` +
      'refusing a green-but-vacuous run.',
  );
  process.exit(1);
}
if (proc.exitCode !== 0) {
  console.error(`\nrun-pg-suite: ${suitePath} failed (${mode}, ${seconds}s)`);
  process.exit(proc.exitCode ?? 1);
}
console.log(`run-pg-suite: ${suitePath} passed (${mode}, ${seconds}s)`);
