import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Select } from '@cloudflare/kumo/components/select';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { BsBing } from 'react-icons/bs';

import { DashboardError } from '@/ui/dashboard';
import { apiFetch } from '@/ui/query-request';
import { IntegrationActionLink } from '@/ui/integration-action';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  siteBingDoctorQueryOptions,
  bingWorkspaceConnectionsQueryOptions,
} from '@/ui/query-options';

import { IntegrationCard } from './integration-card';
import { ApiKeyConnect } from './api-key-connect';

export function BingProviderPanel({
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
        <BingSiteIntegrationCard
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={siteDomain}
        />
      </div>
    </div>
  );
}

function BingSiteIntegrationCard({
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
    ...siteBingDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const connections = useQuery({
    ...bingWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const activeConnections = (connections.data?.connections ?? []).filter(
    (connection) => connection.status === 'active' && connection.auth_mode === 'api_token',
  );
  const doctorReadback = doctor.data;
  const connectionInventory = connections.data;
  const boundApiKey = Boolean(
    doctorReadback?.binding.configured &&
    doctorReadback.grant.auth_mode === 'api_token' &&
    activeConnections.some((connection) => connection.connection_uid === doctorReadback.grant_uid),
  );
  const [connectionUid, setConnectionUid] = useState('');
  const [propertyUid, setPropertyUid] = useState('');
  const selectedConnectionUid =
    connectionUid || (activeConnections.length === 1 ? activeConnections[0].connection_uid : '');

  useEffect(() => {
    if (connectionUid) return;
    const boundUid = doctor.data?.grant.auth_mode === 'api_token' ? doctor.data.grant_uid : '';
    const preferred =
      boundUid || (activeConnections.length === 1 ? activeConnections[0].connection_uid : '');
    if (preferred) setConnectionUid(preferred);
  }, [activeConnections, connectionUid, doctor.data?.grant.auth_mode, doctor.data?.grant_uid]);

  const properties = useQuery({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'bing-properties', selectedConnectionUid],
    queryFn: () =>
      apiFetch<{ properties: Array<{ property_uid: string; label: string }> }>(
        `/api/sites/${siteId}/bing/properties?connection_uid=${encodeURIComponent(selectedConnectionUid)}`,
      ),
    enabled: Boolean(doctor.data?.enabled && selectedConnectionUid && !boundApiKey),
    staleTime: 5 * 60_000,
  });

  useEffect(() => {
    const matches = properties.data?.properties ?? [];
    if (!propertyUid && matches.length === 1) setPropertyUid(matches[0].property_uid);
  }, [properties.data?.properties, propertyUid]);
  const bingMatches = properties.data?.properties ?? [];
  const credentialInvalid =
    properties.isError &&
    (properties.error.message.includes('credential is invalid') ||
      properties.error.message.includes('must be reconnected'));

  const linkProperty = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/bing/link`, {
        method: 'POST',
        body: JSON.stringify({ connection_uid: selectedConnectionUid, property_uid: propertyUid }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: siteBingDoctorQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'bing-properties'],
        }),
      ]);
    },
  });

  // Inline grant creation (S4): paste the key once on the product surface;
  // the property binding flow below continues automatically.
  const saveToken = useMutation({
    mutationFn: (apiToken: string) =>
      apiFetch('/api/bing/connections/api-token', {
        method: 'POST',
        body: JSON.stringify({ api_token: apiToken }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: bingWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: siteBingDoctorQueryOptions(workspaceId, siteId).queryKey,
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
          : credentialInvalid
            ? { variant: 'warning', label: 'Reconnect API key' }
            : boundApiKey && doctor.data?.aggregate === 'ready'
              ? { variant: 'success', label: 'Connected' }
              : boundApiKey
                ? { variant: 'warning', label: 'Sync delayed' }
                : properties.isError
                  ? { variant: 'error', label: 'Unavailable' }
                  : activeConnections.length > 0
                    ? { variant: 'warning', label: 'Link property' }
                    : { variant: 'neutral', label: 'Not connected' };
  return (
    <IntegrationCard
      className="arcops-integration-card-wide"
      icon={<BsBing className="arcops-brand-mark-bing" aria-hidden="true" />}
      title="Bing Webmaster Tools"
      description="Bing search visibility and URL submission."
      status={status}
    >
      {doctor.isPending || connections.isPending ? (
        <div className="state">Reading the Workspace authorization and Site binding…</div>
      ) : null}
      {(doctor.isError || connections.isError) && (
        <DashboardError
          title="Bing readback is unavailable"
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
              <span>Workspace Bing connection</span>
              <strong>
                {activeConnections.length === 1
                  ? 'API key connected'
                  : activeConnections.length > 1
                    ? `${activeConnections.length} API keys connected`
                    : 'Not connected'}
              </strong>
            </div>
            <IntegrationActionLink
              href={route.path('/settings/integrations/bing-webmaster')}
              label="Manage"
            />
          </div>

          {doctorReadback.enabled && activeConnections.length === 0 && (
            <ApiKeyConnect
              id="bing-api-key"
              heading="Connect a Bing API key"
              hint="Create a key in Bing Webmaster Tools under Settings → API access, then paste it here."
              helpHref="https://www.bing.com/webmasters"
              helpLabel="Open Bing Webmaster Tools"
              fieldLabel="API key"
              placeholder="Bing Webmaster API key"
              pending={saveToken.isPending}
              error={saveToken.isError ? saveToken.error : null}
              onSubmit={(token) => saveToken.mutate(token)}
            />
          )}

          {doctorReadback.enabled && activeConnections.length > 0 && !boundApiKey && (
            <section className="arcops-gsc-link-setup" aria-labelledby="bing-property-heading">
              {!selectedConnectionUid ? (
                <div className="arcops-gsc-link-controls">
                  <Select<string>
                    label="Bing API key"
                    value={null}
                    items={activeConnections.map((connection, index) => ({
                      value: connection.connection_uid,
                      label: `Bing API key ${index + 1}`,
                    }))}
                    onValueChange={(value) => {
                      setConnectionUid(value ?? '');
                      setPropertyUid('');
                    }}
                  />
                </div>
              ) : properties.isPending ? (
                <div className="arcops-gsc-link-heading">
                  <h3 id="bing-property-heading">Link a Bing site</h3>
                  <p>Finding verified properties that match {siteDomain}…</p>
                </div>
              ) : credentialInvalid ? (
                <ApiKeyConnect
                  id="bing-api-key-reconnect"
                  heading="The Bing API key is no longer valid"
                  hint="Create a fresh key in Bing Webmaster Tools under Settings → API access, then paste it here."
                  helpHref="https://www.bing.com/webmasters"
                  helpLabel="Open Bing Webmaster Tools"
                  fieldLabel="New API key"
                  placeholder="Bing Webmaster API key"
                  submitLabel="Reconnect"
                  pending={saveToken.isPending}
                  error={saveToken.isError ? saveToken.error : null}
                  onSubmit={(token) => saveToken.mutate(token)}
                />
              ) : properties.isError ? (
                <DashboardError
                  title="Couldn’t reach Bing"
                  error={properties.error}
                  onRetry={() => void properties.refetch()}
                />
              ) : bingMatches.length === 0 ? (
                <>
                  <div className="arcops-gsc-link-heading">
                    <h3 id="bing-property-heading">No verified Bing site for {siteDomain}</h3>
                    <p>Verify the site in Bing Webmaster Tools, then check again.</p>
                  </div>
                  <div className="arcops-gsc-link-controls">
                    {activeConnections.length > 1 && (
                      <Select<string>
                        label="Bing account"
                        value={connectionUid || null}
                        items={activeConnections.map((connection, index) => ({
                          value: connection.connection_uid,
                          label: `Bing API key ${index + 1}`,
                        }))}
                        onValueChange={(value) => {
                          setConnectionUid(value ?? '');
                          setPropertyUid('');
                        }}
                      />
                    )}
                    <div className="arcops-gsc-zero-path">
                      <a
                        className="arcops-gsc-ext-link"
                        href="https://www.bing.com/webmasters"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open Bing Webmaster Tools{' '}
                        <ArrowSquareOutIcon size={13} aria-hidden="true" />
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
                    <h3 id="bing-property-heading">Link a Bing site</h3>
                    <p>
                      {bingMatches.length === 1
                        ? `Arcops found one verified Bing property that matches ${siteDomain}.`
                        : 'Choose the verified Bing property that belongs to this Site. This does not change its provider permissions.'}
                    </p>
                  </div>
                  <div className="arcops-gsc-link-controls">
                    {activeConnections.length > 1 && (
                      <Select<string>
                        label="Bing account"
                        value={connectionUid || null}
                        items={activeConnections.map((connection, index) => ({
                          value: connection.connection_uid,
                          label: `Bing API key ${index + 1}`,
                        }))}
                        onValueChange={(value) => {
                          setConnectionUid(value ?? '');
                          setPropertyUid('');
                        }}
                      />
                    )}
                    {bingMatches.length === 1 ? (
                      <>
                        <div className="arcops-gsc-match-card">
                          <strong>Verified Bing property</strong>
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
                            Link property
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
                          label="Bing property"
                          placeholder="Choose a verified property"
                          value={propertyUid || null}
                          items={bingMatches.map((property, index) => ({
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
                          Link property
                        </Button>
                      </form>
                    )}
                  </div>
                </>
              )}
            </section>
          )}

          {doctorReadback.enabled && boundApiKey && (
            <div className="arcops-gsc-linked-property">
              <span>Linked Bing property</span>
              <strong>Verified Site property</strong>
              <small>Workspace API key</small>
            </div>
          )}
        </>
      )}
      {doctor.data?.enabled === false && (
        <div className="arcops-integration-summary arcops-integration-summary-message">
          <div>
            <strong>Bing integration is disabled in this environment</strong>
            <p>
              Enable the managed Bing integration before a Workspace authorization can be linked to
              this Site.
            </p>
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
