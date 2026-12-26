import { createHash } from 'node:crypto';
import { applyPatch, parsePatch, type StructuredPatch } from 'diff';

import { assertDeliveryUrlAllowed, type LookupFn } from '@/lib/events/url-guard';

const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BASE_FILE_BYTES = 2_000_000;
const MAX_CHECK_RUN_PAGES = 10;
const CHECK_RUNS_PER_PAGE = 100;
const CHECK_RUN_PASSING_CONCLUSIONS = new Set(['success']);
const CHECK_RUN_NEUTRAL_CONCLUSIONS = new Set(['neutral', 'skipped']);

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class GithubPublishError extends Error {
  constructor(
    public readonly code:
      | 'github_publish_invalid_receipt'
      | 'github_publish_unsupported_patch'
      | 'github_repository_mismatch'
      | 'github_base_commit_unavailable'
      | 'github_base_branch_moved'
      | 'github_branch_conflict'
      | 'github_pull_request_conflict'
      | 'github_pull_request_not_mergeable'
      | 'github_pull_request_checks_missing'
      | 'github_pull_request_checks_pending'
      | 'github_pull_request_checks_failed'
      | 'github_pull_request_checks_unverified'
      | 'github_rollback_branch_moved'
      | 'github_connection_inactive'
      | 'production_release_unavailable'
      | 'production_release_mismatch'
      | 'github_provider_unavailable',
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'GithubPublishError';
  }
}

// Commit-only fields of a verified patch publish: everything needed to build
// the single Arcops commit on a branch, without any pull request fields.
export type VerifiedGithubPatchCommitInput = {
  token: string;
  repositoryId: string;
  repositoryFullName: string;
  baseBranch: string;
  baseCommit: string;
  branchName: string;
  changedFiles: string[];
  patch: string;
  patchSha256: string;
  commitMessage: string;
  committedAt: string;
};

export type VerifiedGithubPatchInput = VerifiedGithubPatchCommitInput & {
  pullRequestTitle: string;
  pullRequestBody: string;
};

export type GithubPullRequestResult = {
  commitSha: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
  status: 'open' | 'closed' | 'merged';
  draft: boolean;
};

export type VerifiedGithubPullRequestCloseInput = {
  token: string;
  repositoryId: string;
  repositoryFullName: string;
  pullRequestNumber: number;
  expectedHeadCommitSha: string;
};

export type VerifiedGithubPullRequestLookupInput = {
  token: string;
  repositoryId: string;
  repositoryFullName: string;
  baseBranch: string;
  changeCommitSha: string;
  pullRequestNumber: number;
};

export type VerifiedGithubReleaseInput = VerifiedGithubPullRequestLookupInput & {
  commitTitle: string;
};

export type GithubMergeResult = {
  preMergeBaseSha: string;
  mergeCommitSha: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
};

export type VerifiedGithubRollbackInput = {
  token: string;
  repositoryId: string;
  repositoryFullName: string;
  baseBranch: string;
  preMergeBaseSha: string;
  mergeCommitSha: string;
  commitTitle: string;
};

export type GithubRollbackResult = {
  rollbackCommitSha: string;
};

export type ProductionReleaseReadback = {
  httpStatus: number;
  observedCommitSha: string | null;
  matches: boolean;
};

type GithubTreeEntry = {
  path: string;
  mode: string;
  type: string;
  sha: string;
};

type GithubPullRequest = {
  node_id?: string;
  number: number;
  html_url: string;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  mergeable?: boolean | null;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
};

function providerError(status: number): GithubPublishError {
  const inactive = status === 401 || status === 403;
  return new GithubPublishError(
    inactive ? 'github_connection_inactive' : 'github_provider_unavailable',
    inactive ? 409 : 502,
    inactive
      ? 'GitHub no longer grants the write permissions required for this repository.'
      : 'GitHub is temporarily unavailable. Try again shortly.',
  );
}

