import {
  AGENT_RUNTIME_DISPATCH_POLICIES,
  type AgentRuntimeDispatchPolicy,
} from '@/db/schema/agent-runtimes';

export { AGENT_RUNTIME_DISPATCH_POLICIES, type AgentRuntimeDispatchPolicy };

export type RuntimePermissionDeniedCode =
  | 'runtime_owner_required'
  | 'runtime_private'
  | 'runtime_member_not_allowed'
  | 'org_membership_required';

export interface RuntimePermissionTarget {
  ownerUserId: string | null | undefined;
  dispatchPolicy: AgentRuntimeDispatchPolicy | string | null | undefined;
  allowedDispatcherUserIds?: readonly string[] | null;
}

export interface RuntimePermissionActor {
  userId: string | null | undefined;
  role: string | null | undefined;
}

export type RuntimeDispatchDecision =
  | { allowed: true }
  | { allowed: false; code: RuntimePermissionDeniedCode; reason: string };

export function normalizeDispatchPolicy(
  raw: unknown,
  fallback: AgentRuntimeDispatchPolicy = 'private',
): AgentRuntimeDispatchPolicy {
  if (
    typeof raw === 'string' &&
    AGENT_RUNTIME_DISPATCH_POLICIES.includes(raw as AgentRuntimeDispatchPolicy)
  ) {
    return raw as AgentRuntimeDispatchPolicy;
  }
  return fallback;
}

export function normalizeAllowedDispatcherUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Pure Multica-style dispatch authorization predicate.
 *
 * Security invariants:
 * - Unowned runtimes (`!ownerUserId`) are NEVER dispatchable (fail-closed, even for owner/admin).
 * - Private runtimes (`dispatchPolicy === 'private'`) allow ONLY `ownerUserId` (NO admin/owner bypass).
 * - Workspace runtimes allow any active org member (`owner | admin | member`).
 * - `specific_members` allows `ownerUserId` and members explicitly in `allowedDispatcherUserIds`.
 */
export function canDispatchFixIssueToRuntime(
  runtime: RuntimePermissionTarget,
  actor: RuntimePermissionActor,
): RuntimeDispatchDecision {
  const actorUserId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  const actorRole = typeof actor.role === 'string' ? actor.role.trim() : '';
  if (!actorUserId || !['owner', 'admin', 'member'].includes(actorRole)) {
    return {
      allowed: false,
      code: 'org_membership_required',
      reason: 'Active workspace membership is required to dispatch coding jobs.',
    };
  }

  const ownerUserId = typeof runtime.ownerUserId === 'string' ? runtime.ownerUserId.trim() : '';
  if (!ownerUserId) {
    return {
      allowed: false,
      code: 'runtime_owner_required',
      reason:
        'This runtime has no owner. Re-register the daemon with a personal agent_runtime key and a new --runtime-uid to enable coding fixes.',
    };
  }

  if (ownerUserId === actorUserId) {
    return { allowed: true };
  }

  const policy = normalizeDispatchPolicy(runtime.dispatchPolicy, 'private');
  if (policy === 'private') {
    return {
      allowed: false,
      code: 'runtime_private',
      reason: 'This runtime is private to its owner.',
    };
  }

  if (policy === 'workspace') {
    return { allowed: true };
  }

  const allowedIds = normalizeAllowedDispatcherUserIds(runtime.allowedDispatcherUserIds);
  if (allowedIds.includes(actorUserId)) {
    return { allowed: true };
  }

  return {
    allowed: false,
    code: 'runtime_member_not_allowed',
    reason: 'Your account is not in this runtime’s allowed dispatchers list.',
  };
}

export type RuntimePolicyUpdateMode = 'owner' | 'admin_downgrade';

export interface RuntimePolicyUpdateDecision {
  allowed: boolean;
  mode: RuntimePolicyUpdateMode | null;
  reason?: string;
}

/**
 * Pure policy-edit authorization predicate.
 *
 * - Runtime owner may set any valid policy (`private`, `specific_members`, `workspace`).
 * - Workspace `owner` or `admin` who does NOT own the runtime may ONLY downgrade to `'private'`
 *   (incident containment); they can never widen another member's runtime.
 */
export function canUpdateRuntimeDispatchPolicy(
  runtime: { ownerUserId: string | null | undefined },
  actor: RuntimePermissionActor,
  nextPolicy: AgentRuntimeDispatchPolicy,
): RuntimePolicyUpdateDecision {
  const actorUserId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  const actorRole = typeof actor.role === 'string' ? actor.role.trim() : '';
  if (!actorUserId || !['owner', 'admin', 'member'].includes(actorRole)) {
    return {
      allowed: false,
      mode: null,
      reason: 'Active workspace membership is required to update runtime policy.',
    };
  }

  const ownerUserId = typeof runtime.ownerUserId === 'string' ? runtime.ownerUserId.trim() : '';
  if (ownerUserId && ownerUserId === actorUserId) {
    return { allowed: true, mode: 'owner' };
  }

  if (actorRole === 'owner' || actorRole === 'admin') {
    if (nextPolicy === 'private') {
      return { allowed: true, mode: 'admin_downgrade' };
    }
    return {
      allowed: false,
      mode: null,
      reason:
        'Workspace admins can only downgrade another member’s runtime to Private; only the runtime owner can grant access.',
    };
  }

  return {
    allowed: false,
    mode: null,
    reason: 'Only the runtime owner (or an admin downgrading to Private) can update this policy.',
  };
}
