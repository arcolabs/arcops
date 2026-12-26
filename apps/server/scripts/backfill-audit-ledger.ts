// One-shot runner for phase 3 of the audit unification (the legacy → ledger
// backfill). All of the logic and every safety property live in
// `@/lib/audit-backfill-runner`; this file only reads flags and reports.
//
// Usage, run with the connection of the service whose data it is:
//   bun scripts/backfill-audit-ledger.ts --confirm-target 43.157.89.51/arcops
//   bun scripts/backfill-audit-ledger.ts --apply --confirm-target 43.157.89.51/arcops
//
// `--apply` is never implicit, and `--confirm-target` is never optional: the
// first run must be the dry one, and a connection string pointing at another
// database has to be refused rather than backfilled.
// `scripts/**` is the one place allowed to hold the raw client (eslint
// config: src/** may only reach the database through TenantDB), and the runner
// takes the handle as a parameter so the same rule holds for it.
import { db } from '@/db/client';
import { liveFingerprint, runAuditBackfill } from '@/lib/audit-backfill-runner';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

const apply = process.argv.includes('--apply');
const expectedTarget = arg('confirm-target');
if (!expectedTarget) {
  throw new Error(
    `--confirm-target is required. Live fingerprint is ${liveFingerprint()}; pass it explicitly.`,
  );
}

const report = await runAuditBackfill(db, { apply, expectedTarget });
if (apply && report.created + report.alreadyPresent !== report.summary.mapped) {
  throw new Error(
    `Post-run check failed: ${report.created + report.alreadyPresent} row(s) written != ${report.summary.mapped} expected.`,
  );
}
process.exit(0);
