import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
mock.module('@/db/client', () => ({ db: {} }));
const realTenant = await import('@/lib/db/tenant');
const { TenantDB: RealTenantDB } = realTenant;

const behavior = {
  actor: { actor: 'browser:ba-user:admin', role: 'admin' } as any,
  source: {
    site_id: 7,
    repository_url: 'https://github.com/acme/site.git',
    release_contract: null as any,
  },
  binding: {
    bindingStatus: 'active',
    installationStatus: 'active',
    repositoryHtmlUrl: 'https://github.com/acme/site',
  } as any,
  crossOrg: false,
  setCalls: [] as unknown[],
  auditCalls: [] as unknown[],
};

class FakeTenantError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

mock.module('@/lib/db/tenant', () => ({
  ...realTenant,
  TenantDB: RealTenantDB,
  withTenant: async (req: any, res: any, callback: (tdb: any) => unknown) => {
    try {
      return await callback({
        orgId: 'org-1',
        assertSiteInOrg: async () => {
          if (behavior.crossOrg) throw new FakeTenantError(404, 'not_found', 'Site not found.');
        },
        getSiteGitSource: async () => behavior.source,
        setSiteGitReleaseContract: async (_siteId: number, input: unknown) => {
          behavior.setCalls.push(input);
          behavior.source.release_contract = {
            schemaVersion: 1,
            mode: 'github_merge',
            productionUrl: (input as any).production_url,
            commitHeader: (input as any).commit_header,
          };
          return behavior.source;
        },
      });
    } catch (error) {
      const typed = error as FakeTenantError;
      return res.status(typed.httpStatus).json({
        error: { code: typed.code, message: typed.message },
      });
    }
  },
}));
mock.module('@/lib/org-admin', () => ({
  requireCurrentOrgAdminActor: async () => behavior.actor,
  workspaceAdminRequired: (res: any) =>
    res.status(403).json({
      error: {
        code: 'workspace_admin_required',
        message: 'Workspace owner or admin access is required.',
      },
    }),
}));
mock.module('@/lib/github-app', () => ({
  getGithubSiteState: async () => behavior.binding,
}));
mock.module('@/lib/audit', () => ({
  logAudit: async (input: unknown) => {
    behavior.auditCalls.push(input);
  },
}));
mock.module('@/lib/withAuthOrToken', () => ({
  withAuthOrToken: (handler: unknown) => handler,
}));

const { releaseContractHandler } =
  await import('@/routes/api/sites/$id/source-mapping/release-contract');
const { runNextHandler } = await import('@/server/next-shim');

async function invoke(body: unknown, method = 'POST') {
  const request = new Request('http://localhost/api/sites/7/source-mapping/release-contract', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = await runNextHandler(
    async (req: any, res: any) => {
      req.user = { userId: 17, email: 'admin@example.test' };
      req.org = { orgId: 'org-1', source: 'session' };
      return releaseContractHandler(req, res);
    },
    request,
    { id: '7' },
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

afterAll(() => {
  mock.module('@/lib/db/tenant', () => realTenant);
});

beforeEach(() => {
  behavior.actor = { actor: 'browser:ba-user:admin', role: 'admin' };
  behavior.source.release_contract = null;
  behavior.crossOrg = false;
  behavior.setCalls.length = 0;
  behavior.auditCalls.length = 0;
});

describe('POST /api/sites/:id/source-mapping/release-contract', () => {
  test('sets a missing contract and records the actor/time audit payload', async () => {
    const result = await invoke({
      schema_version: 1,
      mode: 'github_merge',
      production_url: 'https://example.test/healthz',
      commit_header: 'X-Release-Commit',
    });
    expect(result.status).toBe(200);
    expect(result.body.source.release_contract).toEqual({
      schemaVersion: 1,
      mode: 'github_merge',
      productionUrl: 'https://example.test/healthz',
      commitHeader: 'x-release-commit',
    });
    expect(behavior.setCalls).toHaveLength(1);
    expect(behavior.auditCalls[0]).toMatchObject({
      action: 'site.git_release_contract_updated',
      siteId: 7,
    });
    expect((behavior.auditCalls[0] as any).metadata.changed_at).toEqual(expect.any(String));
  });

  test('refuses invalid input with a typed error code', async () => {
    const result = await invoke({
      schema_version: 2,
      mode: 'commit_header',
      production_url: 'https://example.test/healthz',
      commit_header: '',
    });
    expect(result.status).toBe(422);
    expect(result.body.error.code).toBe('invalid_release_contract');
    expect(behavior.setCalls).toHaveLength(0);
  });

  test('refuses non-admin and cross-org callers', async () => {
    behavior.actor = null;
    expect(
      (
        await invoke({
          schema_version: 1,
          mode: 'github_merge',
          production_url: 'https://example.test/healthz',
          commit_header: 'x-release-commit',
        })
      ).status,
    ).toBe(403);

    behavior.actor = { actor: 'browser:ba-user:admin', role: 'admin' };
    behavior.crossOrg = true;
    const crossOrg = await invoke({
      schema_version: 1,
      mode: 'github_merge',
      production_url: 'https://example.test/healthz',
      commit_header: 'x-release-commit',
    });
    expect(crossOrg.status).toBe(404);
    expect(crossOrg.body.error.code).toBe('not_found');
    expect(behavior.setCalls).toHaveLength(0);
  });
});