async function githubJson<T>(
  url: string,
  input: {
    token: string;
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT';
    body?: Record<string, unknown>;
    acceptedStatuses?: number[];
    fetchImpl: FetchLike;
  },
): Promise<{ status: number; data: T | null }> {
  const response = await input
    .fetchImpl(url, {
      method: input.method ?? 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${input.token}`,
        'x-github-api-version': GITHUB_API_VERSION,
        'user-agent': 'arcops-github-publish',
        ...(input.body ? { 'content-type': 'application/json' } : {}),
      },
      body: input.body ? JSON.stringify(input.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    .catch(() => {
      throw new GithubPublishError(
        'github_provider_unavailable',
        502,
        'GitHub is temporarily unavailable. Try again shortly.',
      );
    });
  const accepted = input.acceptedStatuses ?? [200, 201];
  if (!accepted.includes(response.status)) throw providerError(response.status);
  if (response.status === 204) return { status: response.status, data: null };
  return { status: response.status, data: (await response.json()) as T };
}

function encodeRepository(fullName: string): string {
  const parts = fullName.split('/');
  if (parts.length !== 2 || parts.some((part) => !part)) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen GitHub repository name is invalid.',
    );
  }
  return parts.map(encodeURIComponent).join('/');
}

function encodePath(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/');
}

export async function readGithubBaseHead(
  input: { token: string; repositoryId: string; repositoryFullName: string; baseBranch: string },
  options: { fetchImpl?: FetchLike } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const api = await assertRepositoryIdentity(input, fetchImpl);
  const ref = await githubJson<{ object?: { sha?: string } }>(
    `${api}/git/ref/heads/${encodePath(input.baseBranch)}`,
    { token: input.token, fetchImpl, acceptedStatuses: [200, 404] },
  );
  if (ref.status !== 200 || !/^[a-f0-9]{40}$/.test(ref.data?.object?.sha ?? '')) {
    throw new GithubPublishError(
      'github_base_commit_unavailable',
      409,
      'The website main branch is unavailable.',
    );
  }
  return ref.data!.object!.sha!;
}

function normalizePatchPath(value: string): string | null {
  if (value === '/dev/null') return null;
  const path = value.startsWith('a/') || value.startsWith('b/') ? value.slice(2) : value;
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\0') ||
    path.split('/').some((part) => part === '..' || part === '')
  ) {
    throw new GithubPublishError(
      'github_publish_unsupported_patch',
      422,
      'The verified patch contains an unsafe repository path.',
    );
  }
  return path;
}

function parseVerifiedPatches(input: VerifiedGithubPatchCommitInput): Array<{
  patch: StructuredPatch;
  oldPath: string | null;
  newPath: string | null;
  path: string;
}> {
  const actualHash = createHash('sha256').update(input.patch).digest('hex');
  if (actualHash !== input.patchSha256 || !/^[a-f0-9]{64}$/.test(input.patchSha256)) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The patch no longer matches the verified Agent receipt.',
    );
  }
  if (input.patch.includes('GIT binary patch') || input.patch.includes('Binary files ')) {
    throw new GithubPublishError(
      'github_publish_unsupported_patch',
      422,
      'Binary patches are not supported by the reviewable PR gate.',
    );
  }
  const patches = parsePatch(input.patch);
  if (patches.length === 0) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The verified receipt does not contain a publishable patch.',
    );
  }
  const parsed = patches.map((patch) => {
    const oldPath = normalizePatchPath(patch.oldFileName);
    const newPath = normalizePatchPath(patch.newFileName);
    if (oldPath && newPath && oldPath !== newPath) {
      throw new GithubPublishError(
        'github_publish_unsupported_patch',
        422,
        'File renames are not supported by the reviewable PR gate.',
      );
    }
    if (patch.hunks.length === 0 || (!oldPath && !newPath)) {
      throw new GithubPublishError(
        'github_publish_unsupported_patch',
        422,
        'The verified patch contains an unsupported file operation.',
      );
    }
    return { patch, oldPath, newPath, path: newPath ?? oldPath! };
  });
  const receiptFiles = [...new Set(input.changedFiles)].sort();
  const patchFiles = [...new Set(parsed.map((item) => item.path))].sort();
  if (
    receiptFiles.length !== input.changedFiles.length ||
    receiptFiles.length !== patchFiles.length ||
    receiptFiles.some((path, index) => path !== patchFiles[index])
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The patch file set does not match the verified Agent receipt.',
    );
  }
  return parsed;
}

export function validatePublishPatch(input: VerifiedGithubPatchCommitInput): string[] {
  return parseVerifiedPatches(input).map((item) => item.path);
}

function pullRequestStatus(pullRequest: GithubPullRequest): GithubPullRequestResult['status'] {
  if (pullRequest.merged_at) return 'merged';
  return pullRequest.state === 'closed' ? 'closed' : 'open';
}

// Builds the single Arcops commit for a verified patch: blobs + tree on top of
// the tree at `treeBaseCommit`, committed with `parentCommitSha` as the parent.
// For a first publish tree base and parent are the same frozen base commit; a
// revision instead applies its patch to the PREVIOUS version's commit tree
// while keeping the original base commit as parent, so the Work's branch stays
// one reviewable commit no matter how many revisions land.
async function createVerifiedPatchCommit(
  api: string,
  input: VerifiedGithubPatchCommitInput,
  options: {
    fetchImpl: FetchLike;
    treeBaseCommit: string;
    parentCommitSha: string;
  },
): Promise<string> {
  const patches = parseVerifiedPatches(input);
  const commit = await githubJson<{ sha: string; tree: { sha: string } }>(
    `${api}/git/commits/${options.treeBaseCommit}`,
    { token: input.token, fetchImpl: options.fetchImpl, acceptedStatuses: [200, 404] },
  );
  if (commit.status === 404 || !commit.data?.tree?.sha) {
    throw new GithubPublishError(
      'github_base_commit_unavailable',
      409,
      'The verified base commit is no longer available in the bound repository.',
    );
  }
  const tree = await githubJson<{ truncated: boolean; tree: GithubTreeEntry[] }>(
    `${api}/git/trees/${encodeURIComponent(commit.data.tree.sha)}?recursive=1`,
    { token: input.token, fetchImpl: options.fetchImpl },
  );
  if (!tree.data || tree.data.truncated || !Array.isArray(tree.data.tree)) {
    throw new GithubPublishError(
      'github_publish_unsupported_patch',
      422,
      'The repository tree is too large to verify this patch safely.',
    );
  }

  const newFileModes = new Map<string, string>();
  const fileBlockRegex = /^diff --git a\/(.+?) b\/(.+?)\n(?:new file mode (\d{6})\n)?/gm;
  for (let match; (match = fileBlockRegex.exec(input.patch)) !== null;) {
    if (match[3]) newFileModes.set(match[2], match[3]);
  }

  const newTreeEntries: Array<{
    path: string;
    mode: string;
    type: 'blob';
    sha: string | null;
  }> = [];
  for (const item of patches) {
    const existingEntry = item.oldPath
      ? tree.data.tree.find((entry) => entry.path === item.oldPath)
      : null;
    if (item.oldPath && (!existingEntry || existingEntry.type !== 'blob')) {
      throw new GithubPublishError(
        'github_base_commit_unavailable',
        409,
        `The verified base file ${item.oldPath} is no longer available.`,
      );
    }
    let source = '';
    if (item.oldPath) {
      const content = await githubJson<{
        type: string;
        encoding: string;
        content: string;
        size?: number;
      }>(
        `${api}/contents/${encodePath(item.oldPath)}?ref=${encodeURIComponent(options.treeBaseCommit)}`,
        {
          token: input.token,
          fetchImpl: options.fetchImpl,
        },
      );
      if (
        content.data?.type !== 'file' ||
        content.data.encoding !== 'base64' ||
        typeof content.data.content !== 'string' ||
        Number(content.data.size ?? 0) > MAX_BASE_FILE_BYTES
      ) {
        throw new GithubPublishError(
          'github_publish_unsupported_patch',
          422,
          `The verified base file ${item.oldPath} cannot be patched safely.`,
        );
      }
      const bytes = Buffer.from(content.data.content.replace(/\s/g, ''), 'base64');
      if (bytes.byteLength > MAX_BASE_FILE_BYTES) {
        throw new GithubPublishError(
          'github_publish_unsupported_patch',
          422,
          `The verified base file ${item.oldPath} is too large to patch safely.`,
        );
      }
      source = bytes.toString('utf8');
    }
    const updated = applyPatch(source, item.patch);
    if (updated === false) {
      throw new GithubPublishError(
        'github_publish_invalid_receipt',
        409,
        `The verified patch no longer applies to ${item.path}.`,
      );
    }
    let mode: string;
    if (existingEntry) {
      mode = existingEntry.mode;
    } else {
      mode = newFileModes.get(item.path) ?? '100644';
    }
    if (!['100644', '100755'].includes(mode)) {
      throw new GithubPublishError(
        'github_publish_unsupported_patch',
        422,
        `The file mode for ${item.path} is not supported by the reviewable PR gate.`,
      );
    }
    if (!item.newPath) {
      newTreeEntries.push({ path: item.path, mode, type: 'blob', sha: null });
      continue;
    }
    const blob = await githubJson<{ sha: string }>(`${api}/git/blobs`, {
      token: input.token,
      method: 'POST',
      body: { content: updated, encoding: 'utf-8' },
      fetchImpl: options.fetchImpl,
    });
    if (!blob.data?.sha) throw providerError(502);
    newTreeEntries.push({ path: item.path, mode, type: 'blob', sha: blob.data.sha });
  }

  const createdTree = await githubJson<{ sha: string }>(`${api}/git/trees`, {
    token: input.token,
    method: 'POST',
    body: { base_tree: commit.data.tree.sha, tree: newTreeEntries },
    fetchImpl: options.fetchImpl,
  });
  if (!createdTree.data?.sha) throw providerError(502);
  const createdCommit = await githubJson<{ sha: string }>(`${api}/git/commits`, {
    token: input.token,
    method: 'POST',
    body: {
      message: input.commitMessage,
      tree: createdTree.data.sha,
      parents: [options.parentCommitSha],
      author: { name: 'Arcops', email: 'noreply@arcops.cc', date: input.committedAt },
      committer: { name: 'Arcops', email: 'noreply@arcops.cc', date: input.committedAt },
    },
    fetchImpl: options.fetchImpl,
  });
  if (!createdCommit.data?.sha) throw providerError(502);
  return createdCommit.data.sha;
}

async function assertRepositoryIdentity(
  input: { token: string; repositoryId: string; repositoryFullName: string },
  fetchImpl: FetchLike,
): Promise<string> {
  const repositoryPath = encodeRepository(input.repositoryFullName);
  const api = `${GITHUB_API}/repos/${repositoryPath}`;
  const repository = await githubJson<{ id: number; full_name: string }>(api, {
    token: input.token,
    fetchImpl,
  });
  if (
    String(repository.data?.id ?? '') !== input.repositoryId ||
    repository.data?.full_name !== input.repositoryFullName
  ) {
    throw new GithubPublishError(
      'github_repository_mismatch',
      409,
      'The GitHub installation no longer resolves to the bound repository.',
    );
  }
  return api;
}

// Points the Work's branch at the previous version's verified patch without
// opening a pull request. A review comment on an unpublished Work becomes a
// revision whose run must clone the previous version's result (V1 §2: the git
// branch is the source of truth), so the branch is materialized from the
// verified receipt at revision-request time. Idempotent: the commit is
// deterministic (same tree, message, parents and date), so a replay simply
// observes the branch already pointing at it.
export async function stageVerifiedPatchBranch(
  input: VerifiedGithubPatchCommitInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<{ commitSha: string }> {
  if (
    !/^\d{1,32}$/.test(input.repositoryId) ||
    !/^[a-f0-9]{40}$/.test(input.baseCommit) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input.baseBranch) ||
    !/^arcops\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,119}$/.test(input.branchName) ||
    Number.isNaN(Date.parse(input.committedAt))
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen publish request is invalid.',
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const api = await assertRepositoryIdentity(input, fetchImpl);
  const expectedCommit = await createVerifiedPatchCommit(api, input, {
    fetchImpl,
    treeBaseCommit: input.baseCommit,
    parentCommitSha: input.baseCommit,
  });
  const headRefUrl = `${api}/git/ref/heads/${encodePath(input.branchName)}`;
  const existingHead = await githubJson<{ object?: { sha?: string } }>(headRefUrl, {
    token: input.token,
    fetchImpl,
    acceptedStatuses: [200, 404],
  });
  if (existingHead.status === 200) {
    if (existingHead.data?.object?.sha !== expectedCommit) {
      throw new GithubPublishError(
        'github_branch_conflict',
        409,
        'The deterministic Arcops branch already points to a different commit.',
      );
    }
    return { commitSha: expectedCommit };
  }
  // Staging is only a reference for a fresh-main revision, not a publish.
  // Its verified commit retains its original parent even if main has moved.
  const createdRef = await githubJson(`${api}/git/refs`, {
    token: input.token,
    method: 'POST',
    body: { ref: `refs/heads/${input.branchName}`, sha: expectedCommit },
    fetchImpl,
    acceptedStatuses: [201, 422],
  });
  if (createdRef.status === 422) {
    const reconciledRef = await githubJson<{ object?: { sha?: string } }>(headRefUrl, {
      token: input.token,
      fetchImpl,
      acceptedStatuses: [200, 404],
    });
    if (reconciledRef.status !== 200 || reconciledRef.data?.object?.sha !== expectedCommit) {
      throw new GithubPublishError(
        'github_branch_conflict',
        409,
        'GitHub did not create the deterministic Arcops branch.',
      );
    }
  }
  return { commitSha: expectedCommit };
}

export type VerifiedGithubPullRequestUpdateInput = VerifiedGithubPatchInput & {
  // The squashed commit's parent: the ORIGINAL frozen base commit of the Work
  // (input.baseCommit is the previous version's commit, the tree the revision
  // patch applies to). Keeping the original parent preserves the one-commit
  // branch shape across revisions.
  parentCommitSha: string;
};

// Revision publish path (V1 §2): the Work already has a branch (and usually an
// open PR) from the previous version. Force-push the new single squashed
// commit to that SAME branch and reuse the existing pull request - never a
// second PR. Idempotent on the branch head like the create path.
export async function updateVerifiedGithubPullRequest(
  input: VerifiedGithubPullRequestUpdateInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubPullRequestResult> {
  if (
    !/^\d{1,32}$/.test(input.repositoryId) ||
    !/^[a-f0-9]{40}$/.test(input.baseCommit) ||
    !/^[a-f0-9]{40}$/.test(input.parentCommitSha) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input.baseBranch) ||
    !/^arcops\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,119}$/.test(input.branchName) ||
    Number.isNaN(Date.parse(input.committedAt))
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen publish request is invalid.',
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const api = await assertRepositoryIdentity(input, fetchImpl);
  const currentBase = await readGithubBaseHead(input, { fetchImpl });
  if (currentBase !== input.parentCommitSha) {
    throw new GithubPublishError(
      'github_base_branch_moved',
      409,
      'Website main moved during verification. Prepare the release again.',
    );
  }
  const expectedCommit = await createVerifiedPatchCommit(api, input, {
    fetchImpl,
    treeBaseCommit: input.baseCommit,
    parentCommitSha: input.parentCommitSha,
  });
  const headRefUrl = `${api}/git/ref/heads/${encodePath(input.branchName)}`;
  const existingHead = await githubJson<{ object?: { sha?: string } }>(headRefUrl, {
    token: input.token,
    fetchImpl,
    acceptedStatuses: [200, 404],
  });
  if (existingHead.status === 200) {
    if (existingHead.data?.object?.sha !== expectedCommit) {
      const updatedRef = await githubJson(`${headRefUrl}`, {
        token: input.token,
        method: 'PATCH',
        body: { sha: expectedCommit, force: true },
        fetchImpl,
        acceptedStatuses: [200, 422],
      });
      if (updatedRef.status !== 200) {
        throw new GithubPublishError(
          'github_branch_conflict',
          409,
          'GitHub did not accept the revision force-push to the Arcops branch.',
        );
      }
    }
  } else {
    // The branch was staged at revision-request time and should exist; if it
    // vanished (manual deletion), recreate it from the frozen base so the
    // review surface can never fork a second branch name.
    const baseRef = await githubJson<{ object?: { sha?: string } }>(
      `${api}/git/ref/heads/${encodePath(input.baseBranch)}`,
      { token: input.token, fetchImpl, acceptedStatuses: [200, 404] },
    );
    if (baseRef.status !== 200 || baseRef.data?.object?.sha !== input.parentCommitSha) {
      throw new GithubPublishError(
        'github_base_branch_moved',
        409,
        'The base branch changed after Agent verification. Run the work again on the new head.',
      );
    }
    await githubJson(`${api}/git/refs`, {
      token: input.token,
      method: 'POST',
      body: { ref: `refs/heads/${input.branchName}`, sha: expectedCommit },
      fetchImpl,
    });
  }

  const owner = input.repositoryFullName.split('/')[0]!;
  const pullsQuery = new URLSearchParams({
    state: 'all',
    head: `${owner}:${input.branchName}`,
    base: input.baseBranch,
    per_page: '100',
  });
  const pullsUrl = `${api}/pulls?${pullsQuery}`;
  const findPullRequest = async () => {
    const pulls = await githubJson<GithubPullRequest[]>(pullsUrl, {
      token: input.token,
      fetchImpl,
    });
    return (
      pulls.data?.find(
        (pullRequest) =>
          pullRequest.head?.ref === input.branchName && pullRequest.base?.ref === input.baseBranch,
      ) ?? null
    );
  };
  const existingPullRequest = await findPullRequest();
  if (existingPullRequest) {
    if (existingPullRequest.state !== 'open' || existingPullRequest.merged_at) {
      throw new GithubPublishError(
        'github_pull_request_conflict',
        409,
        'The existing GitHub pull request is no longer open for revision updates.',
      );
    }
    return presentPullRequest(existingPullRequest, expectedCommit);
  }
  const createdPullRequest = await githubJson<GithubPullRequest>(`${api}/pulls`, {
    token: input.token,
    method: 'POST',
    body: {
      title: input.pullRequestTitle,
      head: input.branchName,
      base: input.baseBranch,
      body: input.pullRequestBody,
      draft: true,
    },
    fetchImpl,
    acceptedStatuses: [201, 422],
  });
  if (createdPullRequest.status === 201 && createdPullRequest.data) {
    return presentPullRequest(createdPullRequest.data, expectedCommit);
  }
  const reconciledPullRequest = await findPullRequest();
  if (!reconciledPullRequest) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'GitHub did not create the reviewable pull request.',
    );
  }
  return presentPullRequest(reconciledPullRequest, expectedCommit);
}

function presentPullRequest(
  pullRequest: GithubPullRequest,
  expectedCommit: string,
): GithubPullRequestResult {
  if (
    !Number.isSafeInteger(pullRequest.number) ||
    pullRequest.number <= 0 ||
    typeof pullRequest.html_url !== 'string' ||
    !pullRequest.html_url ||
    pullRequest.head?.sha !== expectedCommit
  ) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'The existing GitHub pull request does not match the verified patch.',
    );
  }
  return {
    commitSha: expectedCommit,
    pullRequestNumber: pullRequest.number,
    pullRequestUrl: pullRequest.html_url,
    status: pullRequestStatus(pullRequest),
    draft: pullRequest.draft === true,
  };
}

export async function closeVerifiedGithubPullRequest(
  input: VerifiedGithubPullRequestCloseInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubPullRequestResult> {
  if (
    !/^\d{1,32}$/.test(input.repositoryId) ||
    !Number.isSafeInteger(input.pullRequestNumber) ||
    input.pullRequestNumber <= 0 ||
    !/^[a-f0-9]{40}$/.test(input.expectedHeadCommitSha)
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen GitHub pull request receipt is invalid.',
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const repositoryPath = encodeRepository(input.repositoryFullName);
  const api = `${GITHUB_API}/repos/${repositoryPath}`;
  const repository = await githubJson<{ id: number; full_name: string }>(api, {
    token: input.token,
    fetchImpl,
  });
  if (
    String(repository.data?.id ?? '') !== input.repositoryId ||
    repository.data?.full_name !== input.repositoryFullName
  ) {
    throw new GithubPublishError(
      'github_repository_mismatch',
      409,
      'The GitHub installation no longer resolves to the frozen repository.',
    );
  }
  const pullRequestPath = `${api}/pulls/${input.pullRequestNumber}`;
  const existing = await githubJson<GithubPullRequest>(pullRequestPath, {
    token: input.token,
    fetchImpl,
  });
  const current = presentPullRequest(existing.data!, input.expectedHeadCommitSha);
  if (current.status === 'merged') {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'The frozen GitHub pull request is already merged and cannot be canceled.',
    );
  }
  if (current.status === 'closed') return current;

  const closed = await githubJson<GithubPullRequest>(pullRequestPath, {
    token: input.token,
    method: 'PATCH',
    body: { state: 'closed' },
    fetchImpl,
  });
  const result = presentPullRequest(closed.data!, input.expectedHeadCommitSha);
  if (result.status !== 'closed') {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'GitHub did not close the frozen pull request.',
    );
  }
  return result;
}

export async function publishVerifiedGithubPatch(
  input: VerifiedGithubPatchInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubPullRequestResult> {
  if (
    !/^\d{1,32}$/.test(input.repositoryId) ||
    !/^[a-f0-9]{40}$/.test(input.baseCommit) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input.baseBranch) ||
    !/^arcops\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,119}$/.test(input.branchName) ||
    Number.isNaN(Date.parse(input.committedAt))
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen publish request is invalid.',
    );
  }
  const patches = parseVerifiedPatches(input);
  const fetchImpl = options.fetchImpl ?? fetch;
  const repositoryPath = encodeRepository(input.repositoryFullName);
  const api = `${GITHUB_API}/repos/${repositoryPath}`;
  if ((await readGithubBaseHead(input, { fetchImpl })) !== input.baseCommit) {
    throw new GithubPublishError(
      'github_base_branch_moved',
      409,
      'Website main moved during verification. Prepare the release again.',
    );
  }
  const repository = await githubJson<{
    id: number;
    full_name: string;
    owner?: { login?: string };
  }>(api, {
    token: input.token,
    fetchImpl,
  });
  if (
    String(repository.data?.id ?? '') !== input.repositoryId ||
    repository.data?.full_name !== input.repositoryFullName
  ) {
    throw new GithubPublishError(
      'github_repository_mismatch',
      409,
      'The GitHub installation no longer resolves to the bound repository.',
    );
  }
  const commit = await githubJson<{ sha: string; tree: { sha: string } }>(
    `${api}/git/commits/${input.baseCommit}`,
    { token: input.token, fetchImpl, acceptedStatuses: [200, 404] },
  );
  if (commit.status === 404 || !commit.data?.tree?.sha) {
    throw new GithubPublishError(
      'github_base_commit_unavailable',
      409,
      'The verified base commit is no longer available in the bound repository.',
    );
  }
  const tree = await githubJson<{ truncated: boolean; tree: GithubTreeEntry[] }>(
    `${api}/git/trees/${encodeURIComponent(commit.data.tree.sha)}?recursive=1`,
    { token: input.token, fetchImpl },
  );
  if (!tree.data || tree.data.truncated || !Array.isArray(tree.data.tree)) {
    throw new GithubPublishError(
      'github_publish_unsupported_patch',
      422,
      'The repository tree is too large to verify this patch safely.',
    );
  }

  const newFileModes = new Map<string, string>();
  const fileBlockRegex = /^diff --git a\/(.+?) b\/(.+?)\n(?:new file mode (\d{6})\n)?/gm;
  for (let match; (match = fileBlockRegex.exec(input.patch)) !== null;) {
    if (match[3]) newFileModes.set(match[2], match[3]);
  }

  const newTreeEntries: Array<{
    path: string;
    mode: string;
    type: 'blob';
    sha: string | null;
  }> = [];
  for (const item of patches) {
    const existingEntry = item.oldPath
      ? tree.data.tree.find((entry) => entry.path === item.oldPath)
      : null;
    if (item.oldPath && (!existingEntry || existingEntry.type !== 'blob')) {
      throw new GithubPublishError(
        'github_base_commit_unavailable',
        409,
        `The verified base file ${item.oldPath} is no longer available.`,
      );
    }
    let source = '';
    if (item.oldPath) {
      const content = await githubJson<{
        type: string;
        encoding: string;
        content: string;
        size?: number;
      }>(
        `${api}/contents/${encodePath(item.oldPath)}?ref=${encodeURIComponent(input.baseCommit)}`,
        {
          token: input.token,
          fetchImpl,
        },
      );
      if (
        content.data?.type !== 'file' ||
        content.data.encoding !== 'base64' ||
        typeof content.data.content !== 'string' ||
        Number(content.data.size ?? 0) > MAX_BASE_FILE_BYTES
      ) {
        throw new GithubPublishError(
          'github_publish_unsupported_patch',
          422,
          `The verified base file ${item.oldPath} cannot be patched safely.`,
        );
      }
      const bytes = Buffer.from(content.data.content.replace(/\s/g, ''), 'base64');
      if (bytes.byteLength > MAX_BASE_FILE_BYTES) {
        throw new GithubPublishError(
          'github_publish_unsupported_patch',
          422,
          `The verified base file ${item.oldPath} is too large to patch safely.`,
        );
      }
      source = bytes.toString('utf8');
    }
    const updated = applyPatch(source, item.patch);
    if (updated === false) {
      throw new GithubPublishError(
        'github_publish_invalid_receipt',
        409,
        `The verified patch no longer applies to ${item.path}.`,
      );
    }
    let mode: string;
    if (existingEntry) {
      mode = existingEntry.mode;
    } else {
      mode = newFileModes.get(item.path) ?? '100644';
    }
    if (!['100644', '100755'].includes(mode)) {
      throw new GithubPublishError(
        'github_publish_unsupported_patch',
        422,
        `The file mode for ${item.path} is not supported by the reviewable PR gate.`,
      );
    }
    if (!item.newPath) {
      newTreeEntries.push({ path: item.path, mode, type: 'blob', sha: null });
      continue;
    }
    const blob = await githubJson<{ sha: string }>(`${api}/git/blobs`, {
      token: input.token,
      method: 'POST',
      body: { content: updated, encoding: 'utf-8' },
      fetchImpl,
    });
    if (!blob.data?.sha) throw providerError(502);
    newTreeEntries.push({ path: item.path, mode, type: 'blob', sha: blob.data.sha });
  }

  const createdTree = await githubJson<{ sha: string }>(`${api}/git/trees`, {
    token: input.token,
    method: 'POST',
    body: { base_tree: commit.data.tree.sha, tree: newTreeEntries },
    fetchImpl,
  });
  if (!createdTree.data?.sha) throw providerError(502);
  const createdCommit = await githubJson<{ sha: string }>(`${api}/git/commits`, {
    token: input.token,
    method: 'POST',
    body: {
      message: input.commitMessage,
      tree: createdTree.data.sha,
      parents: [input.baseCommit],
      author: { name: 'Arcops', email: 'noreply@arcops.cc', date: input.committedAt },
      committer: { name: 'Arcops', email: 'noreply@arcops.cc', date: input.committedAt },
    },
    fetchImpl,
  });
  if (!createdCommit.data?.sha) throw providerError(502);
  const expectedCommit = createdCommit.data.sha;

  const headRefUrl = `${api}/git/ref/heads/${encodePath(input.branchName)}`;
  const existingHead = await githubJson<{ object?: { sha?: string } }>(headRefUrl, {
    token: input.token,
    fetchImpl,
    acceptedStatuses: [200, 404],
  });
  if (existingHead.status === 200) {
    if (existingHead.data?.object?.sha !== expectedCommit) {
      throw new GithubPublishError(
        'github_branch_conflict',
        409,
        'The deterministic Arcops branch already points to a different commit.',
      );
    }
  } else {
    const baseRef = await githubJson<{ object?: { sha?: string } }>(
      `${api}/git/ref/heads/${encodePath(input.baseBranch)}`,
      { token: input.token, fetchImpl, acceptedStatuses: [200, 404] },
    );
    if (baseRef.status !== 200 || baseRef.data?.object?.sha !== input.baseCommit) {
      throw new GithubPublishError(
        'github_base_branch_moved',
        409,
        'The base branch changed after Agent verification. Run the work again on the new head.',
      );
    }
    const createdRef = await githubJson(`${api}/git/refs`, {
      token: input.token,
      method: 'POST',
      body: { ref: `refs/heads/${input.branchName}`, sha: expectedCommit },
      fetchImpl,
      acceptedStatuses: [201, 422],
    });
    if (createdRef.status === 422) {
      const reconciledRef = await githubJson<{ object?: { sha?: string } }>(headRefUrl, {
        token: input.token,
        fetchImpl,
        acceptedStatuses: [200, 404],
      });
      if (reconciledRef.status !== 200 || reconciledRef.data?.object?.sha !== expectedCommit) {
        throw new GithubPublishError(
          'github_branch_conflict',
          409,
          'GitHub did not create the deterministic Arcops branch.',
        );
      }
    }
  }

  const owner = input.repositoryFullName.split('/')[0]!;
  const pullsQuery = new URLSearchParams({
    state: 'all',
    head: `${owner}:${input.branchName}`,
    base: input.baseBranch,
    per_page: '100',
  });
  const pullsUrl = `${api}/pulls?${pullsQuery}`;
  const findPullRequest = async () => {
    const pulls = await githubJson<GithubPullRequest[]>(pullsUrl, {
      token: input.token,
      fetchImpl,
    });
    return (
      pulls.data?.find(
        (pullRequest) =>
          pullRequest.head?.ref === input.branchName && pullRequest.base?.ref === input.baseBranch,
      ) ?? null
    );
  };
  const existingPullRequest = await findPullRequest();
  if (existingPullRequest) return presentPullRequest(existingPullRequest, expectedCommit);

  const createdPullRequest = await githubJson<GithubPullRequest>(`${api}/pulls`, {
    token: input.token,
    method: 'POST',
    body: {
      title: input.pullRequestTitle,
      head: input.branchName,
      base: input.baseBranch,
      body: input.pullRequestBody,
      draft: true,
    },
    fetchImpl,
    acceptedStatuses: [201, 422],
  });
  if (createdPullRequest.status === 201 && createdPullRequest.data) {
    return presentPullRequest(createdPullRequest.data, expectedCommit);
  }
  const reconciledPullRequest = await findPullRequest();
  if (!reconciledPullRequest) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'GitHub did not create the reviewable pull request.',
    );
  }
  return presentPullRequest(reconciledPullRequest, expectedCommit);
}

type GithubCheckRun = {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
};

type GithubCheckRunsResponse = {
  total_count?: number;
  check_runs?: GithubCheckRun[];
};

type GithubCommitStatusItem = {
  context?: string;
  state?: string;
};

type GithubCombinedStatusResponse = {
  state?: string;
  total_count?: number;
  statuses?: GithubCommitStatusItem[];
};

async function readPullRequest(input: VerifiedGithubPullRequestLookupInput, fetchImpl: FetchLike) {
  const repositoryPath = encodeRepository(input.repositoryFullName);
  return githubJson<GithubPullRequest>(
    `${GITHUB_API}/repos/${repositoryPath}/pulls/${input.pullRequestNumber}`,
    { token: input.token, fetchImpl },
  );
}

function assertReleaseLookupInput(input: VerifiedGithubPullRequestLookupInput): void {
  if (
    !/^\d{1,32}$/.test(input.repositoryId) ||
    !/^[a-f0-9]{40}$/.test(input.changeCommitSha) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input.baseBranch) ||
    !Number.isSafeInteger(input.pullRequestNumber) ||
    input.pullRequestNumber <= 0
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen GitHub release request is invalid.',
    );
  }
}

function assertPullRequestMatchesReleaseInput(
  pullRequest: GithubPullRequest | null | undefined,
  input: VerifiedGithubPullRequestLookupInput,
): asserts pullRequest is GithubPullRequest {
  if (
    !pullRequest ||
    pullRequest.number !== input.pullRequestNumber ||
    pullRequest.head?.sha !== input.changeCommitSha ||
    pullRequest.base?.ref !== input.baseBranch ||
    !pullRequest.html_url
  ) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'The GitHub pull request no longer matches the verified change.',
    );
  }
}

async function reconcileAlreadyMergedPullRequest(
  pullRequest: GithubPullRequest,
  repositoryPath: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<GithubMergeResult> {
  const mergeCommitSha = pullRequest.merge_commit_sha;
  if (!mergeCommitSha || !/^[a-f0-9]{40}$/.test(mergeCommitSha)) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'The merged pull request has no verifiable merge commit.',
    );
  }
  return {
    preMergeBaseSha: await mergeFirstParent(repositoryPath, mergeCommitSha, token, fetchImpl),
    mergeCommitSha,
    pullRequestNumber: pullRequest.number,
    pullRequestUrl: pullRequest.html_url,
  };
}

async function readAllHeadCheckRuns(input: {
  api: string;
  headSha: string;
  pullRequestNumber: number;
  token: string;
  fetchImpl: FetchLike;
}): Promise<GithubCheckRun[]> {
  const checkRuns: GithubCheckRun[] = [];
  let expectedTotal: number | null = null;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page += 1) {
    const response = await githubJson<GithubCheckRunsResponse>(
      `${input.api}/commits/${encodeURIComponent(input.headSha)}/check-runs?filter=latest&per_page=${CHECK_RUNS_PER_PAGE}&page=${page}`,
      {
        token: input.token,
        fetchImpl: input.fetchImpl,
        acceptedStatuses: [200, 401, 403, 404],
      },
    );
    if (response.status === 401 || response.status === 403) {
      throw new GithubPublishError(
        'github_pull_request_checks_unverified',
        409,
        `Refused to merge pull request #${input.pullRequestNumber}: GitHub check runs on commit ${input.headSha} could not be verified (Checks read access is required). Leave the PR open for the normal gated merge path.`,
      );
    }
    if (response.status === 404 || !response.data || !Array.isArray(response.data.check_runs)) {
      throw new GithubPublishError(
        'github_pull_request_checks_unverified',
        409,
        `Refused to merge pull request #${input.pullRequestNumber}: GitHub check runs for commit ${input.headSha} could not be read. Leave the PR open for the normal gated merge path.`,
      );
    }
    if (typeof response.data.total_count === 'number') {
      expectedTotal = response.data.total_count;
    }
    checkRuns.push(...response.data.check_runs);
    if (
      response.data.check_runs.length < CHECK_RUNS_PER_PAGE ||
      (expectedTotal !== null && checkRuns.length >= expectedTotal)
    ) {
      break;
    }
  }
  if (expectedTotal !== null && checkRuns.length < expectedTotal) {
    throw new GithubPublishError(
      'github_pull_request_checks_unverified',
      409,
      `Refused to merge pull request #${input.pullRequestNumber}: GitHub returned more check runs on commit ${input.headSha} than could be verified completely. Leave the PR open for the normal gated merge path.`,
    );
  }
  return checkRuns;
}

