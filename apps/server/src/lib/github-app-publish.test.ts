import { describe, expect, it } from 'bun:test';

import {
  GithubTokenScopeError,
  githubPullRequestReadTokenRequest,
  githubReadTokenRequest,
  githubReleaseTokenRequest,
  githubWriteTokenRequest,
} from './github-token-scope';

describe('GitHub write token down-scoping', () => {
  it('requests only the bound repository and required PR permissions', () => {
    expect(githubWriteTokenRequest('42')).toEqual({
      repository_ids: [42],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
  });

  it('requests checks and commit statuses read permissions for release merges when granted', () => {
    expect(githubReleaseTokenRequest('42', { contents: 'write', pull_requests: 'write' })).toEqual({
      repository_ids: [42],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    expect(
      githubReleaseTokenRequest('42', {
        contents: 'write',
        pull_requests: 'write',
        checks: 'read',
        statuses: 'write',
      }),
    ).toEqual({
      repository_ids: [42],
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        checks: 'read',
        statuses: 'read',
      },
    });
    expect(() => githubReleaseTokenRequest('42,43', { checks: 'read' })).toThrow(
      GithubTokenScopeError,
    );
  });

  it('rejects an invalid repository id before token minting', () => {
    expect(() => githubWriteTokenRequest('42,43')).toThrow(GithubTokenScopeError);
  });

  it('requests read-only contents access to exactly one bound repository', () => {
    expect(githubReadTokenRequest('42')).toEqual({
      repository_ids: [42],
      permissions: { contents: 'read' },
    });
    expect(() => githubReadTokenRequest('42,43')).toThrow(GithubTokenScopeError);
  });

  it('requests read-only contents and pull_requests access for PR reconciliation', () => {
    expect(githubPullRequestReadTokenRequest('42')).toEqual({
      repository_ids: [42],
      permissions: { contents: 'read', pull_requests: 'read' },
    });
    expect(() => githubPullRequestReadTokenRequest('42,43')).toThrow(GithubTokenScopeError);
  });
});
