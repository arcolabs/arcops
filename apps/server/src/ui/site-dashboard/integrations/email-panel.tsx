import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { EnvelopeSimpleIcon } from '@phosphor-icons/react';

import { apiFetch } from '@/ui/query-request';
import { isEmailV2Disabled } from '@/ui/email-integration-state';
import {
  emailConnectionsQueryOptions,
  siteEmailChannelsQueryOptions,
  type EmailDirection,
  type SiteConfig,
} from '@/ui/query-options';

import { EmailChannelsSetup, effectiveRoutingBadge } from '../email/channels-setup';
import { IntegrationForm } from './form';
import { IntegrationCard } from './integration-card';

export type EmailIntegrationView = 'overview' | EmailDirection;

const EMAIL_INTEGRATION_VIEWS = [
  { value: 'overview', label: 'Overview' },
  { value: 'send', label: 'Sending' },
  { value: 'receive', label: 'Receiving' },
] as const;

function EmailIntegrationTabs({
  value,
  onValueChange,
}: {
  value: EmailIntegrationView;
  onValueChange: (value: EmailIntegrationView) => void;
}) {
  return (
    <nav className="arcops-integration-local-nav" aria-label="Email routes">
      <Tabs
        className="arcops-integration-local-tabs"
        variant="segmented"
        size="base"
        value={value}
        tabs={EMAIL_INTEGRATION_VIEWS.map((view) => ({ value: view.value, label: view.label }))}
        onValueChange={(nextValue) => onValueChange(nextValue as EmailIntegrationView)}
      />
    </nav>
  );
}

