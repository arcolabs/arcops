// src/tests/gsc-adopt-script-hygiene.test.ts
//
// KEH-363 - static guard for scripts/gsc-legacy-grant-adopt.ts log hygiene.
//
// The adoption script's stdout/stderr are operator logs, and logs must not
// carry tenant identifiers (grant email, site domain, org id, GSC property,
// tokens). The behavioral tests live in gsc-tenant-boundary.test.ts (they
// need a DB); this guard is DB-free so it runs in the plain `bun test` CI
// job and fails the moment a console statement regresses to printing an
// identifying field again.

import { describe, it, expect } from 'bun:test';

const SCRIPT_URL = new URL('../../scripts/gsc-legacy-grant-adopt.ts', import.meta.url);
const LINK_URL = new URL('../routes/api/sites/$id/gsc/link.ts', import.meta.url);
const CALLBACK_URL = new URL('../routes/api/auth/google/callback.ts', import.meta.url);
const DISCONNECT_URL = new URL(
  '../routes/api/settings/integrations/gsc/disconnect.ts',
  import.meta.url,
);

// Identifiers that must never appear inside a console statement. These are
// the exact field references the script would use if it regressed.
const FORBIDDEN_IN_OUTPUT = [
  'googleEmail',
  'google_email',
  'gscProperty',
  'gsc_property',
  'refreshToken',
  'refresh_token',
  '.domain',
  'orgId',
  'org_id',
  'siteId',
  'rollbackSiteId',
  'dbHost',
  "args['site-id']",
  "args['rollback-site']",
  "args['confirm-host']",
];

describe('gsc-legacy-grant-adopt log hygiene (KEH-363)', () => {
  it('no console statement prints tenant-identifying fields', async () => {
    const src = await Bun.file(SCRIPT_URL).text();
    // Extract every console.log/console.error statement (they may span
    // multiple lines via template literals and concatenation).
    const statements = src.match(/console\.(?:log|error)\([\s\S]*?\n?\s*\);/g) ?? [];
    // The script is useless if it prints nothing - guard against the regex
    // silently matching zero statements and passing vacuously.
    expect(statements.length).toBeGreaterThan(5);
    for (const stmt of statements) {
      for (const token of FORBIDDEN_IN_OUTPUT) {
        expect(stmt).not.toContain(token);
      }
    }
  });

  it('provider identifiers are absent from GSC audit metadata and OAuth errors', async () => {
    const [link, callback, disconnect] = await Promise.all([
      Bun.file(LINK_URL).text(),
      Bun.file(CALLBACK_URL).text(),
      Bun.file(DISCONNECT_URL).text(),
    ]);
    expect(link).not.toContain('metadata: { property }');
    expect(callback).not.toContain('google_email: email');
    expect(callback).not.toContain('redirectErr(res, err.message');
    expect(callback).not.toContain('Google returned error: ${error}');
    expect(disconnect).not.toContain('google_email: existing');
  });

  it('rollback is generation-guarded and adoption is transactional', async () => {
    const src = await Bun.file(SCRIPT_URL).text();
    expect(src).toContain("const LEGACY_ADOPTION_MARKER = '__arcops_legacy_adopted_v1__'");
    expect(src).toContain('grant.provenance !== LEGACY_ADOPTION_MARKER');
    expect(src).toContain('eq(gscSiteConnections.lastError, LEGACY_ADOPTION_MARKER)');
    expect(src).toContain(".for('update')");
    expect(src).toContain(
      "if (updated.length !== 1) throw new Error('adoption_precondition_changed')",
    );
    expect(src.match(/db\.transaction/g)?.length).toBeGreaterThanOrEqual(2);
    expect(src).toContain("process.on('uncaughtException', failWithoutDetails)");
    expect(src).toContain("process.on('unhandledRejection', failWithoutDetails)");
    expect(src).not.toContain("'grant-email': { type: 'string' }");
  });
});
