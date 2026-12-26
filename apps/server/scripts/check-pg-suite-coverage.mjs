// pg-suite coverage gate.
//
// The failure this exists for (found 2026-09-12): a suite that needs a database
// guards itself on TEST_DATABASE_URL / ARCOPS_TEST_PG_URL and SKIPS when the
// variable is absent, so a job without a database reports green while the suite
// proved nothing. Seventeen `*.pg.test.ts` files were named nowhere in CI at
// the time: they skipped in the `test` job (no database) and were never run in
// the `tenant-isolation` job (which named its files explicitly), and every one
// of them looked like coverage.
//
// This gate is static and takes no database: every test file that requires a
// database must be named somewhere in .github/workflows/ci.yml. Run it from
// apps/server (see `bun run check:pg-coverage`).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const appRoot = resolve(process.cwd());
const srcRoot = join(appRoot, 'src');
const workflowPath = resolve(appRoot, '../../.github/workflows/ci.yml');

// A file "requires a database" when it gates on one of the test database
// environment variables, applies the disposable-URL assertion, or resets and
// migrates a database. The `*.pg.test.ts` suffix is the naming convention for
// the same thing; either signal counts, so a suite cannot slip through by
// following only one of them.
const DB_GATE_PATTERNS = [
  /process\.env\.(TEST_DATABASE_URL|ARCOPS_TEST_PG_URL)\b/,
  /resetAndMigrate\s*\(/,
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules') continue;
      out.push(...walk(full));
    } else if (entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

const workflow = readFileSync(workflowPath, 'utf8');
const offenders = [];
const covered = [];

for (const file of walk(srcRoot).sort()) {
  const rel = relative(appRoot, file);
  const source = readFileSync(file, 'utf8');
  const requiresDb =
    rel.endsWith('.pg.test.ts') || DB_GATE_PATTERNS.some((pattern) => pattern.test(source));
  if (!requiresDb) continue;
  // Named anywhere in the workflow counts, because the job that owns the
  // database runs files through explicit `for suite in ...` lists.
  if (workflow.includes(rel)) covered.push(rel);
  else offenders.push(rel);
}

if (offenders.length > 0) {
  console.error(
    `pg-suite coverage: ${offenders.length} database-backed suite(s) are named nowhere in ` +
      '.github/workflows/ci.yml, so they skip silently wherever they are collected:',
  );
  for (const file of offenders) console.error(`  - ${file}`);
  console.error(
    '\nA suite that needs PostgreSQL guards itself on TEST_DATABASE_URL and skips without it, ' +
      'which reads exactly like a pass. Add each file to a `for suite in ...` step in the ' +
      'tenant-isolation job (the job with the postgres service) so it executes for real.',
  );
  process.exit(1);
}

console.log(
  `pg-suite coverage: ${covered.length} database-backed suite(s) are each named in ` +
    '.github/workflows/ci.yml',
);
