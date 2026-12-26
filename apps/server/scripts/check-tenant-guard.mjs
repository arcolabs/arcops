#!/usr/bin/env node
// scripts/check-tenant-guard.mjs
//
// Enforces the §6.2.3 tenant-guard SHRINK-ONLY ratchet.
//
// Raw `db` client imports are denied across all of src/** except two sanctioned
// modules: src/lib/db/tenant.ts (sole runtime entry point) and src/lib/db.ts
// (legacy re-export shim). Every OTHER file still importing raw db is
// grandfathered in eslint.tenant-guard-baseline.mjs, which maps
//   file -> count of raw-db import statements in that file.
//
// The ratchet may only SHRINK: a file leaves the baseline (or its count drops)
// when its slice migrates to TenantDB. A file may NEVER appear, and a count may
// NEVER grow - new raw-db imports must migrate to TenantDB, not be blessed into
// the baseline. This script enforces that machine-side with TWO checks:
//
//   1. current[file] <= baseline[file]      for every file
//      -> catches a NEW raw-db import added to an already-grandfathered file
//         (ESLint's file-level `ignores` cannot see this; the count can).
//   2. every current violator is in the baseline
//      -> catches a BRAND-NEW violating file (also caught by ESLint itself,
//         since new files are not in the ignore list - belt and suspenders).
//
// The overwriting generator that used to rebuild this list from the candidate
// tree is GONE (replaced by this script); the baseline is hand-shrunk only.
//
// Modes:
//   (none)         check (CI gate). Exit 0 if ratchet held, 1 on violation.
//   --init         one-time bootstrap: write baseline = current. REFUSES if a
//                  baseline already exists (so it can never re-bless).
//   --shrink       reduce-only update: lower counts / drop migrated files.
//                  Never adds a file or raises a count.
//   --dump-current print current counts as JSON (inspection only; writes nothing).
//   --proof        demonstrate the two Gate counterexamples are caught (new
//                  file; new import in a grandfathered file) and that the
//                  overwriting generator is gone. Temp files only; safe.
//
// Usage: node scripts/check-tenant-guard.mjs [--init|--shrink|--dump-current|--proof]

import { readdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('..', import.meta.url).pathname;
const SRC = join(ROOT, 'src');
const BASELINE_PATH = join(ROOT, 'eslint.tenant-guard-baseline.mjs');
const GENERATOR_PATH = join(ROOT, 'scripts/generate-tenant-guard-allowlist.mjs');
// In the monorepo layout deps hoist to the repo root; fall back when the
// app-local install is absent.
const ESLINT_BIN = existsSync(join(ROOT, 'node_modules/.bin/eslint'))
  ? join(ROOT, 'node_modules/.bin/eslint')
  : join(ROOT, '../../node_modules/.bin/eslint');
const SANCTIONED = new Set(['src/lib/db.ts', 'src/lib/db/tenant.ts']);

// Mirrors the no-restricted-imports paths/patterns in eslint.config.mjs.
// DB_CLIENT_RE: any import whose specifier contains `db/client`.
// DB_NAMED_RE: a named `db` import from a specifier resolving to lib/db
// (@/lib/db, ./db, ../db, …). The two are disjoint (a `db/client` specifier
// never matches the lib/db alternation), so the counts sum without overlap.
const DB_CLIENT_RE = /(?:from|import)\s*['"][^'"]*db\/client(?:\/[^'"]*)?['"]/g;
const DB_NAMED_RE = /import\s*\{[^}]*\bdb\b[^}]*\}\s*from\s*['"](?:@\/lib\/db|(?:\.\.?\/)*db)['"]/g;

function countRawDbImports(text) {
  const a = text.match(DB_CLIENT_RE);
  const b = text.match(DB_NAMED_RE);
  return (a ? a.length : 0) + (b ? b.length : 0);
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      yield* walk(p);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      yield p;
    }
  }
}

// Scan src/** -> { rawRelativePath: rawDbImportCount } for every non-sanctioned
// file with >= 1 raw-db import.
function scanCurrent() {
  const out = {};
  for (const file of walk(SRC)) {
    const rel = relative(ROOT, file);
    if (SANCTIONED.has(rel)) continue;
    const count = countRawDbImports(readFileSync(file, 'utf8'));
    if (count > 0) out[rel] = count;
  }
  // Sort keys for a stable baseline file.
  return Object.fromEntries(
    Object.keys(out)
      .sort()
      .map((k) => [k, out[k]]),
  );
}

