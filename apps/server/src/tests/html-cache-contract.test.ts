import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');

describe('html cache-control contracts', () => {
  test('html-cache plugin is registered in the nitro runtime', () => {
    const source = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
    expect(source).toContain("'./src/server/html-cache.ts'");
  });

  test('the plugin only fills in a missing policy on HTML responses', () => {
    const source = readFileSync(resolve(root, 'src/server/html-cache.ts'), 'utf8');
    // Explicit handler policies (SSE no-transform, healthz no-store,
    // immutable assets) must survive: the hook returns early when any
    // Cache-Control is already present and ignores non-HTML responses.
    expect(source).toContain("res.headers.has('cache-control')");
    expect(source).toContain("type.startsWith('text/html')");
    expect(source).toContain("res.headers.set('cache-control', 'no-cache')");
    expect(source).not.toContain('routeRules');
  });
});
