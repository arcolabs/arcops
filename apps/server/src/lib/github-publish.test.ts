import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';

import {
  closeVerifiedGithubPullRequest,
  GithubPublishError,
  mergeOrReconcileVerifiedGithubPullRequest,
  mergeVerifiedGithubPullRequest,
  publishVerifiedGithubPatch,
  readGithubBaseHead,
  reconcileMergedGithubPullRequest,
  rollbackVerifiedGithubRelease,
  updateVerifiedGithubPullRequest,
  verifyProductionRelease,
  type VerifiedGithubPatchInput,
} from './github-publish';

const BASE_COMMIT = 'a'.repeat(40);
const PUBLISHED_COMMIT = 'b'.repeat(40);
const MERGE_COMMIT = 'c'.repeat(40);
const ROLLBACK_COMMIT = 'd'.repeat(40);
const PATCH = [
  'diff --git a/content/page.md b/content/page.md',
  'index 1111111..2222222 100644',
  '--- a/content/page.md',
  '+++ b/content/page.md',
  '@@ -1 +1 @@',
  '-old title',
  '+new title',
  '',
].join('\n');
const NEW_PAGE_PATH = 'src/routes/compare/example.tsx';
const NEW_PAGE_PATCH = [
  `diff --git a/${NEW_PAGE_PATH} b/${NEW_PAGE_PATH}`,
  'new file mode 100644',
  'index 0000000..2222222',
  '--- /dev/null',
  `+++ b/${NEW_PAGE_PATH}`,
  '@@ -0,0 +1 @@',
  '+export default function ComparisonPage() { return <main>Arcops comparison</main>; }',
  '',
].join('\n');
const EXEC_PATH = 'scripts/deploy.sh';
const EXEC_PATCH = [
  `diff --git a/${EXEC_PATH} b/${EXEC_PATH}`,
  'new file mode 100755',
  'index 0000000..2222222',
  '--- /dev/null',
  `+++ b/${EXEC_PATH}`,
  '@@ -0,0 +1,2 @@',
  '+#!/bin/sh',
  '+echo deploy',
  '',
].join('\n');
const SYMLINK_PATH = 'link';
const UNSUPPORTED_MODE_PATCH = [
  `diff --git a/${SYMLINK_PATH} b/${SYMLINK_PATH}`,
  'new file mode 120000',
  'index 0000000..cccccccc',
  '--- /dev/null',
  `+++ b/${SYMLINK_PATH}`,
  '@@ -0,0 +1 @@',
  '+target',
  '',
].join('\n');
const MODIFIED_EXEC_PATH = 'scripts/run.sh';
const MODIFIED_EXEC_PATCH = [
  `diff --git a/${MODIFIED_EXEC_PATH} b/${MODIFIED_EXEC_PATH}`,
  'index 1111111..2222222 100755',
  `--- a/${MODIFIED_EXEC_PATH}`,
  `+++ b/${MODIFIED_EXEC_PATH}`,
  '@@ -1 +1,2 @@',
  '-#!/bin/sh',
  '+#!/bin/sh',
  '+echo updated',
  '',
].join('\n');

function input(overrides: Partial<VerifiedGithubPatchInput> = {}): VerifiedGithubPatchInput {
  return {
    token: 'installation-token',
    repositoryId: '42',
    repositoryFullName: 'arcolabs/private-site',
    baseBranch: 'main',
    baseCommit: BASE_COMMIT,
    branchName: 'arcops/gwc_test',
    changedFiles: ['content/page.md'],
    patch: PATCH,
    patchSha256: createHash('sha256').update(PATCH).digest('hex'),
    commitMessage: 'Arcops: improve page metadata',
    pullRequestTitle: 'Improve page metadata',
    pullRequestBody: 'Review the verified Arcops change.',
    committedAt: '2026-08-17T00:00:00.000Z',
    ...overrides,
  };
}

type BaseEntry = { path: string; mode: string; content: string; sha: string };

