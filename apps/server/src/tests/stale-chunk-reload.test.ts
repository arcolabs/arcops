import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { isStaleChunkError, reloadOnceAfterStaleChunk } from '@/ui/stale-chunk-reload';

const root = resolve(import.meta.dir, '../..');

class ChunkLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TypeError';
  }
}

describe('isStaleChunkError', () => {
  test('matches the observed dynamic-import rejection across browsers', () => {
    expect(
      isStaleChunkError(
        new ChunkLoadError(
          `Failed to fetch dynamically imported module: https://arcops.cc/assets/seo-employee-overview-C1Ls7OI_.js`,
        ),
      ),
    ).toBe(true);
    expect(isStaleChunkError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isStaleChunkError(new Error('Importing a module script failed'))).toBe(true);
  });

  test('ignores ordinary errors', () => {
    expect(isStaleChunkError(new Error('NetworkError when attempting to fetch resource.'))).toBe(
      false,
    );
    expect(isStaleChunkError(new Error('Unauthorized'))).toBe(false);
    expect(isStaleChunkError(new Error('Failed to fetch'))).toBe(false);
    expect(isStaleChunkError(undefined)).toBe(false);
    expect(isStaleChunkError({ status: 500 })).toBe(false);
  });
});

describe('stale-chunk recovery wiring', () => {
  test('the root route listens for vite preload errors before React sees them', () => {
    const source = readFileSync(resolve(root, 'src/routes/__root.tsx'), 'utf8');
    expect(source).toContain("addEventListener('vite:preloadError'");
    expect(source).toContain('reloadOnceAfterStaleChunk');
  });

  test('the global error boundary reloads instead of resetting on stale chunks', () => {
    const source = readFileSync(resolve(root, 'src/ui/status-page.tsx'), 'utf8');
    expect(source).toContain('isStaleChunkError(error)');
    expect(source).toContain('reloadOnceAfterStaleChunk()');
  });
});

describe('reloadOnceAfterStaleChunk', () => {
  let reloads: number;
  let store: Map<string, string>;

  beforeEach(() => {
    reloads = 0;
    store = new Map();
    (globalThis as Record<string, unknown>).window = {
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
      location: {
        reload: () => {
          reloads += 1;
        },
      },
    };
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).window;
  });

  test('reloads once and suppresses rapid repeat failures', () => {
    reloadOnceAfterStaleChunk(1_000);
    expect(reloads).toBe(1);
    // A second failure inside the cooldown window must not loop the tab.
    reloadOnceAfterStaleChunk(30_000);
    expect(reloads).toBe(1);
  });

  test('reloads again after the cooldown window', () => {
    reloadOnceAfterStaleChunk(1_000);
    reloadOnceAfterStaleChunk(1_000 + 60_000);
    expect(reloads).toBe(2);
  });
});
