import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import type {
  AgentRuntimeDispatchPolicy,
  ApiKey,
  BlockedAgentRuntimeDto,
  EligibleAgentRuntimeDto,
  WorkspaceAgentOverviewMember,
  WorkspaceAgentOverviewRuntime,
} from '@/ui/query-options';

export function runtimeOwnerLabel(
  runtime: Pick<WorkspaceAgentOverviewRuntime, 'ownerUserId' | 'ownerName' | 'ownerEmail'>,
): string {
  if (!runtime.ownerUserId) return 'Unowned (legacy)';
  return runtime.ownerName?.trim() || runtime.ownerEmail?.trim() || 'Workspace member';
}

export function runtimeDispatchPolicyMeta(
  policy: AgentRuntimeDispatchPolicy | undefined,
  allowedCount = 0,
): {
  label: string;
  shortLabel: string;
  badgeVariant: BadgeVariant;
} {
  switch (policy ?? 'private') {
    case 'specific_members':
      return {
        label:
          allowedCount > 0
            ? `Selected teammates (${allowedCount})`
            : 'Selected teammates (owner only)',
        shortLabel: allowedCount > 0 ? `Shared (${allowedCount})` : 'Selected teammates',
        badgeVariant: 'info',
      };
    case 'workspace':
      return {
        label: 'Workspace (shared)',
        shortLabel: 'Workspace shared',
        badgeVariant: 'warning',
      };
    case 'private':
    default:
      return {
        label: 'Private (owner only)',
        shortLabel: 'Private',
        badgeVariant: 'neutral',
      };
  }
}

export function normalizeApiKeySiteIds(key: Pick<ApiKey, 'siteId' | 'siteIds'>): number[] {
  const raw =
    Array.isArray(key.siteIds) && key.siteIds.length > 0
      ? key.siteIds
      : key.siteId != null
        ? [key.siteId]
        : [];
  const unique = new Set<number>();
  for (const id of raw) {
    if (typeof id === 'number' && Number.isInteger(id) && id > 0) {
      unique.add(id);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export function formatApiKeySitesLabel(
  key: Pick<ApiKey, 'siteId' | 'siteIds'>,
  sites?: Array<{ id: number; name: string }>,
): string {
  const siteIds = normalizeApiKeySiteIds(key);
  if (siteIds.length === 0) return 'All products';
  const names = siteIds.map((id) => sites?.find((site) => site.id === id)?.name ?? `Product ${id}`);
  if (names.length <= 2) return names.join(', ');
  return `${names.slice(0, 2).join(', ')} +${names.length - 2} more`;
}

export function canRevokeApiKey(
  key: Pick<ApiKey, 'enabled' | 'createdByUserId'>,
  currentRole: string,
  currentUserId?: string | null,
): boolean {
  if (!key.enabled) return false;
  if (currentRole === 'owner' || currentRole === 'admin') return true;
  return Boolean(currentUserId && key.createdByUserId && key.createdByUserId === currentUserId);
}

export function apiKeyCreatorLabel(
  key: Pick<ApiKey, 'createdByUserId'>,
  currentUserId?: string | null,
  members?: readonly WorkspaceAgentOverviewMember[],
): string {
  if (!key.createdByUserId) return 'Legacy / shared';
  if (currentUserId && key.createdByUserId === currentUserId) return 'You';
  const match = members?.find((m) => m.userId === key.createdByUserId);
  if (match) return match.name?.trim() || match.email;
  return 'Teammate';
}

export function needsSharedCredentialConfirmation(params: {
  currentPolicy: AgentRuntimeDispatchPolicy;
  nextPolicy: AgentRuntimeDispatchPolicy;
  currentAllowedUserIds?: readonly string[];
  nextAllowedUserIds?: readonly string[];
}): boolean {
  if (params.nextPolicy === 'private') return false;
  if (params.currentPolicy !== params.nextPolicy) return true;
  if (params.nextPolicy === 'specific_members') {
    const prev = new Set(params.currentAllowedUserIds ?? []);
    return (params.nextAllowedUserIds ?? []).some((id) => !prev.has(id));
  }
  return false;
}

export function formatBlockedRuntimeExplanation(runtime: BlockedAgentRuntimeDto): string {
  const owner = runtime.owner_name?.trim() || runtime.owner_email?.trim() || null;
  switch (runtime.denied_code) {
    case 'runtime_private':
      return owner
        ? `Private to ${owner} — only the runtime owner can dispatch fixes here, or use Hand off to Agent above.`
        : 'Private runtime — only its owner can dispatch fixes here, or use Hand off to Agent above.';
    case 'runtime_member_not_allowed':
      return owner
        ? `Restricted by ${owner} — your account is not in this runtime's allowed dispatchers list.`
        : 'Restricted runtime — your account is not in its allowed dispatchers list.';
    case 'runtime_owner_required':
      return 'Unowned legacy runtime — mint a personal agent_runtime key and re-register the daemon with a new --runtime-uid before dispatching fixes.';
    case 'org_membership_required':
      return 'Workspace membership is required to dispatch fixes to this runtime.';
    default:
      return runtime.denied_reason;
  }
}

export function formatEligibleRuntimeOptionLabel(
  runtime: Pick<
    EligibleAgentRuntimeDto,
    'machine_name' | 'driver' | 'owner_name' | 'owner_email' | 'dispatch_policy'
  >,
): string {
  const base = runtime.driver
    ? `${runtime.machine_name} · ${runtime.driver}`
    : runtime.machine_name;
  const owner = runtime.owner_name?.trim() || runtime.owner_email?.trim();
  if (!owner) return base;
  const policyTag =
    runtime.dispatch_policy === 'workspace'
      ? 'Workspace'
      : runtime.dispatch_policy === 'specific_members'
        ? 'Shared'
        : 'Private';
  return `${base} (${owner} · ${policyTag})`;
}
