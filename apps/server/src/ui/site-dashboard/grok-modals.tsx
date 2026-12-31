import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  ArrowSquareOutIcon,
  ArrowsClockwiseIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChartBarIcon,
  CheckIcon,
  CopyIcon,
  CubeIcon,
  CurrencyDollarIcon,
  EnvelopeSimpleIcon,
  GearIcon,
  LightningIcon,
  LinkSimpleIcon,
  MagnifyingGlassIcon,
  PlugsIcon,
  PlusIcon,
  ShieldCheckIcon,
  SignOutIcon,
  TrashIcon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AccountAvatar } from '@/ui/account-settings';
import { openConnectorPopup, subscribeConnectorCompletion } from '@/ui/connector-popup';
import { openGithubInstallPopup } from '@/ui/github-install';
import { GrokSelect, GrokTimezoneSelect } from '@/ui/grok-select';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';
import { SiteMark } from '@/ui/site-mark';
import {
  bingWorkspaceConnectionsQueryOptions,
  emailConnectionsQueryOptions,
  eventDestinationsQueryOptions,
  githubRepositoriesQueryOptions,
  githubSiteBindingQueryOptions,
  githubWorkspaceConnectionsQueryOptions,
  gscWorkspaceConnectionsQueryOptions,
  siteBingDoctorQueryOptions,
  siteEmailChannelsQueryOptions,
  siteGa4PropertiesQueryOptions,
  siteGscDoctorQueryOptions,
  siteGscPropertiesQueryOptions,
  siteIntegrationReadbackQueryOptions,
  sitePaymentsQueryOptions,
  sitePlatformBillingQueryOptions,
  siteSocialQueryOptions,
  siteDiscordBotsQueryOptions,
  siteTelegramBotsQueryOptions,
  siteWebWidgetQueryOptions,
  siteYandexDoctorQueryOptions,
  sitesQueryOptions,
  workspaceInvitationsQueryOptions,
  workspaceMembersQueryOptions,
  workspacePlatformBillingQueryOptions,
  workspaceQueryOptions,
  yandexWorkspaceConnectionsQueryOptions,
  type EventDestination,
  type EventDestinationTransport,
  type PlatformBillingPayload,
  type WorkspaceMember,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { type WorkspaceModalTab, workspacePath } from '@/ui/workspace-route';
import { defaultArcopsMailbox } from './inbox-view';
import {
  emailConnectionAccountLabel,
  encodeGooglePropertyOptionValue,
  resolveBoundGa4OptionValue,
  resolveBoundGscOptionValue,
  workspaceGrantStatusLabel,
} from './multi-workspace-oauth-state';
import { syncConnectAppsSelectedProductId } from './connect-modal-state';
import {
  AppActionButton,
  AppBanner,
  AppCopyButton,
  AppSection,
  AppSwitchRow,
} from './connect-app-primitives';
import { DiscordSettings } from './discord-settings';
import { TelegramSettings } from './telegram-settings';
import { WebWidgetSettings } from './web-widget-settings';

type MemberRole = 'admin' | 'member';

function modalMemberInitials(value: string): string {
  return (
    value
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .map((part) => part[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'U'
  );
}

export function GrokSettingsModal({
  open,
  initialTab = 'general',
  onTabChange,
  onClose,
  workspaceId,
  workspaceName,
  workspaceSlug,
  workspaceRole = 'member',
  siteId,
  displayName,
  email,
  initials,
  image,
  onSignOut,
}: {
  open: boolean;
  initialTab?: WorkspaceModalTab;
  onTabChange?: (tab: WorkspaceModalTab) => void;
  onClose: () => void;
  onOpenConnectApps?: () => void;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  workspaceRole?: string;
  siteId: number;
  displayName: string;
  email?: string;
  initials: string;
  image?: string | null;
  onSignOut: () => void;
}) {
  const [tab, setTab] = useState<'general' | 'members' | 'usage'>(
    initialTab === 'usage' ? 'usage' : initialTab === 'members' ? 'members' : 'general',
  );
  const queryClient = useQueryClient();

  const [copiedUserEmail, setCopiedUserEmail] = useState(false);
  const [copiedWorkspaceSlug, setCopiedWorkspaceSlug] = useState(false);
  const [workspaceNameInput, setWorkspaceNameInput] = useState(workspaceName);
  const [workspaceNameSaved, setWorkspaceNameSaved] = useState(false);

  // Members tab state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<MemberRole>('member');
  const [inviteSentMessage, setInviteSentMessage] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const canManageWorkspace = workspaceRole === 'owner' || workspaceRole === 'admin';

  useEffect(() => {
    setWorkspaceNameInput(workspaceName);
  }, [workspaceId, workspaceName]);

  useEffect(() => {
    if (open && initialTab) {
      setTab(initialTab === 'usage' ? 'usage' : initialTab === 'members' ? 'members' : 'general');
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, true),
    enabled: Boolean(open && workspaceId),
  });
  const allSites = useMemo(() => sitesQuery.data?.sites ?? [], [sitesQuery.data?.sites]);
  const activeSites = useMemo(() => allSites.filter((s) => !s.archived_at), [allSites]);
  const site = activeSites.find((candidate) => candidate.id === siteId) ?? activeSites[0];
  const resolvedSiteId = site?.id ?? siteId;
  const billingSiteId = resolvedSiteId > 0 ? resolvedSiteId : (allSites[0]?.id ?? 0);

  const billingQueryKey =
    billingSiteId > 0
      ? sitePlatformBillingQueryOptions(workspaceId, billingSiteId).queryKey
      : workspacePlatformBillingQueryOptions(workspaceId).queryKey;

  const billingQuery = useQuery<PlatformBillingPayload>({
    queryKey: billingQueryKey,
    queryFn: ({ signal }) =>
      apiFetch<PlatformBillingPayload>(
        billingSiteId > 0 ? `/api/sites/${billingSiteId}/billing` : '/api/billing/workspace',
        { signal },
      ),
    staleTime: 15_000,
    enabled: Boolean(open && workspaceId && !sitesQuery.isPending),
  });

  const membersQuery = useQuery({
    ...workspaceMembersQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId && tab === 'members'),
  });
  const invitationsQuery = useQuery({
    ...workspaceInvitationsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId && tab === 'members'),
  });

  const wsSettings = billingQuery.data?.workspace_settings;
  const wsUsage = billingQuery.data?.workspace_usage;

  const updateWorkspacePrefs = useMutation({
    mutationFn: (payload: {
      name?: string;
      settings?: {
        timezone?: string;
        resolvedTimezone?: string;
      };
      billing?: {
        autoTopUp?: {
          enabled?: boolean;
          thresholdCents?: number;
          amountCents?: number;
        };
      };
    }) =>
      apiFetch('/api/auth/workspace', {
        method: 'PATCH',
        body: JSON.stringify({
          organizationId: workspaceId,
          ...payload,
        }),
      }),
    onSuccess: async (_data, vars) => {
      if (vars.name !== undefined) {
        setWorkspaceNameSaved(true);
        window.setTimeout(() => setWorkspaceNameSaved(false), 2000);
        await queryClient.invalidateQueries({ queryKey: workspaceQueryOptions().queryKey });
      }
      await queryClient.invalidateQueries({
        queryKey:
          billingSiteId > 0
            ? sitePlatformBillingQueryOptions(workspaceId, billingSiteId).queryKey
            : workspacePlatformBillingQueryOptions(workspaceId).queryKey,
      });
    },
  });

  const refreshMembersData = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: workspaceMembersQueryOptions(workspaceId).queryKey,
      }),
      queryClient.invalidateQueries({
        queryKey: workspaceInvitationsQueryOptions(workspaceId).queryKey,
      }),
    ]);
  };

  const inviteMember = useMutation({
    mutationFn: ({
      resend = false,
      targetEmail = inviteEmail,
      targetRole = inviteRole,
    }: { resend?: boolean; targetEmail?: string; targetRole?: string } = {}) =>
      apiFetch('/api/auth/organization/invite-member', {
        method: 'POST',
        body: JSON.stringify({
          email: targetEmail.trim().toLowerCase(),
          role: targetRole,
          organizationId: workspaceId,
          resend,
        }),
      }),
    onSuccess: async (_data, vars) => {
      if (!vars?.resend) {
        setInviteEmail('');
      }
      setInviteSentMessage(vars?.resend ? 'Invitation resent.' : 'Invitation sent.');
      window.setTimeout(() => setInviteSentMessage(''), 2500);
      await refreshMembersData();
    },
  });

  const updateMemberRole = useMutation({
    mutationFn: ({ memberId, nextRole }: { memberId: string; nextRole: MemberRole }) =>
      apiFetch('/api/auth/organization/update-member-role', {
        method: 'POST',
        body: JSON.stringify({ memberId, role: nextRole, organizationId: workspaceId }),
      }),
    onSuccess: refreshMembersData,
  });

  const removeMember = useMutation({
    mutationFn: (member: WorkspaceMember) =>
      apiFetch('/api/auth/organization/remove-member', {
        method: 'POST',
        body: JSON.stringify({ memberIdOrEmail: member.id, organizationId: workspaceId }),
      }),
    onSuccess: async () => {
      setConfirmRemoveId(null);
      await refreshMembersData();
    },
  });

  const cancelInvitation = useMutation({
    mutationFn: (invitationId: string) =>
      apiFetch('/api/auth/organization/cancel-invitation', {
        method: 'POST',
        body: JSON.stringify({ invitationId }),
      }),
    onSuccess: refreshMembersData,
  });

  const openStripePortal = useMutation({
    mutationFn: async () =>
      apiFetch<{ portal_url: string }>(`/api/sites/${billingSiteId}/billing/portal`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: (res) => {
      if (res.portal_url && typeof window !== 'undefined') {
        window.location.assign(res.portal_url);
      }
    },
  });

  const ensureBillingSiteId = async (): Promise<number> => {
    if (billingSiteId > 0) return billingSiteId;
    const fallbackDomain = `${(workspaceSlug || 'product').replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'product'}.arcops.cc`;
    const fallbackName =
      (workspaceName || 'My Product').replace(/'s Workspace$/i, '').trim() || 'My Product';
    const res = await fetch('/api/sites', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: fallbackName, domain: fallbackDomain }),
    });
    const data = (await res.json().catch(() => ({}))) as { site?: { id: number } };
    if (res.ok && data.site?.id) {
      await queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] });
      return data.site.id;
    }
    const listRes = await fetch('/api/sites', { credentials: 'include' });
    const listData = (await listRes.json().catch(() => ({}))) as { sites?: Array<{ id: number }> };
    if (listData.sites?.[0]?.id) return listData.sites[0].id;
    throw new Error('Add your first product in Chat or Products before starting checkout.');
  };

  const [billingInterval, setBillingInterval] = useState<'month' | 'year'>(() => {
    if (typeof window === 'undefined') return 'month';
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('interval');
      if (fromUrl === 'year' || fromUrl === 'month') return fromUrl;
      const stored = window.sessionStorage.getItem('arcops.pendingBillingInterval');
      if (stored === 'year' || stored === 'month') return stored;
    } catch {
      // Ignore storage access failures.
    }
    return 'month';
  });

  const startStripeCheckout = useMutation({
    mutationFn: async (
      input:
        | 'starter'
        | 'pro'
        | 'starter_v2'
        | 'growth_v2'
        | 'studio_v2'
        | {
            plan: 'starter' | 'pro' | 'starter_v2' | 'growth_v2' | 'studio_v2';
            interval?: 'month' | 'year';
          } = 'pro',
    ) => {
      const targetSiteId = await ensureBillingSiteId();
      const payload = typeof input === 'string' ? { plan: input } : input;
      return apiFetch<{ checkout_url: string }>(`/api/sites/${targetSiteId}/billing/checkout`, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(payload),
      });
    },
    onSuccess: (res) => {
      if (res.checkout_url && typeof window !== 'undefined') {
        try {
          window.sessionStorage.removeItem('arcops.pendingBillingInterval');
        } catch {
          // Ignore storage access failures.
        }
        window.location.assign(res.checkout_url);
      }
    },
  });

  const startTopupCheckout = useMutation({
    mutationFn: async (topupDollars: 10 | 25 | 100) => {
      const targetSiteId = await ensureBillingSiteId();
      return apiFetch<{ checkout_url: string }>(`/api/sites/${targetSiteId}/billing/checkout`, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ topupDollars }),
      });
    },
    onSuccess: (res) => {
      if (res.checkout_url && typeof window !== 'undefined') {
        window.location.assign(res.checkout_url);
      }
    },
  });

  if (!open) return null;

  const currentTimezone = wsSettings?.timezone ?? 'Auto-detect';
  const trimmedWorkspaceName = workspaceNameInput.trim();
  const workspaceNameDirty =
    Boolean(trimmedWorkspaceName) && trimmedWorkspaceName !== workspaceName;
  const memberList = membersQuery.data?.members ?? [];
  const pendingInvitations = (invitationsQuery.data ?? []).filter(
    (item) => item.status === 'pending',
  );

  const planTier = wsUsage?.plan_tier ?? 'free_trial';
  const productsUsed = wsUsage?.products_used ?? activeSites.length;
  const productLimit = wsUsage?.product_limit ?? 1;
  const v2Enabled = Boolean(billingQuery.data?.v2?.enabled);
  const v2ActiveTier = billingQuery.data?.v2?.active_tier ?? null;
  const planBadgeLabel = v2Enabled
    ? v2ActiveTier === 'studio_v2'
      ? 'Studio'
      : v2ActiveTier === 'growth_v2'
        ? 'Growth'
        : v2ActiveTier === 'starter_v2'
          ? 'Starter'
          : 'Cloud Free'
    : productLimit > 5
      ? 'Custom / Partner'
      : planTier === 'pro'
        ? 'Ultra'
        : planTier === 'starter'
          ? 'Pro'
          : 'Free';
  const productLimitSafe = Math.max(1, productLimit);
  const productUsagePercent = Math.min(100, Math.round((productsUsed / productLimitSafe) * 100));
  const hasActiveSubscription =
    billingQuery.data?.access?.source === 'subscription' &&
    billingQuery.data?.access?.access_state !== 'required';
  const isPartnerOrComplimentary = Boolean(
    wsUsage?.is_complimentary ||
    billingQuery.data?.access?.source === 'complimentary' ||
    billingQuery.data?.access?.source === 'internal',
  );
  const checkoutEnabled = billingQuery.data ? billingQuery.data.checkout_enabled : false;

  const tabTitle =
    tab === 'general' ? 'General' : tab === 'members' ? 'Members' : 'Usage & Billing';

  return (
    <div
      className="arcops-grok-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="arcops-grok-modal-card is-settings-split">
        <nav className="arcops-grok-modal-sidebar" aria-label="Settings sections">
          <button
            type="button"
            className="arcops-grok-modal-nav-item"
            data-active={tab === 'general' ? 'true' : undefined}
            onClick={() => {
              setTab('general');
              onTabChange?.('general');
            }}
          >
            <GearIcon size={16} aria-hidden="true" />
            <span>General</span>
          </button>
          <button
            type="button"
            className="arcops-grok-modal-nav-item"
            data-active={tab === 'usage' ? 'true' : undefined}
            onClick={() => {
              setTab('usage');
              onTabChange?.('usage');
            }}
          >
            <ChartBarIcon size={16} aria-hidden="true" />
            <span>Usage &amp; Billing</span>
          </button>
          <button
            type="button"
            className="arcops-grok-modal-nav-item"
            data-active={tab === 'members' ? 'true' : undefined}
            onClick={() => {
              setTab('members');
              onTabChange?.('members');
            }}
          >
            <UsersIcon size={16} aria-hidden="true" />
            <span>Members</span>
          </button>
        </nav>

        <div className="arcops-grok-modal-main">
          <header className="arcops-grok-modal-main-header">
            <h2>{tabTitle}</h2>
            <button
              type="button"
              className="arcops-grok-modal-close"
              onClick={onClose}
              aria-label="Close settings"
            >
              <XIcon size={18} aria-hidden="true" />
            </button>
          </header>

          <div className="arcops-grok-modal-pane">
            {tab === 'general' && (
              <div className="arcops-grok-modal-stack">
                {/* Account Card */}
                <section className="arcops-grok-modal-group">
                  <h3>Account</h3>
                  <div className="arcops-grok-modal-box is-row">
                    <div className="arcops-grok-modal-identity">
                      <AccountAvatar
                        image={image}
                        initials={initials}
                        className="arcops-grok-modal-avatar"
                      />
                      <div>
                        <strong>{displayName}</strong>
                        {email && (
                          <button
                            type="button"
                            className="arcops-grok-email-copy-inline"
                            onClick={() => {
                              void navigator.clipboard?.writeText(email);
                              setCopiedUserEmail(true);
                              window.setTimeout(() => setCopiedUserEmail(false), 1500);
                            }}
                          >
                            <span>{email}</span>
                            {copiedUserEmail ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="arcops-grok-modal-actions">
                      <button type="button" className="arcops-grok-soft-pill" onClick={onSignOut}>
                        <span>Sign Out</span>
                      </button>
                    </div>
                  </div>
                </section>

                {/* Workspace Details & Preferences */}
                <section className="arcops-grok-modal-group">
                  <h3>Workspace</h3>
                  <div className="arcops-grok-modal-box is-stack">
                    <div className="arcops-grok-modal-row">
                      <div>
                        <strong>Workspace name</strong>
                        <span>Shown in the workspace switcher and member invitations.</span>
                      </div>
                      {canManageWorkspace ? (
                        <form
                          className="arcops-grok-modal-inline-form"
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!workspaceNameDirty || updateWorkspacePrefs.isPending) return;
                            updateWorkspacePrefs.mutate({ name: trimmedWorkspaceName });
                          }}
                        >
                          <input
                            type="text"
                            aria-label="Workspace name"
                            value={workspaceNameInput}
                            maxLength={100}
                            onChange={(e) => setWorkspaceNameInput(e.target.value)}
                            className="arcops-grok-modal-input"
                          />
                          <button
                            type="submit"
                            className="arcops-grok-soft-pill"
                            disabled={!workspaceNameDirty || updateWorkspacePrefs.isPending}
                          >
                            <span>
                              {updateWorkspacePrefs.isPending
                                ? 'Saving…'
                                : workspaceNameSaved
                                  ? 'Saved'
                                  : 'Save'}
                            </span>
                          </button>
                        </form>
                      ) : (
                        <span>{workspaceName}</span>
                      )}
                    </div>

                    <div className="arcops-grok-modal-row">
                      <div>
                        <strong>Workspace URL</strong>
                        <span>Direct workspace link path.</span>
                      </div>
                      <button
                        type="button"
                        className="arcops-grok-email-copy-inline"
                        onClick={() => {
                          void navigator.clipboard?.writeText(`/w/${workspaceSlug}`);
                          setCopiedWorkspaceSlug(true);
                          window.setTimeout(() => setCopiedWorkspaceSlug(false), 1500);
                        }}
                      >
                        <code>/w/{workspaceSlug}</code>
                        {copiedWorkspaceSlug ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                    </div>

                    <div className="arcops-grok-modal-row">
                      <div>
                        <strong>Timezone</strong>
                      </div>
                      <GrokTimezoneSelect
                        value={currentTimezone}
                        onChange={(nextTz) => {
                          const resolvedTz =
                            typeof Intl !== 'undefined'
                              ? Intl.DateTimeFormat().resolvedOptions().timeZone ||
                                'America/Los_Angeles'
                              : 'America/Los_Angeles';
                          updateWorkspacePrefs.mutate({
                            settings: {
                              timezone: nextTz,
                              resolvedTimezone: nextTz === 'Auto-detect' ? resolvedTz : nextTz,
                            },
                          });
                        }}
                      />
                    </div>
                  </div>
                  {updateWorkspacePrefs.isError && (
                    <div className="arcops-grok-modal-error" role="alert">
                      {updateWorkspacePrefs.error instanceof Error
                        ? updateWorkspacePrefs.error.message
                        : 'Could not save workspace settings.'}
                    </div>
                  )}
                </section>
              </div>
            )}

            {tab === 'members' && (
              <div className="arcops-grok-modal-stack">
                {/* Invite a teammate */}
                <section className="arcops-grok-modal-group">
                  <h3>Invite teammate</h3>
                  <div className="arcops-grok-modal-box">
                    {canManageWorkspace ? (
                      <>
                        <form
                          className="arcops-grok-modal-inline-form"
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!inviteEmail.trim() || inviteMember.isPending) return;
                            inviteMember.mutate({});
                          }}
                        >
                          <input
                            type="email"
                            aria-label="Teammate email"
                            value={inviteEmail}
                            onChange={(e) => setInviteEmail(e.target.value)}
                            placeholder="teammate@company.com"
                            className="arcops-grok-modal-input"
                            required
                          />
                          <GrokSelect<MemberRole>
                            ariaLabel="Invite role"
                            value={inviteRole}
                            options={[
                              { value: 'admin', label: 'Admin' },
                              { value: 'member', label: 'Member' },
                            ]}
                            onChange={(nextRole) => setInviteRole(nextRole)}
                          />
                          <button
                            type="submit"
                            className="arcops-grok-soft-pill is-dark"
                            disabled={!inviteEmail.trim() || inviteMember.isPending}
                          >
                            <span>{inviteMember.isPending ? 'Sending…' : 'Send invite'}</span>
                          </button>
                        </form>
                        <p className="arcops-grok-modal-hint">
                          <strong>Admin</strong> can manage products, reply to inbox threads,
                          configure integrations, and create agent keys. <strong>Member</strong> has
                          read-only access.
                        </p>
                      </>
                    ) : (
                      <p className="arcops-grok-modal-hint">
                        Only workspace owners or admins can invite or manage team members.
                      </p>
                    )}
                    {inviteSentMessage && (
                      <div className="arcops-grok-modal-success" role="status">
                        {inviteSentMessage}
                      </div>
                    )}
                    {(inviteMember.isError ||
                      updateMemberRole.isError ||
                      removeMember.isError ||
                      cancelInvitation.isError) && (
                      <div className="arcops-grok-modal-error" role="alert">
                        {(inviteMember.error ??
                          updateMemberRole.error ??
                          removeMember.error ??
                          cancelInvitation.error) instanceof Error
                          ? (
                              inviteMember.error ??
                              updateMemberRole.error ??
                              removeMember.error ??
                              cancelInvitation.error
                            )?.message
                          : 'Member update failed.'}
                      </div>
                    )}
                  </div>
                </section>

                {/* Active members */}
                <section className="arcops-grok-modal-group">
                  <h3>Members ({memberList.length})</h3>
                  <div className="arcops-grok-modal-box">
                    {membersQuery.isPending ? (
                      <p className="arcops-grok-modal-hint">Loading workspace members…</p>
                    ) : membersQuery.isError ? (
                      <div className="arcops-grok-modal-error" role="alert">
                        {membersQuery.error instanceof Error
                          ? membersQuery.error.message
                          : 'Could not load workspace members.'}
                      </div>
                    ) : memberList.length === 0 ? (
                      <p className="arcops-grok-modal-hint">No members found in this workspace.</p>
                    ) : (
                      <div className="arcops-grok-member-list">
                        {memberList.map((member) => {
                          const isSelf =
                            Boolean(email) &&
                            member.user.email.toLowerCase() === email?.toLowerCase();
                          const isOwner = member.role === 'owner';
                          const canEditMember = canManageWorkspace && !isOwner && !isSelf;
                          return (
                            <div key={member.id} className="arcops-grok-member-row">
                              <div className="arcops-grok-member-info">
                                <AccountAvatar
                                  image={member.user.image}
                                  initials={modalMemberInitials(
                                    member.user.name || member.user.email,
                                  )}
                                  className="arcops-grok-modal-avatar"
                                />
                                <div className="arcops-grok-member-meta">
                                  <div className="arcops-grok-member-title-row">
                                    <strong>{member.user.name || member.user.email}</strong>
                                    {isSelf && <span className="arcops-grok-plan-badge">You</span>}
                                  </div>
                                  <span>{member.user.email}</span>
                                </div>
                              </div>

                              <div className="arcops-grok-member-actions">
                                {canEditMember ? (
                                  <GrokSelect<MemberRole>
                                    ariaLabel={`Role for ${member.user.email}`}
                                    align="right"
                                    value={member.role === 'admin' ? 'admin' : 'member'}
                                    options={[
                                      { value: 'admin', label: 'Admin' },
                                      { value: 'member', label: 'Member' },
                                    ]}
                                    onChange={(nextRole) =>
                                      updateMemberRole.mutate({ memberId: member.id, nextRole })
                                    }
                                  />
                                ) : (
                                  <span
                                    className={`arcops-grok-plan-badge${isOwner ? ' is-active' : ''}`}
                                  >
                                    {member.role.charAt(0).toUpperCase() + member.role.slice(1)}
                                  </span>
                                )}

                                {canEditMember &&
                                  (confirmRemoveId === member.id ? (
                                    <>
                                      <button
                                        type="button"
                                        className="arcops-grok-soft-pill is-danger"
                                        disabled={removeMember.isPending}
                                        onClick={() => removeMember.mutate(member)}
                                      >
                                        <span>Confirm</span>
                                      </button>
                                      <button
                                        type="button"
                                        className="arcops-grok-soft-pill"
                                        disabled={removeMember.isPending}
                                        onClick={() => setConfirmRemoveId(null)}
                                      >
                                        <span>Cancel</span>
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="arcops-grok-soft-pill"
                                      onClick={() => setConfirmRemoveId(member.id)}
                                    >
                                      <span>Remove</span>
                                    </button>
                                  ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>

                {invitationsQuery.isError && (
                  <section className="arcops-grok-modal-group">
                    <h3>Pending invitations</h3>
                    <div className="arcops-grok-modal-box">
                      <div className="arcops-grok-modal-error" role="alert">
                        {invitationsQuery.error instanceof Error
                          ? invitationsQuery.error.message
                          : 'Could not load pending invitations.'}
                      </div>
                    </div>
                  </section>
                )}

                {/* Pending invitations */}
                {pendingInvitations.length > 0 && (
                  <section className="arcops-grok-modal-group">
                    <h3>Pending invitations ({pendingInvitations.length})</h3>
                    <div className="arcops-grok-modal-box">
                      <div className="arcops-grok-member-list">
                        {pendingInvitations.map((inv) => (
                          <div key={inv.id} className="arcops-grok-member-row">
                            <div className="arcops-grok-member-info">
                              <AccountAvatar
                                initials={modalMemberInitials(inv.email)}
                                className="arcops-grok-modal-avatar"
                              />
                              <div className="arcops-grok-member-meta">
                                <div className="arcops-grok-member-title-row">
                                  <strong>{inv.email}</strong>
                                  <span className="arcops-grok-plan-badge">
                                    {inv.role.charAt(0).toUpperCase() + inv.role.slice(1)}
                                  </span>
                                </div>
                                <span>Expires {new Date(inv.expiresAt).toLocaleDateString()}</span>
                              </div>
                            </div>

                            {canManageWorkspace && (
                              <div className="arcops-grok-member-actions">
                                <button
                                  type="button"
                                  className="arcops-grok-soft-pill"
                                  disabled={inviteMember.isPending || cancelInvitation.isPending}
                                  onClick={() =>
                                    inviteMember.mutate({
                                      resend: true,
                                      targetEmail: inv.email,
                                      targetRole: inv.role,
                                    })
                                  }
                                >
                                  <span>Resend</span>
                                </button>
                                <button
                                  type="button"
                                  className="arcops-grok-soft-pill"
                                  disabled={inviteMember.isPending || cancelInvitation.isPending}
                                  onClick={() => cancelInvitation.mutate(inv.id)}
                                >
                                  <span>Cancel</span>
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </section>
                )}
              </div>
            )}

            {tab === 'usage' && (
              <div className="arcops-grok-modal-stack">
                {/* 1. Workspace Plan & Limits Card */}
                <div>
                  <div className="arcops-grok-modal-box">
                    <div className="arcops-grok-modal-row">
                      <strong>Workspace Plan &amp; Limits</strong>
                      <span
                        className={`arcops-grok-plan-badge${planTier !== 'free_trial' || productLimit > 5 ? ' is-active' : ''}`}
                      >
                        {planBadgeLabel}
                      </span>
                    </div>
                    <div className="arcops-grok-usage-big">
                      {productsUsed} of {productLimit}
                      <span>active {productLimit === 1 ? 'product' : 'products'}</span>
                    </div>
                    <div
                      className="arcops-grok-usage-bar"
                      role="progressbar"
                      aria-label="Active products usage"
                      aria-valuenow={productsUsed}
                      aria-valuemin={0}
                      aria-valuemax={productLimitSafe}
                    >
                      <div
                        className="arcops-grok-usage-bar-fill"
                        style={{
                          width: `${productsUsed > 0 ? Math.max(3, productUsagePercent) : 0}%`,
                        }}
                      />
                    </div>
                    <div className="arcops-grok-usage-reset">
                      {isPartnerOrComplimentary
                        ? 'Complimentary partner access is active on this workspace. No subscription or payment required.'
                        : 'Arcops connects your workspace to local coding agents and support daemons running on your own compute, with no cloud usage caps or token meters.'}
                    </div>
                  </div>
                </div>

                {v2Enabled && (
                  <section className="arcops-grok-modal-group">
                    <div className="arcops-grok-plan-section-head">
                      <h3>Managed Tool Credits</h3>
                    </div>
                    <div className="arcops-grok-modal-box">
                      <div className="arcops-grok-modal-row">
                        <div>
                          <strong>
                            ${((wsUsage?.credits_remaining_cents ?? 0) / 100).toFixed(2)} balance
                          </strong>
                          <span>
                            One-time prepaid packs for DataForSEO, Ahrefs, and AI Search tools.
                          </span>
                        </div>
                        <div className="arcops-grok-modal-actions">
                          {([10, 25, 100] as const).map((dollars) => (
                            <button
                              key={dollars}
                              type="button"
                              className="arcops-grok-soft-pill"
                              disabled={
                                !billingQuery.data?.v2?.topup_packs_enabled ||
                                startTopupCheckout.isPending
                              }
                              onClick={() => startTopupCheckout.mutate(dollars)}
                            >
                              <span>
                                {startTopupCheckout.isPending &&
                                startTopupCheckout.variables === dollars
                                  ? 'Opening…'
                                  : `+$${dollars}`}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                      {startTopupCheckout.isError && (
                        <div className="arcops-grok-modal-error" role="alert">
                          {startTopupCheckout.error instanceof Error
                            ? startTopupCheckout.error.message
                            : 'Could not start Tool Credits checkout.'}
                        </div>
                      )}
                    </div>
                  </section>
                )}

                {(Boolean(wsUsage?.auto_top_up?.enabled) ||
                  (wsUsage?.credits_remaining_cents ?? 0) > 0) && (
                  <div>
                    <div className="arcops-grok-modal-box">
                      <div className="arcops-grok-modal-row">
                        <strong>Legacy Usage Credits &amp; Auto Top-Up</strong>
                        {wsUsage?.auto_top_up?.enabled && (
                          <button
                            type="button"
                            className="arcops-grok-soft-pill is-dark"
                            disabled={updateWorkspacePrefs.isPending}
                            onClick={() =>
                              updateWorkspacePrefs.mutate({
                                billing: {
                                  autoTopUp: {
                                    enabled: false,
                                  },
                                },
                              })
                            }
                          >
                            <span>
                              {updateWorkspacePrefs.isPending
                                ? 'Disabling…'
                                : 'Disable auto top-up'}
                            </span>
                          </button>
                        )}
                      </div>
                      <div className="arcops-grok-usage-big">
                        ${((wsUsage?.credits_remaining_cents ?? 0) / 100).toFixed(2)}
                        <span>remaining</span>
                      </div>
                      <div className="arcops-grok-usage-reset">
                        {wsUsage?.auto_top_up?.enabled
                          ? 'Legacy auto top-up is enabled on this workspace. Disable it here to prevent automatic off-session credit reloads.'
                          : 'Remaining prepaid credit balance from legacy billing.'}
                      </div>
                    </div>
                  </div>
                )}

                {/* 2. Plan & Products (Hide Stripe Checkout upgrade grid for complimentary/partner workspaces) */}
                {isPartnerOrComplimentary && !hasActiveSubscription ? (
                  <section className="arcops-grok-modal-group">
                    <div className="arcops-grok-plan-section-head">
                      <h3>
                        Partner Access ({productsUsed} of {productLimit}{' '}
                        {productLimit === 1 ? 'product' : 'products'} active)
                      </h3>
                    </div>
                    <div className="arcops-grok-modal-box">
                      <div className="arcops-grok-modal-row">
                        <div>
                          <strong>Complimentary multi-product quota active</strong>
                          <span>
                            Up to {productLimit} active products, Unified Inbox (Email + Telegram),
                            and unlimited local Agent Runtimes are included for this workspace.
                          </span>
                        </div>
                        <span className="arcops-grok-plan-badge is-active">Active</span>
                      </div>
                    </div>
                  </section>
                ) : (
                  <section className="arcops-grok-modal-group">
                    <div className="arcops-grok-plan-section-head">
                      <h3>
                        Plan &amp; Products ({productsUsed} of {productLimit}{' '}
                        {productLimit === 1 ? 'product' : 'products'} active)
                      </h3>
                      <div className="arcops-grok-modal-actions">
                        {v2Enabled && !hasActiveSubscription && (
                          <div
                            className="arcops-grok-modal-actions"
                            role="group"
                            aria-label="Billing interval"
                          >
                            <button
                              type="button"
                              className={`arcops-grok-soft-pill${billingInterval === 'month' ? ' is-dark' : ''}`}
                              aria-pressed={billingInterval === 'month'}
                              onClick={() => setBillingInterval('month')}
                            >
                              <span>Monthly</span>
                            </button>
                            <button
                              type="button"
                              className={`arcops-grok-soft-pill${billingInterval === 'year' ? ' is-dark' : ''}`}
                              aria-pressed={billingInterval === 'year'}
                              onClick={() => setBillingInterval('year')}
                            >
                              <span>Annual (Save 20%)</span>
                            </button>
                          </div>
                        )}
                        {hasActiveSubscription && (
                          <button
                            type="button"
                            className="arcops-grok-usage-edit-btn"
                            disabled={openStripePortal.isPending}
                            onClick={() => openStripePortal.mutate()}
                          >
                            Invoices &amp; payment method &rarr;
                          </button>
                        )}
                      </div>
                    </div>

                    {startStripeCheckout.isError && (
                      <div className="arcops-grok-modal-error" role="alert">
                        {startStripeCheckout.error instanceof Error
                          ? startStripeCheckout.error.message
                          : 'Could not start subscription checkout.'}
                      </div>
                    )}

                    <div className="arcops-grok-plan-grid">
                      {billingQuery.data?.v2?.enabled ? (
                        (
                          [
                            {
                              id: 'starter_v2' as const,
                              name: 'Starter',
                              monthlyPrice: '$19',
                              annualPrice: '$15',
                              annualTotal: '$180/yr',
                              productLimit: 3,
                              summary:
                                'Up to 3 active products with Unified Email + Telegram Inbox, arcops daemon, and $5/mo Tool Credits.',
                              features: [
                                'Up to 3 active products',
                                'Unified Email + Telegram Inbox (custom domain + @arcops.cc)',
                                'Local Agent Runtime (arcops daemon) with human approval gates',
                                '$5/mo bundled Tool Credits',
                              ],
                            },
                            {
                              id: 'growth_v2' as const,
                              name: 'Growth',
                              monthlyPrice: '$49',
                              annualPrice: '$39',
                              annualTotal: '$468/yr',
                              productLimit: 10,
                              summary:
                                'Up to 10 active products with multi-member RBAC, per-product agent key isolation, and $15/mo Tool Credits.',
                              features: [
                                'Up to 10 active products',
                                'Multi-member RBAC & team alert routing',
                                'Per-product agent key isolation (read < write < send)',
                                '$15/mo bundled Tool Credits',
                              ],
                            },
                            {
                              id: 'studio_v2' as const,
                              name: 'Studio',
                              monthlyPrice: '$99',
                              annualPrice: '$79',
                              annualTotal: '$948/yr',
                              productLimit: 30,
                              summary:
                                'Up to 30 active products with full team RBAC, highest event limits, and $35/mo Tool Credits.',
                              features: [
                                'Up to 30 active products',
                                'Full team RBAC & highest event limits',
                                'Dedicated per-product keys & custom domain mail',
                                '$35/mo bundled Tool Credits',
                              ],
                            },
                          ] as const
                        ).map((tier) => {
                          const isCurrent = billingQuery.data?.v2?.active_tier === tier.id;
                          const exceedsProducts = productsUsed > tier.productLimit;
                          const effectiveInterval =
                            hasActiveSubscription && billingQuery.data?.v2?.active_interval
                              ? billingQuery.data.v2.active_interval
                              : billingInterval;
                          const displayPrice =
                            isCurrent &&
                            effectiveInterval === 'month' &&
                            wsUsage?.plan_price_monthly_cents &&
                            wsUsage.plan_price_monthly_cents > 0
                              ? `$${Math.round(wsUsage.plan_price_monthly_cents / 100)}`
                              : effectiveInterval === 'year'
                                ? tier.annualPrice
                                : tier.monthlyPrice;
                          return (
                            <div
                              key={tier.id}
                              className="arcops-grok-plan-option"
                              data-current={isCurrent ? 'true' : undefined}
                            >
                              <div>
                                <div className="arcops-grok-plan-option-head">
                                  <div className="arcops-grok-plan-option-title">
                                    <strong>{tier.name}</strong>
                                    {isCurrent && (
                                      <span className="arcops-grok-plan-badge is-active">
                                        Current
                                      </span>
                                    )}
                                  </div>
                                  <span className="arcops-grok-plan-option-price">
                                    {displayPrice}
                                    <span>
                                      {effectiveInterval === 'year'
                                        ? `/mo · ${tier.annualTotal}`
                                        : '/mo'}
                                    </span>
                                  </span>
                                </div>
                                <p>{tier.summary}</p>
                                <div className="arcops-grok-plan-sep" />
                                <ul className="arcops-grok-plan-features">
                                  {tier.features.map((feat) => (
                                    <li key={feat}>
                                      <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                      <span>{feat}</span>
                                    </li>
                                  ))}
                                </ul>
                              </div>

                              <div className="arcops-grok-plan-foot">
                                <button
                                  type="button"
                                  className={`arcops-grok-plan-cta${!isCurrent && tier.id === 'growth_v2' ? ' is-primary' : ''}`}
                                  disabled={
                                    isCurrent ||
                                    exceedsProducts ||
                                    (!hasActiveSubscription && !checkoutEnabled) ||
                                    openStripePortal.isPending ||
                                    startStripeCheckout.isPending
                                  }
                                  onClick={() => {
                                    if (hasActiveSubscription) {
                                      openStripePortal.mutate();
                                    } else if (checkoutEnabled) {
                                      startStripeCheckout.mutate({
                                        plan: tier.id,
                                        interval: billingInterval,
                                      });
                                    }
                                  }}
                                >
                                  {isCurrent
                                    ? 'Current plan'
                                    : exceedsProducts
                                      ? `${productsUsed} products active (max ${tier.productLimit})`
                                      : hasActiveSubscription
                                        ? 'Switch in Billing Portal'
                                        : `Choose ${tier.name}`}
                                </button>
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <>
                          {/* Pro Plan Card ($39/mo · 1 product, internal tier 'starter') */}
                          <div
                            className="arcops-grok-plan-option"
                            data-current={planTier === 'starter' ? 'true' : undefined}
                          >
                            <div>
                              <div className="arcops-grok-plan-option-head">
                                <div className="arcops-grok-plan-option-title">
                                  <strong>Pro</strong>
                                  {planTier === 'starter' && (
                                    <span className="arcops-grok-plan-badge is-active">
                                      Current
                                    </span>
                                  )}
                                </div>
                                <span className="arcops-grok-plan-option-price">
                                  $39<span>/mo</span>
                                </span>
                              </div>
                              <p>
                                Everything needed to run 1 active product with Unified Inbox,
                                analytics, and a local Agent Runtime.
                              </p>
                              <div className="arcops-grok-plan-sep" />
                              <ul className="arcops-grok-plan-features">
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>1 active product</span>
                                </li>
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>
                                    Unified Inbox (Email + Telegram) with spam &amp; blocklist
                                    protection
                                  </span>
                                </li>
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>Revenue, traffic &amp; attribution analytics</span>
                                </li>
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>
                                    Local Agent Runtime (<code>arcops daemon</code>) + Product Fact
                                    Sheet
                                  </span>
                                </li>
                              </ul>
                            </div>

                            <div className="arcops-grok-plan-foot">
                              <button
                                type="button"
                                className="arcops-grok-plan-cta"
                                disabled={
                                  planTier === 'starter' ||
                                  productsUsed > 1 ||
                                  (!hasActiveSubscription && !checkoutEnabled) ||
                                  openStripePortal.isPending ||
                                  startStripeCheckout.isPending
                                }
                                onClick={() => {
                                  if (hasActiveSubscription) {
                                    openStripePortal.mutate();
                                  } else if (checkoutEnabled) {
                                    startStripeCheckout.mutate('starter');
                                  }
                                }}
                              >
                                {planTier === 'starter'
                                  ? 'Current plan'
                                  : productsUsed > 1
                                    ? `${productsUsed} products active (max 1)`
                                    : hasActiveSubscription
                                      ? 'Switch in Billing Portal'
                                      : 'Upgrade to Pro'}
                              </button>
                            </div>
                          </div>

                          {/* Ultra Plan Card ($99/mo · up to 5 products, internal tier 'pro') */}
                          <div
                            className="arcops-grok-plan-option"
                            data-current={planTier === 'pro' ? 'true' : undefined}
                          >
                            <div>
                              <div className="arcops-grok-plan-option-head">
                                <div className="arcops-grok-plan-option-title">
                                  <strong>Ultra</strong>
                                  {planTier === 'pro' && (
                                    <span className="arcops-grok-plan-badge is-active">
                                      Current
                                    </span>
                                  )}
                                </div>
                                <span className="arcops-grok-plan-option-price">
                                  $99<span>/mo</span>
                                </span>
                              </div>
                              <p>
                                Multi-product portfolio (up to 5 products), team collaboration, and
                                multiple local Agent Runtimes.
                              </p>
                              <div className="arcops-grok-plan-sep" />
                              <ul className="arcops-grok-plan-features">
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>
                                    {productLimit > 5
                                      ? `Up to ${productLimit} active products (${productsUsed} of ${productLimit} active)`
                                      : `Up to 5 active products (${productsUsed} of 5 active)`}
                                  </span>
                                </li>
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>Multi-product portfolio &amp; team collaboration</span>
                                </li>
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>Unified Inbox with Feishu/Lark &amp; Slack alerts</span>
                                </li>
                                <li>
                                  <CheckIcon size={13} weight="bold" aria-hidden="true" />
                                  <span>
                                    Multiple local Agent Runtimes &amp; Product Fact Sheets
                                  </span>
                                </li>
                              </ul>
                            </div>

                            <div className="arcops-grok-plan-foot">
                              <button
                                type="button"
                                className={`arcops-grok-plan-cta${planTier !== 'pro' ? ' is-primary' : ''}`}
                                disabled={
                                  planTier === 'pro' ||
                                  (!hasActiveSubscription && !checkoutEnabled) ||
                                  openStripePortal.isPending ||
                                  startStripeCheckout.isPending
                                }
                                onClick={() => {
                                  if (hasActiveSubscription) {
                                    openStripePortal.mutate();
                                  } else if (checkoutEnabled) {
                                    startStripeCheckout.mutate('pro');
                                  }
                                }}
                              >
                                {planTier === 'pro'
                                  ? 'Current plan'
                                  : hasActiveSubscription
                                    ? 'Upgrade in Billing Portal'
                                    : 'Upgrade to Ultra'}
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─── Connect Apps Modal (1:1 Port of Screenshots 2, 3, and 4) ──── */

type AppCategory = 'all' | 'analytics' | 'email' | 'code' | 'payments' | 'notifications';
type AppsFilter = 'all' | 'connected' | 'mcp';

type NotificationSignalGroupKey = 'revenue' | 'signups' | 'mail' | 'ops';

const DEFAULT_NOTIFICATION_GROUPS: NotificationSignalGroupKey[] = [
  'revenue',
  'signups',
  'mail',
  'ops',
];

const NOTIFICATION_SIGNAL_GROUPS: ReadonlyArray<{
  key: NotificationSignalGroupKey;
  label: string;
  description: string;
  events: readonly string[];
}> = [
  {
    key: 'revenue',
    label: 'Revenue & Payments',
    description: 'New charges, subscriptions, refunds, disputes, and 24h revenue anomalies.',
    events: [
      'payments.charge.succeeded',
      'payments.refund.created',
      'payments.dispute.created',
      'revenue.anomaly',
    ],
  },
  {
    key: 'signups',
    label: 'New User Signups',
    description: 'Real-time alert when a new user registers or is identified on your product.',
    events: ['product.user.created'],
  },
  {
    key: 'mail',
    label: 'Inbox & Agent Drafts',
    description: 'Inbound customer messages and local-agent reply drafts ready for your approval.',
    events: ['inbox.message.received', 'inbox.draft.ready'],
  },
  {
    key: 'ops',
    label: 'Ops & Integration Health',
    description: 'Critical or warning operational issues and integration disconnect alerts.',
    events: ['ops.issue.opened', 'integration.health.changed'],
  },
];

function renderNotificationGroupIcon(key: NotificationSignalGroupKey) {
  switch (key) {
    case 'revenue':
      return <CurrencyDollarIcon size={15} aria-hidden="true" style={{ flex: 'none' }} />;
    case 'signups':
      return <UserPlusIcon size={15} aria-hidden="true" style={{ flex: 'none' }} />;
    case 'mail':
      return <EnvelopeSimpleIcon size={15} aria-hidden="true" style={{ flex: 'none' }} />;
    case 'ops':
      return <ShieldCheckIcon size={15} aria-hidden="true" style={{ flex: 'none' }} />;
  }
}

function decodeGooglePropertyOptionValue(optionValue: string): {
  connectionUid: string | null;
  propertyKey: string;
} {
  const sepIdx = optionValue.indexOf('::');
  if (sepIdx > 0) {
    return {
      connectionUid: optionValue.slice(0, sepIdx) || null,
      propertyKey: optionValue.slice(sepIdx + 2),
    };
  }
  return { connectionUid: null, propertyKey: optionValue };
}

type AppSkillItem = {
  slug: string;
  description: string;
};

type AppCatalogItem = {
  slug:
    | 'ga4'
    | 'gsc'
    | 'bing'
    | 'yandex'
    | 'x'
    | 'github'
    | 'cloudflare_email'
    | 'resend'
    | 'telegram'
    | 'discord'
    | 'web-widget'
    | 'stripe'
    | 'custom_payments'
    | 'lark'
    | 'slack'
    | 'webhook'
    | 'dataforseo'
    | 'ahrefs'
    | 'context_dev'
    | 'arcops_tracker';
  label: string;
  domain: string;
  sourceUrl: string;
  category: Exclude<AppCategory, 'all'>;
  categoryTitle: string;
  description: string;
  longDescription: string;
  connected: boolean;
  builtIn?: boolean;
  actionLabel: 'Add' | 'Connect' | 'Reconnect';
  connectorName: string;
  skills: AppSkillItem[];
};

const PRODUCT_SPLIT_SLUGS = new Set<AppCatalogItem['slug']>([
  'web-widget',
  'discord',
  'telegram',
  'stripe',
  'custom_payments',
  'github',
  'gsc',
  'ga4',
  'bing',
  'yandex',
  'x',
  'cloudflare_email',
  'resend',
  'arcops_tracker',
]);

const VECTOR_PROVIDER_LOGOS = new Set([
  'ahrefs',
  'bing',
  'cloudflare',
  'github',
  'google-analytics',
  'google-search-console',
  'resend',
  'slack',
  'stripe',
  'telegram',
  'discord',
  'web-widget',
  'webhook',
  'x',
  'yandex',
  'youtube',
]);

function appCatalogIconSrc(item: Pick<AppCatalogItem, 'connectorName' | 'domain'>): string {
  if (item.connectorName === 'lark') {
    return '/brands/lark.png';
  }
  if (VECTOR_PROVIDER_LOGOS.has(item.connectorName)) {
    return `/brand/providers/${item.connectorName}.svg`;
  }
  return `https://www.google.com/s2/favicons?domain=${item.domain}&sz=64`;
}

const STRIPE_PREFILLED_KEY_URL =
  'https://dashboard.stripe.com/apikeys/create?name=Arcops&permissions[]=rak_charge_read&permissions[]=rak_refund_read&permissions[]=rak_customer_read&permissions[]=rak_subscription_read&permissions[]=rak_invoice_read&permissions[]=rak_dispute_read&permissions[]=rak_credit_note_read&permissions[]=rak_payment_intent_read&permissions[]=rak_webhook_core_write&permissions[]=rak_webhook_write';

const APP_CATEGORIES: ReadonlyArray<{ id: AppCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'analytics', label: 'Analytics & SEO' },
  { id: 'email', label: 'Email & Support' },
  { id: 'code', label: 'Code & Deploy' },
  { id: 'payments', label: 'Payments' },
  { id: 'notifications', label: 'Notifications' },
];

export function GrokConnectAppsModal({
  open,
  initialSlug = null,
  onSelectSlugChange,
  onClose,
  workspaceId,
  workspaceSlug,
  siteId,
}: {
  open: boolean;
  initialSlug?: string | null;
  onSelectSlugChange?: (slug: string | null) => void;
  onClose: () => void;
  workspaceId: string;
  workspaceSlug?: string;
  siteId: number;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<AppsFilter>('all');
  const [category, setCategory] = useState<AppCategory>('all');
  const [selectedSlug, setSelectedSlug] = useState<AppCatalogItem['slug'] | null>(
    (initialSlug as AppCatalogItem['slug'] | null) ?? null,
  );
  const [connectingGithub, setConnectingGithub] = useState(false);
  const [copiedShare, setCopiedShare] = useState(false);
  const [stripeSecretInput, setStripeSecretInput] = useState('');
  const [stripeSaved, setStripeSaved] = useState(false);
  const [bingApiKeyInput, setBingApiKeyInput] = useState('');
  const [bingApiKeySaved, setBingApiKeySaved] = useState(false);
  const [selectedBingConnectionUid, setSelectedBingConnectionUid] = useState('');
  const [selectedBingPropertyUid, setSelectedBingPropertyUid] = useState('');
  const [yandexTokenInput, setYandexTokenInput] = useState('');
  const [yandexTokenSaved, setYandexTokenSaved] = useState(false);
  const [selectedYandexConnectionUid, setSelectedYandexConnectionUid] = useState('');
  const [selectedYandexPropertyUid, setSelectedYandexPropertyUid] = useState('');
  const [customPaymentSecretInput, setCustomPaymentSecretInput] = useState('');
  const [mintedPaymentSecret, setMintedPaymentSecret] = useState<{
    siteId: number;
    secret: string;
  } | null>(null);
  const [copiedTrackerSnippet, setCopiedTrackerSnippet] = useState(false);
  const [notifNameInput, setNotifNameInput] = useState('');
  const [notifUrlInput, setNotifUrlInput] = useState('');
  const [notifSecretInput, setNotifSecretInput] = useState('');
  const [notifScope, setNotifScope] = useState<string>('all');
  const [notifGroups, setNotifGroups] = useState<NotificationSignalGroupKey[]>(
    DEFAULT_NOTIFICATION_GROUPS,
  );
  const [mintedWebhookSecret, setMintedWebhookSecret] = useState<string | null>(null);
  const [testedEndpointId, setTestedEndpointId] = useState<string | null>(null);
  const [confirmDeleteEndpointId, setConfirmDeleteEndpointId] = useState<string | null>(null);
  const [confirmDisconnectUid, setConfirmDisconnectUid] = useState<string | null>(null);
  const [confirmDisconnectX, setConfirmDisconnectX] = useState(false);
  const [confirmUnlinkGithub, setConfirmUnlinkGithub] = useState(false);
  const [confirmUnlinkGa4, setConfirmUnlinkGa4] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedProductId, setSelectedProductId] = useState<number>(siteId);
  const [productFilter, setProductFilter] = useState('');
  const timerIdsRef = useRef<number[]>([]);

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timerIdsRef.current = timerIdsRef.current.filter((item) => item !== id);
      fn();
    }, ms);
    timerIdsRef.current.push(id);
    return id;
  }, []);

  const clearScheduledTimers = useCallback(() => {
    for (const id of timerIdsRef.current) {
      window.clearTimeout(id);
    }
    timerIdsRef.current = [];
  }, []);

  useEffect(() => clearScheduledTimers, [clearScheduledTimers]);

  const resetTransientModalState = useCallback(
    (opts?: { clearProductFilter?: boolean }) => {
      clearScheduledTimers();
      setActionError(null);
      setCopiedShare(false);
      setStripeSecretInput('');
      setStripeSaved(false);
      setBingApiKeyInput('');
      setBingApiKeySaved(false);
      setSelectedBingConnectionUid('');
      setSelectedBingPropertyUid('');
      setYandexTokenInput('');
      setYandexTokenSaved(false);
      setSelectedYandexConnectionUid('');
      setSelectedYandexPropertyUid('');
      setCustomPaymentSecretInput('');
      setMintedPaymentSecret(null);
      setCopiedTrackerSnippet(false);
      setNotifNameInput('');
      setNotifUrlInput('');
      setNotifSecretInput('');
      setNotifScope('all');
      setNotifGroups(DEFAULT_NOTIFICATION_GROUPS);
      setMintedWebhookSecret(null);
      setTestedEndpointId(null);
      setConfirmDeleteEndpointId(null);
      setConfirmDisconnectUid(null);
      setConfirmDisconnectX(false);
      setConfirmUnlinkGithub(false);
      setConfirmUnlinkGa4(false);
      if (opts?.clearProductFilter) {
        setProductFilter('');
      }
    },
    [clearScheduledTimers],
  );

  useEffect(() => {
    setSelectedProductId((current) =>
      syncConnectAppsSelectedProductId({
        open,
        targetSiteId: siteId,
        currentSelectedProductId: current,
      }),
    );
  }, [open, siteId]);

  useEffect(() => {
    if (!open) {
      setSelectedSlug(null);
      setFilter('all');
      resetTransientModalState({ clearProductFilter: true });
      return;
    }
    setSelectedSlug((initialSlug as AppCatalogItem['slug'] | null) ?? null);
  }, [initialSlug, open, resetTransientModalState]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (selectedSlug) {
          setSelectedSlug(null);
          onSelectSlugChange?.(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, onSelectSlugChange, selectedSlug]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const connected = params.get('email_connected');
    const error = params.get('email_error');
    if (!connected && !error) return;
    if (error) {
      setActionError(error);
    } else {
      setActionError(null);
    }
    if (connected === 'cloudflare_email' || connected === 'resend') {
      setSelectedSlug(connected);
      onSelectSlugChange?.(connected);
    }
    if (workspaceId) {
      void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
    }
    params.delete('email_connected');
    params.delete('email_error');
    const searchStr = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${searchStr ? `?${searchStr}` : ''}${window.location.hash}`,
    );
  }, [onSelectSlugChange, open, queryClient, workspaceId]);

  useEffect(() => {
    if (!open || !workspaceId) return;
    const onFocus = () => {
      void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['identity', 'github', 'repos'] });
    };
    const unsub = subscribeConnectorCompletion((event) => {
      if (!event.ok && event.error) {
        setActionError(event.error);
        return;
      }
      setActionError(null);
      if (event.provider === 'cloudflare_email' || event.provider === 'resend') {
        setSelectedSlug(event.provider);
        onSelectSlugChange?.(event.provider);
      }
      void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['identity', 'github', 'repos'] });
    });
    window.addEventListener('focus', onFocus);
    return () => {
      unsub();
      window.removeEventListener('focus', onFocus);
    };
  }, [onSelectSlugChange, open, queryClient, workspaceId]);

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(open && workspaceId),
  });
  const allSites = (sitesQuery.data?.sites ?? []).filter((s) => !s.archived_at);
  const site =
    allSites.find((candidate) => candidate.id === selectedProductId) ??
    allSites.find((candidate) => candidate.id === siteId) ??
    allSites[0];
  const resolvedSiteId = site?.id ?? siteId;

  const integrationReadback = useQuery({
    ...siteIntegrationReadbackQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });
  const perSiteReadbackQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...siteIntegrationReadbackQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId && selectedSlug),
    })),
  });
  const perSiteGithubBindingQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...githubSiteBindingQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId && selectedSlug === 'github'),
    })),
  });
  const perSiteSocialQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...siteSocialQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId),
    })),
  });
  const perSitePaymentsQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...sitePaymentsQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId),
    })),
  });
  const perSiteEmailChannelsQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...siteEmailChannelsQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(
        open && workspaceId && (selectedSlug === 'cloudflare_email' || selectedSlug === 'resend'),
      ),
    })),
  });
  const perSiteTelegramQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...siteTelegramBotsQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId),
    })),
  });
  const perSiteDiscordQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...siteDiscordBotsQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId),
    })),
  });
  const perSiteWebWidgetQueries = useQueries({
    queries: allSites.map((candidate) => ({
      ...siteWebWidgetQueryOptions(workspaceId, candidate.id),
      enabled: Boolean(open && workspaceId),
    })),
  });
  const gscConnectionsQuery = useQuery({
    ...gscWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId),
  });
  const gscDoctor = useQuery({
    ...siteGscDoctorQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });
  const bingDoctor = useQuery({
    ...siteBingDoctorQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });
  const bingConnectionsQuery = useQuery({
    ...bingWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId),
  });
  const activeBingConnections = (bingConnectionsQuery.data?.connections ?? []).filter(
    (c) => c.status === 'active',
  );
  const activeBingConn =
    activeBingConnections.find((c) => c.connection_uid === selectedBingConnectionUid) ??
    activeBingConnections.find((c) => c.connection_uid === bingDoctor.data?.grant_uid) ??
    activeBingConnections[activeBingConnections.length - 1] ??
    null;
  const bingPropertiesQuery = useQuery({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      resolvedSiteId,
      'bing-properties',
      activeBingConn?.connection_uid ?? '',
    ],
    queryFn: ({ signal }) =>
      apiFetch<{ properties: Array<{ property_uid: string; label: string }> }>(
        `/api/sites/${resolvedSiteId}/bing/properties?connection_uid=${encodeURIComponent(activeBingConn?.connection_uid ?? '')}`,
        { signal },
      ),
    enabled: Boolean(
      open &&
      workspaceId &&
      resolvedSiteId > 0 &&
      selectedSlug === 'bing' &&
      activeBingConn?.status === 'active',
    ),
    retry: false,
  });
  const yandexDoctor = useQuery({
    ...siteYandexDoctorQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });
  const yandexConnectionsQuery = useQuery({
    ...yandexWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId),
  });
  const activeYandexConnections = (yandexConnectionsQuery.data?.connections ?? []).filter(
    (c) => c.status === 'active',
  );
  const activeYandexConn =
    activeYandexConnections.find((c) => c.connection_uid === selectedYandexConnectionUid) ??
    activeYandexConnections.find((c) => c.connection_uid === yandexDoctor.data?.grant_uid) ??
    activeYandexConnections[activeYandexConnections.length - 1] ??
    null;
  const yandexPropertiesQuery = useQuery({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      resolvedSiteId,
      'yandex-properties',
      activeYandexConn?.connection_uid ?? '',
    ],
    queryFn: ({ signal }) =>
      apiFetch<{ properties: Array<{ property_uid: string; label: string }> }>(
        `/api/sites/${resolvedSiteId}/yandex/properties?connection_uid=${encodeURIComponent(activeYandexConn?.connection_uid ?? '')}`,
        { signal },
      ),
    enabled: Boolean(
      open &&
      workspaceId &&
      resolvedSiteId > 0 &&
      selectedSlug === 'yandex' &&
      activeYandexConn?.status === 'active',
    ),
    retry: false,
  });
  const gscPropertiesQuery = useQuery({
    ...siteGscPropertiesQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0 && selectedSlug === 'gsc'),
  });
  const ga4Query = useQuery({
    ...siteGa4PropertiesQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });
  const githubConnectionsQuery = useQuery({
    ...githubWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId && selectedSlug === 'github'),
  });
  const activeGithubConn =
    githubConnectionsQuery.data?.connections.find((c) => c.status === 'active') ?? null;
  const githubReposQuery = useQuery({
    ...githubRepositoriesQueryOptions(workspaceId, activeGithubConn?.connection_uid ?? ''),
    enabled: Boolean(
      open && workspaceId && selectedSlug === 'github' && activeGithubConn?.connection_uid,
    ),
  });

  useEffect(() => {
    if (!open || selectedSlug !== 'github') return;
    const onFocus = () => {
      void githubConnectionsQuery.refetch();
      if (activeGithubConn?.connection_uid) {
        void githubReposQuery.refetch();
      }
      void queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId],
      });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [
    activeGithubConn?.connection_uid,
    githubConnectionsQuery,
    githubReposQuery,
    open,
    queryClient,
    selectedSlug,
    workspaceId,
  ]);
  const emailConnections = useQuery({
    ...emailConnectionsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId),
    retry: false,
  });
  const siteEmailChannelsQuery = useQuery({
    ...siteEmailChannelsQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(
      open &&
      workspaceId &&
      resolvedSiteId > 0 &&
      (selectedSlug === 'cloudflare_email' || selectedSlug === 'resend'),
    ),
  });
  const socialQuery = useQuery({
    ...siteSocialQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });
  const startXOAuth = useMutation({
    mutationFn: (targetSiteId: number) =>
      apiFetch<{ authorizationUrl: string; state: string }>(`/api/sites/${targetSiteId}/social`, {
        method: 'POST',
        body: JSON.stringify({
          action: 'start_x_oauth',
          redirectUri: `${window.location.origin}/`,
        }),
      }),
    onSuccess: ({ authorizationUrl }) => {
      setActionError(null);
      openConnectorPopup(authorizationUrl, 'arcops-x-oauth', {
        onClosed: () => {
          void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
          void socialQuery.refetch();
        },
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not start X OAuth.');
    },
  });
  const disconnectX = useMutation({
    mutationFn: (targetSiteId: number) =>
      apiFetch(`/api/sites/${targetSiteId}/social`, {
        method: 'POST',
        body: JSON.stringify({ action: 'disconnect_x' }),
      }),
    onSuccess: async (_data, targetSiteId) => {
      setActionError(null);
      setConfirmDisconnectX(false);
      await queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'site', targetSiteId, 'social'],
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not disconnect X account.');
    },
  });
  const bindGithubRepo = useMutation({
    mutationFn: ({
      targetSiteId,
      connectionUid,
      repositoryId,
    }: {
      targetSiteId: number;
      connectionUid: string;
      repositoryId: string;
    }) =>
      apiFetch(`/api/sites/${targetSiteId}/github`, {
        method: 'PUT',
        body: JSON.stringify({
          connection_uid: connectionUid,
          repository_id: repositoryId,
        }),
      }),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'github-binding'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'integration-readback'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not bind GitHub repository.');
    },
  });
  const unbindGithubRepo = useMutation({
    mutationFn: (targetSiteId: number) =>
      apiFetch(`/api/sites/${targetSiteId}/github`, {
        method: 'DELETE',
      }),
    onSuccess: async (_data, targetSiteId) => {
      setActionError(null);
      setConfirmUnlinkGithub(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', targetSiteId, 'github-binding'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', targetSiteId, 'integration-readback'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not unlink GitHub repository.');
    },
  });
  const bindGscProperty = useMutation({
    mutationFn: ({
      targetSiteId,
      property,
      connectionId,
      connectionUid,
    }: {
      targetSiteId: number;
      property: string;
      connectionId?: number | null;
      connectionUid?: string | null;
    }) =>
      apiFetch(`/api/sites/${targetSiteId}/gsc/link`, {
        method: 'POST',
        body: JSON.stringify({
          property,
          ...(connectionId != null ? { connection_id: connectionId } : {}),
          ...(connectionUid ? { connection_uid: connectionUid } : {}),
        }),
      }),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'gsc-properties'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'gsc-doctor'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'gsc'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'integration-readback'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'gsc-connections'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'sites'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not bind Search Console property.',
      );
    },
  });

  const connectEmailProvider = useMutation({
    mutationFn: ({
      provider,
      connectionUid,
    }: {
      provider: 'cloudflare_email' | 'resend';
      connectionUid?: string;
    }) =>
      apiFetch<{ url: string }>(`/api/email/connections/${provider}/connect`, {
        method: 'POST',
        body: JSON.stringify({
          return_to: `${window.location.pathname}${window.location.search}#connect=${provider}`,
          ...(connectionUid ? { connection_uid: connectionUid } : {}),
        }),
      }),
    onSuccess: ({ url }) => {
      openConnectorPopup(url, 'arcops-email-oauth', {
        onClosed: () => {
          void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
          void emailConnections.refetch();
          void siteEmailChannelsQuery.refetch();
        },
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not start email authorization.');
    },
  });

  const connectGoogleOAuth = useMutation({
    mutationFn: ({
      targetSiteId,
      connectionUid,
    }: {
      targetSiteId: number;
      connectionUid?: string;
    }) =>
      apiFetch<{ url: string }>('/api/gsc/connections/connect', {
        method: 'POST',
        body: JSON.stringify({
          site_id: targetSiteId,
          ...(connectionUid ? { connection_uid: connectionUid } : {}),
        }),
      }),
    onSuccess: ({ url }) => {
      openConnectorPopup(url, 'arcops-gsc-oauth', {
        onClosed: () => {
          void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
          void gscConnectionsQuery.refetch();
          void gscDoctor.refetch();
          void gscPropertiesQuery.refetch();
          void ga4Query.refetch();
        },
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not start Google authorization.');
    },
  });

  const disconnectGoogleGrant = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch(`/api/gsc/connections/${encodeURIComponent(connectionUid)}/disconnect`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async () => {
      setConfirmDisconnectUid(null);
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
        gscConnectionsQuery.refetch(),
        gscDoctor.refetch(),
        selectedSlug === 'gsc' ? gscPropertiesQuery.refetch() : Promise.resolve(),
        ga4Query.refetch(),
      ]);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not disconnect Google authorization.',
      );
    },
  });

  const disconnectEmailGrant = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch(`/api/email/connections/${encodeURIComponent(connectionUid)}/disconnect`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async () => {
      setConfirmDisconnectUid(null);
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
        emailConnections.refetch(),
        siteEmailChannelsQuery.refetch(),
        integrationReadback.refetch(),
      ]);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not disconnect email provider authorization.',
      );
    },
  });

  const connectBingOAuth = useMutation({
    mutationFn: (targetSiteId: number) =>
      apiFetch<{ url: string }>('/api/bing/connections/connect', {
        method: 'POST',
        body: JSON.stringify({ site_id: targetSiteId }),
      }),
    onSuccess: ({ url }) => {
      openConnectorPopup(url, 'arcops-bing-oauth', {
        onClosed: () => {
          void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
          void bingConnectionsQuery.refetch();
          void bingDoctor.refetch();
          void bingPropertiesQuery.refetch();
        },
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not start Bing authorization.');
    },
  });

  const saveBingApiKey = useMutation({
    mutationFn: (apiToken: string) =>
      apiFetch<{
        connection: { connection_uid: string; auth_mode: string; status: string };
      }>('/api/bing/connections/api-token', {
        method: 'POST',
        body: JSON.stringify({ api_token: apiToken }),
      }),
    onSuccess: async (data) => {
      setActionError(null);
      setBingApiKeyInput('');
      if (data?.connection?.connection_uid) {
        setSelectedBingConnectionUid(data.connection.connection_uid);
      }
      setBingApiKeySaved(true);
      scheduleTimeout(() => setBingApiKeySaved(false), 1800);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'bing-connections'] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not save Bing API key.');
    },
  });

  const disconnectBingGrant = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch(`/api/bing/connections/${encodeURIComponent(connectionUid)}/disconnect`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async () => {
      setConfirmDisconnectUid(null);
      setSelectedBingConnectionUid('');
      setSelectedBingPropertyUid('');
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
        bingConnectionsQuery.refetch(),
        bingDoctor.refetch(),
        selectedSlug === 'bing' ? bingPropertiesQuery.refetch() : Promise.resolve(),
        integrationReadback.refetch(),
      ]);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not disconnect Bing authorization.',
      );
    },
  });

  const bindBingProperty = useMutation({
    mutationFn: ({
      targetSiteId,
      connectionUid,
      propertyUid,
    }: {
      targetSiteId: number;
      connectionUid: string;
      propertyUid: string;
    }) =>
      apiFetch(`/api/sites/${targetSiteId}/bing/link`, {
        method: 'POST',
        body: JSON.stringify({
          connection_uid: connectionUid,
          property_uid: propertyUid,
        }),
      }),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'bing-doctor'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'bing-properties'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'integration-readback'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not bind Bing property.');
    },
  });

  const saveYandexToken = useMutation({
    mutationFn: (apiToken: string) =>
      apiFetch<{
        connection: { connection_uid: string; auth_mode: string; status: string };
      }>('/api/yandex/connections/api-token', {
        method: 'POST',
        body: JSON.stringify({ api_token: apiToken }),
      }),
    onSuccess: async (data) => {
      setActionError(null);
      setYandexTokenInput('');
      if (data?.connection?.connection_uid) {
        setSelectedYandexConnectionUid(data.connection.connection_uid);
      }
      setYandexTokenSaved(true);
      scheduleTimeout(() => setYandexTokenSaved(false), 1800);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'yandex-connections'],
        }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not save Yandex OAuth token.');
    },
  });

  const disconnectYandexGrant = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch(`/api/yandex/connections/${encodeURIComponent(connectionUid)}/disconnect`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async () => {
      setConfirmDisconnectUid(null);
      setSelectedYandexConnectionUid('');
      setSelectedYandexPropertyUid('');
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
        yandexConnectionsQuery.refetch(),
        yandexDoctor.refetch(),
        selectedSlug === 'yandex' ? yandexPropertiesQuery.refetch() : Promise.resolve(),
        integrationReadback.refetch(),
      ]);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not disconnect Yandex authorization.',
      );
    },
  });

  const bindYandexProperty = useMutation({
    mutationFn: ({
      targetSiteId,
      connectionUid,
      propertyUid,
    }: {
      targetSiteId: number;
      connectionUid: string;
      propertyUid: string;
    }) =>
      apiFetch(`/api/sites/${targetSiteId}/yandex/link`, {
        method: 'POST',
        body: JSON.stringify({
          connection_uid: connectionUid,
          property_uid: propertyUid,
        }),
      }),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'yandex-doctor'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'yandex-properties'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'integration-readback'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not bind Yandex host.');
    },
  });

  const bindGa4Property = useMutation({
    mutationFn: ({
      targetSiteId,
      propertyId,
      displayName,
      connectionId,
      connectionUid,
    }: {
      targetSiteId: number;
      propertyId: string | null;
      displayName?: string;
      connectionId?: number | null;
      connectionUid?: string | null;
    }) =>
      apiFetch(`/api/sites/${targetSiteId}/gsc/link`, {
        method: 'POST',
        body: JSON.stringify({
          type: 'ga4',
          property: propertyId,
          display_name: displayName,
          ...(connectionId != null ? { connection_id: connectionId } : {}),
          ...(connectionUid ? { connection_uid: connectionUid } : {}),
        }),
      }),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      setConfirmUnlinkGa4(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'ga4'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'analytics'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'gsc-connections'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not bind GA4 property.');
    },
  });

  const saveStripeKeys = useMutation({
    mutationFn: (targetSiteId: number) =>
      apiFetch(`/api/sites/${targetSiteId}`, {
        method: 'PUT',
        body: JSON.stringify(
          stripeSecretInput.trim() ? { stripe_secret_key: stripeSecretInput.trim() } : {},
        ),
      }),
    onSuccess: async (_data, targetSiteId) => {
      setActionError(null);
      setStripeSecretInput('');
      setStripeSaved(true);
      scheduleTimeout(() => setStripeSaved(false), 1800);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', targetSiteId, 'integration-readback'],
        }),
      ]);
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Could not save Stripe keys.');
    },
  });

  const sitePaymentsQuery = useQuery({
    ...sitePaymentsQueryOptions(workspaceId, resolvedSiteId),
    enabled: Boolean(open && workspaceId && resolvedSiteId > 0),
  });

  const provisionPaymentSecret = useMutation({
    mutationFn: ({ targetSiteId, customSecret }: { targetSiteId: number; customSecret?: string }) =>
      apiFetch<{
        payments: {
          connected: boolean;
          webhook_url: string;
          ingest_url: string;
          secret_hint: string | null;
        };
        secret: string;
      }>(`/api/sites/${targetSiteId}/payments/ingest`, {
        method: 'POST',
        body: JSON.stringify({
          action: 'provision_secret',
          provider: 'oxapay',
          ...(customSecret?.trim() ? { webhook_secret: customSecret.trim() } : {}),
        }),
      }),
    onSuccess: async (data, vars) => {
      setActionError(null);
      setCustomPaymentSecretInput('');
      setMintedPaymentSecret({ siteId: vars.targetSiteId, secret: data.secret });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', vars.targetSiteId, 'payments-ingest'],
        }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
      ]);
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not configure payment webhook secret.',
      );
    },
  });

  const eventDestinationsQuery = useQuery({
    ...eventDestinationsQueryOptions(workspaceId),
    enabled: Boolean(open && workspaceId),
  });

  const createNotificationDestination = useMutation({
    mutationFn: ({
      transport,
      name,
      url,
      secret,
      enabledEvents,
      siteFilter,
    }: {
      transport: EventDestinationTransport;
      name: string;
      url: string;
      secret?: string;
      enabledEvents: string[];
      siteFilter: number[] | null;
    }) =>
      apiFetch<{ endpoint: EventDestination; secret?: string }>('/api/webhook-endpoints', {
        method: 'POST',
        body: JSON.stringify({
          transport,
          name,
          url,
          ...(transport === 'lark' && secret?.trim() ? { secret: secret.trim() } : {}),
          enabled_events: enabledEvents,
          site_filter: siteFilter,
        }),
      }),
    onSuccess: async (data) => {
      setActionError(null);
      setNotifNameInput('');
      setNotifUrlInput('');
      setNotifSecretInput('');
      setMintedWebhookSecret(data.secret ?? null);
      await queryClient.invalidateQueries({
        queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
      });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not add notification destination.',
      );
    },
  });

  const toggleNotificationDestinationStatus = useMutation({
    mutationFn: ({ endpointId, status }: { endpointId: string; status: 'active' | 'disabled' }) =>
      apiFetch(`/api/webhook-endpoints/${encodeURIComponent(endpointId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }),
    onSuccess: async () => {
      setActionError(null);
      await queryClient.invalidateQueries({
        queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
      });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not update notification channel status.',
      );
    },
  });

  const testNotificationDestination = useMutation({
    mutationFn: (endpointId: string) =>
      apiFetch<{
        outcome: string;
        delivery?: { last_http_status?: number | null; last_error?: string | null } | null;
      }>(`/api/webhook-endpoints/${encodeURIComponent(endpointId)}/test`, {
        method: 'POST',
      }),
    onSuccess: async (result, endpointId) => {
      if (result.outcome !== 'succeeded') {
        const statusPart =
          result.delivery?.last_http_status != null
            ? `HTTP ${result.delivery.last_http_status}`
            : '';
        const errPart = result.delivery?.last_error ?? '';
        const detail = [statusPart, errPart].filter(Boolean).join(': ');
        setActionError(
          detail
            ? `Test delivery failed (${detail}).`
            : `Test delivery reported "${result.outcome}". Check your webhook URL.`,
        );
        return;
      }
      setActionError(null);
      setTestedEndpointId(endpointId);
      scheduleTimeout(() => setTestedEndpointId(null), 2200);
      await queryClient.invalidateQueries({
        queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Test notification failed.');
    },
  });

  const deleteNotificationDestination = useMutation({
    mutationFn: (endpointId: string) =>
      apiFetch(`/api/webhook-endpoints/${encodeURIComponent(endpointId)}`, {
        method: 'DELETE',
      }),
    onSuccess: async () => {
      setActionError(null);
      setConfirmDeleteEndpointId(null);
      await queryClient.invalidateQueries({
        queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
      });
    },
    onError: (err) => {
      setActionError(
        err instanceof Error ? err.message : 'Could not remove notification destination.',
      );
    },
  });

  if (!open) return null;

  const cloudflareEmailConns = (emailConnections.data?.connections ?? []).filter(
    (c) => c.provider === 'cloudflare_email' && c.status !== 'disconnected',
  );
  const resendConns = (emailConnections.data?.connections ?? []).filter(
    (c) => c.provider === 'resend' && c.status !== 'disconnected',
  );
  const cloudflareEmailConnected = cloudflareEmailConns.some((c) => c.status === 'active');
  const resendConnected = resendConns.some((c) => c.status === 'active');
  const telegramConnected = perSiteTelegramQueries.some((q) =>
    (q.data?.bots ?? []).some((b) => b.status === 'active'),
  );
  const discordConnected = perSiteDiscordQueries.some((q) =>
    (q.data?.bots ?? []).some((b) => b.status === 'active'),
  );
  const webWidgetConnected = perSiteWebWidgetQueries.some((q) => Boolean(q.data?.widget?.enabled));
  const github = integrationReadback.data?.items.find((item) => item.provider === 'github');
  const githubConnected = Boolean(github && github.binding_status !== 'unconfigured');
  const workspaceGoogleConns = (gscConnectionsQuery.data?.connections ?? []).filter(
    (c) => c.status !== 'disconnected',
  );
  const activeWorkspaceGoogleConns = workspaceGoogleConns.filter((c) => c.status === 'active');
  const activeWorkspaceGoogleConn = activeWorkspaceGoogleConns[0] ?? null;
  const reconnectWorkspaceGoogleConn =
    activeWorkspaceGoogleConns.length === 0
      ? (workspaceGoogleConns.find((c) => c.status === 'reconnect_required') ?? null)
      : null;
  const gscReconnectRequired =
    gscDoctor.data?.grant_status === 'reconnect_required' || Boolean(reconnectWorkspaceGoogleConn);
  const gscGrantActive = Boolean(
    activeWorkspaceGoogleConn ||
    gscDoctor.data?.grant_status === 'active' ||
    (gscDoctor.data && gscDoctor.data.effective_route.source !== 'none' && !gscReconnectRequired) ||
    ga4Query.data?.connected,
  );
  const gscConnected = gscGrantActive;
  const openWorkspaceRoute = (path: string) => {
    onClose();
    const target = workspaceSlug ? workspacePath(workspaceSlug, path) : path;
    void navigate({ to: target });
  };
  const bingReadbackItem = integrationReadback.data?.items.find(
    (item) => item.provider === 'bing_webmaster',
  );
  const bingReconnectRequired =
    bingDoctor.data?.grant.status === 'reconnect_required' ||
    bingReadbackItem?.grant_status === 'reconnect_required';
  const bingConnected = Boolean(
    !bingReconnectRequired &&
    (bingDoctor.data?.effective_route.status === 'active' ||
      (bingReadbackItem?.binding_status === 'active' &&
        bingReadbackItem?.grant_status === 'active')),
  );
  const yandexReadbackItem = integrationReadback.data?.items.find(
    (item) => item.provider === 'yandex_webmaster',
  );
  const yandexReconnectRequired =
    yandexDoctor.data?.grant.status === 'reconnect_required' ||
    yandexReadbackItem?.grant_status === 'reconnect_required';
  const yandexConnected = Boolean(
    !yandexReconnectRequired &&
    (yandexDoctor.data?.effective_route.status === 'active' ||
      (yandexReadbackItem?.binding_status === 'active' &&
        yandexReadbackItem?.grant_status === 'active')),
  );
  const ga4Connected = Boolean(!gscReconnectRequired && ga4Query.data?.boundProperty?.propertyId);
  const stripeConnected = allSites.some((s) => Boolean((s as { has_stripe?: boolean }).has_stripe));
  const customPaymentsConnected = perSitePaymentsQueries.some((q) =>
    Boolean(q.data?.payments?.connected),
  );
  const xConnected =
    Boolean(socialQuery.data?.x?.connected) ||
    perSiteSocialQueries.some((q) => Boolean(q.data?.x?.connected));
  const arcopsTrackerConnected = allSites.some((s) => Boolean(s.last_event_at));
  const allNotificationEndpoints = eventDestinationsQuery.data?.endpoints ?? [];
  const larkConnected = allNotificationEndpoints.some(
    (e) => e.transport === 'lark' && e.status === 'active',
  );
  const slackConnected = allNotificationEndpoints.some(
    (e) => e.transport === 'slack' && e.status === 'active',
  );
  const webhookConnected = allNotificationEndpoints.some(
    (e) => e.transport === 'webhook' && e.status === 'active',
  );

  const runtimeOrigin = resolveRuntimeOrigin();
  const catalog: AppCatalogItem[] = [
    {
      slug: 'x',
      label: 'X (Twitter)',
      domain: 'x.com',
      sourceUrl: 'https://x.com',
      category: 'analytics',
      categoryTitle: 'Social & Distribution',
      description: 'Connect your product’s brand X account via OAuth for 1-click posts & threads.',
      longDescription:
        'Authorize your product’s official X account via OAuth so Arcops and your connected agents can draft launch posts, threads, and changelogs and publish them in one tap.',
      connected: xConnected,
      actionLabel: 'Connect',
      connectorName: 'x',
      skills: [
        {
          slug: 'draft-and-publish-posts',
          description:
            'Draft single posts or multi-post threads in Chat and publish them to your brand X account in one click.',
        },
        {
          slug: 'social-launch-distribution',
          description:
            'Turn shipped product updates and new landing pages into crisp social announcements.',
        },
      ],
    },
    {
      slug: 'ga4',
      label: 'Google Analytics 4',
      domain: 'analytics.google.com',
      sourceUrl: 'https://analytics.google.com',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description: 'Import historical visitors, pageviews, acquisition channels, and conversions.',
      longDescription:
        'Connect Google Analytics 4 with 1-click OAuth so Arcops and your connected agents can read visitors, pageviews, acquisition channels, top landing pages, and conversions without installing a custom tracking script.',
      connected: ga4Connected,
      actionLabel: 'Connect',
      connectorName: 'google-analytics',
      skills: [
        {
          slug: 'traffic-overview',
          description:
            'Query daily active users, pageviews, bounce rate, and session duration across date ranges.',
        },
        {
          slug: 'acquisition-channels',
          description:
            'Break down incoming traffic by Default Channel Group, source/medium, and UTM campaigns.',
        },
        {
          slug: 'top-landing-pages',
          description:
            'Identify highest-traffic and highest-converting pages to prioritize your page improvements.',
        },
        {
          slug: 'audience-geography',
          description: 'Analyze visitor distribution by country, language, and device category.',
        },
      ],
    },
    {
      slug: 'gsc',
      label: 'Google Search Console',
      domain: 'search.google.com',
      sourceUrl: 'https://search.google.com/search-console',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description: 'Sync search queries, clicks, impressions, and live URL indexing coverage.',
      longDescription:
        'Give Arcops and your connected agents direct read access to Google Search Console to discover high-impression query opportunities, monitor ranking movements, and verify 28-day post-release impact.',
      connected: gscConnected,
      actionLabel: gscReconnectRequired ? 'Reconnect' : 'Connect',
      connectorName: 'google-search-console',
      skills: [
        {
          slug: 'search-analytics-queries',
          description: 'Read query-level impressions, clicks, CTR, and average ranking position.',
        },
        {
          slug: 'url-inspection',
          description:
            'Inspect live Google index status, canonical selection, and last crawl timestamps.',
        },
        {
          slug: 'sitemap-health',
          description: 'Monitor submitted sitemaps, indexed URL counts, and coverage warnings.',
        },
      ],
    },
    {
      slug: 'bing',
      label: 'Bing Webmaster Tools',
      domain: 'bing.com',
      sourceUrl: 'https://www.bing.com/webmasters',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description:
        'Sync Bing search queries, crawl diagnostics, and IndexNow / ChatGPT Search indexing.',
      longDescription:
        'Connect Bing Webmaster Tools via OAuth or API Key so Arcops and your connected agents can track Bing & ChatGPT Search queries, inspect crawl issues, and submit updated URLs directly to Bing.',
      connected: bingConnected,
      actionLabel: bingReconnectRequired ? 'Reconnect' : 'Connect',
      connectorName: 'bing',
      skills: [
        {
          slug: 'bing-search-performance',
          description:
            'Track Bing organic clicks, impressions, CTR, top queries, and top landing pages.',
        },
        {
          slug: 'crawl-issue-diagnostics',
          description:
            'Inspect Bing crawl errors, blocked URLs, redirects, and indexed page counts.',
        },
        {
          slug: 'url-and-indexnow-submission',
          description:
            'Submit newly shipped or updated URLs directly to Bing Webmaster and IndexNow.',
        },
      ],
    },
    {
      slug: 'yandex',
      label: 'Yandex Webmaster',
      domain: 'yandex.com',
      sourceUrl: 'https://webmaster.yandex.com',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description:
        'Sync Yandex search queries, SQI (ИКС) score, site diagnostics, and recrawl requests.',
      longDescription:
        'Connect Yandex Webmaster with a Yandex OAuth token (webmaster:hostinfo + webmaster:verify) so Arcops and your connected agents can track Yandex queries, SQI diagnostics, and request priority recrawls.',
      connected: yandexConnected,
      actionLabel: yandexReconnectRequired ? 'Reconnect' : 'Connect',
      connectorName: 'yandex',
      skills: [
        {
          slug: 'yandex-search-performance',
          description:
            'Track Yandex clicks, impressions, CTR, average position, and top 100 search queries.',
        },
        {
          slug: 'yandex-sqi-diagnostics',
          description:
            'Monitor SQI (ИКС), searchable/excluded pages, and fatal/critical site issues in Action Queue.',
        },
        {
          slug: 'yandex-recrawl-queue',
          description: 'Request priority Yandex recrawls for updated URLs within daily quota.',
        },
      ],
    },
    {
      slug: 'github',
      label: 'GitHub',
      domain: 'github.com',
      sourceUrl: 'https://github.com',
      category: 'code',
      categoryTitle: 'Code & Deploy',
      description: 'Inspect repository code and open verified SEO & landing page pull requests.',
      longDescription:
        'Connect your GitHub repositories so your connected coding agents can inspect page routes, verify builds, and open reviewable pull requests when shipping website improvements.',
      connected: githubConnected,
      actionLabel: 'Add',
      connectorName: 'github',
      skills: [
        {
          slug: 'repository-inspection',
          description:
            'Read route structure, metadata conventions, and component layout before drafting changes.',
        },
        {
          slug: 'verified-pull-request',
          description:
            'Open clean, build-verified pull requests on isolated branches for founder review.',
        },
        {
          slug: 'production-readback',
          description:
            'Verify merged changes on your live production domain and support 1-click rollback.',
        },
      ],
    },
    {
      slug: 'cloudflare_email',
      label: 'Cloudflare (Auto Custom Domain)',
      domain: 'cloudflare.com',
      sourceUrl: 'https://dash.cloudflare.com',
      category: 'email',
      categoryTitle: 'Email & Support',
      description:
        'Built-in @arcops.cc works automatically. Connect Cloudflare for 1-click custom support@yourdomain.com DNS & routing.',
      longDescription:
        'Every product works out of the box with its built-in <product>@arcops.cc mailbox. If your domain is on Cloudflare, connect Cloudflare here to automatically provision MX/SPF/DKIM records and route support@yourdomain.com into Mail.',
      connected: cloudflareEmailConnected,
      actionLabel: 'Connect',
      connectorName: 'cloudflare',
      skills: [
        {
          slug: 'cloudflare-email-service',
          description:
            'Provision Cloudflare Email Routing and outbound sending records for custom product domains.',
        },
        {
          slug: 'dns-zone-verification',
          description:
            'Inspect and reconcile MX, SPF, and DKIM records without manual DNS copy-pasting.',
        },
      ],
    },
    {
      slug: 'resend',
      label: 'Resend (Custom Domain API)',
      domain: 'resend.com',
      sourceUrl: 'https://resend.com',
      category: 'email',
      categoryTitle: 'Email & Support',
      description:
        'Optional: send and receive custom support@yourdomain.com emails via your own Resend account.',
      longDescription:
        'Every product already includes a built-in <product>@arcops.cc mailbox. Connect your own Resend account if you prefer to send and receive customer emails under a custom domain verified in Resend.',
      connected: resendConnected,
      actionLabel: 'Connect',
      connectorName: 'resend',
      skills: [
        {
          slug: 'transactional-support-send',
          description:
            'Send approved customer replies from support@yourdomain.com with thread continuity.',
        },
        {
          slug: 'delivery-status-tracking',
          description: 'Track delivered, bounced, and complained email events in real time.',
        },
      ],
    },
    {
      slug: 'telegram',
      label: 'Telegram Support Bot',
      domain: 'telegram.org',
      sourceUrl: 'https://core.telegram.org/bots',
      category: 'email',
      categoryTitle: 'Email & Support',
      description:
        'Handle DMs and public-group @mentions as per-user support threads inside Inbox.',
      longDescription:
        'Connect a Telegram bot via webhook or polling so customer DMs and @mentions/replies in allowed groups land inside Unified Inbox with per-user threading and outbound public-group PII safety checks.',
      connected: telegramConnected,
      actionLabel: 'Connect',
      connectorName: 'telegram',
      skills: [
        {
          slug: 'telegram-per-user-threading',
          description:
            'Group DMs and public-group mentions into isolated per-customer support tickets.',
        },
        {
          slug: 'public-group-pii-guard',
          description:
            'Prevent billing or email PII leaks when drafting replies bound for public Telegram groups.',
        },
      ],
    },
    {
      slug: 'discord',
      label: 'Discord Support Bot',
      domain: 'discord.com',
      sourceUrl: 'https://discord.com/developers/applications',
      category: 'email',
      categoryTitle: 'Email & Support',
      description:
        'Sync private tickets, forums, and public channels with auto-threading and moderation.',
      longDescription:
        'Connect a BYO Discord bot over Gateway v10 to unify private ticket categories, forum threads, and public channels inside Inbox with auto-threading on first reply, public PII redaction, and semi-auto anti-spam moderation.',
      connected: discordConnected,
      actionLabel: 'Connect',
      connectorName: 'discord',
      skills: [
        {
          slug: 'discord-channel-routing',
          description:
            'Route private tickets, forum posts, public support channels, and guard-only channels separately.',
        },
        {
          slug: 'discord-auto-thread',
          description:
            'Open a dedicated thread on first reply in flat public channels to keep conversations organized.',
        },
        {
          slug: 'discord-community-moderation',
          description:
            'Redact leaked public PII with ticket redirects and catch competitor/spam pitches with Decision 2.',
        },
      ],
    },
    {
      slug: 'web-widget',
      label: 'Web Widget',
      domain: 'arcops.cc',
      sourceUrl: 'https://arcops.cc',
      category: 'email',
      categoryTitle: 'Email & Support',
      description:
        'Embed an HMAC-verified support widget directly on your site with threads and attachments.',
      longDescription:
        'Install a lightweight loader script and isolated iframe widget on your website. Customer identities are verified with HMAC-SHA256, tickets stay strictly isolated per user, and replies sync in real time with Unified Inbox.',
      connected: webWidgetConnected,
      actionLabel: 'Connect',
      connectorName: 'web-widget',
      skills: [
        {
          slug: 'web-widget-hmac-auth',
          description:
            'Verify logged-in customer identities with HMAC-SHA256 and rotating signing secrets.',
        },
        {
          slug: 'web-widget-attachments',
          description:
            'Accept validated screenshots and files into private R2 storage with strict MIME checks.',
        },
      ],
    },
    {
      slug: 'stripe',
      label: 'Stripe',
      domain: 'stripe.com',
      sourceUrl: 'https://dashboard.stripe.com',
      category: 'payments',
      categoryTitle: 'Payments',
      description: 'Verify customer subscriptions, credit charges, refunds, and net revenue.',
      longDescription:
        'Connect Stripe to track net revenue, new subscriptions, renewals, refunds, and attribute paying customers to acquisition channels.',
      connected: stripeConnected,
      actionLabel: 'Connect',
      connectorName: 'stripe',
      skills: [
        {
          slug: 'revenue-reconciliation',
          description:
            'Sync charges, invoices, subscriptions, refunds, and disputes into your Revenue dashboard.',
        },
        {
          slug: 'customer-billing-lookup',
          description:
            'Verify customer subscription status automatically when triaging billing support emails.',
        },
      ],
    },
    {
      slug: 'custom_payments',
      label: 'OxaPay & Custom Payments',
      domain: 'oxapay.com',
      sourceUrl: 'https://docs.oxapay.com/webhook',
      category: 'payments',
      categoryTitle: 'Payments',
      description:
        'Ingest crypto top-ups (OxaPay), MoR orders (Waffo, Creem, Lemon Squeezy), and server-side charges.',
      longDescription:
        'Attribute crypto top-ups (OxaPay), merchant-of-record checkouts (Waffo, Creem, Lemon Squeezy), and custom backend billing events to first-touch acquisition channels. Supports native OxaPay HMAC-SHA512 webhooks and server-side payment push with automatic user_id / email visitor bridging.',
      connected: customPaymentsConnected,
      actionLabel: 'Connect',
      connectorName: 'oxapay',
      skills: [
        {
          slug: 'crypto-and-topup-attribution',
          description:
            'Bridge server-side top-ups (OxaPay USDT/USDC, Waffo, MoR) to browser acquisition sessions via user_id or email.',
        },
        {
          slug: 'customer-dossier-unification',
          description:
            'Surface crypto and custom top-up history inside your Customer 360 Dossier and Top-up retention cohorts.',
        },
      ],
    },
    {
      slug: 'lark',
      label: 'Lark (Feishu)',
      domain: 'feishu.cn',
      sourceUrl: 'https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot',
      category: 'notifications',
      categoryTitle: 'Notifications',
      description:
        'Receive real-time cards in Feishu/Lark for new payments, signups, customer emails, and agent drafts.',
      longDescription:
        'Connect a Feishu or Lark custom group bot webhook to receive instant dopamine cards when a customer pays or signs up, when a support email arrives, or when a local agent prepares a draft for approval.',
      connected: larkConnected,
      actionLabel: 'Connect',
      connectorName: 'lark',
      skills: [
        {
          slug: 'revenue-and-signup-pulse',
          description:
            'Instant interactive cards for new subscriptions, top-ups, and newly registered users across your products.',
        },
        {
          slug: 'agent-approval-and-inbox-alerts',
          description:
            'Real-time notifications when customer emails arrive or an agent prepares a reply draft for review.',
        },
      ],
    },
    {
      slug: 'slack',
      label: 'Slack',
      domain: 'slack.com',
      sourceUrl: 'https://api.slack.com/messaging/webhooks',
      category: 'notifications',
      categoryTitle: 'Notifications',
      description:
        'Push real-time revenue, new user signup, customer support email, and agent draft alerts to Slack.',
      longDescription:
        'Connect a Slack Incoming Webhook to stream real-time payment notifications (#cha-ching), new user signups, inbound support emails, and agent draft alerts straight to your workspace channels.',
      connected: slackConnected,
      actionLabel: 'Connect',
      connectorName: 'slack',
      skills: [
        {
          slug: 'slack-block-kit-alerts',
          description:
            'Deliver structured Block Kit notifications with direct deep-links back into Arcops.',
        },
        {
          slug: 'multi-product-channel-routing',
          description:
            'Route all products into one founder channel or filter specific products into dedicated channels.',
        },
      ],
    },
    {
      slug: 'webhook',
      label: 'Webhook',
      domain: 'arcops.cc',
      sourceUrl: 'https://arcops.cc',
      category: 'notifications',
      categoryTitle: 'Notifications',
      description:
        'Send HMAC-SHA256 signed JSON event envelopes to your own server, n8n, Zapier, or Discord bridge.',
      longDescription:
        'Deliver at-least-once, HMAC-SHA256 signed JSON event payloads (payments, new users, inbound emails, and agent drafts) to any HTTPS endpoint with automatic exponential-backoff retries.',
      connected: webhookConnected,
      actionLabel: 'Add',
      connectorName: 'webhook',
      skills: [
        {
          slug: 'signed-event-envelopes',
          description:
            'Every delivery includes an arcops-signature header signed with your endpoint’s whsec_ secret.',
        },
        {
          slug: 'automatic-retry-and-replay',
          description:
            'Failed deliveries retry with exponential backoff across 72 hours with circuit-breaker protection.',
        },
      ],
    },
    {
      slug: 'dataforseo',
      label: 'DataForSEO',
      domain: 'dataforseo.com',
      sourceUrl: 'https://dataforseo.com',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description: 'Built-in keyword demand, search volume, KD, and live Google SERP intelligence.',
      longDescription:
        'Included out-of-the-box with Arcops. Gives your workspace real-time access to commercial keyword search volumes, keyword difficulty (KD), CPC, related queries, and live Google Top-10 SERP competitor analysis, with no API key required.',
      connected: true,
      builtIn: true,
      actionLabel: 'Connect',
      connectorName: 'dataforseo',
      skills: [
        {
          slug: 'research-keyword-demand',
          description:
            'Query monthly search volume, keyword difficulty, CPC, and search intent across global markets.',
        },
        {
          slug: 'inspect-live-serp',
          description:
            'Inspect real-time Google Top-10 organic results, competitor titles, and ranking structure.',
        },
        {
          slug: 'research-market-context',
          description:
            'Discover competitor keyword gaps and high-intent search topics for your product domain.',
        },
        {
          slug: 'keyword-opportunity-scoring',
          description:
            'Rank and prioritize page topics by demand-to-difficulty ratio before drafting new pages.',
        },
        {
          slug: 'onpage-instant-audit',
          description:
            'Run 60+ technical on-page SEO checks (titles, headings, broken links, schema, and latency).',
        },
        {
          slug: 'ai-search-visibility',
          description:
            'Check product citations across ChatGPT Search, Perplexity, and Google AI Overviews.',
        },
      ],
    },
    {
      slug: 'ahrefs',
      label: 'Ahrefs',
      domain: 'ahrefs.com',
      sourceUrl: 'https://ahrefs.com',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description:
        'Built-in Domain Rating (DR) authority checks and target keyword demand verification.',
      longDescription:
        'Included out-of-the-box with Arcops via Monid. Provides industry-standard Ahrefs Domain Rating (DR) authority checks and final keyword demand cross-validation before building new landing pages.',
      connected: true,
      builtIn: true,
      actionLabel: 'Connect',
      connectorName: 'ahrefs',
      skills: [
        {
          slug: 'domain-rating-authority',
          description:
            'Check Ahrefs Domain Rating (DR) for your site and SERP competitors to gauge ranking feasibility.',
        },
        {
          slug: 'keyword-demand-crosscheck',
          description:
            'Cross-validate final target keyword search volume and traffic potential against Ahrefs.',
        },
      ],
    },
    {
      slug: 'context_dev',
      label: 'Context.dev',
      domain: 'context.dev',
      sourceUrl: 'https://context.dev',
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description: 'Built-in multi-page website extraction and sitemap structure discovery.',
      longDescription:
        'Included out-of-the-box with Arcops via Monid. Extracts structured product positioning, audience, pricing, and feature facts across your website and sitemaps into Living Context.',
      connected: true,
      builtIn: true,
      actionLabel: 'Connect',
      connectorName: 'context-dev',
      skills: [
        {
          slug: 'website-context-extraction',
          description:
            'Extract multi-page product, audience, and pricing facts into Living Context.',
        },
        {
          slug: 'sitemap-structure-scan',
          description:
            'Parse live XML sitemaps and discover indexable product and documentation URLs.',
        },
      ],
    },
    {
      slug: 'arcops_tracker',
      label: 'Arcops Tracker (t.js)',
      domain: 'arcops.cc',
      sourceUrl: `${runtimeOrigin}/t.js`,
      category: 'analytics',
      categoryTitle: 'Analytics & SEO',
      description: 'First-party <2 KB pixel for live visitor journeys and Stripe attribution.',
      longDescription:
        'A dependency-free (<2 KB) pixel that powers per-visitor Customer Journeys, declarative goal events (data-arcops-goal), automatic Stripe Payment Link attribution, and real-time session streams. Connected coding agents can install it automatically via a pull request.',
      connected: arcopsTrackerConnected,
      builtIn: true,
      actionLabel: 'Connect',
      connectorName: 'arcops-tracker',
      skills: [
        {
          slug: 'customer-journey-timeline',
          description:
            'Record chronological pageviews and custom events for every visitor and paying customer.',
        },
        {
          slug: 'stripe-payment-attribution',
          description:
            'Link Stripe checkout conversions back to first-touch and last-touch acquisition channels.',
        },
        {
          slug: 'auto-install-pr',
          description:
            'Allow your connected coding agent to add the <2 KB tracker script to your repository layout via PR.',
        },
      ],
    },
  ];

  const connectedItems = catalog.filter((item) => item.connected);
  const q = search.trim().toLowerCase();
  const filteredItems = catalog.filter((item) => {
    if (filter === 'connected' && !item.connected) return false;
    if (filter === 'all' && category !== 'all' && item.category !== category) return false;
    if (q && !`${item.label} ${item.description} ${item.slug}`.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  const mcpEndpoint = `${runtimeOrigin}/api/mcp`;

  const handleRefresh = async () => {
    setRefreshing(true);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] }),
      integrationReadback.refetch(),
      gscConnectionsQuery.refetch(),
      gscDoctor.refetch(),
      bingDoctor.refetch(),
      bingConnectionsQuery.refetch(),
      yandexDoctor.refetch(),
      yandexConnectionsQuery.refetch(),
      ga4Query.refetch(),
    ]);
    setRefreshing(false);
  };

  const handleConnectGithub = async (targetSiteId = resolvedSiteId) => {
    if (connectingGithub || targetSiteId <= 0) return;
    setConnectingGithub(true);
    setActionError(null);
    try {
      const { url } = await apiFetch<{ url: string }>('/api/github/connections/connect', {
        method: 'POST',
        body: JSON.stringify({
          site_id: targetSiteId,
          ...(github?.grant_uid ? { resume_connection_uid: github.grant_uid } : {}),
        }),
      });
      openGithubInstallPopup(url, {
        onClosed: () => {
          void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
          void queryClient.invalidateQueries({ queryKey: ['identity', 'github', 'repos'] });
          void githubConnectionsQuery.refetch();
        },
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not start GitHub install.');
    } finally {
      setConnectingGithub(false);
    }
  };

  const triggerPrimaryConnect = (
    item: AppCatalogItem,
    targetSiteId = resolvedSiteId,
    connectionUid?: string,
  ) => {
    setActionError(null);
    if (item.slug === 'stripe') {
      openConnectorPopup(STRIPE_PREFILLED_KEY_URL, 'arcops-stripe-key');
      return;
    }
    if (item.slug === 'custom_payments') {
      provisionPaymentSecret.mutate({
        targetSiteId,
        customSecret: customPaymentSecretInput.trim() || undefined,
      });
      return;
    }
    if (item.slug === 'ga4' || item.slug === 'gsc') {
      connectGoogleOAuth.mutate({ targetSiteId, connectionUid });
      return;
    }
    if (item.slug === 'bing') {
      connectBingOAuth.mutate(targetSiteId);
      return;
    }
    if (item.slug === 'yandex') {
      document.getElementById('arcops-yandex-token-input')?.focus();
      return;
    }
    if (item.slug === 'github') {
      void handleConnectGithub(targetSiteId);
      return;
    }
    if (item.slug === 'cloudflare_email' || item.slug === 'resend') {
      connectEmailProvider.mutate({ provider: item.slug, connectionUid });
      return;
    }
    if (item.slug === 'x') {
      startXOAuth.mutate(targetSiteId);
      return;
    }
  };

  const selectConnectorSlug = (nextSlug: AppCatalogItem['slug'] | null) => {
    resetTransientModalState({ clearProductFilter: true });
    if (nextSlug === null) {
      setFilter('all');
    }
    setSelectedSlug(nextSlug);
    onSelectSlugChange?.(nextSlug);
  };

  // Clean 1-row Catalog Tile (Matches Screenshot 2: Icon + Title/1-line Desc + Action Pill; NO sub-rows)
  const renderCatalogTile = (item: AppCatalogItem) => {
    return (
      <div
        key={item.slug}
        role="button"
        tabIndex={0}
        data-app-tile={item.slug}
        onClick={() => selectConnectorSlug(item.slug)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectConnectorSlug(item.slug);
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '10px 10px',
          borderRadius: 14,
          cursor: 'pointer',
          transition: 'background-color 120ms ease',
        }}
        className="arcops-omb-tile"
      >
        <img src={appCatalogIconSrc(item)} alt="" className="arcops-omb-tile-icon" />
        <div className="arcops-omb-tile-copy">
          <div className="arcops-omb-tile-title-row">
            <span className="arcops-omb-tile-label">{item.label}</span>
          </div>
          <div className="arcops-omb-tile-desc" title={item.description}>
            {item.description}
          </div>
        </div>

        <button
          type="button"
          className="arcops-omb-tile-btn"
          onClick={(e) => {
            e.stopPropagation();
            selectConnectorSlug(item.slug);
          }}
        >
          {item.connected ? 'Manage' : item.actionLabel}
        </button>
      </div>
    );
  };

  const selectedItem = selectedSlug
    ? (catalog.find((item) => item.slug === selectedSlug) ?? null)
    : null;

  // Group catalog by category so no app is ever rendered twice on the same screen (Screenshot 2)
  const categoryGroups: Array<{ id: string; title: string; items: AppCatalogItem[] }> =
    filter === 'connected'
      ? [{ id: 'connected', title: 'Connected Apps', items: filteredItems }]
      : category !== 'all' || q
        ? [
            {
              id: 'filtered',
              title: q
                ? 'Search Results'
                : (APP_CATEGORIES.find((c) => c.id === category)?.label ?? 'Apps'),
              items: filteredItems,
            },
          ]
        : [
            {
              id: 'analytics',
              title: 'Analytics & SEO',
              items: catalog.filter(
                (i) => i.category === 'analytics' && (!i.builtIn || i.slug === 'arcops_tracker'),
              ),
            },
            {
              id: 'email',
              title: 'Email & Support',
              items: catalog.filter((i) => i.category === 'email' && !i.builtIn),
            },
            {
              id: 'code',
              title: 'Code & Deploy',
              items: catalog.filter((i) => i.category === 'code' && !i.builtIn),
            },
            {
              id: 'payments',
              title: 'Payments',
              items: catalog.filter((i) => i.category === 'payments' && !i.builtIn),
            },
            {
              id: 'notifications',
              title: 'Notifications',
              items: catalog.filter((i) => i.category === 'notifications' && !i.builtIn),
            },
            {
              id: 'built-in',
              title: 'Built-in',
              items: catalog.filter((i) => i.builtIn && i.slug !== 'arcops_tracker'),
            },
          ];

  return (
    <div
      className="arcops-grok-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="omb-plugins-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="arcops-grok-modal-card is-omb-plugins">
        {selectedItem ? (
          PRODUCT_SPLIT_SLUGS.has(selectedItem.slug) ? (
            /* ─── View 2 (Unified Master-Detail): All 14 per-product apps ─── */
            (() => {
              const showPrimaryConnectBtn =
                !selectedItem.builtIn &&
                selectedItem.slug !== 'web-widget' &&
                selectedItem.slug !== 'discord' &&
                selectedItem.slug !== 'telegram' &&
                selectedItem.slug !== 'stripe' &&
                selectedItem.slug !== 'custom_payments' &&
                selectedItem.slug !== 'x';

              const isGoogleSlug = selectedItem.slug === 'ga4' || selectedItem.slug === 'gsc';
              const isEmailSlug =
                selectedItem.slug === 'cloudflare_email' || selectedItem.slug === 'resend';
              const isBingSlug = selectedItem.slug === 'bing';
              const isYandexSlug = selectedItem.slug === 'yandex';

              const siteEntries = allSites.map((prod, idx) => {
                const isActiveProd = prod.id === resolvedSiteId;
                const prodReadback = perSiteReadbackQueries[idx]?.data?.items ?? [];
                const prodGithubBinding = perSiteGithubBindingQueries[idx]?.data?.binding ?? null;
                const prodSocial = perSiteSocialQueries[idx]?.data;
                const prodPayments = perSitePaymentsQueries[idx]?.data?.payments ?? null;
                const prodEmailChannels = perSiteEmailChannelsQueries[idx]?.data?.channels ?? [];
                const prodTelegramBots = perSiteTelegramQueries[idx]?.data?.bots ?? [];
                const prodDiscordBots = perSiteDiscordQueries[idx]?.data?.bots ?? [];
                const prodWebWidget = perSiteWebWidgetQueries[idx]?.data?.widget ?? null;
                const prodGithubItem = prodReadback.find((i) => i.provider === 'github');
                const prodGscItem = prodReadback.find((i) => i.provider === 'google_gsc');
                const prodBingItem = prodReadback.find((i) => i.provider === 'bing_webmaster');
                const prodYandexItem = prodReadback.find((i) => i.provider === 'yandex_webmaster');

                const gscGrantReconnectRequired =
                  prodGscItem?.grant_status === 'reconnect_required' ||
                  (isActiveProd && gscDoctor.data?.grant_status === 'reconnect_required');
                const bingGrantReconnectRequired =
                  prodBingItem?.grant_status === 'reconnect_required' ||
                  (isActiveProd && bingDoctor.data?.grant.status === 'reconnect_required');
                const yandexGrantReconnectRequired =
                  prodYandexItem?.grant_status === 'reconnect_required' ||
                  (isActiveProd && yandexDoctor.data?.grant.status === 'reconnect_required');

                let state: 'active' | 'warning' | 'idle' = 'idle';
                let statusLabel = 'Not configured';
                let actionText = 'Connect';
                let canBindSelectedGrant = false;
                let prodConnected = false;

                if (selectedItem.slug === 'telegram') {
                  const activeBot = prodTelegramBots.find((b) => b.status === 'active') ?? null;
                  const errorBot = prodTelegramBots.find((b) => b.status === 'error') ?? null;
                  if (activeBot) {
                    state = 'active';
                    prodConnected = true;
                    statusLabel = activeBot.bot_username
                      ? `@${activeBot.bot_username}`
                      : `Bot #${activeBot.id} active`;
                  } else if (errorBot) {
                    state = 'warning';
                    statusLabel = 'Error';
                  } else if (prodTelegramBots.length > 0) {
                    state = 'warning';
                    statusLabel = `${prodTelegramBots.length} paused/draft`;
                  } else {
                    statusLabel = 'Not connected';
                  }
                } else if (selectedItem.slug === 'discord') {
                  const activeBot = prodDiscordBots.find((b) => b.status === 'active') ?? null;
                  const errorBot = prodDiscordBots.find((b) => b.status === 'error') ?? null;
                  if (activeBot) {
                    state = 'active';
                    prodConnected = true;
                    statusLabel = activeBot.bot_username
                      ? `@${activeBot.bot_username}`
                      : `Bot #${activeBot.id} active`;
                  } else if (errorBot) {
                    state = 'warning';
                    statusLabel = 'Error';
                  } else if (prodDiscordBots.length > 0) {
                    state = 'warning';
                    statusLabel = `${prodDiscordBots.length} paused/draft`;
                  } else {
                    statusLabel = 'Not connected';
                  }
                } else if (selectedItem.slug === 'web-widget') {
                  if (prodWebWidget?.enabled) {
                    state = 'active';
                    prodConnected = true;
                    statusLabel = prodWebWidget.publicKey
                      ? `Active · ${prodWebWidget.publicKey}`
                      : 'Active';
                  } else if (prodWebWidget?.configured) {
                    state = 'warning';
                    statusLabel = 'Disabled';
                  } else {
                    statusLabel = 'Not configured';
                  }
                } else if (selectedItem.slug === 'github') {
                  const boundRepo = prodGithubBinding?.repository;
                  prodConnected =
                    Boolean(boundRepo?.full_name) ||
                    Boolean(prodGithubItem && prodGithubItem.binding_status !== 'unconfigured');
                  state = prodConnected ? 'active' : 'idle';
                  statusLabel = boundRepo?.full_name
                    ? `${boundRepo.full_name} · ${boundRepo.default_branch}`
                    : prodConnected
                      ? 'Connected'
                      : 'Not bound';
                  actionText = 'Install App';
                } else if (selectedItem.slug === 'gsc') {
                  const hasGscBinding =
                    Boolean((prod as { has_gsc?: boolean }).has_gsc) ||
                    Boolean(prodGscItem && prodGscItem.binding_status === 'active');
                  prodConnected = hasGscBinding && !gscGrantReconnectRequired;
                  state = gscGrantReconnectRequired ? 'warning' : prodConnected ? 'active' : 'idle';
                  statusLabel = gscGrantReconnectRequired
                    ? 'Token expired · Reconnect'
                    : prodConnected
                      ? 'Connected'
                      : 'Needs property';
                  actionText = gscGrantReconnectRequired
                    ? 'Reconnect'
                    : prodConnected
                      ? 'Open Search Console'
                      : 'Connect';
                } else if (selectedItem.slug === 'ga4') {
                  if (isActiveProd) {
                    prodConnected =
                      !gscReconnectRequired && Boolean(ga4Query.data?.boundProperty?.propertyId);
                    if (gscReconnectRequired) {
                      prodConnected = false;
                      state = 'warning';
                      statusLabel = 'Token expired · Reconnect';
                      actionText = 'Reconnect';
                    } else if (ga4Query.data?.boundProperty) {
                      state = 'active';
                      statusLabel = ga4Query.data.boundProperty.displayName;
                      actionText = 'Open Analytics';
                    } else if (ga4Query.isLoading) {
                      state = 'idle';
                      statusLabel = 'Loading properties...';
                      actionText = 'Refresh';
                    } else if (ga4Query.isError || ga4Query.data?.ga4Error) {
                      state = 'warning';
                      statusLabel = 'GA4 lookup failed';
                      actionText = 'Retry';
                    } else if (ga4Query.data?.connected || gscGrantActive) {
                      state = 'idle';
                      if ((ga4Query.data?.ga4Properties?.length ?? 0) > 0) {
                        statusLabel = 'Needs property';
                        actionText = 'Add Account';
                      } else {
                        statusLabel = ga4Query.data?.googleEmail
                          ? `No GA4 properties on ${ga4Query.data.googleEmail}`
                          : 'No GA4 properties found';
                        actionText = 'Add Account';
                      }
                    } else {
                      state = 'idle';
                      statusLabel = 'Needs auth';
                      actionText = 'Connect';
                    }
                  } else {
                    state = 'idle';
                    statusLabel = 'Inspect';
                    actionText = 'Select';
                  }
                } else if (selectedItem.slug === 'bing') {
                  const hasBingBinding =
                    Boolean(prodBingItem && prodBingItem.binding_status === 'active') ||
                    (isActiveProd && bingDoctor.data?.binding.status === 'active');
                  const hasMatchingBingProperty =
                    isActiveProd && (bingPropertiesQuery.data?.properties?.length ?? 0) > 0;
                  const bingAuthMode =
                    activeBingConn?.auth_mode ??
                    (isActiveProd ? bingDoctor.data?.grant.auth_mode : null);
                  canBindSelectedGrant =
                    isActiveProd &&
                    activeBingConn?.status === 'active' &&
                    hasMatchingBingProperty &&
                    (!hasBingBinding ||
                      bingGrantReconnectRequired ||
                      Boolean(
                        bingDoctor.data?.grant_uid &&
                        activeBingConn.connection_uid !== bingDoctor.data.grant_uid,
                      ));
                  prodConnected = hasBingBinding && !bingGrantReconnectRequired;
                  state = bingGrantReconnectRequired
                    ? 'warning'
                    : isActiveProd && bingPropertiesQuery.isError
                      ? 'warning'
                      : prodConnected
                        ? 'active'
                        : 'idle';
                  statusLabel = canBindSelectedGrant
                    ? prodConnected || bingGrantReconnectRequired
                      ? 'Switch grant ready'
                      : 'Verified property ready'
                    : bingGrantReconnectRequired
                      ? 'Token expired · Reconnect'
                      : isActiveProd && bingPropertiesQuery.isLoading
                        ? 'Loading properties...'
                        : isActiveProd && bingPropertiesQuery.isError
                          ? 'Property lookup failed'
                          : prodConnected
                            ? 'Connected'
                            : activeBingConn?.status === 'active'
                              ? isActiveProd
                                ? 'Needs property'
                                : 'Select to inspect'
                              : 'Needs auth';
                  actionText = canBindSelectedGrant
                    ? bindBingProperty.isPending
                      ? 'Binding...'
                      : prodConnected || bingGrantReconnectRequired
                        ? 'Switch Grant'
                        : 'Bind Property'
                    : bingAuthMode === 'api_token'
                      ? 'Update API Key'
                      : bingGrantReconnectRequired || prodConnected
                        ? 'Reconnect'
                        : 'Connect';
                } else if (selectedItem.slug === 'yandex') {
                  const hasYandexBinding =
                    Boolean(prodYandexItem && prodYandexItem.binding_status === 'active') ||
                    (isActiveProd && yandexDoctor.data?.binding.status === 'active');
                  const hasMatchingYandexHost =
                    isActiveProd && (yandexPropertiesQuery.data?.properties?.length ?? 0) > 0;
                  canBindSelectedGrant =
                    isActiveProd &&
                    activeYandexConn?.status === 'active' &&
                    hasMatchingYandexHost &&
                    (!hasYandexBinding ||
                      yandexGrantReconnectRequired ||
                      Boolean(
                        yandexDoctor.data?.grant_uid &&
                        activeYandexConn.connection_uid !== yandexDoctor.data.grant_uid,
                      ));
                  prodConnected = hasYandexBinding && !yandexGrantReconnectRequired;
                  state = yandexGrantReconnectRequired
                    ? 'warning'
                    : isActiveProd && yandexPropertiesQuery.isError
                      ? 'warning'
                      : prodConnected
                        ? 'active'
                        : 'idle';
                  statusLabel = canBindSelectedGrant
                    ? prodConnected || yandexGrantReconnectRequired
                      ? 'Switch grant ready'
                      : 'Verified host ready'
                    : yandexGrantReconnectRequired
                      ? 'Token expired · Reconnect'
                      : isActiveProd && yandexPropertiesQuery.isLoading
                        ? 'Loading hosts...'
                        : isActiveProd && yandexPropertiesQuery.isError
                          ? 'Host lookup failed'
                          : prodConnected
                            ? 'Connected'
                            : activeYandexConn?.status === 'active'
                              ? isActiveProd
                                ? 'Needs host'
                                : 'Select to inspect'
                              : 'Needs token';
                  actionText = canBindSelectedGrant
                    ? bindYandexProperty.isPending
                      ? 'Binding...'
                      : prodConnected || yandexGrantReconnectRequired
                        ? 'Switch Grant'
                        : 'Bind Host'
                    : yandexGrantReconnectRequired || prodConnected
                      ? 'Update Token'
                      : 'Connect';
                } else if (selectedItem.slug === 'stripe') {
                  prodConnected = Boolean((prod as { has_stripe?: boolean }).has_stripe);
                  state = prodConnected ? 'active' : 'idle';
                  statusLabel = prodConnected ? 'Connected' : 'Needs keys';
                  actionText = prodConnected ? 'Update keys' : 'Add keys';
                } else if (selectedItem.slug === 'custom_payments') {
                  const paymentData = isActiveProd
                    ? (sitePaymentsQuery.data?.payments ?? prodPayments)
                    : prodPayments;
                  prodConnected = Boolean(paymentData?.connected);
                  state = prodConnected ? 'active' : 'idle';
                  statusLabel = paymentData?.connected
                    ? `${paymentData.stats.external_charges} top-ups · ${paymentData.secret_hint ?? 'Active'}`
                    : 'Ready to connect';
                } else if (selectedItem.slug === 'x') {
                  const xConn = isActiveProd ? socialQuery.data?.x : prodSocial?.x;
                  prodConnected = Boolean(xConn?.connected);
                  state = prodConnected ? 'active' : 'idle';
                  statusLabel =
                    xConn?.connected && xConn.handle ? `@${xConn.handle}` : 'Not connected';
                  actionText = prodConnected ? 'Disconnect' : 'Connect';
                } else if (isEmailSlug) {
                  const channelsForSite = isActiveProd
                    ? (siteEmailChannelsQuery.data?.channels ?? prodEmailChannels)
                    : prodEmailChannels;
                  const activeChannel =
                    channelsForSite.find(
                      (c) => c.status === 'active' && c.provider === selectedItem.slug,
                    ) ?? null;
                  const activeChannelConn = activeChannel
                    ? (emailConnections.data?.connections.find(
                        (c) => c.connection_uid === activeChannel.connection_uid,
                      ) ?? null)
                    : null;
                  prodConnected = selectedItem.connected && Boolean(activeChannel);
                  state = prodConnected ? 'active' : 'idle';
                  statusLabel = activeChannel
                    ? `${activeChannel.address}${activeChannelConn ? ` · ${emailConnectionAccountLabel(activeChannelConn)}` : ''}`
                    : `Built-in · ${defaultArcopsMailbox(prod.domain, prod.id)}`;
                  actionText = selectedItem.connected
                    ? prodConnected
                      ? 'Manage domain'
                      : 'Set up domain'
                    : 'Custom domain';
                } else if (selectedItem.slug === 'arcops_tracker') {
                  const hasEvents = Boolean(prod.last_event_at);
                  prodConnected = hasEvents;
                  state = hasEvents ? 'active' : 'idle';
                  statusLabel = hasEvents ? 'Receiving events' : 'Not detected';
                }

                return {
                  prod,
                  idx,
                  state,
                  statusLabel,
                  actionText,
                  prodConnected,
                  prodGithubBinding,
                  gscGrantReconnectRequired,
                  bingGrantReconnectRequired,
                  yandexGrantReconnectRequired,
                  canBindSelectedGrant,
                  label: (prod.domain || prod.name || '').toLowerCase(),
                };
              });

              const stateRank = (s: 'active' | 'warning' | 'idle') =>
                s === 'active' ? 0 : s === 'warning' ? 1 : 2;
              const sortedEntries = [...siteEntries].sort((a, b) => {
                const diff = stateRank(a.state) - stateRank(b.state);
                if (diff !== 0) return diff;
                return a.label.localeCompare(b.label);
              });

              const needle = productFilter.trim().toLowerCase();
              const visibleEntries = needle
                ? sortedEntries.filter(
                    (e) =>
                      e.label.includes(needle) ||
                      (e.prod.name || '').toLowerCase().includes(needle),
                  )
                : sortedEntries;

              const activeEntry =
                siteEntries.find((e) => e.prod.id === resolvedSiteId) ?? sortedEntries[0] ?? null;
              const activeSite = activeEntry?.prod ?? site;

              const renderWorkspaceGrants = () => {
                if (!isGoogleSlug && !isEmailSlug && !isBingSlug && !isYandexSlug) return null;

                const grants = isGoogleSlug
                  ? workspaceGoogleConns
                  : isEmailSlug
                    ? selectedItem.slug === 'cloudflare_email'
                      ? cloudflareEmailConns
                      : resendConns
                    : isBingSlug
                      ? (bingConnectionsQuery.data?.connections ?? []).filter(
                          (c) => c.status !== 'disconnected',
                        )
                      : (yandexConnectionsQuery.data?.connections ?? []).filter(
                          (c) => c.status !== 'disconnected',
                        );

                const isPendingDisconnect =
                  disconnectGoogleGrant.isPending ||
                  disconnectEmailGrant.isPending ||
                  disconnectBingGrant.isPending ||
                  disconnectYandexGrant.isPending;

                const targetSiteId = activeSite?.id ?? resolvedSiteId;

                return (
                  <AppSection
                    title="Workspace Accounts"
                    action={
                      grants.length > 0 && !isYandexSlug ? (
                        <AppActionButton
                          variant="secondary"
                          size="sm"
                          onClick={() => triggerPrimaryConnect(selectedItem, targetSiteId)}
                        >
                          <PlusIcon size={13} aria-hidden="true" />
                          <span>Add Another Account</span>
                        </AppActionButton>
                      ) : undefined
                    }
                  >
                    {grants.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: 'oklch(50% 0.01 260)' }}>
                        No workspace accounts connected yet.
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        {grants.map((grant, grantIdx) => {
                          const uid = grant.connection_uid;
                          const grantStatus = grant.status;
                          const isConfirming = confirmDisconnectUid === uid;
                          const finishRequired =
                            grantStatus === 'disconnecting' || grantStatus === 'revocation_failed';
                          const isGoogleGrant = grant.provider === 'google_gsc';
                          const isBingGrant = grant.provider === 'bing_webmaster';
                          const isYandexGrant = grant.provider === 'yandex_webmaster';
                          const boundCount = isGoogleGrant
                            ? grant.bound_site_count
                            : 'channels' in grant
                              ? (grant.bound_site_count ??
                                grant.channels.send + grant.channels.receive)
                              : undefined;
                          const grantLabel = isGoogleGrant
                            ? `Workspace Google · ${grant.google_email || grant.connection_uid}`
                            : isBingGrant
                              ? `Bing ${grant.auth_mode === 'api_token' ? 'API Key' : 'OAuth'} · ${grant.connection_uid.slice(0, 12)}`
                              : isYandexGrant
                                ? `Yandex OAuth Token · ${grant.connection_uid.slice(0, 12)}`
                                : selectedItem.slug === 'cloudflare_email'
                                  ? `Workspace Cloudflare · ${emailConnectionAccountLabel(grant)}`
                                  : `Workspace Resend · ${emailConnectionAccountLabel(grant)}`;

                          return (
                            <div
                              key={uid}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 12,
                                padding: '10px 0',
                                borderTop: grantIdx > 0 ? '1px solid oklch(92% 0.002 260)' : 'none',
                                flexWrap: 'wrap',
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  minWidth: 0,
                                }}
                              >
                                <span
                                  style={{
                                    fontSize: 12.5,
                                    fontWeight: 560,
                                    color: 'oklch(24% 0.01 260)',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                  title={grantLabel}
                                >
                                  {grantLabel}
                                </span>
                                <span
                                  style={{
                                    fontSize: 11.5,
                                    fontWeight: 560,
                                    color:
                                      grantStatus === 'active'
                                        ? 'oklch(46% 0.14 150)'
                                        : 'oklch(55% 0.16 30)',
                                    flex: 'none',
                                  }}
                                >
                                  {workspaceGrantStatusLabel(grantStatus)}
                                </span>
                                {typeof boundCount === 'number' && boundCount > 0 && (
                                  <span
                                    style={{
                                      fontSize: 11.5,
                                      color: 'oklch(54% 0.01 260)',
                                      flex: 'none',
                                    }}
                                  >
                                    · {boundCount} {boundCount === 1 ? 'site' : 'sites'}
                                  </span>
                                )}
                              </div>
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 6,
                                  flex: 'none',
                                }}
                              >
                                {isConfirming ? (
                                  <>
                                    <AppActionButton
                                      variant="secondary"
                                      size="sm"
                                      disabled={isPendingDisconnect}
                                      onClick={() => setConfirmDisconnectUid(null)}
                                    >
                                      Cancel
                                    </AppActionButton>
                                    <AppActionButton
                                      variant="danger"
                                      size="sm"
                                      disabled={isPendingDisconnect}
                                      onClick={() => {
                                        setActionError(null);
                                        if (isGoogleGrant) {
                                          disconnectGoogleGrant.mutate(uid);
                                        } else if (isBingGrant) {
                                          disconnectBingGrant.mutate(uid);
                                        } else if (isYandexGrant) {
                                          disconnectYandexGrant.mutate(uid);
                                        } else {
                                          disconnectEmailGrant.mutate(uid);
                                        }
                                      }}
                                    >
                                      {isPendingDisconnect
                                        ? 'Disconnecting...'
                                        : 'Confirm disconnect'}
                                    </AppActionButton>
                                  </>
                                ) : (
                                  <>
                                    {grantStatus === 'reconnect_required' &&
                                      !isBingGrant &&
                                      !isYandexGrant && (
                                        <AppActionButton
                                          variant="secondary"
                                          size="sm"
                                          disabled={
                                            isPendingDisconnect ||
                                            connectGoogleOAuth.isPending ||
                                            connectEmailProvider.isPending
                                          }
                                          onClick={() => {
                                            setActionError(null);
                                            if (isGoogleGrant) {
                                              connectGoogleOAuth.mutate({
                                                targetSiteId,
                                                connectionUid: uid,
                                              });
                                            } else {
                                              connectEmailProvider.mutate({
                                                provider: grant.provider,
                                                connectionUid: uid,
                                              });
                                            }
                                          }}
                                        >
                                          Reconnect
                                        </AppActionButton>
                                      )}
                                    {grantStatus === 'reconnect_required' && isBingGrant && (
                                      <AppActionButton
                                        variant="secondary"
                                        size="sm"
                                        disabled={isPendingDisconnect}
                                        onClick={() => {
                                          if (grant.auth_mode === 'api_token') {
                                            document
                                              .getElementById('arcops-bing-api-key-input')
                                              ?.focus();
                                          } else {
                                            connectBingOAuth.mutate(targetSiteId);
                                          }
                                        }}
                                      >
                                        Reconnect
                                      </AppActionButton>
                                    )}
                                    <AppActionButton
                                      variant="secondary"
                                      size="sm"
                                      disabled={isPendingDisconnect}
                                      onClick={() => {
                                        setActionError(null);
                                        setConfirmDisconnectUid(uid);
                                      }}
                                    >
                                      {finishRequired ? 'Finish disconnect' : 'Disconnect'}
                                    </AppActionButton>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </AppSection>
                );
              };

              const hasHeaderErrors = Boolean(
                actionError ||
                (selectedItem.slug === 'ga4' && (ga4Query.isError || ga4Query.data?.ga4Error)) ||
                (selectedItem.slug === 'ga4' &&
                  !ga4Query.isError &&
                  !ga4Query.data?.ga4Error &&
                  (ga4Query.data?.connectionErrors?.length ?? 0) > 0) ||
                (selectedItem.slug === 'gsc' &&
                  (gscPropertiesQuery.isError ||
                    (gscPropertiesQuery.data?.connectionErrors?.length ?? 0) > 0)) ||
                (selectedItem.slug === 'bing' &&
                  (bingConnectionsQuery.isError || bingPropertiesQuery.isError)) ||
                (selectedItem.slug === 'yandex' &&
                  (yandexConnectionsQuery.isError || yandexPropertiesQuery.isError)),
              );

              return (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    height: '100%',
                    minHeight: 0,
                    overflow: 'hidden',
                  }}
                >
                  {/* Top Navigation Bar */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '14px 20px 10px',
                      flex: 'none',
                    }}
                  >
                    <button
                      type="button"
                      className="arcops-omb-icon-btn"
                      onClick={() => selectConnectorSlug(null)}
                      aria-label="Back to Connect Apps"
                      title="Back"
                    >
                      <CaretLeftIcon size={18} />
                    </button>
                    <button
                      type="button"
                      className="arcops-omb-icon-btn"
                      onClick={onClose}
                      aria-label="Close Connect Apps"
                      title="Close"
                    >
                      <XIcon size={18} />
                    </button>
                  </div>

                  {/* Compact App Header */}
                  <div className="omb-app-header-compact">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                      <img
                        src={appCatalogIconSrc(selectedItem)}
                        alt=""
                        style={{ width: 32, height: 32, objectFit: 'contain', flex: 'none' }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <h2
                          id="omb-plugins-title"
                          style={{
                            margin: 0,
                            fontSize: 18,
                            fontWeight: 620,
                            color: 'oklch(15% 0.01 260)',
                            letterSpacing: '-0.01em',
                          }}
                        >
                          {selectedItem.label}
                        </h2>
                        <div className="omb-app-header-desc">{selectedItem.description}</div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                      <AppActionButton
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          const shareUrl =
                            typeof window !== 'undefined'
                              ? `${window.location.origin}${window.location.pathname}${window.location.search}#connect=${selectedItem.slug}`
                              : selectedItem.sourceUrl;
                          void navigator.clipboard
                            ?.writeText(shareUrl)
                            .then(() => {
                              setCopiedShare(true);
                              scheduleTimeout(() => setCopiedShare(false), 1500);
                            })
                            .catch(() => {
                              setCopiedShare(false);
                            });
                        }}
                      >
                        <LinkSimpleIcon size={14} aria-hidden="true" />
                        <span>{copiedShare ? 'Copied' : 'Share'}</span>
                      </AppActionButton>

                      {showPrimaryConnectBtn && (
                        <AppActionButton
                          variant={selectedItem.connected ? 'ghost' : 'primary'}
                          size="sm"
                          onClick={() =>
                            triggerPrimaryConnect(selectedItem, activeSite?.id ?? resolvedSiteId)
                          }
                        >
                          {selectedItem.connected
                            ? isGoogleSlug || isEmailSlug || isBingSlug
                              ? 'Add Account'
                              : 'Reconnect'
                            : selectedItem.actionLabel}
                        </AppActionButton>
                      )}
                    </div>
                  </div>

                  {hasHeaderErrors && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                        padding: '0 24px 12px',
                        flex: 'none',
                      }}
                    >
                      {actionError && <AppBanner tone="error">{actionError}</AppBanner>}
                      {selectedItem.slug === 'ga4' && ga4Query.isError && (
                        <AppBanner tone="error">
                          {ga4Query.error instanceof Error
                            ? ga4Query.error.message
                            : 'Could not load GA4 properties.'}
                        </AppBanner>
                      )}
                      {selectedItem.slug === 'ga4' && ga4Query.data?.ga4Error && (
                        <AppBanner tone="error">{ga4Query.data.ga4Error}</AppBanner>
                      )}
                      {selectedItem.slug === 'ga4' &&
                        !ga4Query.isError &&
                        !ga4Query.data?.ga4Error &&
                        (ga4Query.data?.connectionErrors?.length ?? 0) > 0 && (
                          <AppBanner tone="warning">
                            {ga4Query.data?.connectionErrors
                              ?.map((ce) => `${ce.google_email || ce.connection_uid}: ${ce.error}`)
                              .join(' · ')}
                          </AppBanner>
                        )}
                      {selectedItem.slug === 'gsc' && gscPropertiesQuery.isError && (
                        <AppBanner tone="error">
                          {gscPropertiesQuery.error instanceof Error
                            ? gscPropertiesQuery.error.message
                            : 'Could not load Google Search Console properties.'}
                        </AppBanner>
                      )}
                      {selectedItem.slug === 'gsc' &&
                        (gscPropertiesQuery.data?.connectionErrors?.length ?? 0) > 0 && (
                          <AppBanner tone="warning">
                            {gscPropertiesQuery.data?.connectionErrors
                              ?.map((ce) => `${ce.google_email || ce.connection_uid}: ${ce.error}`)
                              .join(' · ')}
                          </AppBanner>
                        )}
                      {selectedItem.slug === 'bing' && bingConnectionsQuery.isError && (
                        <AppBanner tone="error">
                          {bingConnectionsQuery.error instanceof Error
                            ? bingConnectionsQuery.error.message
                            : 'Could not load Bing Webmaster accounts.'}
                        </AppBanner>
                      )}
                      {selectedItem.slug === 'bing' && bingPropertiesQuery.isError && (
                        <AppBanner tone="error">
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span>
                              {bingPropertiesQuery.error instanceof Error
                                ? bingPropertiesQuery.error.message
                                : 'Could not load Bing Webmaster properties.'}
                            </span>
                            <AppActionButton
                              variant="secondary"
                              size="sm"
                              onClick={() => void bingPropertiesQuery.refetch()}
                            >
                              Retry
                            </AppActionButton>
                          </div>
                        </AppBanner>
                      )}
                      {selectedItem.slug === 'yandex' && yandexConnectionsQuery.isError && (
                        <AppBanner tone="error">
                          {yandexConnectionsQuery.error instanceof Error
                            ? yandexConnectionsQuery.error.message
                            : 'Could not load Yandex Webmaster accounts.'}
                        </AppBanner>
                      )}
                      {selectedItem.slug === 'yandex' && yandexPropertiesQuery.isError && (
                        <AppBanner tone="error">
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span>
                              {yandexPropertiesQuery.error instanceof Error
                                ? yandexPropertiesQuery.error.message
                                : 'Could not load Yandex Webmaster hosts.'}
                            </span>
                            <AppActionButton
                              variant="secondary"
                              size="sm"
                              onClick={() => void yandexPropertiesQuery.refetch()}
                            >
                              Retry
                            </AppActionButton>
                          </div>
                        </AppBanner>
                      )}
                    </div>
                  )}

                  {/* Master-Detail Split Body */}
                  <div className="omb-support-split">
                    <nav
                      className="omb-support-split-nav"
                      aria-label={`${selectedItem.label} products`}
                    >
                      {allSites.length > 5 && (
                        <div className="omb-support-split-search-wrap">
                          <input
                            type="search"
                            className="omb-support-split-search"
                            value={productFilter}
                            onChange={(e) => setProductFilter(e.target.value)}
                            placeholder="Filter products..."
                            aria-label="Filter products"
                          />
                        </div>
                      )}
                      {visibleEntries.length === 0 ? (
                        <div
                          style={{
                            padding: '10px 8px',
                            fontSize: 12.5,
                            color: 'oklch(54% 0.01 260)',
                          }}
                        >
                          No matching products.
                        </div>
                      ) : (
                        visibleEntries.map((entry) => {
                          const isSelected = entry.prod.id === activeSite?.id;
                          return (
                            <button
                              key={entry.prod.id}
                              type="button"
                              className={`omb-support-product-btn${isSelected ? ' is-active' : ''}`}
                              onClick={() => {
                                if (entry.prod.id !== activeSite?.id) {
                                  resetTransientModalState();
                                  setSelectedProductId(entry.prod.id);
                                }
                              }}
                              aria-current={isSelected ? 'true' : undefined}
                            >
                              <span className="omb-support-product-meta">
                                <SiteMark
                                  domain={entry.prod.domain}
                                  name={entry.prod.name}
                                  logoUrl={entry.prod.logo_url}
                                  size="small"
                                />
                                <span className="omb-support-product-label">
                                  {entry.prod.domain || entry.prod.name}
                                </span>
                              </span>
                              <span
                                className={`omb-support-dot${
                                  entry.state === 'active'
                                    ? ' is-active'
                                    : entry.state === 'warning'
                                      ? ' is-error'
                                      : ''
                                }`}
                                title={entry.statusLabel}
                                aria-label={entry.statusLabel}
                              />
                            </button>
                          );
                        })
                      )}
                    </nav>

                    <div className="omb-support-split-detail">
                      {activeSite && activeSite.id > 0 && activeEntry ? (
                        <>
                          <div className="omb-support-detail-head">
                            <div className="omb-support-detail-title">
                              <SiteMark
                                domain={activeSite.domain}
                                name={activeSite.name}
                                logoUrl={activeSite.logo_url}
                                size="small"
                              />
                              <h3
                                style={{
                                  margin: 0,
                                  fontSize: 16,
                                  fontWeight: 620,
                                  color: 'oklch(16% 0.01 260)',
                                }}
                              >
                                {activeSite.domain || activeSite.name}
                              </h3>
                            </div>
                            <span
                              className={`omb-support-status-pill${
                                activeEntry.state === 'active'
                                  ? ' is-active'
                                  : activeEntry.state === 'warning'
                                    ? ' is-error'
                                    : ''
                              }`}
                            >
                              {activeEntry.statusLabel}
                            </span>
                          </div>

                          {selectedItem.slug === 'web-widget' && (
                            <WebWidgetSettings
                              key={activeSite.id}
                              workspaceId={workspaceId}
                              siteId={activeSite.id}
                              siteDomain={activeSite.domain || ''}
                            />
                          )}
                          {selectedItem.slug === 'discord' && (
                            <DiscordSettings
                              key={activeSite.id}
                              workspaceId={workspaceId}
                              siteId={activeSite.id}
                              siteDomain={activeSite.domain}
                            />
                          )}
                          {selectedItem.slug === 'telegram' && (
                            <TelegramSettings
                              key={activeSite.id}
                              workspaceId={workspaceId}
                              siteId={activeSite.id}
                              siteDomain={activeSite.domain}
                            />
                          )}

                          {selectedItem.slug === 'stripe' && (
                            <AppSection
                              ariaLabel={`Stripe API key for ${activeSite.domain || activeSite.name}`}
                              description={
                                <>
                                  Restricted API key for{' '}
                                  <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                    {activeSite.domain || activeSite.name}
                                  </strong>{' '}
                                  (webhooks are configured automatically)
                                </>
                              }
                              action={
                                <AppActionButton
                                  variant="secondary"
                                  size="sm"
                                  onClick={() =>
                                    openConnectorPopup(
                                      STRIPE_PREFILLED_KEY_URL,
                                      'arcops-stripe-key',
                                    )
                                  }
                                >
                                  <span>Create prefilled key in Stripe</span>
                                  <ArrowSquareOutIcon size={12} aria-hidden="true" />
                                </AppActionButton>
                              }
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <input
                                  type="password"
                                  aria-label={`Stripe Restricted Key for ${activeSite.domain || activeSite.name}`}
                                  value={stripeSecretInput}
                                  onChange={(e) => setStripeSecretInput(e.target.value)}
                                  placeholder={`Paste Restricted Key for ${activeSite.domain ?? 'product'} (rk_live_...)`}
                                  className="arcops-omb-inline-input"
                                  style={{ flex: '1 1 240px' }}
                                />
                                <AppActionButton
                                  variant="primary"
                                  size="sm"
                                  disabled={saveStripeKeys.isPending || !stripeSecretInput.trim()}
                                  onClick={() => saveStripeKeys.mutate(activeSite.id)}
                                >
                                  {stripeSaved
                                    ? 'Connected'
                                    : saveStripeKeys.isPending
                                      ? 'Connecting...'
                                      : 'Connect Stripe'}
                                </AppActionButton>
                              </div>
                            </AppSection>
                          )}

                          {selectedItem.slug === 'custom_payments' &&
                            (() => {
                              const paymentWebhookUrl =
                                sitePaymentsQuery.data?.payments?.webhook_url ??
                                `${runtimeOrigin}/api/payments/webhook/${activeSite.id}`;
                              const visiblePaymentSecret =
                                mintedPaymentSecret && mintedPaymentSecret.siteId === activeSite.id
                                  ? mintedPaymentSecret.secret
                                  : null;
                              const ingestSnippet = visiblePaymentSecret
                                ? `await fetch("${sitePaymentsQuery.data?.payments?.webhook_url ?? `${runtimeOrigin}/api/payments/webhook/${activeSite.id}`}", {\n  method: "POST",\n  headers: { "Content-Type": "application/json", "Authorization": "Bearer ${visiblePaymentSecret}" },\n  body: JSON.stringify({ provider: "oxapay", kind: "charge", external_charge_id: orderId, amount_cents: amountUsdCents, currency: "USD", product_type: "topup", occurred_at: new Date().toISOString(), customer: { user_id: userId, email: userEmail } })\n});`
                                : '';
                              return (
                                <AppSection
                                  ariaLabel={`Custom payment webhook for ${activeSite.domain || activeSite.name}`}
                                  description={
                                    <>
                                      Webhook &amp; server-side payment ingestion for{' '}
                                      <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                        {activeSite.domain || activeSite.name}
                                      </strong>{' '}
                                      (OxaPay, Waffo, MoR, or custom backend)
                                    </>
                                  }
                                >
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                      padding: '9px 12px',
                                      borderRadius: 8,
                                      background: 'oklch(94.8% 0.002 260)',
                                    }}
                                  >
                                    <code
                                      style={{
                                        fontSize: 12,
                                        color: 'oklch(24% 0.01 260)',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      {paymentWebhookUrl}
                                    </code>
                                    <AppCopyButton
                                      text={paymentWebhookUrl}
                                      label="Copy URL"
                                      copiedLabel="Copied"
                                      size="sm"
                                      ariaLabel="Copy payment webhook URL"
                                    />
                                  </div>
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 8,
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <input
                                      type="password"
                                      aria-label={`OxaPay Merchant Key or webhook secret for ${activeSite.domain || activeSite.name}`}
                                      value={customPaymentSecretInput}
                                      onChange={(e) => setCustomPaymentSecretInput(e.target.value)}
                                      placeholder="Optional: paste OxaPay Merchant Key, or leave blank to mint secret"
                                      className="arcops-omb-inline-input"
                                      style={{ flex: '1 1 240px' }}
                                    />
                                    <AppActionButton
                                      variant="primary"
                                      size="sm"
                                      disabled={provisionPaymentSecret.isPending}
                                      onClick={() =>
                                        provisionPaymentSecret.mutate({
                                          targetSiteId: activeSite.id,
                                          customSecret:
                                            customPaymentSecretInput.trim() || undefined,
                                        })
                                      }
                                    >
                                      {provisionPaymentSecret.isPending
                                        ? 'Saving...'
                                        : sitePaymentsQuery.data?.payments?.connected
                                          ? 'Rotate Secret'
                                          : 'Enable Webhook'}
                                    </AppActionButton>
                                  </div>
                                  {visiblePaymentSecret && (
                                    <AppBanner tone="success">
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 8,
                                          flexWrap: 'wrap',
                                        }}
                                      >
                                        <span
                                          style={{
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                            whiteSpace: 'nowrap',
                                          }}
                                        >
                                          Secret: <code>{visiblePaymentSecret}</code>
                                        </span>
                                        <AppCopyButton
                                          text={ingestSnippet}
                                          label="Copy ingest snippet"
                                          copiedLabel="Copied snippet"
                                          size="sm"
                                          ariaLabel="Copy payment ingest snippet"
                                        />
                                      </div>
                                    </AppBanner>
                                  )}
                                </AppSection>
                              );
                            })()}

                          {selectedItem.slug === 'github' &&
                            (() => {
                              const boundRepo = activeEntry.prodGithubBinding?.repository ?? null;
                              const boundRepoId = boundRepo?.id ?? '';
                              const liveRepoOptions = (
                                githubReposQuery.data?.repositories ?? []
                              ).map((repo) => ({
                                value: repo.id,
                                label: repo.full_name,
                                meta: repo.default_branch,
                              }));
                              if (
                                boundRepo &&
                                !liveRepoOptions.some((opt) => opt.value === boundRepo.id)
                              ) {
                                liveRepoOptions.unshift({
                                  value: boundRepo.id,
                                  label: boundRepo.full_name,
                                  meta: boundRepo.default_branch || 'Bound',
                                });
                              }
                              const githubOptions = [
                                {
                                  value: '',
                                  label: boundRepoId
                                    ? 'Select repository...'
                                    : 'Choose repository...',
                                },
                                ...liveRepoOptions,
                              ];
                              const githubLoading =
                                githubConnectionsQuery.isLoading ||
                                (Boolean(activeGithubConn?.connection_uid) &&
                                  githubReposQuery.isLoading);
                              const githubError =
                                githubConnectionsQuery.isError || githubReposQuery.isError;
                              return (
                                <AppSection
                                  ariaLabel={`GitHub repository for ${activeSite.domain || activeSite.name}`}
                                  description={
                                    <>
                                      Link a GitHub repository to{' '}
                                      <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                        {activeSite.domain || activeSite.name}
                                      </strong>{' '}
                                      for automated code inspection and pull requests.
                                    </>
                                  }
                                >
                                  {githubError && (
                                    <AppBanner tone="error">
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 10,
                                          flexWrap: 'wrap',
                                        }}
                                      >
                                        <span>
                                          {githubConnectionsQuery.error instanceof Error
                                            ? githubConnectionsQuery.error.message
                                            : githubReposQuery.error instanceof Error
                                              ? githubReposQuery.error.message
                                              : 'Could not load GitHub repositories.'}
                                        </span>
                                        <AppActionButton
                                          variant="secondary"
                                          size="sm"
                                          onClick={() => {
                                            void githubConnectionsQuery.refetch();
                                            if (activeGithubConn?.connection_uid) {
                                              void githubReposQuery.refetch();
                                            }
                                          }}
                                        >
                                          Retry
                                        </AppActionButton>
                                      </div>
                                    </AppBanner>
                                  )}
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 10,
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    {githubLoading ? (
                                      <span
                                        style={{ fontSize: 12.5, color: 'oklch(50% 0.01 260)' }}
                                      >
                                        Loading repositories...
                                      </span>
                                    ) : (
                                      (activeGithubConn || liveRepoOptions.length > 0) && (
                                        <GrokSelect
                                          ariaLabel={`GitHub repository for ${activeSite.domain || activeSite.name}`}
                                          align="left"
                                          value={boundRepoId}
                                          options={githubOptions}
                                          onChange={(nextValue) => {
                                            if (
                                              !nextValue ||
                                              !activeGithubConn ||
                                              bindGithubRepo.isPending ||
                                              unbindGithubRepo.isPending
                                            ) {
                                              return;
                                            }
                                            bindGithubRepo.mutate({
                                              targetSiteId: activeSite.id,
                                              connectionUid: activeGithubConn.connection_uid,
                                              repositoryId: nextValue,
                                            });
                                          }}
                                        />
                                      )
                                    )}
                                    <AppActionButton
                                      variant="secondary"
                                      size="sm"
                                      disabled={connectingGithub}
                                      onClick={() =>
                                        triggerPrimaryConnect(selectedItem, activeSite.id)
                                      }
                                    >
                                      <PlusIcon size={14} aria-hidden="true" />
                                      <span>Install or authorize repositories on GitHub</span>
                                    </AppActionButton>
                                    {boundRepoId &&
                                      (confirmUnlinkGithub ? (
                                        <>
                                          <AppActionButton
                                            variant="secondary"
                                            size="sm"
                                            disabled={unbindGithubRepo.isPending}
                                            onClick={() => setConfirmUnlinkGithub(false)}
                                          >
                                            Cancel
                                          </AppActionButton>
                                          <AppActionButton
                                            variant="danger"
                                            size="sm"
                                            disabled={unbindGithubRepo.isPending}
                                            onClick={() => unbindGithubRepo.mutate(activeSite.id)}
                                          >
                                            {unbindGithubRepo.isPending
                                              ? 'Unlinking...'
                                              : 'Confirm unlink'}
                                          </AppActionButton>
                                        </>
                                      ) : (
                                        <AppActionButton
                                          variant="ghost"
                                          size="sm"
                                          disabled={unbindGithubRepo.isPending}
                                          onClick={() => setConfirmUnlinkGithub(true)}
                                        >
                                          Unlink
                                        </AppActionButton>
                                      ))}
                                  </div>
                                </AppSection>
                              );
                            })()}

                          {selectedItem.slug === 'gsc' &&
                            (() => {
                              const boundGscProp = resolveBoundGscOptionValue(
                                gscPropertiesQuery.data,
                              );
                              const gscBaseOptions = (
                                gscPropertiesQuery.data?.properties ?? []
                              ).map((prop) => ({
                                value: encodeGooglePropertyOptionValue(
                                  prop.siteUrl,
                                  prop.connection_uid,
                                ),
                                label: prop.siteUrl,
                                meta: [prop.google_email, prop.permissionLevel]
                                  .filter(Boolean)
                                  .join(' · '),
                              }));
                              if (
                                boundGscProp &&
                                gscPropertiesQuery.data?.boundProperty &&
                                !gscBaseOptions.some((opt) => opt.value === boundGscProp)
                              ) {
                                const boundConn = workspaceGoogleConns.find(
                                  (c) =>
                                    c.connection_uid ===
                                    gscPropertiesQuery.data?.boundConnectionUid,
                                );
                                gscBaseOptions.push({
                                  value: boundGscProp,
                                  label: gscPropertiesQuery.data.boundProperty,
                                  meta: boundConn?.google_email ?? 'Current',
                                });
                              }
                              const gscOptions = [
                                {
                                  value: '',
                                  label: boundGscProp ? 'Select property...' : 'Choose property...',
                                },
                                ...gscBaseOptions,
                              ];

                              return (
                                <>
                                  <AppSection
                                    ariaLabel={`Search Console property for ${activeSite.domain || activeSite.name}`}
                                    description={
                                      <>
                                        Bind a verified Google Search Console property for{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          {activeSite.domain || activeSite.name}
                                        </strong>
                                        .
                                      </>
                                    }
                                  >
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 10,
                                        flexWrap: 'wrap',
                                      }}
                                    >
                                      {gscBaseOptions.length > 0 && (
                                        <GrokSelect
                                          ariaLabel={`Search Console property for ${activeSite.domain || activeSite.name}`}
                                          align="left"
                                          value={boundGscProp}
                                          options={gscOptions}
                                          onChange={(nextValue) => {
                                            if (!nextValue) return;
                                            const matched =
                                              gscPropertiesQuery.data?.properties.find(
                                                (p) =>
                                                  encodeGooglePropertyOptionValue(
                                                    p.siteUrl,
                                                    p.connection_uid,
                                                  ) === nextValue,
                                              );
                                            const decoded =
                                              decodeGooglePropertyOptionValue(nextValue);
                                            const propertyValue =
                                              matched?.siteUrl ?? decoded.propertyKey;
                                            if (!propertyValue) return;
                                            bindGscProperty.mutate({
                                              targetSiteId: activeSite.id,
                                              property: propertyValue,
                                              connectionId: matched?.connection_id ?? null,
                                              connectionUid:
                                                matched?.connection_uid ??
                                                decoded.connectionUid ??
                                                null,
                                            });
                                          }}
                                        />
                                      )}
                                      <AppActionButton
                                        variant={
                                          activeEntry.prodConnected ? 'secondary' : 'primary'
                                        }
                                        size="sm"
                                        onClick={() => {
                                          if (
                                            activeEntry.gscGrantReconnectRequired &&
                                            gscDoctor.data?.grant_uid
                                          ) {
                                            triggerPrimaryConnect(
                                              selectedItem,
                                              activeSite.id,
                                              gscDoctor.data.grant_uid,
                                            );
                                            return;
                                          }
                                          if (activeEntry.prodConnected) {
                                            openWorkspaceRoute(
                                              `/sites/${activeSite.id}/search-console`,
                                            );
                                            return;
                                          }
                                          triggerPrimaryConnect(selectedItem, activeSite.id);
                                        }}
                                      >
                                        {activeEntry.actionText}
                                      </AppActionButton>
                                    </div>
                                  </AppSection>
                                  {renderWorkspaceGrants()}
                                </>
                              );
                            })()}

                          {selectedItem.slug === 'ga4' &&
                            (() => {
                              const boundGa4PropId = resolveBoundGa4OptionValue(ga4Query.data);
                              const ga4BaseOptions = (ga4Query.data?.ga4Properties ?? []).map(
                                (prop) => ({
                                  value: encodeGooglePropertyOptionValue(
                                    prop.propertyId,
                                    prop.connection_uid,
                                  ),
                                  label: prop.displayName,
                                  meta: [prop.google_email, prop.propertyId]
                                    .filter(Boolean)
                                    .join(' · '),
                                }),
                              );
                              if (
                                boundGa4PropId &&
                                ga4Query.data?.boundProperty &&
                                !ga4BaseOptions.some((opt) => opt.value === boundGa4PropId)
                              ) {
                                ga4BaseOptions.push({
                                  value: boundGa4PropId,
                                  label: ga4Query.data.boundProperty.displayName,
                                  meta: [
                                    ga4Query.data.boundProperty.googleEmail,
                                    ga4Query.data.boundProperty.propertyId,
                                  ]
                                    .filter(Boolean)
                                    .join(' · '),
                                });
                              }
                              const ga4Options = [
                                {
                                  value: '',
                                  label: boundGa4PropId
                                    ? 'Select GA4 property...'
                                    : 'Choose GA4 property...',
                                },
                                ...ga4BaseOptions,
                              ];

                              return (
                                <>
                                  <AppSection
                                    ariaLabel={`GA4 property for ${activeSite.domain || activeSite.name}`}
                                    description={
                                      <>
                                        Bind a Google Analytics 4 property for{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          {activeSite.domain || activeSite.name}
                                        </strong>
                                        .
                                      </>
                                    }
                                  >
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 10,
                                        flexWrap: 'wrap',
                                      }}
                                    >
                                      {ga4Query.data?.connected && ga4BaseOptions.length > 0 && (
                                        <GrokSelect
                                          ariaLabel={`GA4 property for ${activeSite.domain || activeSite.name}`}
                                          align="left"
                                          value={boundGa4PropId}
                                          options={ga4Options}
                                          onChange={(nextValue) => {
                                            if (!nextValue) return;
                                            const matched = ga4Query.data?.ga4Properties.find(
                                              (p) =>
                                                encodeGooglePropertyOptionValue(
                                                  p.propertyId,
                                                  p.connection_uid,
                                                ) === nextValue,
                                            );
                                            const decoded =
                                              decodeGooglePropertyOptionValue(nextValue);
                                            const propertyId =
                                              matched?.propertyId ?? decoded.propertyKey;
                                            if (!propertyId) return;
                                            bindGa4Property.mutate({
                                              targetSiteId: activeSite.id,
                                              propertyId,
                                              displayName:
                                                matched?.displayName ??
                                                ga4Query.data?.boundProperty?.displayName ??
                                                propertyId,
                                              connectionId: matched?.connection_id ?? null,
                                              connectionUid:
                                                matched?.connection_uid ??
                                                decoded.connectionUid ??
                                                null,
                                            });
                                          }}
                                        />
                                      )}
                                      <AppActionButton
                                        variant={
                                          activeEntry.prodConnected ? 'secondary' : 'primary'
                                        }
                                        size="sm"
                                        onClick={() => {
                                          if (gscReconnectRequired && gscDoctor.data?.grant_uid) {
                                            triggerPrimaryConnect(
                                              selectedItem,
                                              activeSite.id,
                                              gscDoctor.data.grant_uid,
                                            );
                                            return;
                                          }
                                          if (
                                            ga4Query.isError ||
                                            ga4Query.data?.ga4Error ||
                                            ga4Query.isLoading
                                          ) {
                                            void ga4Query.refetch();
                                            return;
                                          }
                                          if (activeEntry.prodConnected) {
                                            openWorkspaceRoute(`/sites/${activeSite.id}/analytics`);
                                            return;
                                          }
                                          triggerPrimaryConnect(selectedItem, activeSite.id);
                                        }}
                                      >
                                        {activeEntry.actionText}
                                      </AppActionButton>
                                      {boundGa4PropId &&
                                        (confirmUnlinkGa4 ? (
                                          <>
                                            <AppActionButton
                                              variant="secondary"
                                              size="sm"
                                              disabled={bindGa4Property.isPending}
                                              onClick={() => setConfirmUnlinkGa4(false)}
                                            >
                                              Cancel
                                            </AppActionButton>
                                            <AppActionButton
                                              variant="danger"
                                              size="sm"
                                              disabled={bindGa4Property.isPending}
                                              onClick={() =>
                                                bindGa4Property.mutate({
                                                  targetSiteId: activeSite.id,
                                                  propertyId: null,
                                                })
                                              }
                                            >
                                              {bindGa4Property.isPending
                                                ? 'Unlinking...'
                                                : 'Confirm unlink'}
                                            </AppActionButton>
                                          </>
                                        ) : (
                                          <AppActionButton
                                            variant="ghost"
                                            size="sm"
                                            disabled={bindGa4Property.isPending}
                                            onClick={() => setConfirmUnlinkGa4(true)}
                                          >
                                            Unlink GA4
                                          </AppActionButton>
                                        ))}
                                    </div>
                                  </AppSection>
                                  {renderWorkspaceGrants()}
                                </>
                              );
                            })()}

                          {selectedItem.slug === 'bing' &&
                            (() => {
                              const bingProperties = bingPropertiesQuery.data?.properties ?? [];
                              const resolvedBingPropertyUid = bingProperties.some(
                                (p) => p.property_uid === selectedBingPropertyUid,
                              )
                                ? selectedBingPropertyUid
                                : (bingProperties[0]?.property_uid ?? '');
                              const bingAuthMode =
                                activeBingConn?.auth_mode ??
                                bingDoctor.data?.grant.auth_mode ??
                                null;
                              return (
                                <>
                                  <AppSection
                                    ariaLabel={`Bing property binding for ${activeSite.domain || activeSite.name}`}
                                    description={
                                      <>
                                        Property binding for{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          {activeSite.domain || activeSite.name}
                                        </strong>
                                      </>
                                    }
                                    action={
                                      <AppActionButton
                                        variant="primary"
                                        size="sm"
                                        disabled={bindBingProperty.isPending}
                                        onClick={() => {
                                          if (
                                            activeBingConn?.status === 'active' &&
                                            resolvedBingPropertyUid &&
                                            activeEntry.canBindSelectedGrant
                                          ) {
                                            bindBingProperty.mutate({
                                              targetSiteId: activeSite.id,
                                              connectionUid: activeBingConn.connection_uid,
                                              propertyUid: resolvedBingPropertyUid,
                                            });
                                            return;
                                          }
                                          if (bingAuthMode === 'api_token') {
                                            document
                                              .getElementById('arcops-bing-api-key-input')
                                              ?.focus();
                                            return;
                                          }
                                          triggerPrimaryConnect(selectedItem, activeSite.id);
                                        }}
                                      >
                                        {activeEntry.actionText}
                                      </AppActionButton>
                                    }
                                  >
                                    {bingPropertiesQuery.isLoading && (
                                      <div style={{ fontSize: 12.5, color: 'oklch(50% 0.01 260)' }}>
                                        Loading verified Bing properties...
                                      </div>
                                    )}
                                    {bingProperties.length > 0 && (
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 10,
                                          flexWrap: 'wrap',
                                        }}
                                      >
                                        <span
                                          style={{ fontSize: 12.5, color: 'oklch(44% 0.01 260)' }}
                                        >
                                          Verified property
                                        </span>
                                        <GrokSelect
                                          ariaLabel={`Bing property for ${activeSite.domain || activeSite.name}`}
                                          align="right"
                                          value={resolvedBingPropertyUid}
                                          options={bingProperties.map((prop) => ({
                                            value: prop.property_uid,
                                            label: prop.label || prop.property_uid,
                                          }))}
                                          onChange={(nextUid) =>
                                            setSelectedBingPropertyUid(nextUid)
                                          }
                                        />
                                      </div>
                                    )}
                                  </AppSection>

                                  <AppSection
                                    ariaLabel="Bing Webmaster API Key"
                                    description={
                                      <>
                                        Connect with a non-expiring{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          Bing Webmaster API Key
                                        </strong>{' '}
                                        (auto-binds all verified workspace domains)
                                      </>
                                    }
                                    action={
                                      <AppActionButton
                                        variant="secondary"
                                        size="sm"
                                        onClick={() =>
                                          openConnectorPopup(
                                            'https://www.bing.com/webmasters/home',
                                            'arcops-bing-key',
                                          )
                                        }
                                      >
                                        <span>Open Bing Webmaster Tools</span>
                                        <ArrowSquareOutIcon size={12} aria-hidden="true" />
                                      </AppActionButton>
                                    }
                                  >
                                    {activeBingConnections.length > 1 && (
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 10,
                                        }}
                                      >
                                        <span
                                          style={{ fontSize: 12.5, color: 'oklch(44% 0.01 260)' }}
                                        >
                                          Active Bing credential
                                        </span>
                                        <GrokSelect
                                          ariaLabel="Select Bing credential"
                                          align="right"
                                          value={activeBingConn?.connection_uid ?? ''}
                                          options={activeBingConnections.map((conn, i) => ({
                                            value: conn.connection_uid,
                                            label: `${conn.auth_mode === 'api_token' ? 'API Key' : 'OAuth'} #${i + 1}`,
                                            meta: conn.connection_uid.slice(0, 12),
                                          }))}
                                          onChange={(nextUid) => {
                                            setSelectedBingConnectionUid(nextUid);
                                            setSelectedBingPropertyUid('');
                                          }}
                                        />
                                      </div>
                                    )}
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 8,
                                        flexWrap: 'wrap',
                                      }}
                                    >
                                      <input
                                        id="arcops-bing-api-key-input"
                                        type="password"
                                        aria-label="Bing Webmaster API Key"
                                        value={bingApiKeyInput}
                                        onChange={(e) => setBingApiKeyInput(e.target.value)}
                                        placeholder="Paste Bing Webmaster API Key (Settings -> API Access -> API Key)"
                                        className="arcops-omb-inline-input"
                                        style={{ flex: '1 1 240px' }}
                                      />
                                      <AppActionButton
                                        variant="primary"
                                        size="sm"
                                        disabled={
                                          saveBingApiKey.isPending || !bingApiKeyInput.trim()
                                        }
                                        onClick={() =>
                                          saveBingApiKey.mutate(bingApiKeyInput.trim())
                                        }
                                      >
                                        {bingApiKeySaved
                                          ? 'Connected'
                                          : saveBingApiKey.isPending
                                            ? 'Connecting...'
                                            : 'Save API Key'}
                                      </AppActionButton>
                                    </div>
                                  </AppSection>
                                  {renderWorkspaceGrants()}
                                </>
                              );
                            })()}

                          {selectedItem.slug === 'yandex' &&
                            (() => {
                              const yandexProperties = yandexPropertiesQuery.data?.properties ?? [];
                              const resolvedYandexPropertyUid = yandexProperties.some(
                                (p) => p.property_uid === selectedYandexPropertyUid,
                              )
                                ? selectedYandexPropertyUid
                                : (yandexProperties[0]?.property_uid ?? '');
                              return (
                                <>
                                  <AppSection
                                    ariaLabel={`Yandex host binding for ${activeSite.domain || activeSite.name}`}
                                    description={
                                      <>
                                        Host binding for{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          {activeSite.domain || activeSite.name}
                                        </strong>
                                      </>
                                    }
                                    action={
                                      <AppActionButton
                                        variant="primary"
                                        size="sm"
                                        disabled={bindYandexProperty.isPending}
                                        onClick={() => {
                                          if (
                                            activeYandexConn?.status === 'active' &&
                                            resolvedYandexPropertyUid &&
                                            activeEntry.canBindSelectedGrant
                                          ) {
                                            bindYandexProperty.mutate({
                                              targetSiteId: activeSite.id,
                                              connectionUid: activeYandexConn.connection_uid,
                                              propertyUid: resolvedYandexPropertyUid,
                                            });
                                            return;
                                          }
                                          triggerPrimaryConnect(selectedItem, activeSite.id);
                                        }}
                                      >
                                        {activeEntry.actionText}
                                      </AppActionButton>
                                    }
                                  >
                                    {yandexPropertiesQuery.isLoading && (
                                      <div style={{ fontSize: 12.5, color: 'oklch(50% 0.01 260)' }}>
                                        Loading verified Yandex hosts...
                                      </div>
                                    )}
                                    {yandexProperties.length > 0 && (
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 10,
                                          flexWrap: 'wrap',
                                        }}
                                      >
                                        <span
                                          style={{ fontSize: 12.5, color: 'oklch(44% 0.01 260)' }}
                                        >
                                          Verified host
                                        </span>
                                        <GrokSelect
                                          ariaLabel={`Yandex host for ${activeSite.domain || activeSite.name}`}
                                          align="right"
                                          value={resolvedYandexPropertyUid}
                                          options={yandexProperties.map((prop) => ({
                                            value: prop.property_uid,
                                            label: prop.label || prop.property_uid,
                                          }))}
                                          onChange={(nextUid) =>
                                            setSelectedYandexPropertyUid(nextUid)
                                          }
                                        />
                                      </div>
                                    )}
                                  </AppSection>

                                  <AppSection
                                    ariaLabel="Yandex OAuth Token"
                                    description={
                                      <>
                                        Connect with a{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          Yandex OAuth Token
                                        </strong>{' '}
                                        (scopes: <code>webmaster:hostinfo</code> +{' '}
                                        <code>webmaster:verify</code>; auto-binds verified domains)
                                      </>
                                    }
                                    action={
                                      <AppActionButton
                                        variant="secondary"
                                        size="sm"
                                        onClick={() =>
                                          openConnectorPopup(
                                            'https://oauth.yandex.com/',
                                            'arcops-yandex-oauth',
                                          )
                                        }
                                      >
                                        <span>Open Yandex OAuth</span>
                                        <ArrowSquareOutIcon size={12} aria-hidden="true" />
                                      </AppActionButton>
                                    }
                                  >
                                    {activeYandexConnections.length > 1 && (
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 10,
                                        }}
                                      >
                                        <span
                                          style={{ fontSize: 12.5, color: 'oklch(44% 0.01 260)' }}
                                        >
                                          Active Yandex credential
                                        </span>
                                        <GrokSelect
                                          ariaLabel="Select Yandex token"
                                          align="right"
                                          value={activeYandexConn?.connection_uid ?? ''}
                                          options={activeYandexConnections.map((conn, i) => ({
                                            value: conn.connection_uid,
                                            label: `OAuth Token #${i + 1}`,
                                            meta: conn.connection_uid.slice(0, 12),
                                          }))}
                                          onChange={(nextUid) => {
                                            setSelectedYandexConnectionUid(nextUid);
                                            setSelectedYandexPropertyUid('');
                                          }}
                                        />
                                      </div>
                                    )}
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 8,
                                        flexWrap: 'wrap',
                                      }}
                                    >
                                      <input
                                        id="arcops-yandex-token-input"
                                        type="password"
                                        aria-label="Yandex Webmaster OAuth Token"
                                        value={yandexTokenInput}
                                        onChange={(e) => setYandexTokenInput(e.target.value)}
                                        placeholder="Paste Yandex Webmaster OAuth Token"
                                        className="arcops-omb-inline-input"
                                        style={{ flex: '1 1 240px' }}
                                      />
                                      <AppActionButton
                                        variant="primary"
                                        size="sm"
                                        disabled={
                                          saveYandexToken.isPending || !yandexTokenInput.trim()
                                        }
                                        onClick={() =>
                                          saveYandexToken.mutate(yandexTokenInput.trim())
                                        }
                                      >
                                        {yandexTokenSaved
                                          ? 'Connected'
                                          : saveYandexToken.isPending
                                            ? 'Connecting...'
                                            : 'Save Token'}
                                      </AppActionButton>
                                    </div>
                                  </AppSection>
                                  {renderWorkspaceGrants()}
                                </>
                              );
                            })()}

                          {selectedItem.slug === 'x' && (
                            <AppSection
                              ariaLabel={`X account for ${activeSite.domain || activeSite.name}`}
                              description={
                                activeEntry.prodConnected ? (
                                  <>
                                    Connected as{' '}
                                    <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                      {activeEntry.statusLabel}
                                    </strong>{' '}
                                    for {activeSite.domain || activeSite.name}.
                                  </>
                                ) : (
                                  <>
                                    Connect an X account for{' '}
                                    <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                      {activeSite.domain || activeSite.name}
                                    </strong>{' '}
                                    to draft and publish posts.
                                  </>
                                )
                              }
                              action={
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  {activeEntry.prodConnected && !confirmDisconnectX && (
                                    <AppActionButton
                                      variant="secondary"
                                      size="sm"
                                      disabled={startXOAuth.isPending || disconnectX.isPending}
                                      onClick={() => {
                                        setActionError(null);
                                        startXOAuth.mutate(activeSite.id);
                                      }}
                                    >
                                      {startXOAuth.isPending ? 'Opening...' : 'Reconnect'}
                                    </AppActionButton>
                                  )}
                                  {activeEntry.prodConnected ? (
                                    confirmDisconnectX ? (
                                      <>
                                        <AppActionButton
                                          variant="secondary"
                                          size="sm"
                                          disabled={disconnectX.isPending}
                                          onClick={() => setConfirmDisconnectX(false)}
                                        >
                                          Cancel
                                        </AppActionButton>
                                        <AppActionButton
                                          variant="danger"
                                          size="sm"
                                          disabled={disconnectX.isPending}
                                          onClick={() => {
                                            setActionError(null);
                                            disconnectX.mutate(activeSite.id);
                                          }}
                                        >
                                          {disconnectX.isPending
                                            ? 'Disconnecting...'
                                            : 'Confirm disconnect'}
                                        </AppActionButton>
                                      </>
                                    ) : (
                                      <AppActionButton
                                        variant="secondary"
                                        size="sm"
                                        disabled={startXOAuth.isPending || disconnectX.isPending}
                                        onClick={() => setConfirmDisconnectX(true)}
                                      >
                                        Disconnect
                                      </AppActionButton>
                                    )
                                  ) : (
                                    <AppActionButton
                                      variant="primary"
                                      size="sm"
                                      disabled={startXOAuth.isPending || disconnectX.isPending}
                                      onClick={() => {
                                        setActionError(null);
                                        startXOAuth.mutate(activeSite.id);
                                      }}
                                    >
                                      {startXOAuth.isPending ? 'Opening...' : 'Connect'}
                                    </AppActionButton>
                                  )}
                                </div>
                              }
                            >
                              {null}
                            </AppSection>
                          )}

                          {isEmailSlug &&
                            (() => {
                              const providerConns =
                                selectedItem.slug === 'cloudflare_email'
                                  ? cloudflareEmailConns
                                  : resendConns;
                              const reconnectGrant = !selectedItem.connected
                                ? providerConns.find((c) => c.status === 'reconnect_required')
                                : null;
                              return (
                                <>
                                  <AppSection
                                    ariaLabel={`Email routing for ${activeSite.domain || activeSite.name}`}
                                    description={
                                      <>
                                        Active routing for{' '}
                                        <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                          {activeSite.domain || activeSite.name}
                                        </strong>
                                        : {activeEntry.statusLabel}
                                      </>
                                    }
                                    action={
                                      <AppActionButton
                                        variant="primary"
                                        size="sm"
                                        disabled={connectEmailProvider.isPending}
                                        onClick={() => {
                                          if (selectedItem.connected) {
                                            openWorkspaceRoute(
                                              `/sites/${activeSite.id}/integrations/email`,
                                            );
                                            return;
                                          }
                                          triggerPrimaryConnect(
                                            selectedItem,
                                            activeSite.id,
                                            reconnectGrant?.connection_uid,
                                          );
                                        }}
                                      >
                                        {reconnectGrant ? 'Reconnect' : activeEntry.actionText}
                                      </AppActionButton>
                                    }
                                  >
                                    {null}
                                  </AppSection>
                                  {renderWorkspaceGrants()}
                                </>
                              );
                            })()}

                          {selectedItem.slug === 'arcops_tracker' &&
                            (() => {
                              const snippet = `<script defer src="${runtimeOrigin}/t.js" data-site="${activeSite.id}"></script>`;
                              return (
                                <AppSection
                                  ariaLabel={`Arcops Tracker snippet for ${activeSite.domain || activeSite.name}`}
                                  description={
                                    <>
                                      Add this script inside <code>&lt;head&gt;</code> on{' '}
                                      <strong style={{ color: 'oklch(18% 0.01 260)' }}>
                                        {activeSite.domain || activeSite.name}
                                      </strong>
                                      .
                                    </>
                                  }
                                  action={
                                    <AppCopyButton
                                      text={snippet}
                                      label={copiedTrackerSnippet ? 'Copied' : 'Copy snippet'}
                                      copiedLabel="Copied"
                                      size="sm"
                                      ariaLabel="Copy tracker snippet"
                                      onCopySuccess={() => {
                                        setCopiedTrackerSnippet(true);
                                        scheduleTimeout(() => setCopiedTrackerSnippet(false), 1500);
                                      }}
                                    />
                                  }
                                >
                                  <pre className="ww-code-block" style={{ margin: 0 }}>
                                    <code>{snippet}</code>
                                  </pre>
                                </AppSection>
                              );
                            })()}
                        </>
                      ) : sitesQuery.isPending ? (
                        <div style={{ fontSize: 13, color: 'oklch(48% 0.01 260)' }}>
                          Loading products...
                        </div>
                      ) : (
                        <div style={{ fontSize: 13, color: 'oklch(48% 0.01 260)' }}>
                          Create a product first in Products to configure {selectedItem.label}.
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()
          ) : (
            /* ─── View 2: Workspace-level & Built-in Single-App Detail Page ─── */
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                height: '100%',
                minHeight: 0,
                overflow: 'hidden',
              }}
            >
              {/* Top Navigation Bar: [ < ] on left, [ ✕ ] on right */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '14px 20px 10px',
                  flex: 'none',
                }}
              >
                <button
                  type="button"
                  className="arcops-omb-icon-btn"
                  onClick={() => selectConnectorSlug(null)}
                  aria-label="Back to Connect Apps"
                  title="Back"
                >
                  <CaretLeftIcon size={18} />
                </button>
                <button
                  type="button"
                  className="arcops-omb-icon-btn"
                  onClick={onClose}
                  aria-label="Close Connect Apps"
                  title="Close"
                >
                  <XIcon size={18} />
                </button>
              </div>

              {/* Scrollable Detail Content */}
              <div
                style={{
                  flex: 1,
                  overflowY: 'auto',
                  padding: '8px 24px 32px',
                }}
              >
                <div
                  className="omb-app-single-col"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 22,
                  }}
                >
                  {/* App Hero Header */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 16,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
                      <img
                        src={appCatalogIconSrc(selectedItem)}
                        alt=""
                        style={{ width: 34, height: 34, objectFit: 'contain', flex: 'none' }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <h2
                          id="omb-plugins-title"
                          style={{
                            margin: 0,
                            fontSize: 20,
                            fontWeight: 620,
                            color: 'oklch(15% 0.01 260)',
                            letterSpacing: '-0.01em',
                          }}
                        >
                          {selectedItem.label}
                        </h2>
                        <a
                          href={selectedItem.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            marginTop: 2,
                            fontSize: 13,
                            color: 'oklch(52% 0.01 260)',
                            textDecoration: 'none',
                          }}
                        >
                          <span>View Source</span>
                          <ArrowSquareOutIcon size={13} />
                        </a>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 'none' }}>
                      <AppActionButton
                        variant="ghost"
                        size="md"
                        onClick={() => {
                          const shareUrl =
                            typeof window !== 'undefined'
                              ? `${window.location.origin}${window.location.pathname}${window.location.search}#connect=${selectedItem.slug}`
                              : selectedItem.sourceUrl;
                          void navigator.clipboard
                            ?.writeText(shareUrl)
                            .then(() => {
                              setCopiedShare(true);
                              scheduleTimeout(() => setCopiedShare(false), 1500);
                            })
                            .catch(() => {
                              setCopiedShare(false);
                            });
                        }}
                      >
                        <LinkSimpleIcon size={15} aria-hidden="true" />
                        <span>{copiedShare ? 'Copied' : 'Share'}</span>
                      </AppActionButton>
                    </div>
                  </div>

                  {/* Full Description */}
                  <p
                    style={{
                      margin: 0,
                      fontSize: 14,
                      lineHeight: 1.55,
                      color: 'oklch(44% 0.01 260)',
                    }}
                  >
                    {selectedItem.longDescription}
                  </p>

                  {actionError && <AppBanner tone="error">{actionError}</AppBanner>}

                  {/* Notification Channels & Signal Preferences (Lark / Slack / Webhook) */}
                  {selectedItem.category === 'notifications' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                      {(() => {
                        const transport = selectedItem.slug as EventDestinationTransport;
                        const existingEndpoints = allNotificationEndpoints.filter(
                          (e) => e.transport === transport,
                        );
                        const defaultChannelName =
                          transport === 'lark'
                            ? 'Founder Feishu'
                            : transport === 'slack'
                              ? '#cha-ching Slack'
                              : 'Operations Webhook';
                        const urlPlaceholder =
                          transport === 'lark'
                            ? 'https://open.feishu.cn/open-apis/bot/v2/hook/...'
                            : transport === 'slack'
                              ? 'https://hooks.slack.com/services/...'
                              : 'https://example.com/webhooks/arcops';

                        return (
                          <>
                            {existingEndpoints.length > 0 && (
                              <AppSection title="Connected Channels">
                                <div style={{ display: 'flex', flexDirection: 'column' }}>
                                  {existingEndpoints.map((ep, idx) => {
                                    const scopeLabel =
                                      ep.site_filter == null
                                        ? 'All products'
                                        : ep.site_filter
                                            .map(
                                              (sid) =>
                                                allSites.find((s) => s.id === sid)?.domain ||
                                                `#${sid}`,
                                            )
                                            .join(', ');
                                    const activeGroupSummaries = NOTIFICATION_SIGNAL_GROUPS.map(
                                      (g) => {
                                        if (ep.enabled_events.includes('*')) {
                                          return g.label;
                                        }
                                        const matchedCount = g.events.filter((ev) =>
                                          ep.enabled_events.includes(ev),
                                        ).length;
                                        if (matchedCount === 0) return null;
                                        if (matchedCount < g.events.length) {
                                          return `${g.label} (${matchedCount}/${g.events.length})`;
                                        }
                                        return g.label;
                                      },
                                    ).filter((v): v is string => v !== null);
                                    const isTesting =
                                      testNotificationDestination.isPending &&
                                      testNotificationDestination.variables === ep.id;
                                    const isTogglingStatus =
                                      toggleNotificationDestinationStatus.isPending &&
                                      toggleNotificationDestinationStatus.variables?.endpointId ===
                                        ep.id;
                                    const isTested = testedEndpointId === ep.id;
                                    const isActive = ep.status === 'active';
                                    const statusText =
                                      ep.status === 'auto_disabled'
                                        ? 'Auto-disabled'
                                        : ep.status === 'disabled'
                                          ? 'Disabled'
                                          : 'Active';

                                    return (
                                      <div
                                        key={ep.id}
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 12,
                                          padding: '12px 0',
                                          borderTop:
                                            idx > 0 ? '1px solid oklch(93.5% 0.002 260)' : 'none',
                                          flexWrap: 'wrap',
                                        }}
                                      >
                                        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                                          <div
                                            style={{
                                              display: 'flex',
                                              alignItems: 'center',
                                              gap: 8,
                                              fontSize: 13.5,
                                              fontWeight: 600,
                                              color: 'oklch(18% 0.01 260)',
                                              flexWrap: 'wrap',
                                            }}
                                          >
                                            <span>{ep.name}</span>
                                            <span
                                              className={`omb-support-status-pill${
                                                isActive
                                                  ? ' is-active'
                                                  : ep.status === 'auto_disabled'
                                                    ? ' is-error'
                                                    : ''
                                              }`}
                                              style={{ fontSize: 11, padding: '2px 8px' }}
                                            >
                                              {statusText}
                                            </span>
                                            {ep.consecutive_failures > 0 && (
                                              <span
                                                style={{
                                                  fontSize: 11.5,
                                                  fontWeight: 560,
                                                  color: 'oklch(50% 0.18 25)',
                                                }}
                                              >
                                                {ep.consecutive_failures} failed
                                              </span>
                                            )}
                                            {ep.url_host && (
                                              <span
                                                style={{
                                                  fontSize: 12,
                                                  fontWeight: 500,
                                                  color: 'oklch(54% 0.01 260)',
                                                }}
                                              >
                                                {ep.url_host}
                                              </span>
                                            )}
                                          </div>
                                          <div
                                            style={{
                                              fontSize: 12,
                                              color: 'oklch(50% 0.01 260)',
                                              marginTop: 2,
                                            }}
                                          >
                                            {scopeLabel} ·{' '}
                                            {activeGroupSummaries.length > 0
                                              ? activeGroupSummaries.join(', ')
                                              : `${ep.enabled_events.length} events`}
                                          </div>
                                        </div>
                                        <div
                                          style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: 8,
                                            flex: 'none',
                                            flexWrap: 'wrap',
                                          }}
                                        >
                                          {confirmDeleteEndpointId === ep.id ? (
                                            <>
                                              <AppActionButton
                                                variant="secondary"
                                                size="sm"
                                                disabled={deleteNotificationDestination.isPending}
                                                onClick={() => setConfirmDeleteEndpointId(null)}
                                              >
                                                Cancel
                                              </AppActionButton>
                                              <AppActionButton
                                                variant="danger"
                                                size="sm"
                                                disabled={deleteNotificationDestination.isPending}
                                                onClick={() =>
                                                  deleteNotificationDestination.mutate(ep.id)
                                                }
                                              >
                                                {deleteNotificationDestination.isPending
                                                  ? 'Removing...'
                                                  : 'Confirm remove'}
                                              </AppActionButton>
                                            </>
                                          ) : (
                                            <>
                                              <AppActionButton
                                                variant="secondary"
                                                size="sm"
                                                disabled={isTogglingStatus}
                                                onClick={() =>
                                                  toggleNotificationDestinationStatus.mutate({
                                                    endpointId: ep.id,
                                                    status: isActive ? 'disabled' : 'active',
                                                  })
                                                }
                                              >
                                                {isTogglingStatus
                                                  ? 'Saving...'
                                                  : isActive
                                                    ? 'Disable'
                                                    : 'Re-enable'}
                                              </AppActionButton>
                                              <AppActionButton
                                                variant="secondary"
                                                size="sm"
                                                disabled={!isActive || isTesting}
                                                title={
                                                  !isActive
                                                    ? 'Re-enable this channel before sending a test.'
                                                    : undefined
                                                }
                                                onClick={() =>
                                                  testNotificationDestination.mutate(ep.id)
                                                }
                                              >
                                                {isTested
                                                  ? 'Sent'
                                                  : isTesting
                                                    ? 'Sending...'
                                                    : 'Send test'}
                                              </AppActionButton>
                                              <AppActionButton
                                                variant="ghost"
                                                size="sm"
                                                disabled={deleteNotificationDestination.isPending}
                                                onClick={() => setConfirmDeleteEndpointId(ep.id)}
                                                aria-label={`Remove ${ep.name}`}
                                                title="Remove channel"
                                              >
                                                <TrashIcon size={13.5} aria-hidden="true" />
                                              </AppActionButton>
                                            </>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </AppSection>
                            )}

                            <AppSection
                              title={
                                existingEndpoints.length > 0
                                  ? `Add Another ${selectedItem.label} Channel`
                                  : `Connect ${selectedItem.label}`
                              }
                            >
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                  <input
                                    type="text"
                                    aria-label={`${selectedItem.label} channel name`}
                                    value={notifNameInput}
                                    onChange={(e) => setNotifNameInput(e.target.value)}
                                    placeholder={`Channel name (e.g. ${defaultChannelName})`}
                                    className="arcops-omb-inline-input"
                                    style={{ flex: '1 1 200px' }}
                                  />
                                  <GrokSelect
                                    ariaLabel="Notification product scope"
                                    align="right"
                                    value={notifScope}
                                    options={[
                                      {
                                        value: 'all',
                                        label: 'All products in workspace',
                                      },
                                      ...allSites.map((s) => ({
                                        value: String(s.id),
                                        label: `Only ${s.domain || s.name}`,
                                      })),
                                    ]}
                                    onChange={(val) => setNotifScope(val || 'all')}
                                  />
                                </div>

                                <input
                                  type="url"
                                  aria-label={`${selectedItem.label} webhook URL`}
                                  value={notifUrlInput}
                                  onChange={(e) => setNotifUrlInput(e.target.value)}
                                  placeholder={urlPlaceholder}
                                  className="arcops-omb-inline-input"
                                />

                                {transport === 'lark' && (
                                  <input
                                    type="password"
                                    aria-label="Lark custom bot signing secret"
                                    value={notifSecretInput}
                                    onChange={(e) => setNotifSecretInput(e.target.value)}
                                    placeholder="Optional: Feishu custom bot signing secret"
                                    className="arcops-omb-inline-input"
                                  />
                                )}

                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 8,
                                    paddingTop: 4,
                                  }}
                                >
                                  <div
                                    style={{
                                      fontSize: 12,
                                      fontWeight: 560,
                                      color: 'oklch(44% 0.01 260)',
                                    }}
                                  >
                                    Signals to receive
                                  </div>
                                  <div
                                    style={{
                                      display: 'grid',
                                      gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                                      gap: 8,
                                    }}
                                  >
                                    {NOTIFICATION_SIGNAL_GROUPS.map((group) => {
                                      const checked = notifGroups.includes(group.key);
                                      return (
                                        <div
                                          key={group.key}
                                          style={{
                                            borderRadius: 8,
                                            background: checked
                                              ? 'var(--surface)'
                                              : 'oklch(95.2% 0.002 260)',
                                            border: checked
                                              ? '1px solid oklch(86% 0.004 260)'
                                              : '1px solid transparent',
                                            padding: '2px 10px',
                                          }}
                                        >
                                          <AppSwitchRow
                                            label={
                                              <span
                                                style={{
                                                  display: 'inline-flex',
                                                  alignItems: 'center',
                                                  gap: 6,
                                                }}
                                              >
                                                {renderNotificationGroupIcon(group.key)}
                                                <span>{group.label}</span>
                                              </span>
                                            }
                                            description={group.description}
                                            checked={checked}
                                            onChange={(nextChecked) => {
                                              setNotifGroups((prev) => {
                                                if (nextChecked) {
                                                  return prev.includes(group.key)
                                                    ? prev
                                                    : [...prev, group.key];
                                                }
                                                return prev.filter((k) => k !== group.key);
                                              });
                                            }}
                                          />
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>

                                <div
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'flex-end',
                                    paddingTop: 4,
                                  }}
                                >
                                  <AppActionButton
                                    variant="primary"
                                    size="md"
                                    disabled={
                                      createNotificationDestination.isPending ||
                                      !notifUrlInput.trim() ||
                                      notifGroups.length === 0
                                    }
                                    onClick={() => {
                                      const enabledEvents = Array.from(
                                        new Set(
                                          NOTIFICATION_SIGNAL_GROUPS.filter((g) =>
                                            notifGroups.includes(g.key),
                                          ).flatMap((g) => g.events),
                                        ),
                                      );
                                      const scopedSiteId =
                                        notifScope !== 'all' ? Number(notifScope) : NaN;
                                      createNotificationDestination.mutate({
                                        transport,
                                        name: notifNameInput.trim() || defaultChannelName,
                                        url: notifUrlInput.trim(),
                                        secret: notifSecretInput.trim() || undefined,
                                        enabledEvents,
                                        siteFilter:
                                          Number.isInteger(scopedSiteId) && scopedSiteId > 0
                                            ? [scopedSiteId]
                                            : null,
                                      });
                                    }}
                                  >
                                    {createNotificationDestination.isPending
                                      ? 'Connecting...'
                                      : `Connect ${selectedItem.label}`}
                                  </AppActionButton>
                                </div>

                                {mintedWebhookSecret && (
                                  <AppBanner tone="success">
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: 8,
                                        flexWrap: 'wrap',
                                      }}
                                    >
                                      <span
                                        style={{
                                          overflow: 'hidden',
                                          textOverflow: 'ellipsis',
                                          whiteSpace: 'nowrap',
                                        }}
                                      >
                                        Signing secret (shown once):{' '}
                                        <code>{mintedWebhookSecret}</code>
                                      </span>
                                      <AppCopyButton
                                        text={mintedWebhookSecret}
                                        label="Copy secret"
                                        copiedLabel="Copied"
                                        size="sm"
                                        ariaLabel="Copy webhook signing secret"
                                      />
                                    </div>
                                  </AppBanner>
                                )}
                              </div>
                            </AppSection>
                          </>
                        );
                      })()}
                    </div>
                  )}

                  {/* Section 2: Apps 1 */}
                  <AppSection title="Apps (1)">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <PlugsIcon
                        size={17}
                        style={{ color: 'oklch(48% 0.01 260)', flex: 'none' }}
                        aria-hidden="true"
                      />
                      <div>
                        <div
                          style={{
                            fontSize: 13.5,
                            fontWeight: 580,
                            color: 'oklch(18% 0.01 260)',
                            lineHeight: 1.3,
                          }}
                        >
                          {selectedItem.connectorName}
                        </div>
                        <div style={{ fontSize: 12, color: 'oklch(52% 0.01 260)' }}>Connector</div>
                      </div>
                    </div>
                  </AppSection>

                  {/* Section 3: Skills */}
                  <AppSection title={`Skills (${selectedItem.skills.length})`}>
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      {selectedItem.skills.map((skill, idx) => (
                        <div
                          key={skill.slug}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 12,
                            padding: '10px 0',
                            borderTop: idx > 0 ? '1px solid oklch(92.5% 0.002 260)' : 'none',
                          }}
                        >
                          <CubeIcon
                            size={16}
                            style={{ color: 'oklch(48% 0.01 260)', marginTop: 2, flex: 'none' }}
                            aria-hidden="true"
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: 13.5,
                                fontWeight: 580,
                                color: 'oklch(18% 0.01 260)',
                                lineHeight: 1.35,
                              }}
                            >
                              {skill.slug}
                            </div>
                            <div
                              title={skill.description}
                              style={{
                                fontSize: 12.5,
                                color: 'oklch(50% 0.01 260)',
                                lineHeight: 1.45,
                                marginTop: 2,
                              }}
                            >
                              {skill.description}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </AppSection>

                  {/* Section 4: Information */}
                  <AppSection title="Information">
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      {(selectedItem.builtIn
                        ? [
                            {
                              label: 'Capabilities',
                              value: `1 app${selectedItem.skills.length > 0 ? `, ${selectedItem.skills.length} skill${selectedItem.skills.length > 1 ? 's' : ''}` : ''}`,
                            },
                            { label: 'Availability', value: 'Built-in' },
                          ]
                        : [
                            {
                              label: 'Capabilities',
                              value: `1 app${selectedItem.skills.length > 0 ? `, ${selectedItem.skills.length} skill${selectedItem.skills.length > 1 ? 's' : ''}` : ''}`,
                            },
                            { label: 'Developer', value: 'Arcops' },
                            { label: 'Category', value: selectedItem.categoryTitle },
                            { label: 'Website', value: selectedItem.domain },
                            { label: 'Availability', value: 'Public' },
                          ]
                      ).map((row, idx) => (
                        <div
                          key={row.label}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 12,
                            padding: '10px 0',
                            borderTop: idx > 0 ? '1px solid oklch(92.5% 0.002 260)' : 'none',
                            fontSize: 13.5,
                          }}
                        >
                          <span style={{ color: 'oklch(18% 0.01 260)', fontWeight: 520 }}>
                            {row.label}
                          </span>
                          <span style={{ color: 'oklch(52% 0.01 260)' }}>{row.value}</span>
                        </div>
                      ))}
                    </div>
                  </AppSection>
                </div>
              </div>
            </div>
          )
        ) : filter === 'connected' ? (
          /* ─── View 3: "Manage plugins and skills" Connected Screen ──────── */
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              height: '100%',
              minHeight: 0,
              overflow: 'hidden',
            }}
          >
            {/* Top Bar: [< Connect Apps] on left, [✕] on right */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '18px 24px 8px',
                flex: 'none',
              }}
            >
              <button
                type="button"
                onClick={() => setFilter('all')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(48% 0.01 260)',
                  font: 'inherit',
                  fontSize: 13.5,
                  fontWeight: 520,
                  cursor: 'pointer',
                  padding: '4px 6px',
                  borderRadius: 8,
                }}
              >
                <CaretLeftIcon size={15} />
                <span>Connect Apps</span>
              </button>

              <button
                type="button"
                className="arcops-omb-icon-btn"
                onClick={onClose}
                aria-label="Close Connect Apps"
              >
                <XIcon size={18} />
              </button>
            </div>

            <div
              style={{
                flex: 1,
                overflowY: 'auto',
                padding: '16px 36px 36px',
                display: 'flex',
                flexDirection: 'column',
                gap: 28,
              }}
            >
              <h2
                id="omb-plugins-title"
                style={{
                  margin: 0,
                  fontSize: 19,
                  fontWeight: 620,
                  color: 'oklch(16% 0.01 260)',
                  letterSpacing: '-0.01em',
                }}
              >
                Manage plugins and skills
              </h2>

              {/* Installed Section */}
              <div>
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 540,
                    color: 'oklch(52% 0.01 260)',
                    marginBottom: 14,
                  }}
                >
                  Installed
                </div>

                {connectedItems.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 13, color: 'oklch(52% 0.01 260)' }}>
                    No apps connected yet.
                  </p>
                ) : (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: '18px 28px',
                    }}
                  >
                    {connectedItems.map((item) => {
                      const needsGa4Prop =
                        item.slug === 'ga4' && !ga4Query.data?.boundProperty?.propertyId;
                      return (
                        <div
                          key={item.slug}
                          role="button"
                          tabIndex={0}
                          onClick={() => selectConnectorSlug(item.slug)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              selectConnectorSlug(item.slug);
                            }
                          }}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 14,
                            cursor: 'pointer',
                          }}
                        >
                          <div
                            style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}
                          >
                            <img
                              src={appCatalogIconSrc(item)}
                              alt=""
                              style={{ width: 26, height: 26, objectFit: 'contain', flex: 'none' }}
                            />
                            <div style={{ minWidth: 0 }}>
                              <div
                                style={{
                                  fontSize: 14,
                                  fontWeight: 580,
                                  color: 'oklch(16% 0.01 260)',
                                  lineHeight: 1.35,
                                }}
                              >
                                {item.label}
                              </div>
                              <div
                                style={{
                                  fontSize: 12.5,
                                  color: 'oklch(52% 0.01 260)',
                                  marginTop: 1,
                                }}
                              >
                                1 connector
                                {item.skills.length > 0
                                  ? `, ${item.skills.length} skill${item.skills.length > 1 ? 's' : ''}`
                                  : ''}
                              </div>
                            </div>
                          </div>

                          {needsGa4Prop ? (
                            <AppActionButton
                              variant="ghost"
                              size="sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                selectConnectorSlug(item.slug);
                              }}
                            >
                              Authenticate
                            </AppActionButton>
                          ) : (
                            <span
                              style={{
                                fontSize: 13,
                                fontWeight: 560,
                                color: 'oklch(52% 0.15 150)',
                                flex: 'none',
                              }}
                            >
                              Connected
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Private skills Section */}
              <div style={{ marginTop: 12 }}>
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 540,
                    color: 'oklch(52% 0.01 260)',
                    marginBottom: 8,
                  }}
                >
                  Private skills
                </div>
                <p style={{ margin: 0, fontSize: 13, color: 'oklch(54% 0.01 260)' }}>
                  No private skills yet.
                </p>
              </div>
            </div>
          </div>
        ) : (
          /* ─── View 1: Clean Catalog Grid (1:1 with Screenshot 2) ─────────── */
          <>
            <header className="arcops-omb-header">
              <div className="arcops-omb-header-top">
                <h2 id="omb-plugins-title">Connect Apps</h2>
                <div className="arcops-omb-header-actions">
                  <button
                    type="button"
                    aria-pressed={false}
                    onClick={() => setFilter('connected')}
                    className="arcops-omb-connected-pill"
                  >
                    {connectedItems.length > 0 && (
                      <span className="arcops-omb-connected-stack" aria-hidden="true">
                        {connectedItems.slice(0, 4).map((item) => (
                          <span key={item.slug} className="arcops-omb-connected-mini">
                            <img src={appCatalogIconSrc(item)} alt="" />
                          </span>
                        ))}
                      </span>
                    )}
                    <span>{connectedItems.length} connected</span>
                    <CaretRightIcon size={13} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className="arcops-omb-icon-btn"
                    disabled={refreshing}
                    onClick={() => void handleRefresh()}
                    title="Refresh connection status"
                    aria-label="Refresh connection status"
                  >
                    <ArrowsClockwiseIcon
                      size={16}
                      className={refreshing ? 'arcops-spin' : undefined}
                    />
                  </button>

                  <button
                    type="button"
                    className="arcops-omb-icon-btn"
                    onClick={onClose}
                    aria-label="Close Connect Apps"
                  >
                    <XIcon size={18} />
                  </button>
                </div>
              </div>

              {/* Full-Width Search Pill (No MCP Button) */}
              <div className="arcops-omb-search-row">
                <label className="arcops-omb-search-pill">
                  <MagnifyingGlassIcon size={15} className="arcops-omb-search-icon" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search across apps and skills"
                    aria-label="Search across apps and skills"
                  />
                </label>
              </div>

              {/* Category Filter Pills */}
              <div className="arcops-omb-categories" role="group" aria-label="App categories">
                {APP_CATEGORIES.map((cat) => {
                  const active = category === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setCategory(cat.id)}
                      className={`arcops-omb-cat-pill${active ? ' is-active' : ''}`}
                    >
                      {cat.label}
                    </button>
                  );
                })}
              </div>
            </header>

            <div className="arcops-omb-body">
              <div className="arcops-omb-sections">
                {categoryGroups
                  .filter((g) => g.items.length > 0)
                  .map((group) => (
                    <section key={group.id} className="arcops-omb-section">
                      <div className="arcops-omb-section-head">
                        <h3>{group.title}</h3>
                      </div>
                      <div className="arcops-omb-grid">
                        {group.items.map((item) => renderCatalogTile(item))}
                      </div>
                    </section>
                  ))}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
