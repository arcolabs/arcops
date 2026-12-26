import { describe, expect, test } from 'bun:test';
import {
  canDispatchFixIssueToRuntime,
  canUpdateRuntimeDispatchPolicy,
  normalizeAllowedDispatcherUserIds,
  normalizeDispatchPolicy,
} from '@/lib/agent-runtime-permissions';
import { workspaceRuntimePolicyHandler } from '@/routes/api/workspace/agent-runtimes/$runtimeId/policy';

function makeMockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 0,
    body: null,
    headers: {},
  };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
    setHeader(name: string, val: string) {
      out.headers[name.toLowerCase()] = String(val);
      return res;
    },
  };
  return { res, out };
}

describe('agent-runtime-permissions pure predicates', () => {
  test('denies unowned runtime even for workspace owner/admin (fail-closed)', () => {
    for (const role of ['owner', 'admin', 'member'] as const) {
      const res = canDispatchFixIssueToRuntime(
        {
          ownerUserId: null,
          dispatchPolicy: 'workspace',
          allowedDispatcherUserIds: ['u-1'],
        },
        { userId: 'u-1', role },
      );
      expect(res).toEqual({
        allowed: false,
        code: 'runtime_owner_required',
        reason:
          'This runtime has no owner. Re-register the daemon with a personal agent_runtime key and a new --runtime-uid to enable coding fixes.',
      });
    }
  });

  test('private runtime allows only its owner with zero admin/owner bypass', () => {
    expect(
      canDispatchFixIssueToRuntime(
        {
          ownerUserId: 'u-member',
          dispatchPolicy: 'private',
          allowedDispatcherUserIds: ['u-owner', 'u-admin'],
        },
        { userId: 'u-member', role: 'member' },
      ),
    ).toEqual({ allowed: true });

    for (const [userId, role] of [
      ['u-owner', 'owner'],
      ['u-admin', 'admin'],
      ['u-other', 'member'],
    ] as const) {
      const res = canDispatchFixIssueToRuntime(
        {
          ownerUserId: 'u-member',
          dispatchPolicy: 'private',
          allowedDispatcherUserIds: ['u-owner', 'u-admin'],
        },
        { userId, role },
      );
      expect(res).toEqual({
        allowed: false,
        code: 'runtime_private',
        reason: 'This runtime is private to its owner.',
      });
    }
  });

  test('specific_members allows owner and listed dispatchers only', () => {
    const rt = {
      ownerUserId: 'u-owner-rt',
      dispatchPolicy: 'specific_members',
      allowedDispatcherUserIds: ['u-alice', 'u-bob'],
    };

    expect(canDispatchFixIssueToRuntime(rt, { userId: 'u-owner-rt', role: 'member' })).toEqual({
      allowed: true,
    });
    expect(canDispatchFixIssueToRuntime(rt, { userId: 'u-alice', role: 'member' })).toEqual({
      allowed: true,
    });

    const deniedAdmin = canDispatchFixIssueToRuntime(rt, { userId: 'u-ws-owner', role: 'owner' });
    expect(deniedAdmin).toEqual({
      allowed: false,
      code: 'runtime_member_not_allowed',
      reason: 'Your account is not in this runtime’s allowed dispatchers list.',
    });
  });

  test('workspace policy allows any active org member and rejects non-members', () => {
    const rt = {
      ownerUserId: 'u-1',
      dispatchPolicy: 'workspace',
      allowedDispatcherUserIds: [],
    };
    expect(canDispatchFixIssueToRuntime(rt, { userId: 'u-2', role: 'member' })).toEqual({
      allowed: true,
    });
    expect(canDispatchFixIssueToRuntime(rt, { userId: 'u-2', role: null })).toEqual({
      allowed: false,
      code: 'org_membership_required',
      reason: 'Active workspace membership is required to dispatch coding jobs.',
    });
  });

  test('canUpdateRuntimeDispatchPolicy allows owner all transitions, admin downgrade-only to private', () => {
    const rt = { ownerUserId: 'u-member' };

    for (const policy of ['private', 'specific_members', 'workspace'] as const) {
      expect(
        canUpdateRuntimeDispatchPolicy(rt, { userId: 'u-member', role: 'member' }, policy),
      ).toEqual({
        allowed: true,
        mode: 'owner',
      });
    }

    for (const role of ['owner', 'admin'] as const) {
      expect(canUpdateRuntimeDispatchPolicy(rt, { userId: 'u-admin', role }, 'private')).toEqual({
        allowed: true,
        mode: 'admin_downgrade',
      });
      expect(
        canUpdateRuntimeDispatchPolicy(rt, { userId: 'u-admin', role }, 'workspace').allowed,
      ).toBe(false);
      expect(
        canUpdateRuntimeDispatchPolicy(rt, { userId: 'u-admin', role }, 'specific_members').allowed,
      ).toBe(false);
    }

    expect(
      canUpdateRuntimeDispatchPolicy(rt, { userId: 'u-other', role: 'member' }, 'private').allowed,
    ).toBe(false);
  });

  test('normalizers sanitize invalid policies and duplicate/empty user ids', () => {
    expect(normalizeDispatchPolicy('bogus')).toBe('private');
    expect(normalizeDispatchPolicy('specific_members')).toBe('specific_members');
    expect(normalizeAllowedDispatcherUserIds([' u-1 ', '', 42, 'u-1', 'u-2'])).toEqual([
      'u-1',
      'u-2',
    ]);
  });
});

describe('PATCH /api/workspace/agent-runtimes/$runtimeId/policy boundary checks', () => {
  test('rejects non-PATCH, shareLink, API key, invalid runtimeId, and invalid body', async () => {
    {
      const { res, out } = makeMockRes();
      await workspaceRuntimePolicyHandler({ method: 'GET', headers: {} }, res);
      expect(out.statusCode).toBe(405);
    }
    {
      const { res, out } = makeMockRes();
      await workspaceRuntimePolicyHandler(
        { method: 'PATCH', shareLink: { id: 1 }, headers: {}, params: { runtimeId: '1' } },
        res,
      );
      expect(out.statusCode).toBe(403);
      expect(out.body.error.code).toBe('share_link_forbidden');
    }
    {
      const { res, out } = makeMockRes();
      await workspaceRuntimePolicyHandler(
        {
          method: 'PATCH',
          apiKey: { id: 'k1', scope: 'write', source: 'ba-key' },
          user: { viaSession: false },
          headers: {},
          params: { runtimeId: '1' },
        },
        res,
      );
      expect(out.statusCode).toBe(403);
      expect(out.body.error.code).toBe('browser_session_required');
    }
    {
      const { res, out } = makeMockRes();
      await workspaceRuntimePolicyHandler(
        {
          method: 'PATCH',
          user: { viaSession: true, baUserId: 'u-1', viaToken: null },
          headers: {},
          params: { runtimeId: 'abc' },
          body: { dispatch_policy: 'private' },
        },
        res,
      );
      expect(out.statusCode).toBe(400);
      expect(out.body.error.code).toBe('invalid_runtime_id');
    }
    {
      const { res, out } = makeMockRes();
      await workspaceRuntimePolicyHandler(
        {
          method: 'PATCH',
          user: { viaSession: true, baUserId: 'u-1', viaToken: null },
          headers: {},
          params: { runtimeId: '7' },
          body: { dispatch_policy: 'everyone' },
        },
        res,
      );
      expect(out.statusCode).toBe(400);
      expect(out.body.error.code).toBe('invalid_runtime_policy_payload');
    }
  });
});
