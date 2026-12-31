// Replay the CI `tenant-isolation` job locally, in the workflow's own order,
// against a disposable database, and finish with the DB-wide invariant check.
//
// Why this exists: the job shares ONE database across all its steps and ends
// with `verify:account-deletion-expand`, so a suite that leaks (an owner-less
// workspace, a stray queued run) can break a *later, unrelated* PR. AGENTS.md
// already prescribes "replay the job's full step order once on a fresh
// disposable DB" as the decisive test when adding a pg step; this is that
// replay, executable.
//
// The suite list is read from `.github/workflows/ci.yml` rather than copied, so
// the replay cannot drift from CI. Two suites in the real job need no database
// (they run on every push in the same job); they are included because the
// verifier's shared-database invariant depends on their side effects.
//
// Usage (from apps/server):
//   ARCOPS_TEST_PG_URL=postgresql://...:<port>/arcops_test_local \
//     bun run replay:tenant-isolation
//
// The URL must name a disposable database: `ci` or `arcops_test_local` are the
// allowlisted names, and `arcops_dev` is refused on purpose.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { assertDisposablePostgresUrl } from '../src/tests/disposable-postgres';

const SERVER_DIR = path.resolve(import.meta.dir, '..');
const REPO_ROOT = path.resolve(SERVER_DIR, '../..');
const WORKFLOW = path.join(REPO_ROOT, '.github/workflows/ci.yml');

// Same dummy credentials CI uses: they are shape checks, never real secrets.
const CI_ENV: Record<string, string> = {
  BETTER_AUTH_URL: 'http://localhost:8080',
  BETTER_AUTH_SECRET: 'ci-tenant-isolation-dummy',
  ENCRYPTION_KEY: 'a'.repeat(64),
  ARCOPS_STRIPE_SECRET_KEY: 'sk_test_ci_dummy_key_tenant_isolation',
  CF_EMAIL_ACCOUNT_ID: 'ci-account',
  CF_EMAIL_API_TOKEN: 'ci-token',
};

function jobSection(workflow: string, job: string): string {
  const start = workflow.indexOf(`\n  ${job}:`);
  if (start < 0) throw new Error(`job "${job}" not found in ${WORKFLOW}`);
  const rest = workflow.slice(start + 1);
  const nextJob = rest.slice(1).search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return nextJob < 0 ? rest : rest.slice(0, nextJob + 1);
}

type SuiteMode = 'shared' | 'empty' | 'migrate';
interface ReplaySuite {
  suite: string;
  /** How the workflow provisions the database before this suite. */
  mode: SuiteMode;
}

