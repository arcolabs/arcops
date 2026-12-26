import { describe, expect, test } from 'bun:test';

import type { SiteGitSource } from '@/ui/query-options';
import {
  runtimeAuthorityBadge,
  runtimeAuthorityGuidance,
  siteSourceReadiness,
} from '@/ui/site-source-readiness';

function source(overrides: Partial<SiteGitSource> = {}): SiteGitSource {
  return {
    site_id: 7,
    repository_url: 'https://github.com/arcolabs/example.git',
    ref: 'main',
    ref_type: 'branch',
    verification_commands: ['bun run build'],
    page_mappings: [
      {
        page_url: 'https://example.test/pricing',
        source_paths: ['src/routes/pricing.tsx'],
      },
    ],
    release_contract: {
      schema_version: 1,
      mode: 'github_merge',
      production_url: 'https://example.test/api/release',
      commit_header: 'x-release-commit',
    },
    runtime_allowed: true,
    created_at: '2026-08-23T00:00:00.000Z',
    updated_at: '2026-08-23T00:00:00.000Z',
    ...overrides,
  };
}

describe('assisted source readiness', () => {
  test('requires binding, ref, mapping, checks, and runtime authority before onboarding is ready', () => {
    expect(siteSourceReadiness(null)).toEqual({
      ready: false,
      repositoryMatches: false,
      refReady: false,
      mappedPageCount: 0,
      verificationCommandCount: 0,
      releaseReadbackReady: false,
      runtimeAllowed: false,
      runtimeAuthority: null,
    });
    expect(siteSourceReadiness(source({ runtime_allowed: false })).ready).toBe(false);
    expect(siteSourceReadiness(source({ ref: '' })).ready).toBe(false);
    expect(siteSourceReadiness(source({ page_mappings: [] })).ready).toBe(false);
    expect(siteSourceReadiness(source({ verification_commands: [] })).ready).toBe(false);
    // Commit-header readback no longer gates readiness (2026-09-05 lifecycle
    // design): verification moved to content-level readback after release.
    expect(siteSourceReadiness(source({ release_contract: null })).ready).toBe(true);
  });

  test('carries the reason, and the copy names a different remedy per reason', () => {
    expect(
      siteSourceReadiness(source({ runtime_allowed: false, runtime_authority: 'binding_inactive' }))
        .runtimeAuthority,
    ).toBe('binding_inactive');

    // The defect this pins: one message named the allowlist for every reason, so
    // an operator with a dead GitHub binding was told to get an approval that
    // cannot help.
    const binding = runtimeAuthorityGuidance('binding_inactive');
    const denied = runtimeAuthorityGuidance('denied');
    expect(binding).not.toBe(denied);
    expect(binding).toMatch(/GitHub binding/);
    expect(denied).toMatch(/not approved for the Agent runtime/);
    expect(runtimeAuthorityBadge('binding_inactive')).not.toBe(runtimeAuthorityBadge('denied'));
    // An unreported reason must not silently read as "approval required".
    expect(runtimeAuthorityBadge(null)).toBe('Execution blocked');
  });

  test('rejects a stale source record after the customer changes repositories', () => {
    const readiness = siteSourceReadiness(
      source(),
      'https://github.com/arcolabs/another-repository.git',
    );

    expect(readiness.repositoryMatches).toBe(false);
    expect(readiness.ready).toBe(false);
  });

  test('does not accept a source record when no current GitHub binding exists', () => {
    expect(siteSourceReadiness(source(), null).ready).toBe(false);
  });

  test('accepts the exact bound repository with mapping, checks, and runtime authority', () => {
    expect(siteSourceReadiness(source(), 'https://github.com/arcolabs/example.git')).toMatchObject({
      ready: true,
      repositoryMatches: true,
      refReady: true,
      mappedPageCount: 1,
      verificationCommandCount: 1,
      releaseReadbackReady: true,
      runtimeAllowed: true,
    });
  });
});
