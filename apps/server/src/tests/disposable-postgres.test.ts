import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { assertDisposablePostgresUrl, disposablePostgresDatabaseName } from './disposable-postgres';

describe('destructive PostgreSQL test guard', () => {
  it('accepts only the explicitly allowlisted disposable databases', () => {
    expect(() => assertDisposablePostgresUrl('postgresql://ci:ci@localhost:5432/ci')).not.toThrow();
    expect(() =>
      assertDisposablePostgresUrl('postgres://user:pass@localhost:5432/arcops_test_local'),
    ).not.toThrow();
  });

  it('refuses arcops_test_* names that are not on the explicit allowlist', () => {
    // Regression: a wildcard "arcops_test_*" pattern let the devhost development
    // database "arcops_test_onboarding" be DROPped as "disposable" (2026-09-02).
    for (const url of [
      'postgres://user:pass@localhost:5432/arcops_test_42',
      'postgres://user:pass@localhost:5432/arcops_test_onboarding',
      'postgres://user:pass@localhost:5432/arcops_test_mig',
    ]) {
      expect(() => assertDisposablePostgresUrl(url)).toThrow(
        'Refusing destructive PostgreSQL test',
      );
    }
  });

  it('refuses shared, production, default, malformed, and ambiguous database targets', () => {
    for (const url of [
      'postgresql://user:pass@localhost:5432/arcops',
      'postgresql://user:pass@localhost:5432/arcops_dev',
      'postgresql://user:pass@localhost:5432/postgres',
      'postgresql://user:pass@localhost:5432/',
      'https://localhost/arcops_test_local',
      'not-a-url',
    ]) {
      expect(() => assertDisposablePostgresUrl(url)).toThrow(
        'Refusing destructive PostgreSQL test',
      );
    }
  });

  it('returns the decoded database name used by the allowlist', () => {
    expect(
      disposablePostgresDatabaseName(
        'postgresql://user:pass@localhost:5432/arcops_test_local?sslmode=disable',
      ),
    ).toBe('arcops_test_local');
  });

  it('stops the real cross-tenant entrypoint before a shared database connection is attempted', async () => {
    const child = Bun.spawn(['bun', 'test', 'src/tests/cross-tenant.test.ts'], {
      cwd: join(import.meta.dir, '../..'),
      env: {
        ...process.env,
        TEST_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/arcops_dev',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = `${stdout}\n${stderr}`;

    expect(exitCode).not.toBe(0);
    expect(output).toContain('targets database "arcops_dev"');
    expect(output).not.toContain('ECONNREFUSED');
  });

  it('requires every destructive PostgreSQL test source to invoke the shared guard', () => {
    const sourceRoot = join(import.meta.dir, '..');
    const candidates: string[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const absolute = join(directory, entry.name);
        if (entry.isDirectory()) visit(absolute);
        else if (entry.name.endsWith('.test.ts') || entry.name === 'cross-tenant-setup.ts')
          candidates.push(absolute);
      }
    };
    visit(sourceRoot);

    const destructive = candidates.filter((file) => {
      if (file === import.meta.path) return false;
      const contents = readFileSync(file, 'utf8');
      return /DROP\s+SCHEMA|TRUNCATE[\s\S]{0,160}\bCASCADE\b/i.test(contents);
    });

    expect(destructive.length).toBeGreaterThan(0);
    for (const file of destructive) {
      expect(readFileSync(file, 'utf8')).toContain('assertDisposablePostgresUrl(');
    }
  });
});