async function loadBaseline() {
  if (!existsSync(BASELINE_PATH)) return {};
  const mod = await import(pathToFileURL(BASELINE_PATH).href);
  return mod.default ?? {};
}

// ---- merge-base anchoring -------------------------------------------------
// The candidate baseline in the working tree is attacker-controlled: a PR can
// add a raw-db import AND raise its own baseline count in the same change.
// The check therefore anchors against the MERGE BASE with the accepted branch:
// the submitted baseline must be a subset (files and counts) of what the merge
// base already accepted - its committed baseline, or, on the bootstrap PR that
// first introduces the baseline, the merge-base tree's actual raw-db usage.

function git(args) {
  // stderr piped (not inherited) so an expected miss - e.g. `git show` of a
  // baseline that does not exist at the merge base - stays silent.
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// `git show <commit>:<path>` resolves paths from the repository root even when
// the command runs from this workspace. Preserve the workspace prefix after
// the monorepo move so merge-base anchoring reads apps/server/*, not /*.
const GIT_WORKSPACE_PREFIX = git(['rev-parse', '--show-prefix']).trim();

function resolveBaseCommit() {
  const baseRef = process.env.TENANT_GUARD_BASE_REF || 'origin/main';
  return git(['merge-base', 'HEAD', baseRef]).trim();
}

function gitFileAt(commit, relPath) {
  try {
    return git(['show', `${commit}:${GIT_WORKSPACE_PREFIX}${relPath}`]);
  } catch {
    return null;
  }
}

// The baseline file is `export default <JSON.stringify output>;` - parse the
// object literal as JSON instead of importing historical module code.
function parseBaselineSource(src) {
  const m = src.match(/export default (\{[\s\S]*\});/);
  if (!m) throw new Error('unparseable baseline file at merge base');
  try {
    return JSON.parse(m[1]);
  } catch {
    // Historical shape: commit 50ceb3f (whole-repo oxfmt reformat) rewrote the
    // strict-JSON payload with single quotes. Any commit that later becomes a
    // merge base may carry that shape, so the anchor read must tolerate it -
    // with pure extraction, NEVER eval/import of historical module code.
    // Keys are unescaped file paths, values are integers, so this is lossless;
    // the count guard below refuses a partial parse instead of silently
    // shrinking the accepted set.
    const out = {};
    for (const kv of m[1].matchAll(/^\s*'([^']+)':\s*(\d+),?\s*$/gm)) {
      out[kv[1]] = Number(kv[2]);
    }
    const entries = (m[1].match(/:\s*\d+/g) ?? []).length;
    if (entries === 0 || entries !== Object.keys(out).length) {
      throw new Error('unparseable baseline file at merge base');
    }
    return out;
  }
}

// Bootstrap path: no committed baseline at the merge base. The candidate
// baseline may then not exceed the raw-db usage that actually existed in the
// merge-base tree (only candidate-listed files need counting).
function baseCountsFor(commit, files) {
  const out = {};
  for (const rel of files) {
    const text = gitFileAt(commit, rel);
    if (text != null) {
      const count = countRawDbImports(text);
      if (count > 0) out[rel] = count;
    }
  }
  return out;
}

// Pure comparison so --proof can counterexample it without git.
function checkBaselineAgainstBase(candidate, base) {
  const failures = [];
  for (const [file, count] of Object.entries(candidate)) {
    if (!(file in base)) {
      failures.push({ file, kind: 'baseline_file_added', count });
    } else if (count > base[file]) {
      failures.push({ file, kind: 'baseline_count_raised', base: base[file], current: count });
    }
  }
  return failures;
}

function renderBaseline(obj) {
  const entries = JSON.stringify(obj, null, 2);
  return `// eslint.tenant-guard-baseline.mjs
//
// Tenant-guard SHRINK-ONLY ratchet baseline (P1 design §6.2.3). Maps each
// grandfathered runtime file still importing the raw db client to its count of
// raw-db import statements. A file/count may only LEAVE or DECREASE (when its
// slice migrates to TenantDB); it may NEVER appear or grow. CI enforces this
// via scripts/check-tenant-guard.mjs (current ⊆ baseline, count ≤ baseline).
//
// Established once with \`check-tenant-guard.mjs --init\`; reduced with
// \`--shrink\`. New raw-db imports must migrate to TenantDB - do NOT hand-add
// entries or raise counts. Paths are RAW (unescaped); eslint.config.mjs
// bracket-escapes them for ESLint glob ignores.
export default ${entries};
`;
}

