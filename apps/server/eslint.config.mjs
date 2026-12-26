import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';
import tenantGuardBaseline from './eslint.tenant-guard-baseline.mjs';

const TENANT_GUARD_MSG =
  'Raw db is runtime-allowlisted only in src/lib/db/tenant.ts - use TenantDB (P1 design §6.2). ' +
  'Legacy importers are tracked in eslint.tenant-guard-baseline.mjs (ratchet: shrink-only, CI-enforced).';

// Baseline paths are RAW (unescaped); ESLint ignore globs need '[' bracket-escaped
// so dynamic segments like [id] match literally instead of starting a char class.
const tenantGuardLegacy = Object.keys(tenantGuardBaseline).map((p) => p.replaceAll('[', '[[]'));

const eslintConfig = defineConfig([
  globalIgnores(['.next/**', '.output/**', 'out/**', 'build/**']),
  // TypeScript parser for all TS/TSX. This was previously supplied transitively
  // by eslint-config-next (removed with the Next.js dependency). Parser-only by
  // design: no rule preset is enabled, so the active lint scope stays exactly
  // the tenant-guard import ban below — the sole CI-enforced ESLint rule. The
  // general react-hooks / typescript-eslint rule coverage that came with the
  // Next preset is intentionally dropped; re-wire it separately if wanted.
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    },
  },
  // Tenant guard (P1 design §6.2.3): deny raw-db imports across ALL of src/**,
  // blocked at the import source (not grep-able query patterns). Exemptions:
  //   - src/lib/db/tenant.ts  the sole sanctioned raw-db runtime module
  //   - src/lib/db.ts         legacy re-export shim; dies with the last
  //                           grandfathered importer
  //   - eslint.tenant-guard-baseline.mjs  committed shrink-only ratchet of
  //                           legacy importers awaiting their slice's migration
  //                           (CI-enforced by scripts/check-tenant-guard.mjs)
  // scripts/** is outside src/** and may use the raw client (migrations,
  // seeds, one-offs) per design.
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/lib/db/tenant.ts', 'src/lib/db.ts', ...tenantGuardLegacy],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: '@/db/client', message: TENANT_GUARD_MSG },
            { name: '@/lib/db', importNames: ['db'], message: TENANT_GUARD_MSG },
          ],
          patterns: [
            { group: ['**/db/client', '**/db/client/*'], message: TENANT_GUARD_MSG },
            // Any specifier resolving to lib/db (@/lib/db, ./db, ../lib/db, …):
            // the `db` named export is the raw client; helpers stay allowed.
            { regex: '(^|/)db$', importNames: ['db'], message: TENANT_GUARD_MSG },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
