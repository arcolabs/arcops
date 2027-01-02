import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Radio } from '@cloudflare/kumo/components/radio';
import { Select } from '@cloudflare/kumo/components/select';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckIcon,
  CopyIcon,
  CpuIcon,
  KeyIcon,
  LockIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  TerminalWindowIcon,
  TrashIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';

import { buildAgentInstallPrompt, AGENT_ONBOARD_PRODUCT_PROMPT } from '@/lib/agent-install';
import { copyToClipboard } from '@/lib/clipboard';
import { DashboardError } from '@/ui/dashboard';
import { formatCount, formatMoneyCents, formatPercent } from '@/ui/format';
import {
  apiKeysQueryOptions,
  siteAgentPolicyQueryOptions,
  sitesQueryOptions,
  workspaceAgentOverviewQueryOptions,
  workspaceToolUsageQueryOptions,
  type AgentRuntimeDispatchPolicy,
  type ApiKey,
  type RuntimePolicyPatchPayload,
  type RuntimePolicyPatchResponse,
  type SiteAgentPolicyResponse,
  type WorkspaceAgentOverview,
  type WorkspaceAgentOverviewJob,
  type WorkspaceAgentOverviewRuntime,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { isCloudOrigin, resolveRuntimeOrigin } from '@/ui/runtime-origin';
import { SiteMark } from '@/ui/site-mark';
import { useSession } from '@/ui/use-session';
import { SettingsDialog } from '@/ui/workspace-settings';
import { formatRelativeAge, isSafeHttpUrl } from './overview-view-state';
import {
  apiKeyCreatorLabel,
  canRevokeApiKey,
  formatApiKeySitesLabel,
  needsSharedCredentialConfirmation,
  runtimeDispatchPolicyMeta,
  runtimeOwnerLabel,
} from './runtime-permissions-state';
import './agents-view.css';

type ConnectTab = 'coding' | 'daemon' | 'coding_worker';
type CodingKeyScope = 'read' | 'write';
type ProductAccessMode = 'all' | 'selected';
type CreatedKey = ApiKey & { key: string };

type PolicyConfirmState = {
  runtime: WorkspaceAgentOverviewRuntime;
  nextPolicy: AgentRuntimeDispatchPolicy;
  nextAllowedIds: string[];
  preview: RuntimePolicyPatchResponse;
  requiresSharedConfirm: boolean;
};

const WIZARD_TABS: Array<{ value: ConnectTab; label: string }> = [
  { value: 'coding', label: 'Coding Agent' },
  { value: 'daemon', label: 'Support Daemon' },
  { value: 'coding_worker', label: 'Coding Worker' },
];

function jobStatusBadge(status: WorkspaceAgentOverviewJob['status']): {
  variant: BadgeVariant;
  label: string;
} {
  switch (status) {
    case 'completed':
      return { variant: 'success', label: 'Completed' };
    case 'running':
      return { variant: 'info', label: 'Running' };
    case 'claimed':
      return { variant: 'info', label: 'Claimed' };
    case 'queued':
      return { variant: 'neutral', label: 'Queued' };
    case 'failed':
      return { variant: 'error', label: 'Failed' };
    case 'canceled':
      return { variant: 'secondary', label: 'Canceled' };
  }
}

function channelLabel(channel: string | null): string {
  if (!channel) return 'Inbox';
  if (channel === 'telegram') return 'Telegram';
  if (channel === 'email') return 'Email';
  return channel;
}

export function AgentsView({
  workspaceId,
  workspaceSlug,
  currentRole,
}: {
  workspaceId: string;
  workspaceSlug: string;
  currentRole: string;
}) {
  const queryClient = useQueryClient();
  const connectSectionRef = useRef<HTMLDivElement>(null);
  const codingKeyNameRef = useRef<HTMLInputElement>(null);
  const daemonKeyNameRef = useRef<HTMLInputElement>(null);
  const workerKeyNameRef = useRef<HTMLInputElement>(null);

  const canManageWorkspace = currentRole === 'owner' || currentRole === 'admin';
  const [connectTab, setConnectTab] = useState<ConnectTab>('coding');

  const overviewQuery = useQuery({
    ...workspaceAgentOverviewQueryOptions(workspaceId, 20),
    enabled: Boolean(workspaceId),
    refetchInterval: connectTab === 'daemon' || connectTab === 'coding_worker' ? 5_000 : false,
    retry: false,
  });

  const toolUsageQuery = useQuery({
    ...workspaceToolUsageQueryOptions(workspaceId, 30),
    enabled: Boolean(workspaceId),
    retry: false,
  });

  const sessionState = useSession();
  const currentUserId =
    sessionState.status === 'authed' ? (sessionState.session.user?.id ?? null) : null;

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });

  const apiKeysQuery = useQuery({
    ...apiKeysQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
    retry: false,
  });

  const overview = overviewQuery.data;
  const runtimes = overview?.runtimes ?? [];
  const products = overview?.products ?? [];
  const jobs = overview?.jobs ?? [];
  const workspaceMembers = overview?.members ?? [];
  const onlineRuntimes = useMemo(() => runtimes.filter((r) => r.online), [runtimes]);

  const [apiOrigin, setApiOrigin] = useState<string>(() => resolveRuntimeOrigin());
  useEffect(() => {
    setApiOrigin(resolveRuntimeOrigin());
  }, []);

  // Coding Agent tab state (plaintext keys stay strictly in React state, never localStorage)
  const [codingKeyName, setCodingKeyName] = useState('');
  const [codingScope, setCodingScope] = useState<CodingKeyScope>('read');
  const [codingSiteMode, setCodingSiteMode] = useState<ProductAccessMode>('all');
  const [codingSiteIds, setCodingSiteIds] = useState<string[]>([]);
  const [createdCodingKey, setCreatedCodingKey] = useState<CreatedKey | null>(null);

  // Support Daemon tab state
  const [daemonKeyName, setDaemonKeyName] = useState('');
  const [daemonSiteMode, setDaemonSiteMode] = useState<ProductAccessMode>('selected');
  const [daemonSiteIds, setDaemonSiteIds] = useState<string[]>([]);
  const [createdDaemonKey, setCreatedDaemonKey] = useState<CreatedKey | null>(null);
  const [daemonWaitingSinceMs, setDaemonWaitingSinceMs] = useState<number | null>(null);
  const [onlineUidsAtDaemonKeyGen, setOnlineUidsAtDaemonKeyGen] = useState<string[] | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);

  // Coding Worker tab state
  const [workerKeyName, setWorkerKeyName] = useState('');
  const [workerSiteMode, setWorkerSiteMode] = useState<ProductAccessMode>('all');
  const [workerSiteIds, setWorkerSiteIds] = useState<string[]>([]);
  const [createdWorkerKey, setCreatedWorkerKey] = useState<CreatedKey | null>(null);
  const [workerWaitingSinceMs, setWorkerWaitingSinceMs] = useState<number | null>(null);
  const [onlineUidsAtWorkerKeyGen, setOnlineUidsAtWorkerKeyGen] = useState<string[] | null>(null);

  // Runtime policy editor & confirmation modal state
  const [policyEditorRuntime, setPolicyEditorRuntime] =
    useState<WorkspaceAgentOverviewRuntime | null>(null);
  const [draftPolicy, setDraftPolicy] = useState<AgentRuntimeDispatchPolicy>('private');
  const [draftAllowedMemberIds, setDraftAllowedMemberIds] = useState<string[]>([]);
  const [policyConfirmState, setPolicyConfirmState] = useState<PolicyConfirmState | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);

  // Personal / workspace API key revocation state
  const [revokeKeyTarget, setRevokeKeyTarget] = useState<ApiKey | null>(null);

  // Job log viewer state
  const [expandedJobUids, setExpandedJobUids] = useState<Record<string, boolean>>({});
  const [pendingPolicySiteId, setPendingPolicySiteId] = useState<number | null>(null);

  const productOptions = useMemo(() => {
    if (products.length > 0) {
      return products.map((p) => ({
        siteId: p.siteId,
        name: p.name,
        domain: p.domain,
      }));
    }
    return (sitesQuery.data?.sites ?? [])
      .filter((s) => !s.archived_at)
      .map((s) => ({
        siteId: s.id,
        name: s.name,
        domain: s.domain,
      }));
  }, [products, sitesQuery.data?.sites]);

  useEffect(() => {
    if (daemonSiteIds.length === 0 && productOptions.length > 0) {
      setDaemonSiteIds([String(productOptions[0].siteId)]);
    }
  }, [daemonSiteIds.length, productOptions]);

  const parsedCodingSiteIds = useMemo(
    () => codingSiteIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    [codingSiteIds],
  );
  const parsedDaemonSiteIds = useMemo(
    () => daemonSiteIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    [daemonSiteIds],
  );
  const parsedWorkerSiteIds = useMemo(
    () => workerSiteIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    [workerSiteIds],
  );

  const selectedDaemonProduct =
    daemonSiteMode === 'selected' && parsedDaemonSiteIds.length === 1
      ? (productOptions.find((p) => p.siteId === parsedDaemonSiteIds[0]) ?? null)
      : null;
  const resolvedDaemonSiteId = selectedDaemonProduct?.siteId ?? 0;

  const createCodingKey = useMutation({
    mutationFn: () =>
      apiFetch<{ apiKey: CreatedKey }>('/api/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: codingKeyName.trim(),
          scope: canManageWorkspace ? codingScope : 'read',
          organizationId: workspaceId,
          ...(codingSiteMode === 'selected' && parsedCodingSiteIds.length > 0
            ? { siteIds: parsedCodingSiteIds }
            : {}),
        }),
      }),
    onSuccess: async ({ apiKey }) => {
      setCreatedCodingKey(apiKey);
      setCodingKeyName('');
      setCopiedTarget(null);
      await queryClient.invalidateQueries({
        queryKey: apiKeysQueryOptions(workspaceId).queryKey,
      });
    },
  });

  const createDaemonKey = useMutation({
    mutationFn: () =>
      apiFetch<{ apiKey: CreatedKey }>('/api/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: daemonKeyName.trim(),
          scope: 'agent_runtime',
          organizationId: workspaceId,
          ...(daemonSiteMode === 'selected' && parsedDaemonSiteIds.length > 0
            ? { siteIds: parsedDaemonSiteIds }
            : {}),
        }),
      }),
    onSuccess: async ({ apiKey }) => {
      setCreatedDaemonKey(apiKey);
      setDaemonKeyName('');
      setCopiedTarget(null);
      setDaemonWaitingSinceMs(Date.now());
      setOnlineUidsAtDaemonKeyGen(onlineRuntimes.map((r) => r.runtimeUid));
      await queryClient.invalidateQueries({
        queryKey: apiKeysQueryOptions(workspaceId).queryKey,
      });
    },
  });

  const createWorkerKey = useMutation({
    mutationFn: () =>
      apiFetch<{ apiKey: CreatedKey }>('/api/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: workerKeyName.trim(),
          scope: 'agent_runtime',
          organizationId: workspaceId,
          ...(workerSiteMode === 'selected' && parsedWorkerSiteIds.length > 0
            ? { siteIds: parsedWorkerSiteIds }
            : {}),
        }),
      }),
    onSuccess: async ({ apiKey }) => {
      setCreatedWorkerKey(apiKey);
      setWorkerKeyName('');
      setCopiedTarget(null);
      setWorkerWaitingSinceMs(Date.now());
      setOnlineUidsAtWorkerKeyGen(onlineRuntimes.map((r) => r.runtimeUid));
      await queryClient.invalidateQueries({
        queryKey: apiKeysQueryOptions(workspaceId).queryKey,
      });
    },
  });

  const revokeApiKey = useMutation({
    mutationFn: (keyId: string) =>
      apiFetch(
        `/api/auth/api-keys/${encodeURIComponent(keyId)}?organizationId=${encodeURIComponent(workspaceId)}`,
        { method: 'DELETE' },
      ),
    onSuccess: async () => {
      setRevokeKeyTarget(null);
      await queryClient.invalidateQueries({
        queryKey: apiKeysQueryOptions(workspaceId).queryKey,
      });
    },
  });

  const previewRuntimePolicy = useMutation({
    mutationFn: ({
      runtimeId,
      payload,
    }: {
      runtimeId: number;
      payload: RuntimePolicyPatchPayload;
    }) =>
      apiFetch<RuntimePolicyPatchResponse>(
        `/api/workspace/agent-runtimes/${runtimeId}/policy?preview=1`,
        {
          method: 'PATCH',
          body: JSON.stringify({ ...payload, preview: true }),
        },
      ),
  });

  const applyRuntimePolicy = useMutation({
    mutationFn: ({
      runtimeId,
      payload,
    }: {
      runtimeId: number;
      payload: RuntimePolicyPatchPayload;
    }) =>
      apiFetch<RuntimePolicyPatchResponse>(`/api/workspace/agent-runtimes/${runtimeId}/policy`, {
        method: 'PATCH',
        body: JSON.stringify({ ...payload, preview: false }),
      }),
    onSuccess: async () => {
      setPolicyEditorRuntime(null);
      setPolicyConfirmState(null);
      setPolicyError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: workspaceAgentOverviewQueryOptions(workspaceId, 20).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'issues'],
        }),
      ]);
    },
  });

  const openPolicyEditor = (runtime: WorkspaceAgentOverviewRuntime) => {
    setPolicyError(null);
    setPolicyConfirmState(null);
    setPolicyEditorRuntime(runtime);
    setDraftPolicy(runtime.dispatchPolicy ?? 'private');
    setDraftAllowedMemberIds(runtime.allowedDispatcherUserIds ?? []);
  };

  const handleSavePolicyDraft = async () => {
    if (!policyEditorRuntime) return;
    setPolicyError(null);
    const nextAllowedIds =
      draftPolicy === 'specific_members'
        ? draftAllowedMemberIds.filter((id) => id !== policyEditorRuntime.ownerUserId)
        : [];
    const payload: RuntimePolicyPatchPayload = {
      dispatch_policy: draftPolicy,
      allowed_dispatcher_user_ids: nextAllowedIds,
    };
    try {
      const previewRes = await previewRuntimePolicy.mutateAsync({
        runtimeId: policyEditorRuntime.id,
        payload,
      });
      const requiresSharedConfirm = needsSharedCredentialConfirmation({
        currentPolicy: policyEditorRuntime.dispatchPolicy ?? 'private',
        nextPolicy: draftPolicy,
        currentAllowedUserIds: policyEditorRuntime.allowedDispatcherUserIds ?? [],
        nextAllowedUserIds: nextAllowedIds,
      });
      if (requiresSharedConfirm || previewRes.affected_jobs_count > 0) {
        setPolicyConfirmState({
          runtime: policyEditorRuntime,
          nextPolicy: draftPolicy,
          nextAllowedIds,
          preview: previewRes,
          requiresSharedConfirm,
        });
        return;
      }
      await applyRuntimePolicy.mutateAsync({
        runtimeId: policyEditorRuntime.id,
        payload,
      });
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : 'Unable to update dispatch policy.');
    }
  };

  const handleDowngradeToPrivate = async (runtime: WorkspaceAgentOverviewRuntime) => {
    setPolicyError(null);
    const payload: RuntimePolicyPatchPayload = {
      dispatch_policy: 'private',
      allowed_dispatcher_user_ids: [],
    };
    try {
      const previewRes = await previewRuntimePolicy.mutateAsync({
        runtimeId: runtime.id,
        payload,
      });
      if (previewRes.affected_jobs_count > 0) {
        setPolicyConfirmState({
          runtime,
          nextPolicy: 'private',
          nextAllowedIds: [],
          preview: previewRes,
          requiresSharedConfirm: false,
        });
        return;
      }
      await applyRuntimePolicy.mutateAsync({
        runtimeId: runtime.id,
        payload,
      });
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : 'Unable to restrict runtime.');
    }
  };

  const handleConfirmPolicyApply = async () => {
    if (!policyConfirmState) return;
    setPolicyError(null);
    try {
      await applyRuntimePolicy.mutateAsync({
        runtimeId: policyConfirmState.runtime.id,
        payload: {
          dispatch_policy: policyConfirmState.nextPolicy,
          allowed_dispatcher_user_ids: policyConfirmState.nextAllowedIds,
        },
      });
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : 'Unable to apply dispatch policy.');
    }
  };

  const toggleAutoDraft = useMutation({
    mutationFn: async ({ siteId, enabled }: { siteId: number; enabled: boolean }) => {
      setPendingPolicySiteId(siteId);
      const existing = await apiFetch<SiteAgentPolicyResponse>(`/api/sites/${siteId}/agent-policy`);
      const prevWorkflows = existing.policy?.enabledWorkflowsJson;
      const baseWorkflows =
        prevWorkflows && typeof prevWorkflows === 'object' && !Array.isArray(prevWorkflows)
          ? prevWorkflows
          : {};
      return apiFetch(`/api/sites/${siteId}/agent-policy`, {
        method: 'PATCH',
        body: JSON.stringify({
          enabledWorkflowsJson: {
            ...baseWorkflows,
            auto_draft_on_inbound: enabled,
          },
        }),
      });
    },
    onMutate: async ({ siteId, enabled }) => {
      const overviewKey = workspaceAgentOverviewQueryOptions(workspaceId, 20).queryKey;
      await queryClient.cancelQueries({ queryKey: overviewKey });
      const previous = queryClient.getQueryData<WorkspaceAgentOverview>(overviewKey);
      if (previous) {
        queryClient.setQueryData<WorkspaceAgentOverview>(overviewKey, {
          ...previous,
          products: previous.products.map((product) =>
            product.siteId === siteId ? { ...product, autoDraftEnabled: enabled } : product,
          ),
        });
      }
      return { previous };
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(
          workspaceAgentOverviewQueryOptions(workspaceId, 20).queryKey,
          context.previous,
        );
      }
    },
    onSettled: async (_data, _error, variables) => {
      setPendingPolicySiteId(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: workspaceAgentOverviewQueryOptions(workspaceId, 20).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: siteAgentPolicyQueryOptions(workspaceId, variables.siteId).queryKey,
        }),
      ]);
    },
  });

  const focusWizard = (tab?: ConnectTab) => {
    if (tab) setConnectTab(tab);
    connectSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    window.setTimeout(() => {
      const targetTab = tab ?? connectTab;
      if (targetTab === 'daemon') {
        daemonKeyNameRef.current?.focus();
      } else if (targetTab === 'coding_worker') {
        workerKeyNameRef.current?.focus();
      } else {
        codingKeyNameRef.current?.focus();
      }
    }, 180);
  };

  const handleCopy = async (text: string, target: string) => {
    if (!(await copyToClipboard(text))) return;
    setCopiedTarget(target);
    window.setTimeout(() => {
      setCopiedTarget((current) => (current === target ? null : current));
    }, 1800);
  };

  const resolvedApiOrigin = apiOrigin || resolveRuntimeOrigin();
  const isCloudInstance = isCloudOrigin(resolvedApiOrigin);
  const daemonApiFlag = isCloudInstance ? '' : ` --api ${resolvedApiOrigin}`;
  const tokenPlaceholder = createdDaemonKey?.key ?? '<paste-agent-runtime-key>';
  const tokenFilePath =
    resolvedDaemonSiteId > 0
      ? `~/.arcops/daemon-${resolvedDaemonSiteId}.json`
      : '~/.arcops/daemon.json';
  const daemonSetupCommands = [
    'npm install -g @arcolab/arcops',
    'mkdir -p ~/.arcops && chmod 700 ~/.arcops',
    `printf '{"token":"%s","api":"%s"}\\n' '${tokenPlaceholder}' '${resolvedApiOrigin}' > ${tokenFilePath}`,
    `chmod 600 ${tokenFilePath}`,
    `arcops daemon --token-file ${tokenFilePath}${daemonApiFlag}`,
  ].join('\n');

  const daemonDiagCommands = [
    `# Run with a read-only customer diagnostic command (--diag-cmd)`,
    `arcops daemon --token-file ${tokenFilePath}${daemonApiFlag} --diag-cmd "/path/to/diag-readonly.sh"`,
    '',
    `# Optional systemd user unit (~/.config/systemd/user/arcops-daemon.service)`,
    `[Service]`,
    `ExecStart=/usr/bin/env arcops daemon --token-file ${tokenFilePath.replace(/^~\//, '%h/')}${daemonApiFlag}`,
    `Restart=always`,
  ].join('\n');

  const codingCliCommands = [
    'npm install -g @arcolab/arcops',
    `arcops auth login --token ${createdCodingKey?.key ?? '<your-api-key>'} --api ${resolvedApiOrigin}`,
    'npx skills add arcolabs/arcops --skill arcops -g',
  ].join('\n');

  const newlyConnectedRuntimes = useMemo(() => {
    if (daemonWaitingSinceMs === null || onlineUidsAtDaemonKeyGen === null) {
      return onlineRuntimes;
    }
    const prev = new Set(onlineUidsAtDaemonKeyGen);
    return onlineRuntimes.filter((r) => !prev.has(r.runtimeUid));
  }, [daemonWaitingSinceMs, onlineRuntimes, onlineUidsAtDaemonKeyGen]);

  const daemonHeartbeatConnected = newlyConnectedRuntimes.length > 0;
  const latestOnlineHeartbeat =
    newlyConnectedRuntimes[0]?.lastHeartbeatAt ?? onlineRuntimes[0]?.lastHeartbeatAt ?? null;

  const workerTokenPlaceholder = createdWorkerKey?.key ?? '<paste-agent-runtime-key>';
  const codingWorkerStep1Command = [
    'mkdir -p ~/.arcops && chmod 700 ~/.arcops',
    `printf '{"token":"%s","api":"%s"}\\n' '${workerTokenPlaceholder}' '${resolvedApiOrigin}' > ~/.arcops/daemon.json`,
    'chmod 600 ~/.arcops/daemon.json',
  ].join('\n');
  const codingWorkerStep2Command = `arcops daemon --token-file ~/.arcops/daemon.json${daemonApiFlag} --coding --repo <domain>=/path/to/repo`;

  const newlyConnectedWorkers = useMemo(() => {
    const codingOnline = onlineRuntimes.filter(
      (r) => r.capabilities.includes('fix_issue') || (r.boundDomains?.length ?? 0) > 0,
    );
    if (workerWaitingSinceMs === null || onlineUidsAtWorkerKeyGen === null) {
      return codingOnline;
    }
    const prev = new Set(onlineUidsAtWorkerKeyGen);
    return codingOnline.filter((r) => !prev.has(r.runtimeUid));
  }, [onlineRuntimes, onlineUidsAtWorkerKeyGen, workerWaitingSinceMs]);

  const workerHeartbeatConnected = newlyConnectedWorkers.length > 0;
  const latestWorkerHeartbeat =
    newlyConnectedWorkers[0]?.lastHeartbeatAt ?? onlineRuntimes[0]?.lastHeartbeatAt ?? null;

  const toolUsage = toolUsageQuery.data;
  const toolCacheHitRate =
    toolUsage && toolUsage.summary.total_calls > 0
      ? toolUsage.summary.cache_hits / toolUsage.summary.total_calls
      : 0;

  const apiKeyRows = apiKeysQuery.data?.apiKeys ?? [];
  const productSiteChoices = useMemo(
    () => productOptions.map((item) => ({ id: item.siteId, name: item.name })),
    [productOptions],
  );
  const selectableTeammates = useMemo(
    () =>
      policyEditorRuntime
        ? workspaceMembers.filter((m) => m.userId !== policyEditorRuntime.ownerUserId)
        : [],
    [policyEditorRuntime, workspaceMembers],
  );
  const policyBusy = previewRuntimePolicy.isPending || applyRuntimePolicy.isPending;

  return (
    <div className="arcops-agents-shell">
      <div className="arcops-agents-container">
        {/* 1. Header + Connected Runtimes */}
        <header className="arcops-agents-header">
          <div className="arcops-agents-header-copy">
            <div className="arcops-agents-title-row">
              <h1 className="arcops-agents-title">Agents</h1>
              <Badge variant={onlineRuntimes.length > 0 ? 'success' : 'neutral'} appearance="dot">
                {formatCount(onlineRuntimes.length)} online
              </Badge>
            </div>
            <p className="arcops-agents-subtitle">
              Connect local coding agents and support daemons running on your own machines.
            </p>
          </div>
          <div className="arcops-agents-header-actions">
            <Button variant="primary" icon={PlusIcon} type="button" onClick={() => focusWizard()}>
              Connect an agent
            </Button>
          </div>
        </header>

        <LayerCard
          className="arcops-agents-section"
          render={<section aria-label="Connected runtimes" />}
        >
          <header className="arcops-agents-section-head">
            <div>
              <h2 className="arcops-agents-section-title">Connected runtimes</h2>
              <p className="arcops-agents-section-desc">
                Local daemons checking in with heartbeats, capabilities, and active job counts.
              </p>
            </div>
            <div className="arcops-agents-section-meta">
              <Badge variant="neutral">
                {formatCount(runtimes.length)} {runtimes.length === 1 ? 'runtime' : 'runtimes'}
              </Badge>
            </div>
          </header>

          {overviewQuery.isPending && (
            <div className="arcops-agents-loading">Loading connected runtimes…</div>
          )}

          {overviewQuery.isError && (
            <div className="arcops-agents-loading">
              <DashboardError
                title="Agent overview is unavailable"
                error={overviewQuery.error}
                onRetry={() => void overviewQuery.refetch()}
              />
            </div>
          )}

          {overview && runtimes.length === 0 && (
            <div className="arcops-agents-empty">
              <span className="arcops-agents-empty-icon" aria-hidden="true">
                <CpuIcon size={18} />
              </span>
              <div className="arcops-agents-empty-copy">
                <strong>No agent runtimes connected yet</strong>
                <span>
                  Start a local support daemon on your workstation or server to process auto-draft
                  reply jobs from verified Product Fact Sheets.
                </span>
              </div>
              <Button variant="secondary" type="button" onClick={() => focusWizard('daemon')}>
                Set up Support Daemon
              </Button>
            </div>
          )}

          {policyError && !policyEditorRuntime && !policyConfirmState && (
            <div className="arcops-agents-loading">
              <div className="arcops-agents-form-error" role="alert">
                {policyError}
              </div>
            </div>
          )}

          {overview && runtimes.length > 0 && (
            <div className="arcops-agents-runtime-grid">
              {runtimes.map((runtime) => {
                const policyMeta = runtimeDispatchPolicyMeta(
                  runtime.dispatchPolicy,
                  runtime.allowedDispatcherUserIds?.length ?? 0,
                );
                const ownerLabel = runtimeOwnerLabel(runtime);
                const scopedSiteNames = (runtime.siteIds ?? []).map(
                  (id) => productOptions.find((p) => p.siteId === id)?.name ?? `Site #${id}`,
                );
                return (
                  <article
                    key={runtime.runtimeUid}
                    className="arcops-agents-runtime-card"
                    data-online={runtime.online ? 'true' : 'false'}
                  >
                    <div className="arcops-agents-runtime-top">
                      <span className="arcops-agents-runtime-name">
                        <span
                          className="arcops-agents-status-dot"
                          data-online={runtime.online ? 'true' : 'false'}
                          aria-hidden="true"
                        />
                        <span>{runtime.machineName}</span>
                      </span>
                      <div className="arcops-agents-runtime-badges">
                        {runtime.driver && <Badge variant="secondary">{runtime.driver}</Badge>}
                        <Badge variant={policyMeta.badgeVariant}>{policyMeta.shortLabel}</Badge>
                        <Badge variant={runtime.online ? 'success' : 'neutral'}>
                          {runtime.online ? 'Online' : 'Offline'}
                        </Badge>
                      </div>
                    </div>

                    <div className="arcops-agents-runtime-owner">
                      <span>
                        Owner: <strong>{ownerLabel}</strong>
                        {runtime.ownerName && runtime.ownerEmail ? ` (${runtime.ownerEmail})` : ''}
                      </span>
                      {!runtime.ownerUserId && <Badge variant="warning">Unowned</Badge>}
                    </div>

                    <div className="arcops-agents-runtime-stats">
                      <span>
                        Heartbeat {formatRelativeAge(runtime.lastHeartbeatAt) || 'just now'}
                      </span>
                      <span>{formatCount(runtime.activeJobs)} active</span>
                      <span>{formatCount(runtime.jobsLast24h)} in 24h</span>
                    </div>

                    {runtime.capabilities.length > 0 && (
                      <div className="arcops-agents-runtime-caps">
                        {runtime.capabilities.map((cap) => (
                          <span key={cap} className="arcops-agents-cap-chip">
                            {cap}
                          </span>
                        ))}
                      </div>
                    )}

                    {(runtime.boundDomains?.length ?? 0) > 0 && (
                      <div className="arcops-agents-runtime-domains">
                        {runtime.boundDomains!.map((domain) => (
                          <Badge key={domain} variant="info">
                            {domain}
                          </Badge>
                        ))}
                      </div>
                    )}

                    {scopedSiteNames.length > 0 && (
                      <div className="arcops-agents-runtime-domains">
                        {scopedSiteNames.map((siteName) => (
                          <span key={siteName} className="arcops-agents-cap-chip">
                            {siteName}
                          </span>
                        ))}
                      </div>
                    )}

                    {(runtime.canEditPolicy ||
                      runtime.canDowngradePolicy ||
                      !runtime.ownerUserId) && (
                      <div className="arcops-agents-runtime-actions">
                        {runtime.canEditPolicy ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={SlidersHorizontalIcon}
                            type="button"
                            disabled={policyBusy}
                            onClick={() => openPolicyEditor(runtime)}
                          >
                            Edit policy
                          </Button>
                        ) : runtime.canDowngradePolicy ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={LockIcon}
                            type="button"
                            disabled={policyBusy}
                            onClick={() => void handleDowngradeToPrivate(runtime)}
                          >
                            Restrict to private
                          </Button>
                        ) : (
                          <span className="arcops-agents-runtime-claim-hint">
                            Reconnect with a personal agent_runtime key to claim ownership.
                          </span>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </LayerCard>

        {/* 2. Connect Your Agent (2-Tab Onboarding Wizard) */}
        <LayerCard
          ref={connectSectionRef}
          id="connect-agent-wizard"
          className="arcops-agents-section"
          render={<section aria-label="Connect your agent" />}
        >
          <header className="arcops-agents-section-head">
            <div>
              <h2 className="arcops-agents-section-title">Connect your agent</h2>
              <p className="arcops-agents-section-desc">
                Create a scoped credential and connect an interactive coding agent, support daemon,
                or worktree coding worker.
              </p>
            </div>
            <div className="arcops-agents-wizard-tabs">
              <Tabs
                variant="segmented"
                size="base"
                value={connectTab}
                tabs={WIZARD_TABS}
                onValueChange={(next) => setConnectTab(next as ConnectTab)}
              />
            </div>
          </header>

          {connectTab === 'coding' ? (
            <div className="arcops-agents-wizard-body">
              <div className="arcops-agents-wizard-grid">
                <div className="arcops-agents-wizard-panel">
                  <h3 className="arcops-agents-wizard-panel-title">1. Create a scoped API key</h3>
                  <p className="arcops-agents-wizard-panel-copy">
                    Use a dedicated Read or Write key for Claude Code, Codex, or OpenCode. Plaintext
                    is shown once and never stored in browser storage.
                  </p>

                  <form
                    className="arcops-agents-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      createCodingKey.mutate();
                    }}
                  >
                    <Input
                      ref={codingKeyNameRef}
                      id="coding-agent-key-name"
                      label="Key name"
                      value={codingKeyName}
                      onChange={(event) => setCodingKeyName(event.target.value)}
                      placeholder="My Laptop · Coding Agent"
                      maxLength={80}
                      required
                    />

                    <div className="arcops-agents-form-row">
                      <div className="arcops-agents-field-grow">
                        <Select<string>
                          className="arcops-agents-select-trigger"
                          label="Permission"
                          value={canManageWorkspace ? codingScope : 'read'}
                          items={
                            canManageWorkspace
                              ? [
                                  {
                                    value: 'read',
                                    label: 'Read — inspect products, inbox & facts',
                                  },
                                  { value: 'write', label: 'Write — update facts & configuration' },
                                ]
                              : [{ value: 'read', label: 'Read — inspect products, inbox & facts' }]
                          }
                          onValueChange={(value) =>
                            setCodingScope((value as CodingKeyScope) || 'read')
                          }
                        />
                      </div>

                      <div className="arcops-agents-field-grow">
                        <Select<string>
                          className="arcops-agents-select-trigger"
                          label="Product access"
                          value={codingSiteMode}
                          items={[
                            { value: 'all', label: 'All products' },
                            { value: 'selected', label: 'Selected products' },
                          ]}
                          onValueChange={(value) =>
                            setCodingSiteMode((value as ProductAccessMode) || 'all')
                          }
                        />
                      </div>
                    </div>

                    {codingSiteMode === 'selected' && (
                      <div className="arcops-agents-site-checkboxes">
                        {productOptions.length > 0 ? (
                          <Checkbox.Group
                            legend="Allowed products"
                            value={codingSiteIds}
                            onValueChange={setCodingSiteIds}
                            className="arcops-event-checkboxes"
                          >
                            {productOptions.map((site) => (
                              <Checkbox.Item
                                key={site.siteId}
                                value={String(site.siteId)}
                                label={`${site.name} · ${site.domain}`}
                              />
                            ))}
                          </Checkbox.Group>
                        ) : (
                          <p className="arcops-agents-policy-hint">No active products yet.</p>
                        )}
                      </div>
                    )}

                    {createCodingKey.isError && (
                      <div className="arcops-agents-form-error" role="alert">
                        {createCodingKey.error.message}
                      </div>
                    )}

                    <div>
                      <Button
                        variant="primary"
                        icon={KeyIcon}
                        type="submit"
                        loading={createCodingKey.isPending}
                        disabled={
                          !codingKeyName.trim() ||
                          createCodingKey.isPending ||
                          (codingSiteMode === 'selected' && parsedCodingSiteIds.length === 0)
                        }
                      >
                        Create API key
                      </Button>
                    </div>
                  </form>

                  {createdCodingKey && (
                    <div className="arcops-agents-secret-box" role="status">
                      <div className="arcops-agents-secret-head">
                        <strong>Save this key now — shown once</strong>
                        <span>{createdCodingKey.name}</span>
                      </div>
                      <code className="arcops-agents-secret-value">{createdCodingKey.key}</code>
                      <div className="arcops-agents-secret-actions">
                        <Button
                          variant="primary"
                          size="sm"
                          icon={copiedTarget === 'coding:key' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() => void handleCopy(createdCodingKey.key, 'coding:key')}
                        >
                          {copiedTarget === 'coding:key' ? 'Key copied' : 'Copy key'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setCreatedCodingKey(null)}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="arcops-agents-wizard-panel">
                  <h3 className="arcops-agents-wizard-panel-title">
                    2. Install CLI &amp; Arcops Skill
                  </h3>
                  <div className="arcops-agents-step-list">
                    <div className="arcops-agents-step-item">
                      <div className="arcops-agents-step-head">
                        <span>Option A — One-line agent setup prompt</span>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={copiedTarget === 'coding:prompt' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              buildAgentInstallPrompt(resolvedApiOrigin),
                              'coding:prompt',
                            )
                          }
                        >
                          {copiedTarget === 'coding:prompt' ? 'Prompt copied' : 'Copy prompt'}
                        </Button>
                      </div>
                      <div className="arcops-agents-code-block">
                        <pre className="arcops-agents-code-pre">
                          {buildAgentInstallPrompt(resolvedApiOrigin)}
                        </pre>
                      </div>
                    </div>

                    <div className="arcops-agents-step-item">
                      <div className="arcops-agents-step-head">
                        <span>Option B — Direct CLI + Skill commands</span>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={copiedTarget === 'coding:cli' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() => void handleCopy(codingCliCommands, 'coding:cli')}
                        >
                          {copiedTarget === 'coding:cli' ? 'Commands copied' : 'Copy commands'}
                        </Button>
                      </div>
                      <div className="arcops-agents-code-block">
                        <pre className="arcops-agents-code-pre">{codingCliCommands}</pre>
                      </div>
                    </div>

                    <div className="arcops-agents-step-item">
                      <div className="arcops-agents-step-head">
                        <span>
                          Option C — Onboard a new product (paste inside your product repo)
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={copiedTarget === 'coding:onboard' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() =>
                            void handleCopy(AGENT_ONBOARD_PRODUCT_PROMPT, 'coding:onboard')
                          }
                        >
                          {copiedTarget === 'coding:onboard' ? 'Prompt copied' : 'Copy prompt'}
                        </Button>
                      </div>
                      <div className="arcops-agents-code-block">
                        <pre className="arcops-agents-code-pre">{AGENT_ONBOARD_PRODUCT_PROMPT}</pre>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : connectTab === 'daemon' ? (
            <div className="arcops-agents-wizard-body">
              <div className="arcops-agents-wizard-grid">
                <div className="arcops-agents-wizard-panel">
                  <h3 className="arcops-agents-wizard-panel-title">1. Mint an Agent Runtime key</h3>
                  <p className="arcops-agents-wizard-panel-copy">
                    Least-privilege <code>agent_runtime</code> credentials belong to you personally
                    (default-private dispatch) and can claim <code>draft_reply</code> jobs without
                    permission to send replies or change settings.
                  </p>

                  <form
                    className="arcops-agents-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      createDaemonKey.mutate();
                    }}
                  >
                    <div className="arcops-agents-field-grow">
                      <Select<string>
                        className="arcops-agents-select-trigger"
                        label="Product access"
                        value={daemonSiteMode}
                        items={[
                          { value: 'selected', label: 'Selected products' },
                          { value: 'all', label: 'All products (workspace-wide)' },
                        ]}
                        onValueChange={(value) => {
                          setDaemonSiteMode((value as ProductAccessMode) || 'selected');
                          setCreatedDaemonKey(null);
                          setDaemonWaitingSinceMs(null);
                          setOnlineUidsAtDaemonKeyGen(null);
                        }}
                      />
                    </div>

                    {daemonSiteMode === 'selected' && (
                      <div className="arcops-agents-site-checkboxes">
                        {productOptions.length > 0 ? (
                          <Checkbox.Group
                            legend="Allowed products"
                            value={daemonSiteIds}
                            onValueChange={(next) => {
                              setDaemonSiteIds(next);
                              setCreatedDaemonKey(null);
                              setDaemonWaitingSinceMs(null);
                              setOnlineUidsAtDaemonKeyGen(null);
                            }}
                            className="arcops-event-checkboxes"
                          >
                            {productOptions.map((site) => (
                              <Checkbox.Item
                                key={site.siteId}
                                value={String(site.siteId)}
                                label={`${site.name} · ${site.domain}`}
                              />
                            ))}
                          </Checkbox.Group>
                        ) : (
                          <p className="arcops-agents-policy-hint">
                            No active products yet — switch to All products for workspace-wide
                            access.
                          </p>
                        )}
                      </div>
                    )}

                    <Input
                      ref={daemonKeyNameRef}
                      id="daemon-agent-key-name"
                      label="Daemon machine name"
                      value={daemonKeyName}
                      onChange={(event) => setDaemonKeyName(event.target.value)}
                      placeholder="Mac mini · Support Daemon"
                      maxLength={80}
                      required
                    />

                    {createDaemonKey.isError && (
                      <div className="arcops-agents-form-error" role="alert">
                        {createDaemonKey.error.message}
                      </div>
                    )}

                    <div>
                      <Button
                        variant="primary"
                        icon={TerminalWindowIcon}
                        type="submit"
                        loading={createDaemonKey.isPending}
                        disabled={
                          !daemonKeyName.trim() ||
                          createDaemonKey.isPending ||
                          (daemonSiteMode === 'selected' && parsedDaemonSiteIds.length === 0)
                        }
                      >
                        Create Agent Runtime key
                      </Button>
                    </div>
                  </form>

                  {createdDaemonKey && (
                    <div className="arcops-agents-secret-box" role="status">
                      <div className="arcops-agents-secret-head">
                        <strong>Save this runtime key now — shown once</strong>
                        <span>{createdDaemonKey.name}</span>
                      </div>
                      <code className="arcops-agents-secret-value">{createdDaemonKey.key}</code>
                      <div className="arcops-agents-secret-actions">
                        <Button
                          variant="primary"
                          size="sm"
                          icon={copiedTarget === 'daemon:key' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() => void handleCopy(createdDaemonKey.key, 'daemon:key')}
                        >
                          {copiedTarget === 'daemon:key' ? 'Key copied' : 'Copy key'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setCreatedDaemonKey(null)}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="arcops-agents-wizard-panel">
                  <h3 className="arcops-agents-wizard-panel-title">
                    2. Run the daemon &amp; verify heartbeat
                  </h3>

                  <div className="arcops-agents-step-item">
                    <div className="arcops-agents-step-head">
                      <span>
                        Commands for{' '}
                        {selectedDaemonProduct
                          ? `${selectedDaemonProduct.name} (#${selectedDaemonProduct.siteId})`
                          : 'your machine'}
                      </span>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={copiedTarget === 'daemon:cmd' ? CheckIcon : CopyIcon}
                        type="button"
                        onClick={() => void handleCopy(daemonSetupCommands, 'daemon:cmd')}
                      >
                        {copiedTarget === 'daemon:cmd' ? 'Commands copied' : 'Copy commands'}
                      </Button>
                    </div>
                    <div className="arcops-agents-code-block">
                      <pre className="arcops-agents-code-pre">{daemonSetupCommands}</pre>
                    </div>
                  </div>

                  <div
                    className="arcops-agents-heartbeat-bar"
                    data-connected={daemonHeartbeatConnected ? 'true' : 'false'}
                    role="status"
                  >
                    <span className="arcops-agents-heartbeat-pulse">
                      <span
                        className="arcops-agents-status-dot"
                        data-online={daemonHeartbeatConnected ? 'true' : 'false'}
                        aria-hidden="true"
                      />
                      <span>
                        {daemonHeartbeatConnected
                          ? `Connected · ${newlyConnectedRuntimes.map((r) => r.machineName).join(', ')}`
                          : daemonWaitingSinceMs !== null && onlineRuntimes.length > 0
                            ? `Waiting for new daemon heartbeat… (${onlineRuntimes.length} existing online)`
                            : 'Waiting for heartbeat…'}
                      </span>
                    </span>
                    <span>
                      {daemonHeartbeatConnected && latestOnlineHeartbeat
                        ? `Last seen ${formatRelativeAge(latestOnlineHeartbeat) || 'just now'}`
                        : 'Polling every 5s'}
                    </span>
                  </div>

                  <details className="arcops-agents-details">
                    <summary className="arcops-agents-details-summary">
                      Optional: read-only diagnostics (--diag-cmd) &amp; systemd tip
                    </summary>
                    <div className="arcops-agents-details-body">
                      <span>
                        Pass a read-only diagnostic script with <code>--diag-cmd</code> so the
                        daemon can look up account/order state inside the sandbox, and run under{' '}
                        <code>systemd --user</code> for automatic restarts.
                      </span>
                      <div className="arcops-agents-code-block">
                        <pre className="arcops-agents-code-pre">{daemonDiagCommands}</pre>
                      </div>
                      <div>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={copiedTarget === 'daemon:diag' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() => void handleCopy(daemonDiagCommands, 'daemon:diag')}
                        >
                          {copiedTarget === 'daemon:diag' ? 'Snippet copied' : 'Copy snippet'}
                        </Button>
                      </div>
                    </div>
                  </details>
                </div>
              </div>
            </div>
          ) : (
            <div className="arcops-agents-wizard-body">
              <div className="arcops-agents-wizard-grid">
                <div className="arcops-agents-wizard-panel">
                  <h3 className="arcops-agents-wizard-panel-title">
                    1. Save an Agent Runtime token
                  </h3>
                  <p className="arcops-agents-wizard-panel-copy">
                    Mint a personal <code>agent_runtime</code> key and write it to{' '}
                    <code>~/.arcops/daemon.json</code>. Your runtime defaults to private dispatch
                    (owner-only) and only accepts repos passed via <code>--repo</code>.
                  </p>

                  <form
                    className="arcops-agents-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      createWorkerKey.mutate();
                    }}
                  >
                    <div className="arcops-agents-field-grow">
                      <Select<string>
                        className="arcops-agents-select-trigger"
                        label="Product access"
                        value={workerSiteMode}
                        items={[
                          { value: 'all', label: 'All products (workspace-wide)' },
                          { value: 'selected', label: 'Selected products' },
                        ]}
                        onValueChange={(value) =>
                          setWorkerSiteMode((value as ProductAccessMode) || 'all')
                        }
                      />
                    </div>

                    {workerSiteMode === 'selected' && (
                      <div className="arcops-agents-site-checkboxes">
                        {productOptions.length > 0 ? (
                          <Checkbox.Group
                            legend="Allowed products"
                            value={workerSiteIds}
                            onValueChange={setWorkerSiteIds}
                            className="arcops-event-checkboxes"
                          >
                            {productOptions.map((site) => (
                              <Checkbox.Item
                                key={site.siteId}
                                value={String(site.siteId)}
                                label={`${site.name} · ${site.domain}`}
                              />
                            ))}
                          </Checkbox.Group>
                        ) : (
                          <p className="arcops-agents-policy-hint">No active products yet.</p>
                        )}
                      </div>
                    )}

                    <Input
                      ref={workerKeyNameRef}
                      id="worker-agent-key-name"
                      label="Worker machine name"
                      value={workerKeyName}
                      onChange={(event) => setWorkerKeyName(event.target.value)}
                      placeholder="MacBook Pro · Coding Worker"
                      maxLength={80}
                      required
                    />

                    {createWorkerKey.isError && (
                      <div className="arcops-agents-form-error" role="alert">
                        {createWorkerKey.error.message}
                      </div>
                    )}

                    <div>
                      <Button
                        variant="primary"
                        icon={TerminalWindowIcon}
                        type="submit"
                        loading={createWorkerKey.isPending}
                        disabled={
                          !workerKeyName.trim() ||
                          createWorkerKey.isPending ||
                          (workerSiteMode === 'selected' && parsedWorkerSiteIds.length === 0)
                        }
                      >
                        Create Runtime key
                      </Button>
                    </div>
                  </form>

                  {createdWorkerKey && (
                    <div className="arcops-agents-secret-box" role="status">
                      <div className="arcops-agents-secret-head">
                        <strong>Save this runtime key now — shown once</strong>
                        <span>{createdWorkerKey.name}</span>
                      </div>
                      <code className="arcops-agents-secret-value">{createdWorkerKey.key}</code>
                      <div className="arcops-agents-secret-actions">
                        <Button
                          variant="primary"
                          size="sm"
                          icon={copiedTarget === 'worker:key' ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() => void handleCopy(createdWorkerKey.key, 'worker:key')}
                        >
                          {copiedTarget === 'worker:key' ? 'Key copied' : 'Copy key'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setCreatedWorkerKey(null)}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="arcops-agents-step-item">
                    <div className="arcops-agents-step-head">
                      <span>Step 1 — Write ~/.arcops/daemon.json</span>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={copiedTarget === 'worker:step1' ? CheckIcon : CopyIcon}
                        type="button"
                        onClick={() => void handleCopy(codingWorkerStep1Command, 'worker:step1')}
                      >
                        {copiedTarget === 'worker:step1' ? 'Copied' : 'Copy'}
                      </Button>
                    </div>
                    <div className="arcops-agents-code-block">
                      <pre className="arcops-agents-code-pre">{codingWorkerStep1Command}</pre>
                    </div>
                  </div>
                </div>

                <div className="arcops-agents-wizard-panel">
                  <h3 className="arcops-agents-wizard-panel-title">
                    2. Start Coding Worker &amp; verify locks
                  </h3>

                  <div className="arcops-agents-step-item">
                    <div className="arcops-agents-step-head">
                      <span>Step 2 — Run Coding Worker</span>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={copiedTarget === 'worker:step2' ? CheckIcon : CopyIcon}
                        type="button"
                        onClick={() => void handleCopy(codingWorkerStep2Command, 'worker:step2')}
                      >
                        {copiedTarget === 'worker:step2' ? 'Command copied' : 'Copy command'}
                      </Button>
                    </div>
                    <div className="arcops-agents-code-block">
                      <pre className="arcops-agents-code-pre">{codingWorkerStep2Command}</pre>
                    </div>
                  </div>

                  <div
                    className="arcops-agents-heartbeat-bar"
                    data-connected={workerHeartbeatConnected ? 'true' : 'false'}
                    role="status"
                  >
                    <span className="arcops-agents-heartbeat-pulse">
                      <span
                        className="arcops-agents-status-dot"
                        data-online={workerHeartbeatConnected ? 'true' : 'false'}
                        aria-hidden="true"
                      />
                      <span>
                        {workerHeartbeatConnected
                          ? `Coding worker ready · ${newlyConnectedWorkers.map((r) => r.machineName).join(', ')}`
                          : 'Waiting for coding worker heartbeat…'}
                      </span>
                    </span>
                    <span>
                      {workerHeartbeatConnected && latestWorkerHeartbeat
                        ? `Last seen ${formatRelativeAge(latestWorkerHeartbeat) || 'just now'}`
                        : 'Polling every 5s'}
                    </span>
                  </div>

                  <div className="arcops-agents-security-locks">
                    <div className="arcops-agents-security-locks-head">
                      <LockIcon size={14} aria-hidden="true" />
                      <strong>Three security locks enforced</strong>
                    </div>
                    <ul className="arcops-agents-security-locks-list">
                      <li>
                        <strong>Owner-bound &amp; default private:</strong> Only you can dispatch
                        fixes to your runtime unless you explicitly share access in Dispatch Policy
                        and start the daemon with <code>--allow-shared-dispatch</code>.
                      </li>
                      <li>
                        <strong>Isolated git worktree:</strong> Fixes execute inside a temporary{' '}
                        <code>git worktree</code> without touching your primary checkout, and local
                        paths never leave your machine.
                      </li>
                      <li>
                        <strong>Draft PR only:</strong> Workers only create Draft PRs (
                        <code>gh pr create --draft</code>) and are forbidden from merging or
                        deploying.
                      </li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          )}
        </LayerCard>

        {/* 2a. API Keys (personal agent_runtime + workspace credentials) */}
        <LayerCard
          className="arcops-agents-section"
          render={<section aria-label="Agent and API keys" />}
        >
          <header className="arcops-agents-section-head">
            <div>
              <h2 className="arcops-agents-section-title">API keys</h2>
              <p className="arcops-agents-section-desc">
                Personal <code>agent_runtime</code> credentials and scoped workspace keys. Members
                can revoke any key they created.
              </p>
            </div>
            <div className="arcops-agents-section-meta">
              <Badge variant="neutral">
                {formatCount(apiKeyRows.filter((k) => k.enabled).length)} active
              </Badge>
            </div>
          </header>

          {apiKeysQuery.isPending && <div className="arcops-agents-loading">Loading API keys…</div>}

          {apiKeysQuery.isError && (
            <div className="arcops-agents-loading">
              <DashboardError
                title="API keys are unavailable"
                error={apiKeysQuery.error}
                onRetry={() => void apiKeysQuery.refetch()}
              />
            </div>
          )}

          {apiKeysQuery.data && apiKeyRows.length === 0 && (
            <div className="arcops-agents-empty">
              <div className="arcops-agents-empty-copy">
                <strong>No API keys minted yet</strong>
                <span>Use the wizard above to create a scoped API or runtime key.</span>
              </div>
            </div>
          )}

          {apiKeysQuery.data && apiKeyRows.length > 0 && (
            <div className="arcops-agents-table-wrap">
              <Table aria-label="Workspace and personal API keys">
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Name</Table.Head>
                    <Table.Head>Scope</Table.Head>
                    <Table.Head>Product access</Table.Head>
                    <Table.Head>Creator</Table.Head>
                    <Table.Head>Status</Table.Head>
                    <Table.Head>Actions</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {apiKeyRows.map((key) => {
                    const allowRevoke = canRevokeApiKey(key, currentRole, currentUserId);
                    return (
                      <Table.Row key={key.id}>
                        <Table.Cell>
                          <div className="arcops-agents-key-meta">
                            <strong>{key.name}</strong>
                            <small>
                              {key.prefix}
                              {key.start ? ` · ${key.start}` : ''}
                            </small>
                          </div>
                        </Table.Cell>
                        <Table.Cell>
                          <Badge variant={key.scope === 'agent_runtime' ? 'info' : 'neutral'}>
                            {key.scope}
                          </Badge>
                        </Table.Cell>
                        <Table.Cell>{formatApiKeySitesLabel(key, productSiteChoices)}</Table.Cell>
                        <Table.Cell>
                          {apiKeyCreatorLabel(key, currentUserId, workspaceMembers)}
                        </Table.Cell>
                        <Table.Cell>
                          <Badge variant={key.enabled ? 'success' : 'neutral'} appearance="dot">
                            {key.enabled ? 'Active' : 'Revoked'}
                          </Badge>
                        </Table.Cell>
                        <Table.Cell>
                          {allowRevoke ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={TrashIcon}
                              type="button"
                              onClick={() => setRevokeKeyTarget(key)}
                            >
                              Revoke
                            </Button>
                          ) : (
                            <span>—</span>
                          )}
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>

        {/* 2b. Managed Tool Usage (30d) */}
        <LayerCard
          className="arcops-agents-section"
          render={<section aria-label="Managed tool usage" />}
        >
          <header className="arcops-agents-section-head">
            <div>
              <h2 className="arcops-agents-section-title">Managed Tool Usage (30d)</h2>
              <p className="arcops-agents-section-desc">
                Server-proxied Authority and SEO tool calls, cache savings, and billed credits.
              </p>
            </div>
            {toolUsage && (
              <div className="arcops-agents-section-meta">
                <Badge variant="neutral">Last {toolUsage.days}d</Badge>
              </div>
            )}
          </header>

          {toolUsageQuery.isPending && (
            <div className="arcops-agents-loading">Loading managed tool usage…</div>
          )}

          {toolUsageQuery.isError && (
            <div className="arcops-agents-loading">
              <DashboardError
                title="Managed tool usage is unavailable"
                error={toolUsageQuery.error}
                onRetry={() => void toolUsageQuery.refetch()}
              />
            </div>
          )}

          {toolUsage && (
            <div className="arcops-agents-tool-usage-body">
              <div className="arcops-agents-tool-usage-grid">
                <div className="arcops-agents-tool-stat">
                  <span className="arcops-agents-tool-stat-label">Tool calls</span>
                  <strong className="arcops-agents-tool-stat-value">
                    {formatCount(toolUsage.summary.total_calls)}
                  </strong>
                  <span className="arcops-agents-tool-stat-sub">
                    {formatCount(toolUsage.summary.succeeded_calls)} succeeded ·{' '}
                    {formatCount(toolUsage.summary.failed_calls)} failed
                  </span>
                </div>
                <div className="arcops-agents-tool-stat">
                  <span className="arcops-agents-tool-stat-label">Cache hit rate</span>
                  <strong className="arcops-agents-tool-stat-value">
                    {formatPercent(toolCacheHitRate)}
                  </strong>
                  <span className="arcops-agents-tool-stat-sub">
                    {formatCount(toolUsage.summary.cache_hits)} cached responses
                  </span>
                </div>
                <div className="arcops-agents-tool-stat">
                  <span className="arcops-agents-tool-stat-label">Billed credits</span>
                  <strong className="arcops-agents-tool-stat-value">
                    {formatMoneyCents(toolUsage.summary.total_billed_cents)}
                  </strong>
                  <span className="arcops-agents-tool-stat-sub">
                    {formatCount(toolUsage.summary.refunded_calls)} refunded on error
                  </span>
                </div>
              </div>

              {toolUsage.summary.by_tool.length > 0 && (
                <div className="arcops-agents-tool-breakdown">
                  {toolUsage.summary.by_tool.map((item) => (
                    <span key={item.tool_name} className="arcops-agents-cap-chip">
                      {item.tool_name} · {formatCount(item.calls)} calls (
                      {formatCount(item.cache_hits)} cached)
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </LayerCard>

        {/* 3. Product Automation & Fact Sheets */}
        <LayerCard
          className="arcops-agents-section"
          render={<section aria-label="Product automation and fact sheets" />}
        >
          <header className="arcops-agents-section-head">
            <div>
              <h2 className="arcops-agents-section-title">Product automation &amp; Fact Sheets</h2>
              <p className="arcops-agents-section-desc">
                Control inbound auto-drafting per product and monitor verified Fact Sheet coverage.
              </p>
            </div>
            <div className="arcops-agents-section-meta">
              <Badge variant="neutral">
                {formatCount(products.length)} {products.length === 1 ? 'product' : 'products'}
              </Badge>
            </div>
          </header>

          {toggleAutoDraft.isError && (
            <div className="arcops-agents-loading">
              <div className="arcops-agents-form-error" role="alert">
                {toggleAutoDraft.error.message}
              </div>
            </div>
          )}

          {overview && products.length === 0 && (
            <div className="arcops-agents-empty">
              <div className="arcops-agents-empty-copy">
                <strong>No active products yet</strong>
                <span>Add a product to configure Auto-Draft and Fact Sheets.</span>
              </div>
              <Link
                className="arcops-agents-inline-link"
                to="/w/$workspaceSlug/products"
                params={{ workspaceSlug }}
                search={{ create: undefined }}
              >
                <span>Open Products</span>
                <ArrowRightIcon size={13} />
              </Link>
            </div>
          )}

          {overview && products.length > 0 && (
            <div className="arcops-agents-table-wrap">
              <Table aria-label="Product automation and fact sheets">
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Product</Table.Head>
                    <Table.Head>Auto-Draft</Table.Head>
                    <Table.Head>Fact Sheet</Table.Head>
                    <Table.Head>Last synced</Table.Head>
                    <Table.Head>Inbox</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {products.map((product) => {
                    const isSaving =
                      toggleAutoDraft.isPending && pendingPolicySiteId === product.siteId;
                    return (
                      <Table.Row key={product.siteId}>
                        <Table.Cell>
                          <div className="arcops-agents-product-cell">
                            <SiteMark name={product.name} domain={product.domain} size="small" />
                            <div className="arcops-agents-product-meta">
                              <strong>{product.name}</strong>
                              <small>{product.domain}</small>
                            </div>
                          </div>
                        </Table.Cell>
                        <Table.Cell>
                          <div className="arcops-agents-autodraft-cell">
                            <Switch
                              size="sm"
                              aria-label={`Auto-Draft for ${product.name}`}
                              checked={product.autoDraftEnabled}
                              disabled={!canManageWorkspace || isSaving}
                              onCheckedChange={(checked) =>
                                toggleAutoDraft.mutate({
                                  siteId: product.siteId,
                                  enabled: checked,
                                })
                              }
                            />
                            <Badge variant={product.autoDraftEnabled ? 'success' : 'neutral'}>
                              {isSaving ? 'Saving…' : product.autoDraftEnabled ? 'On' : 'Off'}
                            </Badge>
                          </div>
                        </Table.Cell>
                        <Table.Cell>
                          <div className="arcops-agents-facts-cell">
                            <div className="arcops-agents-facts-meta">
                              <span>
                                {formatCount(product.factsCount)}{' '}
                                {product.factsCount === 1 ? 'fact' : 'facts'} ·{' '}
                                {formatCount(product.policyCardsCount)}{' '}
                                {product.policyCardsCount === 1 ? 'policy' : 'policies'}
                              </span>
                              {product.factsStaleCount > 0 && (
                                <Badge variant="warning" appearance="dot">
                                  {formatCount(product.factsStaleCount)} stale
                                </Badge>
                              )}
                            </div>
                            <Link
                              className="arcops-agents-inline-link"
                              to="/w/$workspaceSlug/sites/$id/$view"
                              params={{
                                workspaceSlug,
                                id: String(product.siteId),
                                view: 'context',
                              }}
                              search={{} as never}
                            >
                              <span>Manage Fact Sheet</span>
                              <ArrowRightIcon size={12} />
                            </Link>
                          </div>
                        </Table.Cell>
                        <Table.Cell>
                          {product.factsLastSyncedAt
                            ? formatRelativeAge(product.factsLastSyncedAt)
                            : 'Never synced'}
                        </Table.Cell>
                        <Table.Cell>
                          <Link
                            className="arcops-agents-inline-link"
                            to="/w/$workspaceSlug/inbox"
                            params={{ workspaceSlug }}
                            search={{ site: product.siteId } as never}
                          >
                            <span>Open Inbox</span>
                            <ArrowRightIcon size={12} />
                          </Link>
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>

        {/* 4. Recent Agent Jobs */}
        <LayerCard
          className="arcops-agents-section"
          render={<section aria-label="Recent agent jobs" />}
        >
          <header className="arcops-agents-section-head">
            <div>
              <h2 className="arcops-agents-section-title">Recent agent jobs</h2>
              <p className="arcops-agents-section-desc">
                Last 20 daemon jobs across this workspace, with clickable Inbox threads and log
                tails.
              </p>
            </div>
            <div className="arcops-agents-section-meta">
              <Badge variant="neutral">
                {formatCount(jobs.length)} {jobs.length === 1 ? 'job' : 'jobs'}
              </Badge>
            </div>
          </header>

          {overview && jobs.length === 0 && (
            <div className="arcops-agents-empty">
              <div className="arcops-agents-empty-copy">
                <strong>No agent jobs yet</strong>
                <span>
                  Enable Auto-Draft on a product and start a Support Daemon to draft replies on
                  inbound threads.
                </span>
              </div>
            </div>
          )}

          {overview && jobs.length > 0 && (
            <div className="arcops-agents-table-wrap">
              <Table aria-label="Recent agent jobs">
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Status</Table.Head>
                    <Table.Head>Product</Table.Head>
                    <Table.Head>Target</Table.Head>
                    <Table.Head>Runtime</Table.Head>
                    <Table.Head>Updated</Table.Head>
                    <Table.Head>Logs</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {jobs.map((job) => {
                    const statusMeta = jobStatusBadge(job.status);
                    const safePrUrl = isSafeHttpUrl(job.resultPrUrl);
                    const hasDetails = Boolean(
                      job.errorMessage || job.logTail || job.resultSummary || job.resultPrUrl,
                    );
                    const isExpanded = Boolean(expandedJobUids[job.jobUid]);
                    return (
                      <Fragment key={job.jobUid}>
                        <Table.Row>
                          <Table.Cell>
                            <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                          </Table.Cell>
                          <Table.Cell>
                            <div className="arcops-agents-product-meta">
                              <strong>{job.siteName}</strong>
                              <small>{job.siteDomain}</small>
                            </div>
                          </Table.Cell>
                          <Table.Cell>
                            {job.kind === 'fix_issue' && job.issueId ? (
                              <div className="arcops-agents-target-cell">
                                <Link
                                  className="arcops-agents-thread-link"
                                  to="/w/$workspaceSlug/overview"
                                  params={{ workspaceSlug }}
                                  search={{ issue: job.issueId } as never}
                                >
                                  <strong>{job.issueTitle || `Issue #${job.issueId}`}</strong>
                                  <span className="arcops-agents-thread-meta">
                                    <span>Issue #{job.issueId}</span>
                                    <span>·</span>
                                    <span>{job.kind}</span>
                                  </span>
                                </Link>
                                {safePrUrl && (
                                  <a
                                    href={safePrUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="arcops-agents-inline-link"
                                  >
                                    <span>View PR</span>
                                    <ArrowSquareOutIcon size={12} aria-hidden="true" />
                                  </a>
                                )}
                              </div>
                            ) : job.threadId ? (
                              <Link
                                className="arcops-agents-thread-link"
                                to="/w/$workspaceSlug/inbox"
                                params={{ workspaceSlug }}
                                search={
                                  {
                                    site: job.siteId,
                                    mailThread: job.threadId,
                                    ...(job.resultDraftId ? { draft: job.resultDraftId } : {}),
                                  } as never
                                }
                              >
                                <strong>{job.threadSubject || `Thread #${job.threadId}`}</strong>
                                <span className="arcops-agents-thread-meta">
                                  <span>{channelLabel(job.threadChannel)}</span>
                                  <span>·</span>
                                  <span>{job.kind}</span>
                                </span>
                              </Link>
                            ) : (
                              <span className="arcops-agents-thread-meta">
                                <span>{job.kind}</span>
                              </span>
                            )}
                          </Table.Cell>
                          <Table.Cell>{job.runtimeMachineName || 'Unassigned'}</Table.Cell>
                          <Table.Cell>
                            {formatRelativeAge(job.updatedAt || job.createdAt) || 'just now'}
                          </Table.Cell>
                          <Table.Cell>
                            {hasDetails ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                icon={isExpanded ? CaretDownIcon : CaretRightIcon}
                                type="button"
                                onClick={() =>
                                  setExpandedJobUids((prev) => ({
                                    ...prev,
                                    [job.jobUid]: !prev[job.jobUid],
                                  }))
                                }
                              >
                                {isExpanded ? 'Hide' : job.errorMessage ? 'Error & logs' : 'Logs'}
                              </Button>
                            ) : (
                              <span>—</span>
                            )}
                          </Table.Cell>
                        </Table.Row>
                        {hasDetails && isExpanded && (
                          <Table.Row className="arcops-agents-job-detail-row">
                            <Table.Cell colSpan={6}>
                              <div className="arcops-agents-job-detail">
                                {job.errorMessage && (
                                  <div className="arcops-agents-job-error" role="alert">
                                    <strong>Error:</strong> {job.errorMessage}
                                  </div>
                                )}
                                {job.resultSummary && (
                                  <div className="arcops-agents-job-summary">
                                    <strong>Summary:</strong> {job.resultSummary}
                                  </div>
                                )}
                                {safePrUrl && (
                                  <a
                                    href={safePrUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="arcops-agents-inline-link"
                                  >
                                    <span>{safePrUrl}</span>
                                    <ArrowSquareOutIcon size={12} aria-hidden="true" />
                                  </a>
                                )}
                                {job.logTail && (
                                  <pre className="arcops-agents-job-log">{job.logTail}</pre>
                                )}
                              </div>
                            </Table.Cell>
                          </Table.Row>
                        )}
                      </Fragment>
                    );
                  })}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>
      </div>

      {policyEditorRuntime && !policyConfirmState && (
        <SettingsDialog
          title="Runtime dispatch policy"
          onClose={() => {
            if (policyBusy) return;
            setPolicyEditorRuntime(null);
            setPolicyError(null);
          }}
        >
          <form
            className="arcops-agents-policy-dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSavePolicyDraft();
            }}
          >
            <div className="arcops-agents-policy-runtime-meta">
              <div>
                <strong>{policyEditorRuntime.machineName}</strong> ·{' '}
                <span>Owner: {runtimeOwnerLabel(policyEditorRuntime)}</span>
              </div>
              <Badge
                variant={
                  runtimeDispatchPolicyMeta(
                    policyEditorRuntime.dispatchPolicy,
                    policyEditorRuntime.allowedDispatcherUserIds?.length ?? 0,
                  ).badgeVariant
                }
              >
                Current:{' '}
                {
                  runtimeDispatchPolicyMeta(
                    policyEditorRuntime.dispatchPolicy,
                    policyEditorRuntime.allowedDispatcherUserIds?.length ?? 0,
                  ).shortLabel
                }
              </Badge>
            </div>

            <Radio.Group<AgentRuntimeDispatchPolicy>
              legend="Who can dispatch fix_issue jobs to this runtime?"
              appearance="card"
              value={draftPolicy}
              onValueChange={(value) => setDraftPolicy(value)}
            >
              <Radio.Item<AgentRuntimeDispatchPolicy>
                value="private"
                label="Private (owner only)"
                description="Default. Only you can dispatch fix_issue jobs to this machine."
              />
              <Radio.Item<AgentRuntimeDispatchPolicy>
                value="specific_members"
                label="Selected teammates"
                description="Only you and checked workspace members can dispatch fix_issue jobs."
              />
              <Radio.Item<AgentRuntimeDispatchPolicy>
                value="workspace"
                label="Workspace (all members)"
                description="Any active member of this workspace can dispatch fix_issue jobs."
              />
            </Radio.Group>

            {draftPolicy === 'specific_members' && (
              <div className="arcops-agents-policy-members">
                {selectableTeammates.length > 0 ? (
                  <Checkbox.Group
                    legend="Allowed teammates"
                    value={draftAllowedMemberIds}
                    onValueChange={setDraftAllowedMemberIds}
                    className="arcops-event-checkboxes"
                  >
                    {selectableTeammates.map((member) => (
                      <Checkbox.Item
                        key={member.userId}
                        value={member.userId}
                        label={`${member.name?.trim() || member.email} (${member.role})`}
                      />
                    ))}
                  </Checkbox.Group>
                ) : (
                  <p className="arcops-agents-policy-hint">
                    No other workspace members found. You (owner) always retain dispatch access.
                  </p>
                )}
              </div>
            )}

            {policyError && (
              <div className="arcops-agents-form-error" role="alert">
                {policyError}
              </div>
            )}

            <div className="arcops-agents-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={policyBusy}
                onClick={() => {
                  setPolicyEditorRuntime(null);
                  setPolicyError(null);
                }}
              >
                Cancel
              </Button>
              <Button variant="primary" type="submit" loading={policyBusy} disabled={policyBusy}>
                Save policy
              </Button>
            </div>
          </form>
        </SettingsDialog>
      )}

      {policyConfirmState && (
        <SettingsDialog
          title={
            policyConfirmState.nextPolicy === 'private'
              ? 'Confirm runtime restriction'
              : 'Confirm shared runtime access'
          }
          onClose={() => {
            if (policyBusy) return;
            setPolicyConfirmState(null);
            setPolicyError(null);
          }}
        >
          <div className="arcops-agents-policy-dialog-form">
            <div className="arcops-agents-policy-runtime-meta">
              <div>
                <strong>{policyConfirmState.runtime.machineName}</strong> →{' '}
                <span>
                  {
                    runtimeDispatchPolicyMeta(
                      policyConfirmState.nextPolicy,
                      policyConfirmState.nextAllowedIds.length,
                    ).label
                  }
                </span>
              </div>
            </div>

            {policyConfirmState.requiresSharedConfirm && (
              <div className="arcops-agents-warning-box" role="alert">
                <WarningCircleIcon size={18} aria-hidden="true" />
                <div>
                  <strong>Shared-credential dispatch warning</strong>
                  <span>
                    Allowed teammates will be able to trigger <code>fix_issue</code> runs inside
                    your local git worktrees using your local git and <code>gh</code> credentials.
                    The local daemon also requires <code>--allow-shared-dispatch</code> to execute
                    jobs dispatched by teammates.
                  </span>
                </div>
              </div>
            )}

            {policyConfirmState.preview.affected_jobs_count > 0 && (
              <div className="arcops-agents-danger-box" role="alert">
                <WarningCircleIcon size={18} aria-hidden="true" />
                <div>
                  <strong>
                    {formatCount(policyConfirmState.preview.affected_jobs_count)} active{' '}
                    {policyConfirmState.preview.affected_jobs_count === 1 ? 'job' : 'jobs'} will be
                    canceled
                  </strong>
                  <span>
                    Applying this change immediately cancels queued or running jobs dispatched by
                    removed users with <code>runtime_access_revoked</code> and reopens{' '}
                    {policyConfirmState.preview.affected_issue_ids.length > 0
                      ? `issues ${policyConfirmState.preview.affected_issue_ids.map((id) => `#${id}`).join(', ')}`
                      : 'those issues'}
                    .
                  </span>
                </div>
              </div>
            )}

            {policyError && (
              <div className="arcops-agents-form-error" role="alert">
                {policyError}
              </div>
            )}

            <div className="arcops-agents-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={policyBusy}
                onClick={() => {
                  setPolicyConfirmState(null);
                  setPolicyError(null);
                }}
              >
                {policyEditorRuntime ? 'Back' : 'Cancel'}
              </Button>
              <Button
                variant={
                  policyConfirmState.preview.affected_jobs_count > 0 ? 'destructive' : 'primary'
                }
                type="button"
                loading={applyRuntimePolicy.isPending}
                disabled={policyBusy}
                onClick={() => void handleConfirmPolicyApply()}
              >
                Confirm &amp; apply policy
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}

      {revokeKeyTarget && (
        <SettingsDialog
          title="Revoke API key"
          onClose={() => !revokeApiKey.isPending && setRevokeKeyTarget(null)}
        >
          <div className="arcops-agents-policy-dialog-form">
            <p className="arcops-agents-wizard-panel-copy">
              <strong>{revokeKeyTarget.name}</strong> will immediately stop working for any daemon
              or CLI using it.
            </p>
            {revokeApiKey.isError && (
              <div className="arcops-agents-form-error" role="alert">
                {revokeApiKey.error.message}
              </div>
            )}
            <div className="arcops-agents-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={revokeApiKey.isPending}
                onClick={() => setRevokeKeyTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                type="button"
                loading={revokeApiKey.isPending}
                disabled={revokeApiKey.isPending}
                onClick={() => revokeApiKey.mutate(revokeKeyTarget.id)}
              >
                Revoke key
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}