// Core ratchet check. Returns { ok, failures[], shrinkage[] }.
function checkRatchet(current, baseline) {
  const failures = [];
  const shrinkage = [];
  for (const [file, count] of Object.entries(current)) {
    if (!(file in baseline)) {
      failures.push({ file, kind: 'new_violator', count });
    } else if (count > baseline[file]) {
      failures.push({ file, kind: 'count_grew', baseline: baseline[file], current: count });
    } else if (count < baseline[file]) {
      shrinkage.push({ file, kind: 'count_shrank', baseline: baseline[file], current: count });
    }
  }
  for (const [file, bcount] of Object.entries(baseline)) {
    if (!(file in current)) {
      shrinkage.push({ file, kind: 'file_migrated', baseline: bcount, current: 0 });
    }
  }
  return { ok: failures.length === 0, failures, shrinkage };
}

function fail(msg) {
  console.error(`FAIL  ${msg}`);
  process.exit(1);
}

async function main() {
  const mode = process.argv.slice(2).find((a) => a.startsWith('--'));

  if (mode === '--dump-current') {
    console.log(JSON.stringify(scanCurrent(), null, 2));
    return;
  }

  if (mode === '--init') {
    if (process.env.CI) {
      fail(
        '--init is a local maintenance mode; CI only runs the check and must never (re-)bless a baseline.',
      );
    }
    if (existsSync(BASELINE_PATH)) {
      fail('baseline already exists -- --init is a one-time bootstrap; use --shrink to reduce it.');
    }
    const current = scanCurrent();
    writeFileSync(BASELINE_PATH, renderBaseline(current));
    console.log(`initialized baseline with ${Object.keys(current).length} grandfathered files`);
    return;
  }

  if (mode === '--shrink') {
    if (process.env.CI) {
      fail('--shrink is a local maintenance mode; CI only runs the check.');
    }
    if (!existsSync(BASELINE_PATH)) fail('no baseline to shrink -- run --init first.');
    const baseline = await loadBaseline();
    const current = scanCurrent();
    // Reduce-only: keep min(baseline, current) for files still violating; drop
    // files that migrated away. Never add a file or raise a count.
    const shrunk = {};
    let dropped = 0;
    let lowered = 0;
    for (const [file, bcount] of Object.entries(baseline)) {
      if (file in current) {
        shrunk[file] = Math.min(bcount, current[file]);
        if (current[file] < bcount) lowered++;
      } else {
        dropped++;
      }
    }
    const sorted = Object.fromEntries(
      Object.keys(shrunk)
        .sort()
        .map((k) => [k, shrunk[k]]),
    );
    writeFileSync(BASELINE_PATH, renderBaseline(sorted));
    console.log(
      `shrunk baseline: ${lowered} count(s) lowered, ${dropped} file(s) dropped, ${Object.keys(sorted).length} remain`,
    );
    return;
  }

  if (mode === '--proof') {
    return runProof();
  }

  // Default: check.
  const current = scanCurrent();
  const baseline = await loadBaseline();
  if (Object.keys(baseline).length === 0) {
    fail(
      'baseline is empty/missing -- run `node scripts/check-tenant-guard.mjs --init` once to establish it.',
    );
  }

  // Anchor check: the candidate baseline must be a subset of what the merge
  // base accepted, so a PR cannot bless its own growth by editing the baseline
  // it is judged against. Hard requirement in CI; locally it degrades to a
  // warning when the base ref is unavailable (e.g. no origin remote).
  let baseFailures = [];
  try {
    const baseCommit = resolveBaseCommit();
    const baseSrc = gitFileAt(baseCommit, 'eslint.tenant-guard-baseline.mjs');
    const base =
      baseSrc != null
        ? parseBaselineSource(baseSrc)
        : baseCountsFor(baseCommit, Object.keys(baseline));
    baseFailures = checkBaselineAgainstBase(baseline, base);
  } catch (err) {
    if (process.env.CI) {
      fail(
        `cannot anchor baseline to merge base (${err.message}) -- the workflow must fetch the base ref (checkout fetch-depth: 0).`,
      );
    }
    console.warn(`WARN  merge-base anchor check skipped (${err.message}); it is enforced in CI.`);
  }
  if (baseFailures.length) {
    console.error(
      'tenant-guard baseline RE-BLESSED - the submitted baseline exceeds the merge-base baseline (must shrink, never grow):\n',
    );
    for (const f of baseFailures) {
      if (f.kind === 'baseline_file_added') {
        console.error(
          `  ADDED to baseline   ${f.file}  (count ${f.count}; not accepted at merge base)`,
        );
      } else {
        console.error(
          `  RAISED in baseline  ${f.file}  (base ${f.base} -> submitted ${f.current})`,
        );
      }
    }
    console.error('\nMigrate the new raw-db usage to TenantDB instead of editing the baseline.');
    process.exit(1);
  }

  const { ok, failures, shrinkage } = checkRatchet(current, baseline);
  if (!ok) {
    console.error(
      'tenant-guard ratchet VIOLATED - growth detected (must migrate to TenantDB, not bless):\n',
    );
    for (const f of failures) {
      if (f.kind === 'new_violator') {
        console.error(`  NEW file      ${f.file}  (${f.count} raw-db import(s); not in baseline)`);
      } else {
        console.error(
          `  GREW count    ${f.file}  (baseline ${f.baseline} -> current ${f.current})`,
        );
      }
    }
    console.error(
      '\nNew raw-db imports must go through TenantDB (src/lib/db/tenant.ts). To record a legitimate shrink, run `node scripts/check-tenant-guard.mjs --shrink`.',
    );
    process.exit(1);
  }
  if (shrinkage.length) {
    console.log('tenant-guard ratchet OK (with shrinkage to record via --shrink):');
    for (const s of shrinkage) {
      if (s.kind === 'file_migrated')
        console.log(`  migrated away  ${s.file}  (baseline ${s.baseline} -> 0)`);
      else console.log(`  count shrank   ${s.file}  (${s.baseline} -> ${s.current})`);
    }
  } else {
    console.log(
      `tenant-guard ratchet OK  (${Object.keys(current).length} grandfathered files, counts held).`,
    );
  }
}

