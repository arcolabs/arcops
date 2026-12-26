import { describe, expect, test } from 'bun:test';

import { workspaceLegacyDestination } from '@/lib/workspace-path';

describe('workspaceLegacyDestination', () => {
  test('prefixes legacy dashboard paths exactly once', () => {
    const legacyPaths = [
      '/overview',
      '/sites',
      '/sites/42/organic-search',
      '/inbox',
      '/settings',
      '/settings/api-keys',
    ];

    for (const path of legacyPaths) {
      expect(workspaceLegacyDestination('postiz-com', path)).toBe(`/w/postiz-com${path}`);
    }
  });

  test('preserves an already workspace-scoped path', () => {
    expect(workspaceLegacyDestination('postiz-com', '/w/postiz-com/overview')).toBe(
      '/w/postiz-com/overview',
    );
    expect(workspaceLegacyDestination('postiz-com', '/w/another-workspace/settings')).toBe(
      '/w/another-workspace/settings',
    );
  });
});
