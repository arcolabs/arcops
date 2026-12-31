import { describe, expect, test } from 'bun:test';
import { APIError } from 'better-auth/api';
import { PgDialect } from 'drizzle-orm/pg-core';

// Ensure @/db/client can initialize without wiping the shared module via
// mock.module across sibling Bun test files. All tests below inject deps.
process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test';

const { enforceOrganizationSlugMutation } = await import('@/lib/auth');
const { PLATFORM_ADMIN_ORG_ID_SETTING_KEY } = await import('@/lib/auth-policy');
const { isInviteAdmin } = await import('@/lib/invite-provisioning');
const { createOrg, OrgCreateError } = await import('@/lib/org-admin');
const { provisionWorkspaceForUser } = await import('@/lib/workspace-onboarding');

const dialect = new PgDialect();

function compileSql(query: any): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(query);
}

interface FakeDbState {
  appSettings: Record<string, string | null>;
  users: Array<{ id: string; createdAt: string }>;
  orgs: Array<{ id: string; slug: string; name: string }>;
  members: Array<{ userId: string; orgId: string; role: string }>;
}

function makeFakeExecutor(state: FakeDbState) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];

  const execute = async (query: any) => {
    const compiled = compileSql(query);
    executed.push(compiled);
    const normalized = compiled.sql.replace(/\s+/g, ' ').trim();

    if (normalized.includes('pg_advisory_xact_lock')) {
      return [];
    }

    if (normalized.startsWith('SELECT value FROM app_settings')) {
      const key = String(compiled.params[0]);
      if (key in state.appSettings) {
        return [{ value: state.appSettings[key] }];
      }
      return [];
    }

    if (normalized.startsWith('INSERT INTO app_settings')) {
      const key = String(compiled.params[0]);
      const value = String(compiled.params[1]);
      if (!(key in state.appSettings)) {
        state.appSettings[key] = value;
      }
      return [];
    }

    if (normalized.startsWith('SELECT id FROM "user"')) {
      const sorted = [...state.users].sort((a, b) => {
        const cmp = a.createdAt.localeCompare(b.createdAt);
        return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
      });
      return sorted.slice(0, 1).map((u) => ({ id: u.id }));
    }

    if (normalized.includes('FROM member m INNER JOIN organization o')) {
      const userId = String(compiled.params[0]);
      const slug = String(compiled.params[1]);
      // Mirror Postgres case-sensitive exact match on organization.slug.
      const match = state.members.find((m) => {
        if (m.userId !== userId) return false;
        if (m.role !== 'owner' && m.role !== 'admin') return false;
        const org = state.orgs.find((o) => o.id === m.orgId);
        return org?.slug === slug;
      });
      return match ? [{ role: match.role }] : [];
    }

    if (normalized.startsWith('SELECT m.role FROM member m WHERE')) {
      const userId = String(compiled.params[0]);
      const orgId = String(compiled.params[1]);
      const match = state.members.find(
        (m) =>
          m.userId === userId && m.orgId === orgId && (m.role === 'owner' || m.role === 'admin'),
      );
      return match ? [{ role: match.role }] : [];
    }

    if (normalized.includes('AS "siteCount" FROM member m')) {
      const userId = String(compiled.params[0]);
      return state.members
        .filter((m) => m.userId === userId)
        .map((m) => {
          const org = state.orgs.find((o) => o.id === m.orgId)!;
          return {
            id: org.id,
            name: org.name,
            slug: org.slug,
            logo: null,
            role: m.role,
            siteCount: 0,
          };
        });
    }

    throw new Error(`Unexpected SQL in platform-admin-security test: ${normalized}`);
  };

  return { execute, executed };
}