function suiteOrder(section: string): ReplaySuite[] {
  // Every path the job runs appears as `src/.../*.test.ts` on a non-comment
  // line: a `bun test` step, a loop body, or the skip-guard's echo. Taking them
  // in file order reproduces the job's execution order without copying a list
  // that could drift. The `src/` prefix keeps the short forms used in CI's own
  // echo messages out, and comments are skipped.
  //
  // A step that loops over `bun scripts/run-pg-suite.ts "$suite" <mode>` gets a
  // freshly provisioned database per suite (`empty` when the suite builds its
  // own schema, `migrate` when it inserts into the app schema), so the replay
  // must reproduce that mode or it replays a state the job never uses. Steps
  // that run `bun test` directly share the job's one database, as before.
  const suites: ReplaySuite[] = [];
  const seen = new Set<string>();
  const blocks = section.split(/\n(?= {6}- )/);
  for (const block of blocks) {
    if (block.trimStart().startsWith('- ')) {
      // A step begins here; its own lines are the ones that matter.
    }
    const provisioned = /run-pg-suite\.ts "\$suite" (empty|migrate)/.exec(block);
    const mode: SuiteMode = provisioned ? (provisioned[1] as SuiteMode) : 'shared';
    for (const raw of block.split('\n')) {
      if (raw.trim().startsWith('#')) continue;
      for (const match of raw.matchAll(/src\/[^\s"'|&\\;()]+\.test\.ts/g)) {
        if (seen.has(match[0])) continue;
        seen.add(match[0]);
        suites.push({ suite: match[0], mode });
      }
    }
  }
  return suites;
}

const pgUrl = process.env.ARCOPS_TEST_PG_URL ?? process.env.DATABASE_URL ?? '';
if (!pgUrl) {
  throw new Error(
    'Set ARCOPS_TEST_PG_URL (or DATABASE_URL) to a disposable database, e.g. the devhost `arcops_test_local` URL.',
  );
}
assertDisposablePostgresUrl(pgUrl, 'replay:tenant-isolation');

const workflow = await readFile(WORKFLOW, 'utf8');
const suites = suiteOrder(jobSection(workflow, 'tenant-isolation'));
if (suites.length < 10) throw new Error(`parsed only ${suites.length} suites from ${WORKFLOW}`);
const provisioned = suites.filter((entry) => entry.mode !== 'shared').length;

// AGENTS.md: point BOTH the test URL and the production DB layer at the
// disposable database, or service calls write test rows into a shared one.
const env = {
  ...process.env,
  ...CI_ENV,
  ARCOPS_TEST_PG_URL: pgUrl,
  DATABASE_URL: pgUrl,
  TEST_DATABASE_URL: pgUrl,
};

// `--dry-run` prints what this would execute, in order, without touching a
// database: the parse is the part that can silently drift from the workflow.
if (Bun.argv.includes('--dry-run')) {
  for (const [index, entry] of suites.entries()) {
    console.log(`${String(index + 1).padStart(2)}. ${entry.suite} [${entry.mode}]`);
  }
  console.log(
    `\n${suites.length} suites: ${suites.length - provisioned} shared, ${provisioned} provisioned`,
  );
  process.exit(0);
}

const failures: string[] = [];
console.log(
  `replaying ${suites.length} suites against ${new URL(pgUrl).pathname.slice(1)} ` +
    `(${suites.length - provisioned} sharing the job database, ${provisioned} freshly provisioned)\n`,
);

async function runVerifier(label: string): Promise<number> {
  const verifier = Bun.spawn(['bun', 'run', 'verify:account-deletion-expand'], {
    cwd: SERVER_DIR,
    env: { ...env, PG_URL: pgUrl },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [verifyOut, verifyErr] = await Promise.all([
    new Response(verifier.stdout).text(),
    new Response(verifier.stderr).text(),
  ]);
  const verifyExit = await verifier.exited;
  const verifyText = `${verifyOut}\n${verifyErr}`;
  const invariant = verifyText
    .split('\n')
    .filter((line) => /workspaces_without_owner|invalid_ledger_states/.test(line))
    .map((line) => line.trim());
  console.log(
    `\n${label} verifier exit ${verifyExit}${invariant.length ? ` — ${invariant.join(', ')}` : ''}`,
  );
  return verifyExit;
}

let preResetVerifyExit: number | null = null;

for (const { suite, mode } of suites) {
  if (mode !== 'shared' && preResetVerifyExit === null) {
    // Match ci.yml: check the shared-database invariant before the first
    // empty/migrate suite drops and recreates `public` and `drizzle`.
    preResetVerifyExit = await runVerifier('pre-reset');
  }
  const started = Date.now();
  // Same per-test budget as the job it replays (`BUN_OPTIONS` in ci.yml): a
  // shared database plus a migration replay makes the 5s default flaky here too.
  const proc = Bun.spawn(
    mode === 'shared'
      ? ['bun', 'test', '--timeout=30000', suite]
      : ['bun', 'scripts/run-pg-suite.ts', suite, mode],
    {
      cwd: SERVER_DIR,
      env: mode === 'shared' ? env : { ...env, BUN_OPTIONS: '--timeout=30000' },
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  const output = `${stdout}\n${stderr}`;
  const count = (name: string) =>
    Number(summaryCount(output, new RegExp(`^\\s*(\\d+) ${name}\\s*$`, 'm')));
  const pass = count('pass');
  const fail = count('fail');
  const skip = count('skip');
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const bad = exitCode !== 0 || fail > 0 || pass === 0 || skip > 0;
  if (bad) failures.push(suite);
  console.log(
    `${bad ? 'FAIL' : 'ok  '} ${suite.padEnd(56)} ${pass} pass ${fail} fail ${skip} skip ` +
      `(${seconds}s, ${mode})`,
  );
  if (bad) {
    const detail = output
      .split('\n')
      .filter((line) => /error:|PostgresError|\(fail\)|^ *\d+ skip/.test(line))
      .slice(0, 4);
    for (const line of detail) console.log(`      ${line.trim()}`);
  }
}

const verifyExit = await runVerifier('final');

if (
  (preResetVerifyExit !== null && preResetVerifyExit !== 0) ||
  verifyExit !== 0 ||
  failures.length > 0
) {
  throw new Error(
    `replay failed: ${failures.length} suite(s)${failures.length ? ` (${failures.join(', ')})` : ''}${
      preResetVerifyExit !== null && preResetVerifyExit !== 0
        ? ' and the pre-reset invariant check'
        : ''
    }${verifyExit !== 0 ? ' and the final invariant check' : ''}`,
  );
}
console.log(
  'replay clean: every suite executed without skips and the shared-database invariant holds',
);

function summaryCount(text: string, pattern: RegExp): string {
  return pattern.exec(text)?.[1] ?? '0';
}