export function EmailProviderPanel({
  workspaceId,
  siteId,
  site,
  emailView = 'overview',
  onEmailViewChange,
}: {
  workspaceId: string;
  siteId: number;
  site: SiteConfig;
  emailView?: EmailIntegrationView;
  onEmailViewChange?: (view: EmailIntegrationView) => void;
}) {
  const queryClient = useQueryClient();
  const emailConnections = useQuery({
    ...emailConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const emailChannels = useQuery({
    ...siteEmailChannelsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const [cfAccount, setCfAccount] = useState('');
  const [cfToken, setCfToken] = useState('');
  useEffect(() => {
    setCfAccount(site.cf_email_account_id || '');
  }, [site]);
  const save = useMutation({
    mutationFn: ({ patch }: { target: 'inbox'; patch: Record<string, string> }) =>
      apiFetch<{ site: SiteConfig }>(`/api/sites/${siteId}`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      }),
    onSuccess: async () => {
      setCfToken('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
      ]);
    },
  });
  const emailError = emailConnections.error || emailChannels.error;
  const v2Disabled = isEmailV2Disabled(emailError);
  const legacyEmailConfigured = Boolean(site.cf_email_account_id && site.cf_email_token);
  const displayedEmailView: EmailIntegrationView = v2Disabled ? 'overview' : emailView;
  const emailConnectionRows = emailConnections.data?.connections ?? [];
  const emailChannelRows = emailChannels.data?.channels ?? [];
  const effectiveEmailRouting = emailChannels.data?.effective_routing ?? [];
  const activeEmailDirections = effectiveEmailRouting
    .filter((route) => route.status === 'active' || route.status === 'observed')
    .map((route) => route.direction);
  const emailNeedsAttention =
    effectiveEmailRouting.some((route) => route.status === 'attention') ||
    emailChannelRows.some(
      (channel) =>
        channel.status === 'error' ||
        (channel.status === 'active' &&
          !emailConnectionRows.some(
            (connection) =>
              connection.connection_uid === channel.connection_uid &&
              connection.status === 'active' &&
              connection.health.status !== 'fail',
          )),
    );
  const emailSetupPending = emailChannelRows.some(
    (channel) =>
      channel.status === 'draft' ||
      channel.status === 'pending_provider' ||
      channel.status === 'pending_dns',
  );
  const emailCardStatus: { variant: BadgeVariant; label: string } =
    emailError && !v2Disabled
      ? { variant: 'error', label: 'Unavailable' }
      : v2Disabled
        ? legacyEmailConfigured
          ? { variant: 'success', label: 'Active' }
          : { variant: 'neutral', label: 'Not configured' }
        : emailNeedsAttention
          ? { variant: 'error', label: 'Attention required' }
          : emailSetupPending
            ? { variant: 'warning', label: 'Setup pending' }
            : activeEmailDirections.length > 0 || legacyEmailConfigured
              ? { variant: 'success', label: 'Active' }
              : { variant: 'neutral', label: 'Not configured' };
  const viewedEmailDirection = displayedEmailView === 'overview' ? null : displayedEmailView;
  const viewedEmailChannel = viewedEmailDirection
    ? (emailChannelRows.find((channel) => channel.direction === viewedEmailDirection) ?? null)
    : null;
  const viewedEmailRoute = viewedEmailDirection
    ? (effectiveEmailRouting.find((route) => route.direction === viewedEmailDirection) ?? null)
    : null;
  const emailViewStatus = viewedEmailDirection
    ? effectiveRoutingBadge(
        viewedEmailRoute ?? {
          direction: viewedEmailDirection,
          provider: null,
          source: 'none',
          status: 'unconfigured',
          address: `support@${site.domain}`,
          last_activity_at: null,
          health: { status: null, checked_at: null, error: null },
        },
        Boolean(viewedEmailChannel && !['active', 'disabled'].includes(viewedEmailChannel.status)),
      )
    : emailCardStatus;
  return (
    <div className="arcops-kumo-content arcops-integration-provider-page arcops-integration-local-page">
      {onEmailViewChange && !v2Disabled && (
        <EmailIntegrationTabs value={displayedEmailView} onValueChange={onEmailViewChange} />
      )}

      <div className="arcops-integration-detail">
        <IntegrationCard
          className="arcops-integration-card-wide"
          icon={<EnvelopeSimpleIcon size={20} aria-hidden="true" />}
          title={
            displayedEmailView === 'send'
              ? 'Sending route'
              : displayedEmailView === 'receive'
                ? 'Receiving route'
                : 'Email routes'
          }
          description={
            displayedEmailView === 'overview'
              ? 'Sending and receiving are independent. Each route can use Resend or Cloudflare Email.'
              : displayedEmailView === 'send'
                ? 'Configure the provider and From address Arcops uses for outbound operational email.'
                : 'Configure the provider and Inbox address Arcops uses for inbound customer email.'
          }
          status={emailViewStatus}
        >
          {v2Disabled ? (
            <>
              <div className="arcops-email-legacy-note" role="status">
                {legacyEmailConfigured
                  ? 'Email Integration v2 is disabled during rollout. The existing product-scoped Cloudflare credential remains editable and live.'
                  : 'Email Integration v2 is disabled during rollout. You can still configure the existing product-scoped Cloudflare delivery path.'}
              </div>
              <IntegrationForm
                status={`${site.cf_email_account_id || 'Account not configured'} · ${site.cf_email_token || 'Token not configured'}`}
                fields={[
                  {
                    id: 'cf-account',
                    label: 'Cloudflare account ID',
                    value: cfAccount,
                    initialValue: site.cf_email_account_id || '',
                    setValue: setCfAccount,
                    placeholder: 'Account ID',
                  },
                  {
                    id: 'cf-token',
                    label: 'API token',
                    value: cfToken,
                    setValue: setCfToken,
                    placeholder: site.cf_email_token || 'Token',
                    secret: true,
                  },
                ]}
                saving={save.isPending && save.variables?.target === 'inbox'}
                error={save.isError && save.variables?.target === 'inbox' ? save.error : null}
                onSave={() =>
                  save.mutate({
                    target: 'inbox',
                    patch: {
                      cf_email_account_id: cfAccount,
                      ...(cfToken ? { cf_email_token: cfToken } : {}),
                    },
                  })
                }
              />
            </>
          ) : (
            <EmailChannelsSetup
              workspaceId={workspaceId}
              siteId={siteId}
              siteDomain={site.domain}
              connections={emailConnections.data?.connections ?? []}
              channels={emailChannels.data?.channels ?? []}
              effectiveRouting={emailChannels.data?.effective_routing ?? []}
              connectionsPending={emailConnections.isPending}
              channelsPending={emailChannels.isPending}
              error={emailError}
              view={displayedEmailView}
              onViewChange={onEmailViewChange ?? (() => undefined)}
            />
          )}
        </IntegrationCard>
      </div>
    </div>
  );
}
