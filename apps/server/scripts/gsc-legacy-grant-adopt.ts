// scripts/gsc-legacy-grant-adopt.ts
//
// KEH-363 - explicit, human-run adoption path for legacy singleton-backed
// GSC sites.
//
// Background: before per-site GSC grants, every site silently borrowed the
// workspace-wide singleton in gsc_connections (id=1). That fallback is gone -
// a site now resolves its grant ONLY from gsc_site_connections. Sites that
// never connected their own Google account are in the legacy state:
//
//   gsc_site_links row present, NO gsc_site_connections row.
//
// They show up as "not connected" in the UI and their sync refuses to run.
// Nothing rebinds them silently: an operator who has verified that the
// singleton's Google account legitimately belongs to a given site adopts the
// grant for THAT site explicitly, one site at a time:
//
//   # 1. List legacy-state sites (read-only):
//   bun --env-file=.env.local scripts/gsc-legacy-grant-adopt.ts \
//     --confirm-host <db-hostname>
//
//   # 2. Adopt the singleton grant for one site (copy, not move):
//   bun --env-file=.env.local scripts/gsc-legacy-grant-adopt.ts \
//     --confirm-host <db-hostname> --site-id <id> --grant-email-stdin [--dry-run]
//
//   # Rollback one adoption (site returns to the explicit unconfigured state;
//   # its link + cached rows are untouched):
//   bun --env-file=.env.local scripts/gsc-legacy-grant-adopt.ts \
//     --confirm-host <db-hostname> --rollback-site <id> [--dry-run]
//
// Guards:
//   --confirm-host must equal the DATABASE_URL hostname (deliberate-typing
//     guard so a stray shell/.env never targets the wrong database).
//   stdin must equal the singleton's google_email - the operator
//     proves they looked at which Google account they are binding. The
//     script NEVER prints that email (or any domain/org/property
//     identifier): output is a log and logs must not carry tenant
//     identifiers (KEH-363). Read the grant email out-of-band instead -
//     the platform Settings → Integrations view shows the connected Google
//     account to the admin who connected it, or query gsc_connections
//     directly over a channel that is not a persisted log. If the ownership
//     of the singleton cannot be verified for a site, DO NOT adopt: leave
//     that site unconfigured and let its owner connect their own account
//     through the normal per-site OAuth flow.
//   Adoption REFUSES if the site already has its own grant (never overwrites)
//   or has no property link (then there is no legacy state to preserve).
//
// The singleton row itself is never modified here; removing it is a separate
// platform-admin action (Settings → Integrations) and no longer wipes any
// per-site data.

import { parseArgs } from 'node:util';
import { db } from '@/lib/db';
import { gscConnections, gscSiteConnections, gscSiteLinks } from '@/db/schema';
import { and, eq, isNull } from 'drizzle-orm';

function failWithoutDetails(): never {
  console.error('[gsc-adopt] operation failed; no provider or tenant detail was logged.');
  process.exit(1);
}

// Drizzle error messages may embed query parameters, including ciphertext.
// Prevent Bun's default uncaught-error renderer from writing them to stderr.
process.on('uncaughtException', failWithoutDetails);
process.on('unhandledRejection', failWithoutDetails);

