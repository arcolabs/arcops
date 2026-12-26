import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { InputGroup } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { SiCloudflare, SiResend } from 'react-icons/si';

import { apiFetch } from '@/ui/query-request';
import { IntegrationStatus } from '@/ui/integration-status';
import { SettingsDialog } from '@/ui/workspace-settings';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  emailConnectionsQueryOptions,
  siteEmailChannelsQueryOptions,
  type EmailChannel,
  type EmailConnection,
  type EmailDirection,
} from '@/ui/query-options';

import { EmailDnsRecords } from './dns-records';
import {
  EmailPlanReview,
  cloudflareRouteReplacements,
  emailPlanApplyLabel,
  emailPlanBlockingConflicts,
  type EmailProvisionPlanResult,
} from './plan-review';
import { ReceivingAddressesPanel } from './receiving-addresses';
import {
  channelFormDefaultsFromChannel,
  channelFormMatchesChannel,
  localPartFromAddress,
} from './channel-panel-state';
import { emailConnectionAccountLabel } from '../multi-workspace-oauth-state';

export function EmailChannelPanel({
  workspaceId,
  siteId,
  siteDomain,
  direction,
  connections,
  channel,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain: string;
  direction: EmailDirection;
  connections: EmailConnection[];
  channel: EmailChannel | null;
}) {
  const navigate = useNavigate();
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const channelConnection = channel
    ? (connections.find((connection) => connection.connection_uid === channel.connection_uid) ??
      null)
    : null;
  const selectableConnections = connections.filter(
    (connection) => connection.provider === 'resend' || connection.provider === 'cloudflare_email',
  );
  const activeConnections = selectableConnections.filter(
    (connection) => connection.status === 'active',
  );
  const recommended = activeConnections.length === 1 ? activeConnections[0] : undefined;
  const [connectionUid, setConnectionUid] = useState(
    channelConnection?.connection_uid ?? recommended?.connection_uid ?? '',
  );
  const [localPart, setLocalPart] = useState(localPartFromAddress(channel?.address ?? 'support'));
  const address = `${localPart.trim().toLowerCase()}@${siteDomain.toLowerCase()}`;
  const [accountId, setAccountId] = useState(channel?.provider_resource?.accountId ?? '');
  const [zoneId, setZoneId] = useState(channel?.provider_resource?.zoneId ?? '');
  const [planResult, setPlanResult] = useState<EmailProvisionPlanResult | null>(null);
  const [confirmReconfigure, setConfirmReconfigure] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [confirmRouteReplacement, setConfirmRouteReplacement] = useState(false);
  const [editing, setEditing] = useState(
    () => !channel || ['draft', 'error', 'disabled'].includes(channel.status),
  );
  const selectedConnection =
    selectableConnections.find((connection) => connection.connection_uid === connectionUid) ?? null;
  const connectionReady = selectedConnection?.status === 'active';
  const isCloudflare = selectedConnection?.provider === 'cloudflare_email';
  const accounts = selectedConnection?.accounts?.length
    ? selectedConnection.accounts
    : (selectedConnection?.external_account?.accounts ?? []);
  const zones = useQuery({
    queryKey: ['workspace', workspaceId, 'email-connection', connectionUid, 'zones', accountId],
    queryFn: ({ signal }) =>
      apiFetch<{
        provider: 'cloudflare_email';
        zones: Array<{ id: string; name: string; account_id: string }>;
      }>(
        `/api/email/connections/${encodeURIComponent(connectionUid)}/resources?account_id=${encodeURIComponent(accountId)}`,
        { signal },
      ),
    enabled: Boolean(isCloudflare && connectionReady && connectionUid && accountId),
    staleTime: 5 * 60_000,
  });
  const matchingZone =
    (zones.data?.zones ?? [])
      .filter((zone) => {
        const zoneName = zone.name.toLowerCase();
        const domain = siteDomain.toLowerCase();
        return domain === zoneName || domain.endsWith(`.${zoneName}`);
      })
      .sort((left, right) => right.name.length - left.name.length)[0] ?? null;
  const channelQueryKey = siteEmailChannelsQueryOptions(workspaceId, siteId).queryKey;
  const formMatchesChannel = channelFormMatchesChannel({
    channel,
    connections,
    selectableConnections,
    connectionUid,
    localPart,
    siteDomain,
    accountId,
    zoneId,
  });
  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: channelQueryKey }),
      queryClient.invalidateQueries({
        queryKey: emailConnectionsQueryOptions(workspaceId).queryKey,
      }),
    ]);
  };

  useEffect(() => {
    if (!channel) return;
    const defaults = channelFormDefaultsFromChannel(channel, selectableConnections);
    setConnectionUid(defaults.connectionUid);
    setLocalPart(defaults.localPart);
    setAccountId(defaults.accountId);
    setZoneId(defaults.zoneId);
  }, [channel?.updated_at, connections]);

  useEffect(() => {
    if (!isCloudflare) {
      setAccountId('');
      setZoneId('');
      return;
    }
    if (!accountId && accounts.length === 1) setAccountId(accounts[0].id);
  }, [isCloudflare, accountId, accounts]);

  useEffect(() => {
    if (!isCloudflare || !accountId || zones.isPending) return;
    const nextZoneId = matchingZone?.id ?? '';
    if (zoneId === nextZoneId) return;
    setZoneId(nextZoneId);
    setPlanResult(null);
  }, [isCloudflare, accountId, matchingZone?.id, zones.isPending, zoneId]);

  const review = useMutation({
    mutationFn: async () => {
      if (!formMatchesChannel || channel?.status === 'disabled') {
        await apiFetch<{ channel: EmailChannel }>(
          `/api/sites/${siteId}/email/channels/${direction}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              connection_uid: connectionUid,
              address: address.trim(),
              ...(isCloudflare ? { account_id: accountId, zone_id: zoneId } : {}),
            }),
          },
        );
      }
      return apiFetch<EmailProvisionPlanResult>(
        `/api/sites/${siteId}/email/channels/${direction}/plan`,
        {
          method: 'POST',
          body: JSON.stringify(connectionUid ? { connection_uid: connectionUid } : {}),
        },
      );
    },
    onSuccess: (result) => {
      setConfirmReconfigure(false);
      setPlanResult(result);
    },
    onSettled: invalidate,
  });
  const provision = useMutation({
    mutationFn: (options: { replaceExistingRoute?: boolean } = {}) =>
      apiFetch<{ channel: EmailChannel; applied_plan_hash: string }>(
        `/api/sites/${siteId}/email/channels/${direction}/provision`,
        {
          method: 'POST',
          body: JSON.stringify({
            plan_hash: planResult?.plan_hash,
            plan_expires_at: planResult?.plan.expires_at,
            confirm: true,
            ...(connectionUid ? { connection_uid: connectionUid } : {}),
            ...(options.replaceExistingRoute ? { replace_existing_route: true } : {}),
          }),
        },
      ),
    onSuccess: async () => {
      setConfirmRouteReplacement(false);
      setPlanResult(null);
      setEditing(false);
      await invalidate();
    },
  });
  const health = useMutation({
    mutationFn: () =>
      apiFetch<{ channel: EmailChannel }>(
        `/api/sites/${siteId}/email/channels/${direction}/health`,
        { method: 'POST' },
      ),
    onSuccess: invalidate,
  });
  const disable = useMutation({
    mutationFn: () =>
      apiFetch<{ channel: EmailChannel }>(
        `/api/sites/${siteId}/email/channels/${direction}/disable`,
        { method: 'POST' },
      ),
    onSuccess: async () => {
      setConfirmDisable(false);
      setPlanResult(null);
      setEditing(true);
      await invalidate();
    },
  });
  const status = channelStatusBadge(channel, channelConnection);
  const routeReplacements = planResult ? cloudflareRouteReplacements(planResult.plan) : [];
  const blockingPlanConflicts = planResult ? emailPlanBlockingConflicts(planResult.plan) : [];
  const provisioningWritesEnabled = planResult?.provisioning_writes_enabled !== false;
  const localPartValid = localPart.length > 0 && localPart.length <= 64 && !/[\s@]/.test(localPart);
  const invalidSelection =
    !connectionUid ||
    !connectionReady ||
    !localPartValid ||
    (isCloudflare && (!accountId || !zoneId));
  const operationError =
    review.error || provision.error || health.error || disable.error || zones.error;
  const operationalError = health.error || disable.error || zones.error;

  const changeConnection = (value: string | null) => {
    setConnectionUid(value ?? '');
    setAccountId('');
    setZoneId('');
    setPlanResult(null);
  };
  const changeLocalPart = (value: string) => {
    setLocalPart(value.replace(/@.*$/, ''));
    setPlanResult(null);
  };
  const connectionAccountLabel = (connection: EmailConnection) =>
    emailConnectionAccountLabel(connection);

  const openWorkspaceIntegrations = () =>
    void navigate({
      to: route.path('/settings/integrations/email'),
    });
  const channelConfigured = Boolean(
    channel &&
    channelConnection?.status === 'active' &&
    ['active', 'pending_dns', 'pending_provider'].includes(channel.status),
  );

  return (
    <section className="arcops-email-channel" aria-labelledby={`email-channel-${direction}`}>
      {channel && channelConnection && channelConfigured && !editing ? (
        <>
          <div className="arcops-email-active-route">
            <div className="arcops-email-active-provider">
              <span className="arcops-email-provider-readiness-icon">
                {channel.provider === 'resend' ? (
                  <SiResend className="arcops-brand-mark-resend" aria-hidden="true" />
                ) : (
                  <SiCloudflare className="arcops-brand-mark-cloudflare" aria-hidden="true" />
                )}
              </span>
              <div>
                <span>{direction === 'send' ? 'From address' : 'Inbox address'}</span>
                <strong id={`email-channel-${direction}`}>{channel.address}</strong>
                <small>
                  {channel.provider === 'resend' ? 'Resend' : 'Cloudflare Email'} ·{' '}
                  {connectionAccountLabel(channelConnection)}
                </small>
              </div>
              <IntegrationStatus
                variant={
                  channel.status === 'pending_dns' || channel.status === 'pending_provider'
                    ? 'warning'
                    : status.variant
                }
                label={
                  channel.status === 'pending_dns'
                    ? 'DNS setup required'
                    : channel.status === 'pending_provider'
                      ? 'Provider verification pending'
                      : status.label
                }
              />
            </div>
            <dl className="arcops-email-active-facts">
              <div>
                <dt>Provider health</dt>
                <dd>{channel.health.status ?? 'Not checked'}</dd>
              </div>
              <div>
                <dt>DNS</dt>
                <dd>
                  {channel.dns_records.every((record) => record.status === 'present')
                    ? 'Verified'
                    : 'Needs review'}
                </dd>
              </div>
              <div>
                <dt>Last checked</dt>
                <dd>
                  {channel.health.checked_at
                    ? new Date(channel.health.checked_at).toLocaleString()
                    : 'Not recorded'}
                </dd>
              </div>
            </dl>
          </div>
          {direction === 'receive' && (
            <ReceivingAddressesPanel
              workspaceId={workspaceId}
              siteId={siteId}
              channel={channel}
              addresses={channel.addresses ?? []}
              planResult={planResult}
              onPendingChange={() => {
                setPlanResult(null);
                review.reset();
                provision.reset();
              }}
              onReview={() => {
                provision.reset();
                review.mutate();
              }}
              onApply={(options) => provision.mutate(options)}
              reviewPending={review.isPending}
              provisionPending={provision.isPending}
              reviewError={review.error}
              applyError={provision.error}
            />
          )}
          {channel.status !== 'active' && (
            <div className="arcops-email-setup-progress" role="status">
              <div>
                <strong>
                  {channel.status === 'pending_dns'
                    ? 'Complete DNS setup'
                    : 'Waiting for provider verification'}
                </strong>
                <p>
                  {channel.status === 'pending_dns'
                    ? channel.provider === 'resend'
                      ? 'Add the required records below, then check DNS again. Resend activates the route after DNS verification.'
                      : 'Cloudflare has not confirmed Email Routing as ready yet. Check DNS again; if it remains pending, finish domain onboarding in Cloudflare Email Routing.'
                    : 'The provider resources are configured. Check the connection again after the provider finishes verification.'}
                </p>
              </div>
              {channel.dns_records.length > 0 && (
                <EmailDnsRecords
                  provider={channel.provider}
                  records={channel.dns_records}
                  applied
                />
              )}
            </div>
          )}
          {(direction === 'receive' ? operationalError : operationError) && (
            <div className="arcops-integration-error arcops-email-operation-error" role="alert">
              {(direction === 'receive' ? operationalError : operationError)?.message ??
                'Email operation failed.'}
            </div>
          )}
          <div className="arcops-email-channel-actions">
            <Button
              variant="secondary"
              type="button"
              loading={health.isPending}
              disabled={health.isPending || disable.isPending}
              onClick={() => health.mutate()}
            >
              {channel.status === 'pending_dns'
                ? 'Check DNS'
                : channel.status === 'pending_provider'
                  ? 'Check verification'
                  : 'Check connection'}
            </Button>
            <Button
              variant="secondary"
              type="button"
              disabled={health.isPending || disable.isPending}
              onClick={() => setEditing(true)}
            >
              Change configuration
            </Button>
            <Button
              variant="secondary"
              type="button"
              loading={disable.isPending}
              disabled={disable.isPending || health.isPending}
              onClick={() => setConfirmDisable(true)}
            >
              Disable
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="arcops-email-configuration-intro">
            <h3 id={`email-channel-${direction}`}>
              {channelConfigured
                ? `Change ${direction === 'send' ? 'sending' : 'receiving'} configuration`
                : `Configure ${direction === 'send' ? 'sending' : 'receiving'}`}
            </h3>
            <p>
              Choose a connected Workspace provider and review the exact Provider and DNS changes
              before Arcops applies them.
            </p>
          </div>
          <EmailProviderPicker
            connections={selectableConnections}
            direction={direction}
            value={connectionUid}
            onValueChange={changeConnection}
            onOpenWorkspace={openWorkspaceIntegrations}
            accountLabel={connectionAccountLabel}
          />
          {selectedConnection?.provider === 'cloudflare_email' && direction === 'send' && (
            <div className="arcops-email-provider-requirement" role="note">
              <strong>Cloudflare Workers Paid required</strong>
              <p>
                Cloudflare Email Sending is only available on accounts with Workers Paid. Upgrade
                the selected Cloudflare account, or choose Resend for sending.
              </p>
            </div>
          )}
          <div className="arcops-email-channel-form">
            <InputGroup
              className="arcops-email-channel-control"
              label={direction === 'send' ? 'From address' : 'Inbox address'}
              description={
                localPart.length > 0 && !localPartValid ? (
                  <span className="arcops-email-field-error" role="alert">
                    Enter a valid email address prefix.
                  </span>
                ) : (
                  'Enter the address prefix. The Product domain is fixed for this route.'
                )
              }
            >
              <InputGroup.Input
                id={`email-${direction}-address`}
                type="text"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                maxLength={64}
                aria-label={direction === 'send' ? 'From address prefix' : 'Inbox address prefix'}
                aria-invalid={localPart.length > 0 && !localPartValid}
                value={localPart}
                onChange={(event) => changeLocalPart(event.target.value)}
                placeholder="support"
              />
              <InputGroup.Suffix>@{siteDomain}</InputGroup.Suffix>
            </InputGroup>
            {isCloudflare && (
              <>
                <Select<string>
                  className="arcops-email-channel-control"
                  label="Cloudflare account"
                  placeholder={`Choose the account that manages ${siteDomain}`}
                  value={accountId || null}
                  items={accounts.map((account) => ({ value: account.id, label: account.name }))}
                  onValueChange={(value) => {
                    setAccountId(value ?? '');
                    setZoneId('');
                    setPlanResult(null);
                  }}
                />
                <div className="arcops-email-derived-field">
                  <span className="settings-field-label">DNS zone</span>
                  <div
                    className="arcops-email-derived-value"
                    data-state={
                      !accountId || zones.isPending ? 'pending' : matchingZone ? 'ready' : 'missing'
                    }
                  >
                    <strong>
                      {!accountId
                        ? 'Select a Cloudflare account first'
                        : zones.isPending
                          ? 'Finding the matching zone…'
                          : zones.isError
                            ? 'DNS zones could not be loaded'
                            : (matchingZone?.name ?? `${siteDomain} was not found`)}
                    </strong>
                    <span>
                      {matchingZone
                        ? 'Matched automatically from the Product domain.'
                        : accountId && !zones.isPending
                          ? 'Choose another Cloudflare account or add this domain to Cloudflare first.'
                          : 'Arcops will match the Product domain after an account is selected.'}
                    </span>
                  </div>
                </div>
              </>
            )}
            {selectedConnection?.provider === 'resend' && (
              <div className="arcops-email-derived-field">
                <span className="settings-field-label">Email domain</span>
                <div className="arcops-email-derived-value" data-state="ready">
                  <strong>{siteDomain}</strong>
                  <span>Arcops will reuse this Resend domain or create it during setup.</span>
                </div>
              </div>
            )}
          </div>

          {selectedConnection && !connectionReady && (
            <div className="arcops-email-legacy-note" role="status">
              Reconnect this provider from Workspace integrations before using it for this route.
            </div>
          )}
          {planResult && <EmailPlanReview result={planResult} />}
          {!planResult && channel && channel.dns_records.length > 0 && (
            <EmailDnsRecords provider={channel.provider} records={channel.dns_records} applied />
          )}
          {operationError && (
            <div className="arcops-integration-error arcops-email-operation-error" role="alert">
              {operationError instanceof Error ? operationError.message : 'Email operation failed.'}
            </div>
          )}

          <div className="arcops-email-channel-actions">
            {channelConfigured && (
              <Button
                variant="secondary"
                type="button"
                disabled={review.isPending || provision.isPending}
                onClick={() => {
                  setEditing(false);
                  setPlanResult(null);
                  review.reset();
                  provision.reset();
                  const defaults = channelFormDefaultsFromChannel(channel, selectableConnections);
                  setConnectionUid(defaults.connectionUid);
                  setLocalPart(defaults.localPart);
                  setAccountId(defaults.accountId);
                  setZoneId(defaults.zoneId);
                }}
              >
                Cancel
              </Button>
            )}
            <span className="arcops-email-channel-action-spacer" />
            <Button
              variant={planResult ? 'secondary' : 'primary'}
              type="button"
              loading={review.isPending}
              disabled={invalidSelection || review.isPending || provision.isPending}
              onClick={() => {
                if (channel?.status === 'active' && !formMatchesChannel) {
                  setConfirmReconfigure(true);
                  return;
                }
                review.mutate();
              }}
            >
              Review changes
            </Button>
            {planResult && (
              <Button
                variant="primary"
                type="button"
                loading={provision.isPending}
                disabled={
                  !provisioningWritesEnabled ||
                  blockingPlanConflicts.length > 0 ||
                  provision.isPending
                }
                onClick={() =>
                  routeReplacements.length > 0
                    ? setConfirmRouteReplacement(true)
                    : provision.mutate({})
                }
              >
                {provisioningWritesEnabled
                  ? emailPlanApplyLabel(planResult.plan)
                  : 'Provisioning paused'}
              </Button>
            )}
          </div>
        </>
      )}

      {confirmReconfigure && (
        <SettingsDialog
          title={`Change ${direction === 'send' ? 'sending' : 'receiving'} channel`}
          onClose={() => setConfirmReconfigure(false)}
        >
          <div className="settings-confirm">
            <p>
              Saving these changes pauses the active channel immediately. It will remain in Draft
              until you review and apply the new provider plan.
            </p>
            {review.isError && (
              <div className="form-error" role="alert">
                {review.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={review.isPending}
                onClick={() => setConfirmReconfigure(false)}
              >
                Keep active
              </Button>
              <Button
                variant="primary"
                type="button"
                loading={review.isPending}
                disabled={review.isPending}
                onClick={() => review.mutate()}
              >
                Pause and review
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}

      {confirmDisable && (
        <SettingsDialog
          title={`Disable ${direction === 'send' ? 'sending' : 'receiving'}`}
          onClose={() => setConfirmDisable(false)}
        >
          <div className="settings-confirm">
            <p>
              Arcops will stop using this channel. Queued deliveries accepted under this channel
              fail safely; provider domains, DNS, Workers, webhooks, and routing rules are left
              unchanged.
            </p>
            {disable.isError && (
              <div className="form-error" role="alert">
                {disable.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={disable.isPending}
                onClick={() => setConfirmDisable(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                type="button"
                loading={disable.isPending}
                disabled={disable.isPending}
                onClick={() => disable.mutate()}
              >
                Disable channel
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}

      {confirmRouteReplacement && routeReplacements.length > 0 && (
        <SettingsDialog
          title="Replace existing Cloudflare route"
          onClose={() => setConfirmRouteReplacement(false)}
        >
          <div className="settings-confirm">
            <p>
              Arcops will first configure and secure its managed Worker, then update the existing
              rules below in place. DNS records will not change.
            </p>
            {routeReplacements.map((replacement) => (
              <dl className="arcops-email-route-replacement" key={replacement.address}>
                <div>
                  <dt>Address</dt>
                  <dd>
                    <code>{replacement.address}</code>
                  </dd>
                </div>
                <div>
                  <dt>Current destination</dt>
                  <dd>{replacement.currentDestination}</dd>
                </div>
                <div>
                  <dt>New destination</dt>
                  <dd>{replacement.targetDestination}</dd>
                </div>
              </dl>
            ))}
            {provision.isError && (
              <div className="form-error" role="alert">
                {provision.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={provision.isPending}
                onClick={() => setConfirmRouteReplacement(false)}
              >
                Keep current route
              </Button>
              <Button
                variant="primary"
                type="button"
                loading={provision.isPending}
                disabled={!provisioningWritesEnabled || provision.isPending}
                onClick={() => provision.mutate({ replaceExistingRoute: true })}
              >
                {provisioningWritesEnabled ? 'Replace route' : 'Provisioning paused'}
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </section>
  );
}

function EmailProviderPicker({
  connections,
  direction,
  value,
  onValueChange,
  onOpenWorkspace,
  accountLabel,
}: {
  connections: EmailConnection[];
  direction: EmailDirection;
  value: string;
  onValueChange: (value: string | null) => void;
  onOpenWorkspace: () => void;
  accountLabel: (connection: EmailConnection) => string;
}) {
  return (
    <section
      className="arcops-email-provider-picker"
      aria-labelledby="email-provider-picker-heading"
    >
      <header className="arcops-email-provider-picker-heading">
        <div>
          <h3 id="email-provider-picker-heading">Provider</h3>
          <p>Authorization and account access are managed at the Workspace level.</p>
        </div>
        <Button variant="secondary" type="button" onClick={onOpenWorkspace}>
          Workspace integrations
        </Button>
      </header>
      <div className="arcops-email-provider-options">
        {(['resend', 'cloudflare_email'] as const).flatMap((provider) => {
          const providerConnections = connections.filter(
            (connection) => connection.provider === provider,
          );
          if (providerConnections.length === 0) {
            return [
              <div
                className="arcops-email-provider-option arcops-email-provider-option-empty"
                key={provider}
              >
                <span className="arcops-email-provider-option-icon">
                  {provider === 'resend' ? (
                    <SiResend className="arcops-brand-mark-resend" aria-hidden="true" />
                  ) : (
                    <SiCloudflare className="arcops-brand-mark-cloudflare" aria-hidden="true" />
                  )}
                </span>
                <div>
                  <strong>{provider === 'resend' ? 'Resend' : 'Cloudflare Email'}</strong>
                  <span>
                    {provider === 'cloudflare_email' && direction === 'send'
                      ? 'Workers Paid is required for Cloudflare Email Sending.'
                      : 'Connect this provider at the Workspace level first.'}
                  </span>
                </div>
                <Button variant="secondary" type="button" onClick={onOpenWorkspace}>
                  Connect
                </Button>
              </div>,
            ];
          }
          return providerConnections.map((connection) => {
            const selected = connection.connection_uid === value;
            const active = connection.status === 'active';
            return (
              <button
                className="arcops-email-provider-option"
                type="button"
                key={connection.connection_uid}
                data-selected={selected || undefined}
                aria-pressed={selected}
                disabled={!active}
                onClick={() => onValueChange(connection.connection_uid)}
              >
                <span className="arcops-email-provider-option-icon">
                  {provider === 'resend' ? (
                    <SiResend className="arcops-brand-mark-resend" aria-hidden="true" />
                  ) : (
                    <SiCloudflare className="arcops-brand-mark-cloudflare" aria-hidden="true" />
                  )}
                </span>
                <span className="arcops-email-provider-option-copy">
                  <strong>{provider === 'resend' ? 'Resend' : 'Cloudflare Email'}</strong>
                  <span>
                    {accountLabel(connection)}
                    {provider === 'cloudflare_email' && direction === 'send'
                      ? ' · Workers Paid required'
                      : ''}
                  </span>
                </span>
                <IntegrationStatus
                  variant={active ? 'success' : 'warning'}
                  label={active ? 'Connected' : 'Reconnect required'}
                />
              </button>
            );
          });
        })}
      </div>
    </section>
  );
}

function channelStatusBadge(
  channel: EmailChannel | null,
  connection: EmailConnection | null,
): { variant: BadgeVariant; label: string } {
  if (!channel || channel.status === 'disabled')
    return { variant: 'neutral', label: channel ? 'Disabled' : 'Not configured' };
  if (!connection) return { variant: 'warning', label: 'Connection unavailable' };
  if (connection.status !== 'active') return { variant: 'warning', label: 'Reconnect required' };
  if (connection.health.status === 'fail')
    return { variant: 'error', label: 'Connection unhealthy' };
  if (channel.status === 'active') return { variant: 'success', label: 'Active' };
  if (channel.status === 'error') return { variant: 'error', label: 'Attention required' };
  if (channel.status === 'pending_dns' || channel.status === 'pending_provider')
    return { variant: 'warning', label: 'Setup pending' };
  return { variant: 'neutral', label: 'Draft' };
}
