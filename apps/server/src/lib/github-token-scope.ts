export class GithubTokenScopeError extends Error {
  constructor() {
    super('The bound GitHub repository id is invalid.');
    this.name = 'GithubTokenScopeError';
  }
}

function repositoryIds(repositoryId: string): number[] {
  if (!/^\d{1,32}$/.test(repositoryId) || !Number.isSafeInteger(Number(repositoryId))) {
    throw new GithubTokenScopeError();
  }
  return [Number(repositoryId)];
}

export function githubReadTokenRequest(repositoryId: string): {
  repository_ids: number[];
  permissions: { contents: 'read' };
} {
  return {
    repository_ids: repositoryIds(repositoryId),
    permissions: { contents: 'read' },
  };
}

export function githubPullRequestReadTokenRequest(repositoryId: string): {
  repository_ids: number[];
  permissions: { contents: 'read'; pull_requests: 'read' };
} {
  return {
    repository_ids: repositoryIds(repositoryId),
    permissions: { contents: 'read', pull_requests: 'read' },
  };
}

export function githubWriteTokenRequest(repositoryId: string): {
  repository_ids: number[];
  permissions: { contents: 'write'; pull_requests: 'write' };
} {
  return {
    repository_ids: repositoryIds(repositoryId),
    permissions: { contents: 'write', pull_requests: 'write' },
  };
}

export function githubReleaseTokenRequest(
  repositoryId: string,
  grantedPermissions: Record<string, string | undefined> = {},
): {
  repository_ids: number[];
  permissions: {
    contents: 'write';
    pull_requests: 'write';
    checks?: 'read';
    statuses?: 'read';
  };
} {
  const permissions: {
    contents: 'write';
    pull_requests: 'write';
    checks?: 'read';
    statuses?: 'read';
  } = {
    contents: 'write',
    pull_requests: 'write',
  };
  if (grantedPermissions.checks === 'read' || grantedPermissions.checks === 'write') {
    permissions.checks = 'read';
  }
  if (grantedPermissions.statuses === 'read' || grantedPermissions.statuses === 'write') {
    permissions.statuses = 'read';
  }
  return {
    repository_ids: repositoryIds(repositoryId),
    permissions,
  };
}