describe('platform admin security (fail-closed isInviteAdmin)', () => {
  test('never grants platform admin via implicit arco-labs slug when env is unset', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [{ id: 'attacker-user', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [{ id: 'org-squatted', slug: 'arco-labs', name: 'Arco Labs' }],
      members: [{ userId: 'attacker-user', orgId: 'org-squatted', role: 'owner' }],
    };
    const { execute } = makeFakeExecutor(state);

    expect(await isInviteAdmin({ id: 'attacker-user' }, { execute, env: {} })).toBe(false);
    expect(
      await isInviteAdmin({ id: 'attacker-user' }, { execute, env: { INVITE_ADMIN_ORG_SLUG: '' } }),
    ).toBe(false);
    expect(
      await isInviteAdmin(
        { id: 'attacker-user' },
        { execute, env: { INVITE_ADMIN_ORG_SLUG: '   ' } },
      ),
    ).toBe(false);
  });

  test('self-hosted attacker squatting arco-labs is denied while oldest bootstrap user is allowed before lock', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [
        { id: 'first-owner', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'attacker-user', createdAt: '2026-01-02T00:00:00Z' },
      ],
      orgs: [{ id: 'org-squatted', slug: 'arco-labs', name: 'Arco Labs' }],
      members: [{ userId: 'attacker-user', orgId: 'org-squatted', role: 'owner' }],
    };
    const { execute } = makeFakeExecutor(state);
    const env = { ARCOPS_SELF_HOSTED: '1' };

    expect(await isInviteAdmin({ id: 'attacker-user' }, { execute, env })).toBe(false);
    expect(await isInviteAdmin({ id: 'first-owner' }, { execute, env })).toBe(true);
  });

  test('priority (a): ARCOPS_PLATFORM_ADMIN_BA_IDS grants listed BA user IDs directly', async () => {
    const state: FakeDbState = {
      appSettings: { [PLATFORM_ADMIN_ORG_ID_SETTING_KEY]: 'org-locked' },
      users: [],
      orgs: [],
      members: [],
    };
    const { execute, executed } = makeFakeExecutor(state);
    const env = {
      ARCOPS_PLATFORM_ADMIN_BA_IDS: ' admin-1 , admin-2 ',
      PLATFORM_ADMIN_ORG_ID: 'org-other',
    };

    expect(await isInviteAdmin({ id: 'admin-2' }, { execute, env })).toBe(true);
    expect(executed).toHaveLength(0);
    expect(await isInviteAdmin({ id: 'non-admin' }, { execute, env })).toBe(false);
    expect(await isInviteAdmin({ id: '' }, { execute, env })).toBe(false);
  });

  test('priority (b): PLATFORM_ADMIN_ORG_ID pins immutable org UUID and does not fall through', async () => {
    const state: FakeDbState = {
      appSettings: { [PLATFORM_ADMIN_ORG_ID_SETTING_KEY]: 'org-app-setting' },
      users: [{ id: 'first-owner', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [
        { id: 'org-pinned', slug: 'pinned', name: 'Pinned' },
        { id: 'org-app-setting', slug: 'app-setting', name: 'App Setting' },
        { id: 'org-slug', slug: 'arco', name: 'Arco' },
      ],
      members: [
        { userId: 'pinned-owner', orgId: 'org-pinned', role: 'owner' },
        { userId: 'pinned-admin', orgId: 'org-pinned', role: 'admin' },
        { userId: 'pinned-member', orgId: 'org-pinned', role: 'member' },
        { userId: 'setting-owner', orgId: 'org-app-setting', role: 'owner' },
        { userId: 'slug-owner', orgId: 'org-slug', role: 'owner' },
      ],
    };
    const { execute } = makeFakeExecutor(state);
    const env = {
      ARCOPS_SELF_HOSTED: '1',
      PLATFORM_ADMIN_ORG_ID: 'org-pinned',
      INVITE_ADMIN_ORG_SLUG: 'arco',
    };

    expect(await isInviteAdmin({ id: 'pinned-owner' }, { execute, env })).toBe(true);
    expect(await isInviteAdmin({ id: 'pinned-admin' }, { execute, env })).toBe(true);
    expect(await isInviteAdmin({ id: 'pinned-member' }, { execute, env })).toBe(false);
    // Must NOT fall through to app_settings, slug, or self-hosted bootstrap first user.
    expect(await isInviteAdmin({ id: 'setting-owner' }, { execute, env })).toBe(false);
    expect(await isInviteAdmin({ id: 'slug-owner' }, { execute, env })).toBe(false);
    expect(await isInviteAdmin({ id: 'first-owner' }, { execute, env })).toBe(false);
  });

  test('priority (c): persisted app_settings platform_admin_org_id locks admin org without falling through to slug or bootstrap', async () => {
    const state: FakeDbState = {
      appSettings: { [PLATFORM_ADMIN_ORG_ID_SETTING_KEY]: 'org-bootstrap' },
      users: [{ id: 'demoted-first-user', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [
        { id: 'org-bootstrap', slug: 'my-home-ops', name: 'My Home Ops' },
        { id: 'org-slug', slug: 'arco', name: 'Arco' },
      ],
      members: [
        { userId: 'bootstrap-owner', orgId: 'org-bootstrap', role: 'owner' },
        { userId: 'bootstrap-admin', orgId: 'org-bootstrap', role: 'admin' },
        { userId: 'demoted-first-user', orgId: 'org-bootstrap', role: 'member' },
        { userId: 'slug-owner', orgId: 'org-slug', role: 'owner' },
      ],
    };
    const { execute } = makeFakeExecutor(state);
    const env = {
      ARCOPS_SELF_HOSTED: '1',
      INVITE_ADMIN_ORG_SLUG: 'arco',
    };

    expect(await isInviteAdmin({ id: 'bootstrap-owner' }, { execute, env })).toBe(true);
    expect(await isInviteAdmin({ id: 'bootstrap-admin' }, { execute, env })).toBe(true);
    // Once app_settings lock is present, demoted oldest user and slug owner are both denied.
    expect(await isInviteAdmin({ id: 'demoted-first-user' }, { execute, env })).toBe(false);
    expect(await isInviteAdmin({ id: 'slug-owner' }, { execute, env })).toBe(false);
  });

  test('priority (e): explicit non-empty INVITE_ADMIN_ORG_SLUG works (e.g. prod arco) and does not fall back to bootstrap user', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [{ id: 'first-user', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [
        { id: 'org-prod', slug: 'arco', name: 'Arco' },
        { id: 'org-legacy', slug: 'arco-labs', name: 'Arco Labs' },
      ],
      members: [
        { userId: 'prod-owner', orgId: 'org-prod', role: 'owner' },
        { userId: 'prod-admin', orgId: 'org-prod', role: 'admin' },
        { userId: 'prod-member', orgId: 'org-prod', role: 'member' },
        { userId: 'legacy-owner', orgId: 'org-legacy', role: 'owner' },
      ],
    };
    const { execute } = makeFakeExecutor(state);
    const prodEnv = { INVITE_ADMIN_ORG_SLUG: 'arco' };

    expect(await isInviteAdmin({ id: 'prod-owner' }, { execute, env: prodEnv })).toBe(true);
    expect(await isInviteAdmin({ id: 'prod-admin' }, { execute, env: prodEnv })).toBe(true);
    expect(await isInviteAdmin({ id: 'prod-member' }, { execute, env: prodEnv })).toBe(false);
    expect(await isInviteAdmin({ id: 'legacy-owner' }, { execute, env: prodEnv })).toBe(false);

    // Mixed-case trimmed env value still matches normalized slug.
    expect(
      await isInviteAdmin(
        { id: 'prod-owner' },
        { execute, env: { INVITE_ADMIN_ORG_SLUG: ' Arco ' } },
      ),
    ).toBe(true);

    // When INVITE_ADMIN_ORG_SLUG is explicitly set in self-hosted mode, oldest user without org membership is denied.
    expect(
      await isInviteAdmin(
        { id: 'first-user' },
        { execute, env: { ARCOPS_SELF_HOSTED: '1', INVITE_ADMIN_ORG_SLUG: 'arco' } },
      ),
    ).toBe(false);
  });

  test('matches organization.slug case-sensitively (never lower(o.slug)) so mixed-case ARCO cannot hijack prod arco', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [],
      orgs: [
        { id: 'org-prod', slug: 'arco', name: 'Arco' },
        { id: 'org-spoof', slug: 'ARCO', name: 'Spoof' },
      ],
      members: [{ userId: 'attacker', orgId: 'org-spoof', role: 'owner' }],
    };
    const { execute, executed } = makeFakeExecutor(state);

    expect(
      await isInviteAdmin({ id: 'attacker' }, { execute, env: { INVITE_ADMIN_ORG_SLUG: 'arco' } }),
    ).toBe(false);

    const slugQuery = executed.find((q) => q.sql.includes('INNER JOIN organization o'));
    expect(slugQuery).toBeDefined();
    expect(slugQuery!.sql).toContain('o.slug =');
    expect(slugQuery!.sql.toLowerCase()).not.toContain('lower(o.slug)');
  });
});

