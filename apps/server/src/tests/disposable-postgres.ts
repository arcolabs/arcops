// Explicit allowlist, NOT a pattern. A wildcard like "arcops_test_*" let the
// everyday dev database "arcops_test_onboarding" qualify as disposable, and the
// cross-tenant suite DROPped it (2026-09-02 incident: dev data unrecoverable).
// New disposable databases must be added here by name and must never be reused
// as a devhost/development database.
const DISPOSABLE_DATABASE_NAMES: ReadonlySet<string> = new Set(['ci', 'arcops_test_local']);

export function disposablePostgresDatabaseName(databaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Refusing destructive PostgreSQL test: database URL is invalid.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      'Refusing destructive PostgreSQL test: URL must use postgres:// or postgresql://.',
    );
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!databaseName || databaseName.includes('/')) {
    throw new Error('Refusing destructive PostgreSQL test: URL must name exactly one database.');
  }
  return databaseName;
}

export function assertDisposablePostgresUrl(
  databaseUrl: string,
  source = 'PostgreSQL test URL',
): void {
  const databaseName = disposablePostgresDatabaseName(databaseUrl);
  if (DISPOSABLE_DATABASE_NAMES.has(databaseName)) return;

  throw new Error(
    `Refusing destructive PostgreSQL test: ${source} targets database "${databaseName}". ` +
      `Only explicitly disposable databases are allowed: ${[...DISPOSABLE_DATABASE_NAMES].join(', ')}.`,
  );
}
