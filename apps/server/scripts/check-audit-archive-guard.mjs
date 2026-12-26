#!/usr/bin/env node
// Structural guard for P5 step 2 of the audit-ledger consolidation.
//
// The audit_logs table is frozen history. Runtime code must not append audit
// rows or serve current behavior from it. The only runtime archive read that
// remains is the checked-in backfill runner, and account deletion may still
// redact historical rows without creating new audit events.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(process.cwd());
const SRC = join(ROOT, 'src');
const HISTORICAL_READS = new Set(['src/lib/audit-backfill-runner.ts']);
const HISTORICAL_REDACTION = new Set(['src/lib/account-deletion.ts']);

const ARCHIVE_READ = /(?:FROM\s+["`]?audit_logs\b|from\s*\(\s*auditLogs\s*\))/i;
const ARCHIVE_APPEND = /(?:INSERT\s+INTO\s+["`]?audit_logs\b|\.insert\(\s*auditLogs\s*\))/i;
const ARCHIVE_MUTATION = /(?:UPDATE\s+["`]?audit_logs\b|DELETE\s+FROM\s+["`]?audit_logs\b)/i;

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry);
    if (statSync(file).isDirectory()) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      yield* walk(file);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      yield file;
    }
  }
}

const violations = [];
for (const file of walk(SRC)) {
  const rel = relative(ROOT, file);
  if (rel.startsWith('src/db/schema/')) continue;
  if (rel.startsWith('src/tests/')) continue;
  if (rel.endsWith('.test.ts')) continue;

  const source = readFileSync(file, 'utf8');
  const read = ARCHIVE_READ.test(source);
  const append = ARCHIVE_APPEND.test(source);
  const mutation = ARCHIVE_MUTATION.test(source);

  if (read && !HISTORICAL_READS.has(rel)) violations.push(`${rel}: archive read`);
  if (append) violations.push(`${rel}: archive append`);
  if (mutation && !HISTORICAL_REDACTION.has(rel)) violations.push(`${rel}: archive mutation`);
}

if (violations.length > 0) {
  console.error(
    'audit-archive-guard: FAIL - audit_logs is frozen history, not a runtime audit surface.',
  );
  for (const violation of violations) console.error(`  - ${violation}`);
  console.error(
    '\nMove current-behavior reads and new audit events to audit_events. Keep audit_logs only for the backfill runner and historical account-deletion redaction; do not re-enable archive writes.',
  );
  process.exit(1);
}

console.log('audit-archive-guard: audit_logs has no runtime reads or new audit writes.');