// Fail-closed pre-merge gate: requires at least one passing check run or
// commit status on the exact PR head SHA, with zero pending or failed checks.
async function assertPullRequestHeadChecksPassed(input: {
  api: string;
  headSha: string;
  pullRequestNumber: number;
  token: string;
  fetchImpl: FetchLike;
}): Promise<void> {
  const checkRuns = await readAllHeadCheckRuns(input);

  const failedNames: string[] = [];
  const pendingNames: string[] = [];
  let passingCheckRuns = 0;

  for (const run of checkRuns) {
    const name =
      typeof run.name === 'string' && run.name.trim() ? run.name.trim() : 'unnamed check';
    if (run.status !== 'completed') {
      pendingNames.push(name);
      continue;
    }
    if (run.conclusion && CHECK_RUN_PASSING_CONCLUSIONS.has(run.conclusion)) {
      passingCheckRuns += 1;
      continue;
    }
    if (run.conclusion && CHECK_RUN_NEUTRAL_CONCLUSIONS.has(run.conclusion)) {
      continue;
    }
    failedNames.push(run.conclusion ? `${name} (${run.conclusion})` : name);
  }

  const statusResponse = await githubJson<GithubCombinedStatusResponse>(
    `${input.api}/commits/${encodeURIComponent(input.headSha)}/status`,
    {
      token: input.token,
      fetchImpl: input.fetchImpl,
      acceptedStatuses: [200, 401, 403, 404],
    },
  );

  let commitStatusUnreadable = false;
  let passingStatuses = 0;

  if (statusResponse.status === 401 || statusResponse.status === 403) {
    commitStatusUnreadable = true;
  } else if (
    statusResponse.status === 404 ||
    !statusResponse.data ||
    typeof statusResponse.data !== 'object'
  ) {
    throw new GithubPublishError(
      'github_pull_request_checks_unverified',
      409,
      `Refused to merge pull request #${input.pullRequestNumber}: GitHub commit status for ${input.headSha} could not be read. Leave the PR open for the normal gated merge path.`,
    );
  } else {
    const statusItems = Array.isArray(statusResponse.data.statuses)
      ? statusResponse.data.statuses
      : [];
    const statusTotal =
      typeof statusResponse.data.total_count === 'number'
        ? statusResponse.data.total_count
        : statusItems.length;
    const hasCommitStatuses = statusTotal > 0 || statusItems.length > 0;

    if (hasCommitStatuses) {
      let sawFailure = false;
      let sawPending = false;
      for (const item of statusItems) {
        const context =
          typeof item.context === 'string' && item.context.trim()
            ? item.context.trim()
            : 'commit status';
        if (item.state === 'success') continue;
        if (item.state === 'pending') {
          pendingNames.push(context);
          sawPending = true;
          continue;
        }
        failedNames.push(item.state ? `${context} (${item.state})` : context);
        sawFailure = true;
      }

      const combinedState = statusResponse.data.state;
      if (combinedState === 'failure' || combinedState === 'error') {
        if (!sawFailure) failedNames.push(`commit status (${combinedState})`);
      } else if (combinedState === 'pending') {
        if (!sawPending) pendingNames.push('commit status (pending)');
      } else if (combinedState !== 'success') {
        if (!sawFailure) failedNames.push(`commit status (${String(combinedState ?? 'unknown')})`);
      } else if (!sawFailure && !sawPending) {
        passingStatuses = Math.max(statusTotal, statusItems.length);
      }
    }
  }

  if (failedNames.length > 0) {
    const summary = failedNames.slice(0, 5).join(', ');
    throw new GithubPublishError(
      'github_pull_request_checks_failed',
      409,
      `Refused to merge pull request #${input.pullRequestNumber} on commit ${input.headSha}: check(s) did not pass (${summary}). Leave the PR open for the normal gated merge path.`,
    );
  }
  if (pendingNames.length > 0) {
    const summary = pendingNames.slice(0, 5).join(', ');
    throw new GithubPublishError(
      'github_pull_request_checks_pending',
      409,
      `Refused to merge pull request #${input.pullRequestNumber} on commit ${input.headSha}: check(s) are still pending (${summary}). Leave the PR open until checks complete or merge via the normal gated path.`,
    );
  }
  if (passingCheckRuns + passingStatuses === 0) {
    if (commitStatusUnreadable) {
      throw new GithubPublishError(
        'github_pull_request_checks_unverified',
        409,
        `Refused to merge pull request #${input.pullRequestNumber} on commit ${input.headSha}: no passing check runs were found and commit statuses could not be verified. Leave the PR open for the normal gated merge path.`,
      );
    }
    throw new GithubPublishError(
      'github_pull_request_checks_missing',
      409,
      `Refused to merge pull request #${input.pullRequestNumber} on commit ${input.headSha}: no passing check runs or commit statuses were found. Leave the PR open for the normal gated merge path.`,
    );
  }
}

