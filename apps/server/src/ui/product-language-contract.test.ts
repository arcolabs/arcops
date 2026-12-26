import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(serverRoot, '../..');

function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

const canonicalSurfaces = [
  ...sourceFiles(join(serverRoot, 'src/ui')),
  ...sourceFiles(join(serverRoot, 'src/routes')),
  join(serverRoot, 'src/lib/db/tenant.ts'),
];

const retiredUserTerms = [
  { label: 'Work Card', pattern: /\bwork card\b/i },
  { label: 'Employee Thread', pattern: /\bemployee thread\b/i },
  { label: 'Organic Growth', pattern: /\bOrganic Growth\b/ },
];

describe('canonical Product language', () => {
  test('keeps retired implementation terms out of rendered copy and generated Agent responses', () => {
    const violations = canonicalSurfaces.flatMap((path) => {
      const source = readFileSync(path, 'utf8');
      return retiredUserTerms
        .filter(({ pattern }) => pattern.test(source))
        .map(({ label }) => `${relative(repoRoot, path)}: ${label}`);
    });

    expect(violations).toEqual([]);
  });
});