// Demonstrates the two Gate counterexamples are caught, using the REAL scanner
// + REAL baseline (+ REAL eslint for the new-file case). Temp files only.
async function runProof() {
  const baseline = await loadBaseline();
  const baselineFiles = Object.keys(baseline);
  if (baselineFiles.length === 0) fail('baseline empty -- run --init first.');
  let failed = false;
  const tryPass = (label, cond, detail) => {
    if (cond) console.log(`PASS  ${label}`);
    else {
      failed = true;
      console.error(`FAIL  ${label}\n${detail}`);
    }
  };

  // (0) The overwriting generator is gone.
  tryPass(
    'overwriting generator removed (no auto-bless path exists)',
    !existsSync(GENERATOR_PATH),
    `expected scripts/generate-tenant-guard-allowlist.mjs to be absent, found it.`,
  );

  // (1) Counterexample #1: a NEW raw-db import added to an already-grandfathered
  // file. ESLint's file-level `ignores` would NOT catch this (the file is
  // ignored wholesale); the count ratchet must. Simulated in-memory on a real
  // grandfathered file: append one import, re-count, run the check.
  {
    const file = baselineFiles[0];
    const abs = join(ROOT, file);
    const realContent = readFileSync(abs, 'utf8');
    const mutated = realContent + '\nimport { db as __proof_extra__ } from "@/db/client";\n';
    const mutatedCount = countRawDbImports(mutated);
    const current = scanCurrent();
    current[file] = mutatedCount;
    const { ok, failures } = checkRatchet(current, baseline);
    const grew = failures.some((f) => f.file === file && f.kind === 'count_grew');
    tryPass(
      `counterexample #1: new raw-db import in grandfathered file ${file} is caught (count ${baseline[file]} -> ${mutatedCount})`,
      !ok && grew,
      `expected check to FAIL with count_grew on ${file}; got ok=${ok} failures=${JSON.stringify(failures)}`,
    );
  }

  // (2) Counterexample #2: a BRAND-NEW file with raw-db imports. ESLint itself
  // must reject it (file not in the ignore list), AND the ratchet check must
  // flag it as a new_violator.
  {
    const rel = 'src/__proof_new_violator__.ts';
    const abs = join(ROOT, rel);
    const content = `import { db } from '@/db/client';\nimport { db as viaLib } from '@/lib/db';\nimport { db as viaRel } from './db';\nconsole.log(db, viaLib, viaRel);\n`;
    try {
      writeFileSync(abs, content);
      // (2a) ESLint flags it.
      let eslintCode = 0;
      let eslintGuardErrors = 0;
      try {
        execFileSync(ESLINT_BIN, [rel, '--format', 'json'], {
          cwd: ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        eslintCode = err.status ?? 1;
        const results = JSON.parse(err.stdout || '[]');
        eslintGuardErrors = results
          .flatMap((r) => r.messages)
          .filter((m) => m.ruleId === 'no-restricted-imports').length;
      }
      tryPass(
        `counterexample #2: new file ${rel} is lint-red (eslint no-restricted-imports fires)`,
        eslintCode !== 0 && eslintGuardErrors > 0,
        `expected eslint non-zero with no-restricted-imports errors; code=${eslintCode} guardErrors=${eslintGuardErrors}`,
      );
      // (2b) The ratchet check flags it as a new_violator.
      const current = scanCurrent();
      const { ok, failures } = checkRatchet(current, baseline);
      const isNew = failures.some((f) => f.file === rel && f.kind === 'new_violator');
      tryPass(
        `counterexample #2: new file ${rel} is ratchet-red (new_violator)`,
        !ok && isNew,
        `expected check to FAIL with new_violator on ${rel}; got ok=${ok} failures=${JSON.stringify(failures)}`,
      );
    } finally {
      rmSync(abs, { force: true });
    }
  }

  // (3) Counterexample #3 (Gate re-review 2026-07-17): a candidate baseline
  // that RAISES a count or ADDS a file relative to the accepted base is caught
  // by the merge-base anchor comparison - editing the baseline in the same PR
  // as the growth no longer re-blesses it.
  {
    const file = baselineFiles[0];
    const raised = { ...baseline, [file]: baseline[file] + 1 };
    const f1 = checkBaselineAgainstBase(raised, baseline);
    tryPass(
      `counterexample #3a: baseline count raised vs accepted base (${file} ${baseline[file]} -> ${baseline[file] + 1}) is caught`,
      f1.some((f) => f.file === file && f.kind === 'baseline_count_raised'),
      `expected baseline_count_raised on ${file}; got ${JSON.stringify(f1)}`,
    );
    const addedRel = 'src/__proof_added_to_baseline__.ts';
    const added = { ...baseline, [addedRel]: 1 };
    const f2 = checkBaselineAgainstBase(added, baseline);
    tryPass(
      `counterexample #3b: file added to baseline vs accepted base (${addedRel}) is caught`,
      f2.some((f) => f.file === addedRel && f.kind === 'baseline_file_added'),
      `expected baseline_file_added on ${addedRel}; got ${JSON.stringify(f2)}`,
    );
  }

  // (4) Parser regression (2026-09-02): the merge-base copy of the baseline
  // may carry the single-quoted shape the oxfmt reformat introduced. The
  // anchor read must parse BOTH historical shapes without executing module
  // code, and must still refuse to half-parse anything else.
  {
    const strictJson = 'export default {\n  "a.ts": 1,\n  "b.ts": 2\n};\n';
    const singleQuoted = "export default {\n  'a.ts': 1,\n  'b.ts': 2,\n};\n";
    const want = { 'a.ts': 1, 'b.ts': 2 };
    const eq = (x) => JSON.stringify(x) === JSON.stringify(want);
    tryPass(
      'baseline parser accepts the strict-JSON shape',
      eq(parseBaselineSource(strictJson)),
      'expected {a.ts:1,b.ts:2}',
    );
    tryPass(
      'baseline parser accepts the historical single-quoted shape',
      eq(parseBaselineSource(singleQuoted)),
      'expected {a.ts:1,b.ts:2}',
    );
    let refused = false;
    try {
      // Escaped quote in a key: the value looks countable but the line
      // cannot be losslessly extracted, so the parser must refuse rather
      // than silently drop it and shrink the accepted set.
      parseBaselineSource("export default {\n  'src/li\\'b.ts': 1\n};\n");
    } catch {
      refused = true;
    }
    tryPass('baseline parser refuses a half-parseable payload', refused, 'expected a throw');
  }

  // (5) Sanity: shrinkage is allowed (a dropped count does not fail).
  {
    const file = baselineFiles[0];
    const current = scanCurrent();
    current[file] = Math.max(0, baseline[file] - 1);
    const { ok, shrinkage } = checkRatchet(current, baseline);
    const shrank = shrinkage.some((s) => s.file === file);
    tryPass(
      `ratchet allows shrink (count ${baseline[file]} -> ${current[file]} on ${file} is OK, not a violation)`,
      ok && shrank,
      `expected ok=true with shrinkage; got ok=${ok} shrinkage=${JSON.stringify(shrinkage)}`,
    );
  }

  if (failed) {
    console.error('\ntenant-guard proof FAILED');
    process.exit(1);
  }
  console.log('\ntenant-guard proof OK - both counterexamples caught, shrinkage allowed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