function githubFixture(
  options: {
    baseHead?: string;
    baseEntries?: BaseEntry[];
    existingPr?: boolean;
  } = {},
) {
  const baseEntries: BaseEntry[] = options.baseEntries ?? [
    { path: 'content/page.md', mode: '100644', content: 'old title\n', sha: 'blob-old' },
  ];
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let branchSha: string | null = options.existingPr ? 'f'.repeat(40) : null;
  let branchName: string | null = options.existingPr ? 'arcops/gwc_test' : null;
  let pullRequest: Record<string, unknown> | null = options.existingPr
    ? {
        number: 17,
        html_url: 'https://github.com/arcolabs/private-site/pull/17',
        state: 'open',
        draft: true,
        merged_at: null,
        head: { ref: branchName, sha: branchSha },
        base: { ref: 'main' },
      }
    : null;
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  const fetchImpl = async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof request === 'string' || request instanceof URL ? request : request.url,
    );
    const method = init?.method ?? 'GET';
    calls.push({
      method,
      path: `${url.pathname}${url.search}`,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    if (method === 'GET' && url.pathname === '/repos/arcolabs/private-site') {
      return json({ id: 42, full_name: 'arcolabs/private-site', owner: { login: 'arcolabs' } });
    }
    if (
      method === 'GET' &&
      (url.pathname === `/repos/arcolabs/private-site/git/commits/${BASE_COMMIT}` ||
        url.pathname === `/repos/arcolabs/private-site/git/commits/${options.baseHead}`)
    ) {
      return json({ sha: options.baseHead ?? BASE_COMMIT, tree: { sha: 'tree-base' } });
    }
    if (method === 'GET' && url.pathname === '/repos/arcolabs/private-site/git/trees/tree-base') {
      return json({
        truncated: false,
        tree: baseEntries.map((entry) => ({
          path: entry.path,
          mode: entry.mode,
          type: 'blob',
          sha: entry.sha,
        })),
      });
    }
    if (method === 'GET' && url.pathname.startsWith('/repos/arcolabs/private-site/contents/')) {
      const entryPath = decodeURIComponent(
        url.pathname.slice('/repos/arcolabs/private-site/contents/'.length),
      );
      const entry = baseEntries.find((e) => e.path === entryPath);
      if (entry) {
        return json({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(entry.content).toString('base64'),
        });
      }
    }
    if (method === 'POST' && url.pathname.endsWith('/git/blobs'))
      return json({ sha: 'blob-new' }, 201);
    if (method === 'POST' && url.pathname.endsWith('/git/trees'))
      return json({ sha: 'tree-new' }, 201);
    if (method === 'POST' && url.pathname.endsWith('/git/commits')) {
      return json({ sha: PUBLISHED_COMMIT }, 201);
    }
    if (method === 'GET' && url.pathname.includes('/git/ref/heads/arcops/')) {
      return branchSha && url.pathname.endsWith(`/git/ref/heads/${branchName}`)
        ? json({ object: { sha: branchSha } })
        : json({ message: 'Not Found' }, 404);
    }
    if (method === 'PATCH' && url.pathname.includes('/git/ref/heads/arcops/')) {
      branchSha = (JSON.parse(String(init?.body)) as { sha: string }).sha;
      if (pullRequest) pullRequest.head = { ref: branchName, sha: branchSha };
      return json({ object: { sha: branchSha } });
    }
    if (method === 'GET' && url.pathname.endsWith('/git/ref/heads/main')) {
      return json({ object: { sha: options.baseHead ?? BASE_COMMIT } });
    }
    if (method === 'POST' && url.pathname.endsWith('/git/refs')) {
      if (branchSha) return json({ message: 'Reference already exists' }, 422);
      branchName = (JSON.parse(String(init?.body)) as { ref: string }).ref.replace(
        /^refs\/heads\//,
        '',
      );
      branchSha = PUBLISHED_COMMIT;
      return json({ ref: 'refs/heads/arcops/gwc_test', object: { sha: branchSha } }, 201);
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls')) {
      return json(pullRequest ? [pullRequest] : []);
    }
    if (method === 'POST' && url.pathname.endsWith('/pulls')) {
      if (pullRequest) return json({ message: 'A pull request already exists' }, 422);
      pullRequest = {
        number: 17,
        html_url: 'https://github.com/arcolabs/private-site/pull/17',
        state: 'open',
        draft: true,
        merged_at: null,
        head: { ref: branchName, sha: PUBLISHED_COMMIT },
        base: { ref: 'main' },
      };
      return json(pullRequest, 201);
    }
    return json({ message: `Unhandled ${method} ${url.pathname}` }, 500);
  };
  return { calls, fetchImpl };
}