const { values: args } = parseArgs({
  options: {
    'confirm-host': { type: 'string' },
    'site-id': { type: 'string' },
    'grant-email-stdin': { type: 'boolean', default: false },
    'rollback-site': { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const dbHost = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
})();

if (!args['confirm-host'] || args['confirm-host'] !== dbHost) {
  console.error('Refusing to run: --confirm-host does not match DATABASE_URL.');
  process.exit(2);
}

const DRY_RUN = args['dry-run'] === true;
const siteId = args['site-id'] ? Number(args['site-id']) : null;
const rollbackSiteId = args['rollback-site'] ? Number(args['rollback-site']) : null;

if (siteId !== null && (!Number.isInteger(siteId) || siteId <= 0)) {
  console.error('Invalid --site-id.');
  process.exit(2);
}
if (rollbackSiteId !== null && (!Number.isInteger(rollbackSiteId) || rollbackSiteId <= 0)) {
  console.error('Invalid --rollback-site.');
  process.exit(2);
}
if (siteId !== null && rollbackSiteId !== null) {
  console.error('Pass only one of --site-id / --rollback-site.');
  process.exit(2);
}
if (siteId !== null && args['grant-email-stdin'] !== true) {
  console.error('Adoption requires --grant-email-stdin.');
  process.exit(2);
}
const suppliedGrantEmail = siteId !== null ? (await Bun.stdin.text()).trim() : '';
const LEGACY_ADOPTION_MARKER = '__arcops_legacy_adopted_v1__';

// ── rollback mode ──────────────────────────────────────────────────────────
if (rollbackSiteId !== null) {
  const rollback = await db.transaction(async (tx) => {
    const [grant] = await tx
      .select({
        refreshToken: gscSiteConnections.refreshToken,
        provenance: gscSiteConnections.lastError,
      })
      .from(gscSiteConnections)
      .where(eq(gscSiteConnections.siteId, rollbackSiteId))
      .for('update');
    // The marker is immutable adoption provenance. A normal OAuth upsert
    // clears last_error and changes the ciphertext, so rollback cannot delete
    // a later owner-created grant even if the legacy singleton rotates.
    if (!grant || grant.provenance !== LEGACY_ADOPTION_MARKER) return 'not_adopted' as const;
    if (DRY_RUN) return 'dry_run' as const;

    const deleted = await tx
      .delete(gscSiteConnections)
      .where(
        and(
          eq(gscSiteConnections.siteId, rollbackSiteId),
          eq(gscSiteConnections.refreshToken, grant.refreshToken),
          eq(gscSiteConnections.lastError, LEGACY_ADOPTION_MARKER),
        ),
      )
      .returning({ siteId: gscSiteConnections.siteId });
    return deleted.length === 1 ? ('rolled_back' as const) : ('changed' as const);
  });
  if (rollback === 'not_adopted' || rollback === 'changed') {
    console.error('Refusing rollback: the current grant is not the adopted singleton generation.');
    process.exit(1);
  }
  console.log(
    rollback === 'dry_run'
      ? '[gsc-adopt] DRY-RUN: adopted generation is rollback-safe.'
      : '[gsc-adopt] rolled back adopted generation.',
  );
  process.exit(0);
}

// ── list mode (default) ────────────────────────────────────────────────────
if (siteId === null) {
  // Identifying columns are deliberately not printed. This inventory is
  // read-only and only reports aggregate state.
  const [singleton] = await db
    .select({ id: gscConnections.id })
    .from(gscConnections)
    .where(eq(gscConnections.id, 1));
  const legacySites = await db
    .select({ siteId: gscSiteLinks.siteId })
    .from(gscSiteLinks)
    .leftJoin(gscSiteConnections, eq(gscSiteConnections.siteId, gscSiteLinks.siteId))
    .where(isNull(gscSiteConnections.siteId));

  console.log('[gsc-adopt] confirmed target; read-only inventory.');
  if (!singleton) {
    console.log(
      '[gsc-adopt] no legacy singleton (gsc_connections id=1) exists - nothing to adopt.',
    );
  } else {
    // The grant email is intentionally not printed - see the header guards.
    console.log('[gsc-adopt] legacy singleton grant (gsc_connections id=1) exists.');
  }
  if (legacySites.length === 0) {
    console.log('[gsc-adopt] no sites in the legacy state (linked but no per-site grant).');
  } else {
    console.log(`[gsc-adopt] ${legacySites.length} site(s) are in the legacy state.`);
    console.log(
      '\nAdopt per site ONLY after verifying the singleton Google account belongs to that site.\n' +
        'Verify out-of-band (Settings → Integrations, or a direct DB read), then:\n' +
        '  bun --env-file=.env.local scripts/gsc-legacy-grant-adopt.ts \\\n' +
        '    --confirm-host <db-host> --site-id <id> --grant-email-stdin',
    );
  }
  process.exit(0);
}

// ── adopt mode ─────────────────────────────────────────────────────────────
const adoption = await db.transaction(async (tx) => {
  // Lock every mutable prerequisite and validate it inside the same
  // transaction that writes the grant. No stale preflight fact can commit.
  const [singleton] = await tx
    .select({ googleEmail: gscConnections.googleEmail, refreshToken: gscConnections.refreshToken })
    .from(gscConnections)
    .where(eq(gscConnections.id, 1))
    .for('update');
  if (!singleton) return 'no_singleton' as const;
  if (!suppliedGrantEmail || suppliedGrantEmail !== singleton.googleEmail)
    return 'email_mismatch' as const;

  const [ownGrant] = await tx
    .select({ siteId: gscSiteConnections.siteId })
    .from(gscSiteConnections)
    .where(eq(gscSiteConnections.siteId, siteId))
    .for('update');
  if (ownGrant) return 'already_connected' as const;

  const [legacyLink] = await tx
    .select({ siteId: gscSiteLinks.siteId })
    .from(gscSiteLinks)
    .where(eq(gscSiteLinks.siteId, siteId))
    .for('update');
  if (!legacyLink) return 'not_legacy' as const;
  if (DRY_RUN) return 'dry_run' as const;

  await tx.insert(gscSiteConnections).values({
    siteId,
    googleEmail: singleton.googleEmail,
    refreshToken: singleton.refreshToken,
    lastError: LEGACY_ADOPTION_MARKER,
  });
  const updated = await tx
    .update(gscSiteLinks)
    .set({ status: 'active', lastError: null })
    .where(eq(gscSiteLinks.siteId, siteId))
    .returning({ siteId: gscSiteLinks.siteId });
  if (updated.length !== 1) throw new Error('adoption_precondition_changed');
  return 'adopted' as const;
});

if (adoption === 'no_singleton') {
  console.error('[gsc-adopt] no legacy singleton exists - nothing to adopt.');
  process.exit(1);
}
if (adoption === 'email_mismatch') {
  console.error(
    'Refusing to adopt: stdin does not match the singleton grant. Verify ownership out-of-band.',
  );
  process.exit(2);
}
if (adoption === 'already_connected') {
  console.error('Refusing to adopt: the requested site already has its own per-site GSC grant.');
  process.exit(1);
}
if (adoption === 'not_legacy') {
  console.error('Refusing to adopt: the requested site is not in the legacy state.');
  process.exit(1);
}
console.log(
  adoption === 'dry_run'
    ? '[gsc-adopt] DRY-RUN: adoption is eligible.'
    : '[gsc-adopt] adopted. Trigger a sync to verify.',
);
process.exit(0);