describe('workspace onboarding self-hosted bootstrap lock', () => {
  test('persists platform_admin_org_id atomically when first self-hosted user creates workspace', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [
        { id: 'user-first', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'user-second', createdAt: '2026-01-02T00:00:00Z' },
      ],
      orgs: [],
      members: [],
    };
    const { execute, executed } = makeFakeExecutor(state);

    const result = await provisionWorkspaceForUser(
      { name: 'My Self Hosted Studio' },
      'user-first',
      null,
      {
        env: { ARCOPS_SELF_HOSTED: '1' },
        transaction: async (fn) => fn({ execute }),
        createOrgFn: async () => ({
          id: 'org-first-uuid',
          name: 'My Self Hosted Studio',
          slug: 'my-self-hosted-studio',
          role: 'owner',
          createdAt: '2026-01-01T00:01:00Z',
        }),
      },
    );

    expect(result.created).toBe(true);
    expect(result.workspace.id).toBe('org-first-uuid');
    expect(state.appSettings[PLATFORM_ADMIN_ORG_ID_SETTING_KEY]).toBe('org-first-uuid');

    const insertCall = executed.find((q) => q.sql.includes('INSERT INTO app_settings'));
    expect(insertCall).toBeDefined();
    expect(insertCall!.sql).toContain('ON CONFLICT (key) DO NOTHING');
    expect(insertCall!.params).toEqual([PLATFORM_ADMIN_ORG_ID_SETTING_KEY, 'org-first-uuid']);
  });

  test('does NOT overwrite an already persisted platform_admin_org_id (ON CONFLICT DO NOTHING)', async () => {
    const state: FakeDbState = {
      appSettings: { [PLATFORM_ADMIN_ORG_ID_SETTING_KEY]: 'org-original-uuid' },
      users: [{ id: 'user-first', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [],
      members: [],
    };
    const { execute } = makeFakeExecutor(state);

    await provisionWorkspaceForUser({ name: 'Second Attempt' }, 'user-first', null, {
      env: { ARCOPS_SELF_HOSTED: '1' },
      transaction: async (fn) => fn({ execute }),
      createOrgFn: async () => ({
        id: 'org-new-uuid',
        name: 'Second Attempt',
        slug: 'second-attempt',
        role: 'owner',
        createdAt: '2026-01-01T00:02:00Z',
      }),
    });

    expect(state.appSettings[PLATFORM_ADMIN_ORG_ID_SETTING_KEY]).toBe('org-original-uuid');
  });

  test('does NOT persist platform_admin_org_id for a non-bootstrap user in self-hosted mode', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [
        { id: 'user-first', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'user-attacker', createdAt: '2026-01-02T00:00:00Z' },
      ],
      orgs: [],
      members: [],
    };
    const { execute, executed } = makeFakeExecutor(state);

    const result = await provisionWorkspaceForUser(
      { name: 'Arco Labs', slug: 'arco-labs' },
      'user-attacker',
      null,
      {
        env: { ARCOPS_SELF_HOSTED: '1' },
        transaction: async (fn) => fn({ execute }),
        createOrgFn: async () => ({
          id: 'org-attacker-uuid',
          name: 'Arco Labs',
          slug: 'arco-labs',
          role: 'owner',
          createdAt: '2026-01-02T00:01:00Z',
        }),
      },
    );

    expect(result.created).toBe(true);
    expect(state.appSettings[PLATFORM_ADMIN_ORG_ID_SETTING_KEY]).toBeUndefined();
    expect(executed.some((q) => q.sql.includes('INSERT INTO app_settings'))).toBe(false);
  });

  test('does NOT persist platform_admin_org_id when ARCOPS_SELF_HOSTED is off (managed cloud)', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [{ id: 'cloud-user-1', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [],
      members: [],
    };
    const { execute, executed } = makeFakeExecutor(state);

    await provisionWorkspaceForUser({ name: 'Cloud Org' }, 'cloud-user-1', null, {
      env: {},
      transaction: async (fn) => fn({ execute }),
      createOrgFn: async () => ({
        id: 'org-cloud-uuid',
        name: 'Cloud Org',
        slug: 'cloud-org',
        role: 'owner',
        createdAt: '2026-01-01T00:01:00Z',
      }),
    });

    expect(state.appSettings[PLATFORM_ADMIN_ORG_ID_SETTING_KEY]).toBeUndefined();
    expect(executed.some((q) => q.sql.includes('INSERT INTO app_settings'))).toBe(false);
  });
});