describe('verified GitHub patch publishing', () => {
  it('force-pushes the rebased revision to the same PR with current main as parent', async () => {
    const current = 'e'.repeat(40);
    const github = githubFixture({ baseHead: current, existingPr: true });
    const result = await updateVerifiedGithubPullRequest(
      { ...input({ baseCommit: current }), parentCommitSha: current },
      { fetchImpl: github.fetchImpl },
    );
    expect(result.pullRequestNumber).toBe(17);
    expect(
      github.calls.find((call) => call.method === 'POST' && call.path.endsWith('/git/commits'))
        ?.body,
    ).toMatchObject({ parents: [current] });
    expect(
      github.calls.find(
        (call) => call.method === 'PATCH' && call.path.includes('/git/ref/heads/arcops/'),
      )?.body,
    ).toMatchObject({ force: true, sha: PUBLISHED_COMMIT });
    expect(
      github.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/pulls')),
    ).toHaveLength(0);
  });

  it('publishes the final verified bytes with the new main head as the single parent', async () => {
    const current = 'e'.repeat(40);
    const github = githubFixture({ baseHead: current });
    expect(
      await readGithubBaseHead(
        { ...input(), token: 'installation-token' },
        { fetchImpl: github.fetchImpl },
      ),
    ).toBe(current);
    const finalPatch = PATCH.replace('+new title', '+rebased title');
    const result = await publishVerifiedGithubPatch(
      input({
        baseCommit: current,
        patch: finalPatch,
        patchSha256: createHash('sha256').update(finalPatch).digest('hex'),
      }),
      { fetchImpl: github.fetchImpl },
    );
    expect(result.status).toBe('open');
    expect(
      github.calls.find((call) => call.method === 'POST' && call.path.endsWith('/git/commits'))
        ?.body,
    ).toMatchObject({ parents: [current] });
    expect(
      github.calls.find((call) => call.method === 'POST' && call.path.endsWith('/git/blobs'))?.body,
    ).toMatchObject({ content: 'rebased title\n' });
  });

  it('creates one deterministic branch and draft PR, then reconciles the same receipt', async () => {
    const github = githubFixture();

    const first = await publishVerifiedGithubPatch(input(), { fetchImpl: github.fetchImpl });
    const second = await publishVerifiedGithubPatch(input(), { fetchImpl: github.fetchImpl });

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      commitSha: PUBLISHED_COMMIT,
      pullRequestNumber: 17,
      pullRequestUrl: 'https://github.com/arcolabs/private-site/pull/17',
      status: 'open',
      draft: true,
    });
    expect(
      github.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/git/refs')),
    ).toHaveLength(1);
    expect(
      github.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/pulls')),
    ).toHaveLength(1);
  });

  it('publishes one verified new file without reading a nonexistent base file', async () => {
    const github = githubFixture();
    const result = await publishVerifiedGithubPatch(
      input({
        changedFiles: [NEW_PAGE_PATH],
        patch: NEW_PAGE_PATCH,
        patchSha256: createHash('sha256').update(NEW_PAGE_PATCH).digest('hex'),
        branchName: 'arcops/gwc_new_page',
      }),
      { fetchImpl: github.fetchImpl },
    );

    expect(result).toMatchObject({ status: 'open', draft: true });
    expect(
      github.calls.some(
        (call) => call.method === 'GET' && call.path.includes(`/contents/${NEW_PAGE_PATH}`),
      ),
    ).toBe(false);
    expect(
      github.calls.find((call) => call.method === 'POST' && call.path.endsWith('/git/trees'))?.body,
    ).toMatchObject({
      tree: [{ path: NEW_PAGE_PATH, mode: '100644', type: 'blob', sha: 'blob-new' }],
    });
  });

  it('preserves the executable mode declared in a `new file mode 100755` header', async () => {
    const github = githubFixture();
    const result = await publishVerifiedGithubPatch(
      input({
        changedFiles: [EXEC_PATH],
        patch: EXEC_PATCH,
        patchSha256: createHash('sha256').update(EXEC_PATCH).digest('hex'),
        branchName: 'arcops/gwc_exec',
      }),
      { fetchImpl: github.fetchImpl },
    );

    expect(result).toMatchObject({ status: 'open', draft: true });
    expect(
      github.calls.some(
        (call) => call.method === 'GET' && call.path.includes(`/contents/${EXEC_PATH}`),
      ),
    ).toBe(false);
    const treesCall = github.calls.find(
      (call) => call.method === 'POST' && call.path.endsWith('/git/trees'),
    );
    expect(treesCall?.body).toMatchObject({
      tree: [{ path: EXEC_PATH, mode: '100755', type: 'blob', sha: 'blob-new' }],
    });
  });

  it('keeps the base-tree mode when modifying an existing executable file', async () => {
    const github = githubFixture({
      baseEntries: [
        {
          path: MODIFIED_EXEC_PATH,
          mode: '100755',
          content: '#!/bin/sh\n',
          sha: 'blob-exec-old',
        },
      ],
    });
    await publishVerifiedGithubPatch(
      input({
        changedFiles: [MODIFIED_EXEC_PATH],
        patch: MODIFIED_EXEC_PATCH,
        patchSha256: createHash('sha256').update(MODIFIED_EXEC_PATCH).digest('hex'),
        branchName: 'arcops/gwc_modified_exec',
      }),
      { fetchImpl: github.fetchImpl },
    );

    const treesCall = github.calls.find(
      (call) => call.method === 'POST' && call.path.endsWith('/git/trees'),
    );
    expect(treesCall?.body).toMatchObject({
      tree: [{ path: MODIFIED_EXEC_PATH, mode: '100755', type: 'blob', sha: 'blob-new' }],
    });
  });

  it('rejects a new file whose declared mode is not on the reviewable allowlist', async () => {
    const github = githubFixture();
    await expect(
      publishVerifiedGithubPatch(
        input({
          changedFiles: [SYMLINK_PATH],
          patch: UNSUPPORTED_MODE_PATCH,
          patchSha256: createHash('sha256').update(UNSUPPORTED_MODE_PATCH).digest('hex'),
          branchName: 'arcops/gwc_symlink',
        }),
        { fetchImpl: github.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'github_publish_unsupported_patch' });
    expect(
      github.calls.some((call) => call.method === 'POST' && call.path.endsWith('/git/trees')),
    ).toBe(false);
  });

  it('fails closed when the base branch moved before the deterministic branch exists', async () => {
    const github = githubFixture({ baseHead: 'c'.repeat(40) });

    await expect(
      publishVerifiedGithubPatch(input(), { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_base_branch_moved' });
    expect(
      github.calls.some((call) => call.method === 'POST' && call.path.endsWith('/git/refs')),
    ).toBe(false);
  });

  it('rejects a patch whose file set differs from the verified receipt', async () => {
    const github = githubFixture();

    await expect(
      publishVerifiedGithubPatch(input({ changedFiles: ['content/other.md'] }), {
        fetchImpl: github.fetchImpl,
      }),
    ).rejects.toBeInstanceOf(GithubPublishError);
    expect(github.calls).toHaveLength(0);
  });
});

describe('verified GitHub pull request cancellation', () => {
  function closeFixture(options: { merged?: boolean; closed?: boolean } = {}) {
    const calls: Array<{ method: string; path: string }> = [];
    let closed = options.closed === true;
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const pullRequest = () => ({
      number: 17,
      html_url: 'https://github.com/arcolabs/private-site/pull/17',
      state: closed || options.merged ? 'closed' : 'open',
      draft: true,
      merged_at: options.merged ? '2026-08-21T00:00:00.000Z' : null,
      head: { ref: 'arcops/gwc_test', sha: PUBLISHED_COMMIT },
      base: { ref: 'main' },
    });
    const fetchImpl = async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof request === 'string' || request instanceof URL ? request : request.url,
      );
      const method = init?.method ?? 'GET';
      calls.push({ method, path: url.pathname });
      if (method === 'GET' && url.pathname === '/repos/arcolabs/private-site') {
        return json({ id: 42, full_name: 'arcolabs/private-site' });
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/17')) return json(pullRequest());
      if (method === 'PATCH' && url.pathname.endsWith('/pulls/17')) {
        closed = true;
        return json(pullRequest());
      }
      return json({ message: `Unhandled ${method} ${url.pathname}` }, 500);
    };
    return { calls, fetchImpl };
  }

  const closeInput = {
    token: 'installation-token',
    repositoryId: '42',
    repositoryFullName: 'arcolabs/private-site',
    pullRequestNumber: 17,
    expectedHeadCommitSha: PUBLISHED_COMMIT,
  };

  it('closes the exact frozen pull request and reconciles a replay', async () => {
    const github = closeFixture();

    const first = await closeVerifiedGithubPullRequest(closeInput, { fetchImpl: github.fetchImpl });
    const replay = await closeVerifiedGithubPullRequest(closeInput, {
      fetchImpl: github.fetchImpl,
    });

    expect(first.status).toBe('closed');
    expect(replay).toEqual(first);
    expect(github.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('refuses to cancel a pull request that has already merged', async () => {
    const github = closeFixture({ merged: true });

    await expect(
      closeVerifiedGithubPullRequest(closeInput, { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_conflict' });
    expect(github.calls.some((call) => call.method === 'PATCH')).toBe(false);
  });
});

describe('verified GitHub production release', () => {
  type ReleaseFixtureOptions = {
    draft?: boolean;
    merged?: boolean;
    mergeable?: boolean;
    checkRunsStatus?: number;
    checkRunsPages?: Array<{
      total_count?: number;
      check_runs: Array<{ name?: string; status?: string; conclusion?: string | null }>;
    }>;
    commitStatusCode?: number;
    commitStatusBody?: {
      state?: string;
      total_count?: number;
      statuses?: Array<{ context?: string; state?: string }>;
    };
  };

  function releaseFixture(options: ReleaseFixtureOptions = {}) {
    const calls: Array<{ method: string; path: string }> = [];
    let draft = options.draft ?? true;
    let merged = options.merged ?? false;
    const checkRunsPages = options.checkRunsPages ?? [
      {
        total_count: 1,
        check_runs: [{ name: 'ci / test', status: 'completed', conclusion: 'success' }],
      },
    ];
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const pullRequest = () => ({
      node_id: 'PR_node_17',
      number: 17,
      html_url: 'https://github.com/arcolabs/private-site/pull/17',
      state: merged ? 'closed' : 'open',
      draft,
      merged_at: merged ? '2026-08-21T00:00:00.000Z' : null,
      merge_commit_sha: merged ? MERGE_COMMIT : null,
      mergeable: options.mergeable ?? true,
      head: { ref: 'arcops/gwc_test', sha: PUBLISHED_COMMIT },
      base: { ref: 'main' },
    });
    const fetchImpl = async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof request === 'string' || request instanceof URL ? request : request.url,
      );
      const method = init?.method ?? 'GET';
      calls.push({ method, path: `${url.pathname}${url.search}` });
      if (method === 'GET' && url.pathname === '/repos/arcolabs/private-site') {
        return json({ id: 42, full_name: 'arcolabs/private-site' });
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/17')) return json(pullRequest());
      if (
        method === 'GET' &&
        url.pathname === `/repos/arcolabs/private-site/commits/${PUBLISHED_COMMIT}/check-runs`
      ) {
        if (options.checkRunsStatus && options.checkRunsStatus !== 200) {
          return json({ message: 'Forbidden' }, options.checkRunsStatus);
        }
        const page = Number(url.searchParams.get('page') ?? '1');
        return json(checkRunsPages[page - 1] ?? { total_count: 0, check_runs: [] });
      }
      if (
        method === 'GET' &&
        url.pathname === `/repos/arcolabs/private-site/commits/${PUBLISHED_COMMIT}/status`
      ) {
        if (options.commitStatusCode && options.commitStatusCode !== 200) {
          return json({ message: 'Forbidden' }, options.commitStatusCode);
        }
        return json(
          options.commitStatusBody ?? {
            state: 'pending',
            total_count: 0,
            statuses: [],
          },
        );
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        draft = false;
        return json({
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        });
      }
      if (method === 'GET' && url.pathname.endsWith('/git/ref/heads/main')) {
        return json({ object: { sha: BASE_COMMIT } });
      }
      if (method === 'PUT' && url.pathname.endsWith('/pulls/17/merge')) {
        merged = true;
        return json({
          sha: MERGE_COMMIT,
          merged: true,
          message: 'Pull Request successfully merged',
        });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${MERGE_COMMIT}`)) {
        return json({ parents: [{ sha: BASE_COMMIT }, { sha: PUBLISHED_COMMIT }] });
      }
      return json({ message: `Unhandled ${method} ${url.pathname}` }, 500);
    };
    return { calls, fetchImpl };
  }

  const releaseInput = {
    token: 'installation-token',
    repositoryId: '42',
    repositoryFullName: 'arcolabs/private-site',
    baseBranch: 'main',
    changeCommitSha: PUBLISHED_COMMIT,
    pullRequestNumber: 17,
    commitTitle: 'Arcops release: improve page metadata',
  };

  it('marks the exact draft ready, merges it, and reconciles the same merge', async () => {
    const github = releaseFixture();
    const first = await mergeVerifiedGithubPullRequest(releaseInput, {
      fetchImpl: github.fetchImpl,
    });
    const replay = await mergeVerifiedGithubPullRequest(releaseInput, {
      fetchImpl: github.fetchImpl,
    });

    expect(first).toEqual(replay);
    expect(first).toMatchObject({
      preMergeBaseSha: BASE_COMMIT,
      mergeCommitSha: MERGE_COMMIT,
      pullRequestNumber: 17,
    });
    expect(
      github.calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path.startsWith(
            `/repos/arcolabs/private-site/commits/${PUBLISHED_COMMIT}/check-runs`,
          ),
      ),
    ).toBe(true);
    expect(
      github.calls.filter((call) => call.method === 'POST' && call.path === '/graphql'),
    ).toHaveLength(1);
    expect(
      github.calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/merge')),
    ).toHaveLength(1);
  });

  it('merges when passing check runs are paired with skipped or neutral check runs', async () => {
    const github = releaseFixture({
      draft: false,
      checkRunsPages: [
        {
          total_count: 3,
          check_runs: [
            { name: 'typecheck', status: 'completed', conclusion: 'success' },
            { name: 'docs-only', status: 'completed', conclusion: 'skipped' },
            { name: 'advisory', status: 'completed', conclusion: 'neutral' },
          ],
        },
      ],
    });
    const result = await mergeVerifiedGithubPullRequest(releaseInput, {
      fetchImpl: github.fetchImpl,
    });
    expect(result.mergeCommitSha).toBe(MERGE_COMMIT);
    expect(
      github.calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/merge')),
    ).toHaveLength(1);
  });

  it('merges when zero check runs exist but a commit status is green', async () => {
    const github = releaseFixture({
      draft: false,
      checkRunsPages: [{ total_count: 0, check_runs: [] }],
      commitStatusBody: {
        state: 'success',
        total_count: 1,
        statuses: [{ context: 'ci/gate', state: 'success' }],
      },
    });
    const result = await mergeVerifiedGithubPullRequest(releaseInput, {
      fetchImpl: github.fetchImpl,
    });
    expect(result.mergeCommitSha).toBe(MERGE_COMMIT);
  });

  it('merges when check runs pass even if legacy commit status endpoint returns 403', async () => {
    const github = releaseFixture({
      draft: false,
      commitStatusCode: 403,
    });
    const result = await mergeVerifiedGithubPullRequest(releaseInput, {
      fetchImpl: github.fetchImpl,
    });
    expect(result.mergeCommitSha).toBe(MERGE_COMMIT);
  });

  it('refuses to merge and leaves PR open when check runs and commit statuses are missing (zero checks)', async () => {
    const github = releaseFixture({
      checkRunsPages: [{ total_count: 0, check_runs: [] }],
      commitStatusBody: { state: 'pending', total_count: 0, statuses: [] },
    });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({
      code: 'github_pull_request_checks_missing',
      httpStatus: 409,
    });
    expect(github.calls.some((call) => call.method === 'POST' && call.path === '/graphql')).toBe(
      false,
    );
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('refuses to merge when checks are only skipped or neutral with zero passing checks', async () => {
    const github = releaseFixture({
      checkRunsPages: [
        {
          total_count: 2,
          check_runs: [
            { name: 'conditional-job', status: 'completed', conclusion: 'skipped' },
            { name: 'informational', status: 'completed', conclusion: 'neutral' },
          ],
        },
      ],
    });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_missing' });
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('refuses to merge and leaves PR open when any check run has failed or timed out', async () => {
    for (const conclusion of ['failure', 'timed_out', 'cancelled', 'action_required', 'stale']) {
      const github = releaseFixture({
        checkRunsPages: [
          {
            total_count: 2,
            check_runs: [
              { name: 'lint', status: 'completed', conclusion: 'success' },
              { name: 'typecheck', status: 'completed', conclusion },
            ],
          },
        ],
      });
      await expect(
        mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
      ).rejects.toMatchObject({
        code: 'github_pull_request_checks_failed',
        httpStatus: 409,
      });
      expect(github.calls.some((call) => call.method === 'POST' && call.path === '/graphql')).toBe(
        false,
      );
      expect(
        github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge')),
      ).toBe(false);
    }
  });

  it('refuses to merge and leaves PR open when any check run is pending or in progress', async () => {
    for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
      const github = releaseFixture({
        checkRunsPages: [
          {
            total_count: 2,
            check_runs: [
              { name: 'lint', status: 'completed', conclusion: 'success' },
              { name: 'test', status, conclusion: null },
            ],
          },
        ],
      });
      await expect(
        mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
      ).rejects.toMatchObject({
        code: 'github_pull_request_checks_pending',
        httpStatus: 409,
      });
      expect(github.calls.some((call) => call.method === 'POST' && call.path === '/graphql')).toBe(
        false,
      );
      expect(
        github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge')),
      ).toBe(false);
    }
  });

  it('refuses to merge when a commit status is failing or pending even if check runs passed', async () => {
    const failingStatus = releaseFixture({
      commitStatusBody: {
        state: 'failure',
        total_count: 1,
        statuses: [{ context: 'ci/deterministic-gate', state: 'failure' }],
      },
    });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: failingStatus.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_failed' });
    expect(
      failingStatus.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge')),
    ).toBe(false);

    const pendingStatus = releaseFixture({
      commitStatusBody: {
        state: 'pending',
        total_count: 1,
        statuses: [{ context: 'ci/deterministic-gate', state: 'pending' }],
      },
    });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: pendingStatus.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_pending' });
    expect(
      pendingStatus.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge')),
    ).toBe(false);
  });

  it('refuses to merge when check runs cannot be verified due to missing Checks permission (403)', async () => {
    const github = releaseFixture({
      checkRunsStatus: 403,
      commitStatusBody: {
        state: 'success',
        total_count: 1,
        statuses: [{ context: 'ci/gate', state: 'success' }],
      },
    });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_unverified' });
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('checks all paginated check-run pages and blocks on a failure on page 2', async () => {
    const page1Runs = Array.from({ length: 100 }, (_, index) => ({
      name: `check-${index}`,
      status: 'completed',
      conclusion: 'success',
    }));
    const github = releaseFixture({
      checkRunsPages: [
        { total_count: 101, check_runs: page1Runs },
        {
          total_count: 101,
          check_runs: [{ name: 'typecheck', status: 'completed', conclusion: 'failure' }],
        },
      ],
    });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_failed' });
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('fails before merge when GitHub reports a conflict', async () => {
    const github = releaseFixture({ mergeable: false });
    await expect(
      mergeVerifiedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
    ).rejects.toMatchObject({ code: 'github_pull_request_not_mergeable' });
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('reconciles an already-merged PR without Checks permission using a read-only token', async () => {
    const github = releaseFixture({ merged: true, draft: false, checkRunsStatus: 403 });
    let readTokens = 0;
    let releaseTokens = 0;

    const result = await mergeOrReconcileVerifiedGithubPullRequest(
      {
        ...releaseInput,
        permissions: { contents: 'write', pull_requests: 'write' },
        createReadToken: async () => {
          readTokens += 1;
          return 'read-only-pr-token';
        },
        createReleaseToken: async () => {
          releaseTokens += 1;
          throw new Error('should not mint release write token for an already-merged PR');
        },
      },
      { fetchImpl: github.fetchImpl },
    );

    expect(result).toEqual({
      preMergeBaseSha: BASE_COMMIT,
      mergeCommitSha: MERGE_COMMIT,
      pullRequestNumber: 17,
      pullRequestUrl: 'https://github.com/arcolabs/private-site/pull/17',
    });
    expect(readTokens).toBe(1);
    expect(releaseTokens).toBe(0);
    expect(github.calls.some((call) => call.path.includes('/check-runs'))).toBe(false);
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('keeps an open PR fail-closed when Checks permission is missing (both token mint and 403 check-runs)', async () => {
    const github = releaseFixture({ merged: false, draft: true, checkRunsStatus: 403 });
    expect(
      await reconcileMergedGithubPullRequest(releaseInput, { fetchImpl: github.fetchImpl }),
    ).toBeNull();

    await expect(
      mergeOrReconcileVerifiedGithubPullRequest(
        {
          ...releaseInput,
          permissions: { contents: 'write', pull_requests: 'write' },
          createReadToken: async () => 'read-only-pr-token',
          createReleaseToken: async () => {
            throw new GithubPublishError(
              'github_pull_request_checks_unverified',
              409,
              'Checks read access required before auto-merging.',
            );
          },
        },
        { fetchImpl: github.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_unverified', httpStatus: 409 });

    await expect(
      mergeOrReconcileVerifiedGithubPullRequest(
        {
          ...releaseInput,
          permissions: { contents: 'write', pull_requests: 'write', checks: 'read' },
          createReadToken: async () => 'read-only-pr-token',
          createReleaseToken: async () => 'token-lacking-checks',
        },
        { fetchImpl: github.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'github_pull_request_checks_unverified', httpStatus: 409 });

    expect(github.calls.some((call) => call.method === 'POST' && call.path === '/graphql')).toBe(
      false,
    );
    expect(github.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/merge'))).toBe(
      false,
    );
  });

  it('accepts only an exact production commit header', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const matching = await verifyProductionRelease(
      {
        productionUrl: 'https://product.example/healthz',
        commitHeader: 'x-release-commit',
        expectedCommitSha: MERGE_COMMIT,
      },
      {
        lookup,
        fetchImpl: async () =>
          new Response('ok', {
            status: 200,
            headers: { 'x-release-commit': MERGE_COMMIT },
          }),
      },
    );
    const stale = await verifyProductionRelease(
      {
        productionUrl: 'https://product.example/healthz',
        commitHeader: 'x-release-commit',
        expectedCommitSha: MERGE_COMMIT,
      },
      {
        lookup,
        fetchImpl: async () =>
          new Response('ok', {
            status: 200,
            headers: { 'x-release-commit': BASE_COMMIT },
          }),
      },
    );

    expect(matching).toEqual({ httpStatus: 200, observedCommitSha: MERGE_COMMIT, matches: true });
    expect(stale).toEqual({ httpStatus: 200, observedCommitSha: BASE_COMMIT, matches: false });
  });

  it('creates a non-forced rollback only while the released merge is still branch head', async () => {
    const calls: Array<{ method: string; path: string }> = [];
    let head = MERGE_COMMIT;
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const fetchImpl = async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof request === 'string' || request instanceof URL ? request : request.url,
      );
      const method = init?.method ?? 'GET';
      calls.push({ method, path: url.pathname });
      if (method === 'GET' && url.pathname === '/repos/arcolabs/private-site') {
        return json({ id: 42, full_name: 'arcolabs/private-site' });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${MERGE_COMMIT}`)) {
        return json({
          parents: [{ sha: BASE_COMMIT }, { sha: PUBLISHED_COMMIT }],
          tree: { sha: 'tree-release' },
        });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${BASE_COMMIT}`)) {
        return json({ parents: [], tree: { sha: 'tree-base' } });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${ROLLBACK_COMMIT}`)) {
        return json({ parents: [{ sha: MERGE_COMMIT }], tree: { sha: 'tree-base' } });
      }
      if (method === 'GET' && url.pathname.endsWith('/git/ref/heads/main')) {
        return json({ object: { sha: head } });
      }
      if (method === 'POST' && url.pathname.endsWith('/git/commits')) {
        return json({ sha: ROLLBACK_COMMIT }, 201);
      }
      if (method === 'PATCH' && url.pathname.endsWith('/git/refs/heads/main')) {
        head = ROLLBACK_COMMIT;
        return json({ object: { sha: head } });
      }
      return json({ message: `Unhandled ${method} ${url.pathname}` }, 500);
    };
    const rollbackInput = {
      token: 'installation-token',
      repositoryId: '42',
      repositoryFullName: 'arcolabs/private-site',
      baseBranch: 'main',
      preMergeBaseSha: BASE_COMMIT,
      mergeCommitSha: MERGE_COMMIT,
      commitTitle: 'Revert Arcops release',
    };

    const first = await rollbackVerifiedGithubRelease(rollbackInput, { fetchImpl });
    const replay = await rollbackVerifiedGithubRelease(rollbackInput, { fetchImpl });

    expect(first).toEqual({ rollbackCommitSha: ROLLBACK_COMMIT });
    expect(replay).toEqual(first);
    expect(
      calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('/git/refs/heads/main')),
    ).toHaveLength(1);
  });

  it('fails closed when a later commit moved the production branch', async () => {
    const laterCommit = 'e'.repeat(40);
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const fetchImpl = async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof request === 'string' || request instanceof URL ? request : request.url,
      );
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.pathname === '/repos/arcolabs/private-site') {
        return json({ id: 42, full_name: 'arcolabs/private-site' });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${MERGE_COMMIT}`)) {
        return json({ parents: [{ sha: BASE_COMMIT }], tree: { sha: 'tree-release' } });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${BASE_COMMIT}`)) {
        return json({ tree: { sha: 'tree-base' } });
      }
      if (method === 'GET' && url.pathname.endsWith('/git/ref/heads/main')) {
        return json({ object: { sha: laterCommit } });
      }
      if (method === 'GET' && url.pathname.endsWith(`/git/commits/${laterCommit}`)) {
        return json({ parents: [{ sha: MERGE_COMMIT }], tree: { sha: 'tree-later' } });
      }
      return json({ message: `Unhandled ${method} ${url.pathname}` }, 500);
    };

    await expect(
      rollbackVerifiedGithubRelease(
        {
          token: 'installation-token',
          repositoryId: '42',
          repositoryFullName: 'arcolabs/private-site',
          baseBranch: 'main',
          preMergeBaseSha: BASE_COMMIT,
          mergeCommitSha: MERGE_COMMIT,
          commitTitle: 'Revert Arcops release',
        },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'github_rollback_branch_moved' });
  });
});