async function markPullRequestReady(
  pullRequestNodeId: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<void> {
  const response = await githubJson<{
    data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } };
    errors?: Array<{ message?: string }>;
  }>(`${GITHUB_API}/graphql`, {
    token,
    method: 'POST',
    body: {
      query: `mutation MarkReady($pullRequestId: ID!) {
        markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
          pullRequest { isDraft }
        }
      }`,
      variables: { pullRequestId: pullRequestNodeId },
    },
    fetchImpl,
  });
  if (
    response.data?.errors?.length ||
    response.data?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false
  ) {
    throw new GithubPublishError(
      'github_pull_request_not_mergeable',
      409,
      'GitHub did not accept this pull request for release review.',
    );
  }
}

async function mergeFirstParent(
  repositoryPath: string,
  mergeCommitSha: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<string> {
  const commit = await githubJson<{ parents?: Array<{ sha?: string }> }>(
    `${GITHUB_API}/repos/${repositoryPath}/git/commits/${mergeCommitSha}`,
    { token, fetchImpl },
  );
  const parent = commit.data?.parents?.[0]?.sha;
  if (!parent || !/^[a-f0-9]{40}$/.test(parent)) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'GitHub did not return a verifiable pre-release commit.',
    );
  }
  return parent;
}

// Inspects a pull request with a read-only token and reconciles its merge
// commit if already merged on GitHub; returns null while still open.
export async function reconcileMergedGithubPullRequest(
  input: VerifiedGithubPullRequestLookupInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubMergeResult | null> {
  assertReleaseLookupInput(input);
  const fetchImpl = options.fetchImpl ?? fetch;
  const repositoryPath = encodeRepository(input.repositoryFullName);
  await assertRepositoryIdentity(input, fetchImpl);
  const pullRequest = (await readPullRequest(input, fetchImpl)).data;
  assertPullRequestMatchesReleaseInput(pullRequest, input);
  if (pullRequest.merged_at) {
    return reconcileAlreadyMergedPullRequest(pullRequest, repositoryPath, input.token, fetchImpl);
  }
  if (pullRequest.state !== 'open') {
    throw new GithubPublishError(
      'github_pull_request_not_mergeable',
      409,
      'The verified pull request is no longer open.',
    );
  }
  return null;
}

// Reconciles an already-merged PR using a read-only token when `checks` read
// permission is absent, and enforces `checks` + release token before merging.
export async function mergeOrReconcileVerifiedGithubPullRequest(
  input: Omit<VerifiedGithubReleaseInput, 'token'> & {
    permissions: Record<string, string | undefined>;
    createReadToken: () => Promise<string>;
    createReleaseToken: () => Promise<string>;
  },
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubMergeResult> {
  const hasChecksPermission =
    input.permissions.checks === 'read' || input.permissions.checks === 'write';
  if (!hasChecksPermission) {
    const readToken = await input.createReadToken();
    const reconciled = await reconcileMergedGithubPullRequest(
      {
        token: readToken,
        repositoryId: input.repositoryId,
        repositoryFullName: input.repositoryFullName,
        baseBranch: input.baseBranch,
        changeCommitSha: input.changeCommitSha,
        pullRequestNumber: input.pullRequestNumber,
      },
      options,
    );
    if (reconciled) return reconciled;
  }
  const releaseToken = await input.createReleaseToken();
  return mergeVerifiedGithubPullRequest({ ...input, token: releaseToken }, options);
}

export async function mergeVerifiedGithubPullRequest(
  input: VerifiedGithubReleaseInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubMergeResult> {
  assertReleaseLookupInput(input);
  if (!input.commitTitle.trim() || input.commitTitle.length > 256) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen GitHub release request is invalid.',
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const repositoryPath = encodeRepository(input.repositoryFullName);
  const api = await assertRepositoryIdentity(input, fetchImpl);

  let pullRequest = (await readPullRequest(input, fetchImpl)).data;
  assertPullRequestMatchesReleaseInput(pullRequest, input);
  if (pullRequest.merged_at) {
    return reconcileAlreadyMergedPullRequest(pullRequest, repositoryPath, input.token, fetchImpl);
  }
  if (pullRequest.state !== 'open') {
    throw new GithubPublishError(
      'github_pull_request_not_mergeable',
      409,
      'The verified pull request is no longer open.',
    );
  }
  if (pullRequest.mergeable === false) {
    throw new GithubPublishError(
      'github_pull_request_not_mergeable',
      409,
      'The verified pull request is not ready to merge.',
    );
  }
  await assertPullRequestHeadChecksPassed({
    api,
    headSha: input.changeCommitSha,
    pullRequestNumber: pullRequest.number,
    token: input.token,
    fetchImpl,
  });
  if (pullRequest.draft === true) {
    if (!pullRequest.node_id) {
      throw new GithubPublishError(
        'github_pull_request_conflict',
        409,
        'The draft pull request has no stable provider identity.',
      );
    }
    await markPullRequestReady(pullRequest.node_id, input.token, fetchImpl);
    pullRequest = (await readPullRequest(input, fetchImpl)).data;
    assertPullRequestMatchesReleaseInput(pullRequest, input);
    if (pullRequest.merged_at) {
      return reconcileAlreadyMergedPullRequest(pullRequest, repositoryPath, input.token, fetchImpl);
    }
    if (pullRequest.state !== 'open') {
      throw new GithubPublishError(
        'github_pull_request_not_mergeable',
        409,
        'The verified pull request is no longer open.',
      );
    }
  }
  if (!pullRequest || pullRequest.draft === true || pullRequest.mergeable === false) {
    throw new GithubPublishError(
      'github_pull_request_not_mergeable',
      409,
      'The verified pull request is not ready to merge.',
    );
  }

  const baseRef = await githubJson<{ object?: { sha?: string } }>(
    `${api}/git/ref/heads/${encodePath(input.baseBranch)}`,
    { token: input.token, fetchImpl },
  );
  const preMergeBaseSha = baseRef.data?.object?.sha;
  if (!preMergeBaseSha || !/^[a-f0-9]{40}$/.test(preMergeBaseSha)) {
    throw new GithubPublishError(
      'github_base_commit_unavailable',
      409,
      'The production branch head cannot be verified before merge.',
    );
  }
  const merged = await githubJson<{ sha?: string; merged?: boolean; message?: string }>(
    `${api}/pulls/${input.pullRequestNumber}/merge`,
    {
      token: input.token,
      method: 'PUT',
      body: {
        sha: input.changeCommitSha,
        merge_method: 'merge',
        commit_title: input.commitTitle,
      },
      acceptedStatuses: [200, 405, 409],
      fetchImpl,
    },
  );
  if (merged.status !== 200 || merged.data?.merged !== true || !merged.data.sha) {
    throw new GithubPublishError(
      'github_pull_request_not_mergeable',
      409,
      'GitHub rejected the release merge. Resolve its review or branch protection requirements, then retry.',
    );
  }
  if (!/^[a-f0-9]{40}$/.test(merged.data.sha)) {
    throw new GithubPublishError(
      'github_pull_request_conflict',
      409,
      'GitHub returned an invalid merge commit.',
    );
  }
  return {
    preMergeBaseSha,
    mergeCommitSha: merged.data.sha,
    pullRequestNumber: pullRequest.number,
    pullRequestUrl: pullRequest.html_url,
  };
}

export async function rollbackVerifiedGithubRelease(
  input: VerifiedGithubRollbackInput,
  options: { fetchImpl?: FetchLike } = {},
): Promise<GithubRollbackResult> {
  if (
    !/^\d{1,32}$/.test(input.repositoryId) ||
    !/^[a-f0-9]{40}$/.test(input.preMergeBaseSha) ||
    !/^[a-f0-9]{40}$/.test(input.mergeCommitSha) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input.baseBranch) ||
    !input.commitTitle.trim() ||
    input.commitTitle.length > 256
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen GitHub rollback request is invalid.',
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const repositoryPath = encodeRepository(input.repositoryFullName);
  const api = `${GITHUB_API}/repos/${repositoryPath}`;
  const repository = await githubJson<{ id: number; full_name: string }>(api, {
    token: input.token,
    fetchImpl,
  });
  if (
    String(repository.data?.id ?? '') !== input.repositoryId ||
    repository.data?.full_name !== input.repositoryFullName
  ) {
    throw new GithubPublishError(
      'github_repository_mismatch',
      409,
      'The GitHub installation no longer resolves to the bound repository.',
    );
  }

  const [mergeCommit, preMergeCommit] = await Promise.all([
    githubJson<{ parents?: Array<{ sha?: string }>; tree?: { sha?: string } }>(
      `${api}/git/commits/${input.mergeCommitSha}`,
      { token: input.token, fetchImpl },
    ),
    githubJson<{ tree?: { sha?: string } }>(`${api}/git/commits/${input.preMergeBaseSha}`, {
      token: input.token,
      fetchImpl,
    }),
  ]);
  const rollbackTreeSha = preMergeCommit.data?.tree?.sha;
  if (mergeCommit.data?.parents?.[0]?.sha !== input.preMergeBaseSha || !rollbackTreeSha) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen rollback point is not the first parent of the released merge.',
    );
  }

  const readBaseHead = () =>
    githubJson<{ object?: { sha?: string } }>(
      `${api}/git/ref/heads/${encodePath(input.baseBranch)}`,
      { token: input.token, fetchImpl },
    );
  const reconcileRollback = async (candidateSha: string | undefined) => {
    if (!candidateSha || !/^[a-f0-9]{40}$/.test(candidateSha)) return null;
    const candidate = await githubJson<{
      parents?: Array<{ sha?: string }>;
      tree?: { sha?: string };
    }>(`${api}/git/commits/${candidateSha}`, { token: input.token, fetchImpl });
    return candidate.data?.parents?.[0]?.sha === input.mergeCommitSha &&
      candidate.data?.tree?.sha === rollbackTreeSha
      ? { rollbackCommitSha: candidateSha }
      : null;
  };

  const head = await readBaseHead();
  const currentHead = head.data?.object?.sha;
  if (currentHead !== input.mergeCommitSha) {
    const replay = await reconcileRollback(currentHead);
    if (replay) return replay;
    throw new GithubPublishError(
      'github_rollback_branch_moved',
      409,
      'The production branch changed after this release. Roll back through the repository review path.',
    );
  }

  const created = await githubJson<{ sha?: string }>(`${api}/git/commits`, {
    token: input.token,
    method: 'POST',
    body: {
      message: input.commitTitle,
      tree: rollbackTreeSha,
      parents: [input.mergeCommitSha],
    },
    fetchImpl,
  });
  const rollbackCommitSha = created.data?.sha;
  if (!rollbackCommitSha || !/^[a-f0-9]{40}$/.test(rollbackCommitSha)) {
    throw new GithubPublishError(
      'github_provider_unavailable',
      502,
      'GitHub did not return a verifiable rollback commit.',
    );
  }
  const updated = await githubJson(`${api}/git/refs/heads/${encodePath(input.baseBranch)}`, {
    token: input.token,
    method: 'PATCH',
    body: { sha: rollbackCommitSha, force: false },
    acceptedStatuses: [200, 422],
    fetchImpl,
  });
  if (updated.status === 200) return { rollbackCommitSha };
  const reconciledHead = await readBaseHead();
  const replay = await reconcileRollback(reconciledHead.data?.object?.sha);
  if (replay) return replay;
  throw new GithubPublishError(
    'github_rollback_branch_moved',
    409,
    'The production branch changed before the rollback commit could be applied.',
  );
}

export async function verifyProductionRelease(
  input: {
    productionUrl: string;
    commitHeader: string;
    expectedCommitSha: string;
  },
  options: { fetchImpl?: FetchLike; lookup?: LookupFn } = {},
): Promise<ProductionReleaseReadback> {
  if (
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(input.commitHeader) ||
    !/^[a-f0-9]{40}$/.test(input.expectedCommitSha)
  ) {
    throw new GithubPublishError(
      'github_publish_invalid_receipt',
      409,
      'The frozen production readback contract is invalid.',
    );
  }
  try {
    await assertDeliveryUrlAllowed(input.productionUrl, {
      allowOwnDomain: true,
      lookup: options.lookup,
    });
  } catch {
    throw new GithubPublishError(
      'production_release_unavailable',
      409,
      'The production readback URL is not a safe public HTTPS target.',
    );
  }
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(input.productionUrl, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      headers: { accept: 'text/plain, text/html;q=0.5' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new GithubPublishError(
      'production_release_unavailable',
      502,
      'The production readback endpoint is temporarily unavailable.',
    );
  }
  const observed = response.headers.get(input.commitHeader)?.trim().toLowerCase() ?? null;
  await response.body?.cancel().catch(() => undefined);
  return {
    httpStatus: response.status,
    observedCommitSha: observed && /^[a-f0-9]{40}$/.test(observed) ? observed : null,
    matches: response.ok && observed === input.expectedCommitSha,
  };
}