describe('createOrg reserved admin slug guard', () => {
  test('rejects explicit or derived slug matching INVITE_ADMIN_ORG_SLUG (case-insensitive) with 403 reserved_slug', async () => {
    let called = 0;
    const createOrganization = async (args: {
      body: { name: string; slug: string; userId: string };
    }) => {
      called += 1;
      return {
        id: 'org-id',
        name: args.body.name,
        slug: args.body.slug,
        members: [{ role: 'owner' }],
        createdAt: new Date().toISOString(),
      };
    };

    const env = { INVITE_ADMIN_ORG_SLUG: 'Arco' };

    for (const input of [
      { name: 'Any Name', slug: 'arco' },
      { name: 'Any Name', slug: 'ARCO' },
      { name: 'Arco' },
      { name: '  ARCO!!  ' },
    ]) {
      let caught: unknown;
      try {
        await createOrg(input, 'user-1', { createOrganization, env });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OrgCreateError);
      expect((caught as InstanceType<typeof OrgCreateError>).code).toBe('reserved_slug');
      expect((caught as InstanceType<typeof OrgCreateError>).httpStatus).toBe(403);
    }

    expect(called).toBe(0);
  });

  test('allows non-reserved slugs and allows arco-labs as a normal org when INVITE_ADMIN_ORG_SLUG is unset', async () => {
    const createOrganization = async (args: {
      body: { name: string; slug: string; userId: string };
    }) => ({
      id: `org-${args.body.slug}`,
      name: args.body.name,
      slug: args.body.slug,
      members: [{ role: 'owner' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const normal = await createOrg({ name: 'Customer Org', slug: 'customer-org' }, 'user-1', {
      createOrganization,
      env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
    });
    expect(normal.slug).toBe('customer-org');

    const unprivilegedArcoLabs = await createOrg(
      { name: 'Arco Labs', slug: 'arco-labs' },
      'user-1',
      { createOrganization, env: {} },
    );
    expect(unprivilegedArcoLabs.slug).toBe('arco-labs');
  });

  test('provisionWorkspaceForUser forwards env into default createOrg reserved-slug check', async () => {
    const state: FakeDbState = {
      appSettings: {},
      users: [{ id: 'user-1', createdAt: '2026-01-01T00:00:00Z' }],
      orgs: [],
      members: [],
    };
    const { execute } = makeFakeExecutor(state);

    let caught: unknown;
    try {
      await provisionWorkspaceForUser({ name: 'Arco', slug: 'arco' }, 'user-1', null, {
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
        transaction: async (fn) => fn({ execute }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OrgCreateError);
    expect((caught as InstanceType<typeof OrgCreateError>).code).toBe('reserved_slug');
    expect((caught as InstanceType<typeof OrgCreateError>).httpStatus).toBe(403);
  });
});

describe('Better Auth organizationHooks slug guard (auth.ts)', () => {
  test('beforeUpdateOrganization allows name/logo-only and unchanged-slug updates while blocking actual slug changes and reserved slugs', () => {
    const env = { INVITE_ADMIN_ORG_SLUG: 'arco' };

    for (const slug of ['arco', 'ARCO', ' Arco ']) {
      let caught: unknown;
      try {
        enforceOrganizationSlugMutation('update', slug, { currentSlug: 'customer-org', env });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(APIError);
      expect((caught as APIError).statusCode).toBe(403);
      expect((caught as APIError).body?.code).toBe('RESERVED_SLUG');
    }

    for (const slug of ['renamed-org', 'MixedCase', 'CUSTOMER-ORG', '']) {
      let caught: unknown;
      try {
        enforceOrganizationSlugMutation('update', slug, { currentSlug: 'customer-org', env });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(APIError);
      expect((caught as APIError).statusCode).toBe(403);
      expect((caught as APIError).body?.code).toBe('ORGANIZATION_SLUG_IMMUTABLE');
    }

    // Name/logo-only updates (slug omitted) and updates echoing the org's own unchanged slug stay allowed.
    expect(() =>
      enforceOrganizationSlugMutation('update', undefined, { currentSlug: 'customer-org', env }),
    ).not.toThrow();
    expect(() =>
      enforceOrganizationSlugMutation('update', 'customer-org', {
        currentSlug: 'customer-org',
        env,
      }),
    ).not.toThrow();
    expect(() =>
      enforceOrganizationSlugMutation('update', 'arco', { currentSlug: 'arco', env }),
    ).not.toThrow();
  });

  test('beforeCreateOrganization rejects non-canonical/uppercase and reserved slugs while allowing normal slugs', () => {
    const env = { INVITE_ADMIN_ORG_SLUG: 'arco' };

    let badCase: unknown;
    try {
      enforceOrganizationSlugMutation('create', 'ARCO', { env });
    } catch (err) {
      badCase = err;
    }
    expect(badCase).toBeInstanceOf(APIError);
    expect((badCase as APIError).statusCode).toBe(400);
    expect((badCase as APIError).body?.code).toBe('INVALID_ORG_SLUG');

    let reserved: unknown;
    try {
      enforceOrganizationSlugMutation('create', 'arco', { env });
    } catch (err) {
      reserved = err;
    }
    expect(reserved).toBeInstanceOf(APIError);
    expect((reserved as APIError).statusCode).toBe(403);
    expect((reserved as APIError).body?.code).toBe('RESERVED_SLUG');

    expect(() => enforceOrganizationSlugMutation('create', 'customer-org', { env })).not.toThrow();
  });
});
