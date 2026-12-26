import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Select } from '@cloudflare/kumo/components/select';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';

import { DashboardError } from '@/ui/dashboard';
import { apiFetch } from '@/ui/query-request';
import { IntegrationActionLink } from '@/ui/integration-action';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  siteYandexDoctorQueryOptions,
  yandexWorkspaceConnectionsQueryOptions,
} from '@/ui/query-options';

import { IntegrationCard } from './integration-card';
import { ApiKeyConnect } from './api-key-connect';

export function YandexProviderPanel({
  workspaceId,
  siteId,
  siteDomain,
  embedded = false,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain: string;
  embedded?: boolean;
}) {
  return (
    <div
      className={`arcops-kumo-content arcops-integration-provider-page${embedded ? ' is-embedded' : ''}`}
    >
      <div className="arcops-integration-detail">
        <YandexSiteIntegrationCard
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={siteDomain}
        />
      </div>
    </div>
  );
}

function YandexSiteIntegrationCard({
  workspaceId,
  siteId,
  siteDomain,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain: string;
}) {
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const doctor = useQuery({
    ...siteYandexDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const connections = useQuery({
    ...yandexWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const activeConnections = (connections.data?.connections ?? []).filter(
    (connection) => connection.status === 'active',
  );
  const doctorReadback = doctor.data;
  const connectionInventory = connections.data;
  const boundToken = Boolean(
    doctorReadback?.binding.configured &&
    activeConnections.some((connection) => connection.connection_uid === doctorReadback.grant_uid),
  );
  const [connectionUid, setConnectionUid] = useState('');
  const [propertyUid, setPropertyUid] = useState('');
  const selectedConnectionUid =
    connectionUid || (activeConnections.length === 1 ? activeConnections[0].connection_uid : '');

  useEffect(() => {
    if (connectionUid) return;
    const boundUid = doctor.data?.grant_uid ?? '';
    const preferred =
      boundUid || (activeConnections.length === 1 ? activeConnections[0].connection_uid : '');
    if (preferred) setConnectionUid(preferred);
  }, [activeConnections, connectionUid, doctor.data?.grant_uid]);

  const properties = useQuery({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'yandex-properties',
      selectedConnectionUid,
    ],
    queryFn: () =>
      apiFetch<{ properties: Array<{ property_uid: string; label: string }> }>(
        `/api/sites/${siteId}/yandex/properties?connection_uid=${encodeURIComponent(selectedConnectionUid)}`,
      ),
    enabled: Boolean(doctor.data?.enabled && selectedConnectionUid && !boundToken),
    staleTime: 5 * 60_000,
  });

  useEffect(() => {
    const matches = properties.data?.properties ?? [];
    if (!propertyUid && matches.length === 1) setPropertyUid(matches[0].property_uid);
  }, [properties.data?.properties, propertyUid]);

  const yandexMatches = properties.data?.properties ?? [];
  const credentialInvalid =
    properties.isError &&
    (properties.error.message.includes('invalid') ||
      properties.error.message.includes('reconnected') ||
      properties.error.message.includes('permissions'));

  const linkProperty = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/yandex/link`, {
        method: 'POST',
        body: JSON.stringify({ connection_uid: selectedConnectionUid, property_uid: propertyUid }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: siteYandexDoctorQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'yandex-properties'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'integration-readback'],
        }),
      ]);
    },
  });

  const saveToken = useMutation({
    mutationFn: (apiToken: string) =>
      apiFetch('/api/yandex/connections/api-token', {
        method: 'POST',
        body: JSON.stringify({ api_token: apiToken }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: yandexWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: siteYandexDoctorQueryOptions(workspaceId, siteId).queryKey,
        }),
      ]);
    },
  });

  const status: { variant: BadgeVariant; label: string } =
    doctor.isPending || connections.isPending
      ? { variant: 'neutral', label: 'Checking…' }
      : doctor.isError || connections.isError
        ? { variant: 'error', label: 'Unavailable' }
        : doctor.data?.enabled === false
          ? { variant: 'neutral', label: 'Disabled' }
          : credentialInvalid || doctor.data?.grant.status === 'reconnect_required'
            ? { variant: 'warning', label: 'Reconnect token' }
            : boundToken && doctor.data?.aggregate === 'ready'
              ? { variant: 'success', label: 'Connected' }
              : boundToken
                ? { variant: 'warning', label: 'Sync delayed' }
                : properties.isError
                  ? { variant: 'error', label: 'Unavailable' }
                  : activeConnections.length > 0
                    ? { variant: 'warning', label: 'Link host' }
                    : { variant: 'neutral', label: 'Not connected' };

  return (
    <IntegrationCard
      className="arcops-integration-card-wide"
      icon={
        <img
          src="/brand/providers/yandex.svg"
          alt=""
          className="arcops-brand-image"
          width={20}
          height={20}
        />
      }
      title="Yandex Webmaster"
      description="Yandex search queries, SQI diagnostics, and recrawl requests."
      status={status}
    >
      {doctor.isPending || connections.isPending ? (
        <div className="state">Reading the Workspace authorization and Site binding…</div>
      ) : null}
      {(doctor.isError || connections.isError) && (
        <DashboardError
          title="Yandex Webmaster readback is unavailable"
          error={doctor.error || connections.error}
          onRetry={() => {
            void doctor.refetch();
            void connections.refetch();
          }}
        />
      )}
      {doctorReadback && connectionInventory && (
        <>
          <div className="arcops-gsc-account-summary">
            <div>
              <span>Workspace Yandex connection</span>
              <strong>
                {activeConnections.length === 1
                  ? 'OAuth token connected'
                  : activeConnections.length > 1
                    ? `${activeConnections.length} OAuth tokens connected`
                    : 'Not connected'}
              </strong>
            </div>
            <IntegrationActionLink
              href={route.path('/settings/integrations/yandex-webmaster')}
              label="Manage"
            />
          </div>

          {doctorReadback.enabled && activeConnections.length === 0 && (
            <ApiKeyConnect
              id="yandex-oauth-token"
              heading="Connect a Yandex Webmaster OAuth token"
              hint="Generate a Yandex OAuth token with both webmaster:hostinfo and webmaster:verify scopes, then paste it here. Matching verified hosts bind automatically."
              helpHref="https://oauth.yandex.com/"
              helpLabel="Open Yandex OAuth"
              fieldLabel="OAuth token"
              placeholder="Yandex Webmaster OAuth token"
              pending={saveToken.isPending}
              error={saveToken.isError ? saveToken.error : null}
              onSubmit={(token) => saveToken.mutate(token)}
            />
          )}

          {doctorReadback.enabled && activeConnections.length > 0 && !boundToken && (
            <section className="arcops-gsc-link-setup" aria-labelledby="yandex-property-heading">
              {!selectedConnectionUid ? (
                <div className="arcops-gsc-link-controls">
                  <Select<string>
                    label="Yandex OAuth token"
                    value={null}
                    items={activeConnections.map((connection, index) => ({
                      value: connection.connection_uid,
                      label: `Yandex token ${index + 1}`,
                    }))}
                    onValueChange={(value) => {
                      setConnectionUid(value ?? '');
                      setPropertyUid('');
                    }}
                  />
                </div>
              ) : properties.isPending ? (
                <div className="arcops-gsc-link-heading">
                  <h3 id="yandex-property-heading">Link a Yandex host</h3>
                  <p>Finding verified hosts that match {siteDomain}…</p>
                </div>
              ) : credentialInvalid ? (
                <ApiKeyConnect
                  id="yandex-oauth-token-reconnect"
                  heading="The Yandex OAuth token is no longer valid"
                  hint="Generate a fresh Yandex OAuth token with webmaster:hostinfo and webmaster:verify scopes, then paste it here."
                  helpHref="https://oauth.yandex.com/"
                  helpLabel="Open Yandex OAuth"
                  fieldLabel="New OAuth token"
                  placeholder="Yandex Webmaster OAuth token"
                  submitLabel="Reconnect"
                  pending={saveToken.isPending}
                  error={saveToken.isError ? saveToken.error : null}
                  onSubmit={(token) => saveToken.mutate(token)}
                />
              ) : properties.isError ? (
                <DashboardError
                  title="Couldn’t reach Yandex Webmaster"
                  error={properties.error}
                  onRetry={() => void properties.refetch()}
                />
              ) : yandexMatches.length === 0 ? (
                <>
                  <div className="arcops-gsc-link-heading">
                    <h3 id="yandex-property-heading">No verified Yandex host for {siteDomain}</h3>
                    <p>Verify the site in Yandex Webmaster, then check again.</p>
                  </div>
                  <div className="arcops-gsc-link-controls">
                    <div className="arcops-gsc-zero-path">
                      <a
                        className="arcops-gsc-ext-link"
                        href="https://webmaster.yandex.com"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open Yandex Webmaster <ArrowSquareOutIcon size={13} aria-hidden="true" />
                      </a>
                    </div>
                    <div>
                      <Button
                        variant="secondary"
                        type="button"
                        loading={properties.isRefetching}
                        onClick={() => void properties.refetch()}
                      >
                        Check again
                      </Button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="arcops-gsc-link-heading">
                    <h3 id="yandex-property-heading">Link a Yandex host</h3>
                    <p>
                      {yandexMatches.length === 1
                        ? `Arcops found one verified Yandex host that matches ${siteDomain}.`
                        : 'Choose the verified Yandex host that belongs to this Site.'}
                    </p>
                  </div>
                  <div className="arcops-gsc-link-controls">
                    {yandexMatches.length === 1 ? (
                      <>
                        <div className="arcops-gsc-match-card">
                          <strong>Verified Yandex host</strong>
                          <span>Matches {siteDomain}</span>
                        </div>
                        <form
                          onSubmit={(event) => {
                            event.preventDefault();
                            linkProperty.mutate();
                          }}
                        >
                          <Button
                            variant="primary"
                            type="submit"
                            loading={linkProperty.isPending}
                            disabled={
                              !selectedConnectionUid || !propertyUid || linkProperty.isPending
                            }
                          >
                            Link host
                          </Button>
                        </form>
                      </>
                    ) : (
                      <form
                        className="arcops-gsc-property-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          linkProperty.mutate();
                        }}
                      >
                        <Select<string>
                          className="arcops-gsc-property-select"
                          label="Yandex host"
                          placeholder="Choose a verified host"
                          value={propertyUid || null}
                          items={yandexMatches.map((property, index) => ({
                            value: property.property_uid,
                            label: `${property.label} ${index + 1}`,
                          }))}
                          onValueChange={(value) => setPropertyUid(value ?? '')}
                        />
                        <Button
                          variant="primary"
                          type="submit"
                          loading={linkProperty.isPending}
                          disabled={
                            !selectedConnectionUid || !propertyUid || linkProperty.isPending
                          }
                        >
                          Link host
                        </Button>
                      </form>
                    )}
                  </div>
                </>
              )}
            </section>
          )}

          {doctorReadback.enabled && boundToken && (
            <div className="arcops-gsc-linked-property">
              <span>Linked Yandex host</span>
              <strong>Verified Yandex host</strong>
              <small>Workspace OAuth token</small>
            </div>
          )}
        </>
      )}
      {doctor.data?.enabled === false && (
        <div className="arcops-integration-summary arcops-integration-summary-message">
          <div>
            <strong>Yandex Webmaster integration is disabled in this environment</strong>
            <p>Enable YANDEX_INTEGRATION_ENABLED to connect Yandex Webmaster.</p>
          </div>
        </div>
      )}
      {linkProperty.isError && (
        <div className="arcops-integration-error" role="alert">
          {linkProperty.error.message}
        </div>
      )}
    </IntegrationCard>
  );
}
