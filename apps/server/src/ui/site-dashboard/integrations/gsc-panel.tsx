import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { SiGooglesearchconsole } from 'react-icons/si';

import { DashboardError } from '@/ui/dashboard';
import { apiFetch } from '@/ui/query-request';
import { IntegrationActionLink } from '@/ui/integration-action';
import { ConnectorConsentDialog, gscConsentContent } from '@/ui/connector-consent-dialog';
import { openConnectorPopup, subscribeConnectorCompletion } from '@/ui/connector-popup';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  siteGscQueryOptions,
  siteGscDoctorQueryOptions,
  siteGscPropertiesQueryOptions,
  gscWorkspaceConnectionsQueryOptions,
  type GscSiteProperty,
  type SiteConfig,
} from '@/ui/query-options';

import { encodeGooglePropertyOptionValue } from '../multi-workspace-oauth-state';
import { IntegrationCard } from './integration-card';

function describeGscProperty(
  property: Pick<GscSiteProperty, 'siteUrl'> & Partial<Pick<GscSiteProperty, 'permissionLevel'>>,
) {
  const isDomainProperty = property.siteUrl.startsWith('sc-domain:');
  const name = isDomainProperty ? property.siteUrl.slice('sc-domain:'.length) : property.siteUrl;
  const permission =
    {
      siteOwner: 'Owner access',
      siteFullUser: 'Full access',
      siteRestrictedUser: 'Restricted access',
      siteUnverifiedUser: 'Unverified access',
    }[property.permissionLevel ?? ''] ?? 'Access available';

  return {
    name,
    type: isDomainProperty ? 'Domain property' : 'URL-prefix property',
    permission,
  };
}

export function GscProviderPanel({
  workspaceId,
  siteId,
  site,
  embedded = false,
}: {
  workspaceId: string;
  siteId: number;
  site: SiteConfig;
  embedded?: boolean;
}) {
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const gsc = useQuery({
    ...siteGscQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const gscDoctor = useQuery({
    ...siteGscDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const [gscProperty, setGscProperty] = useState('');
  const [consentOpen, setConsentOpen] = useState(false);
  const [awaitingAuth, setAwaitingAuth] = useState(false);
  const [gscOauthNotice, setGscOauthNotice] = useState<{
    connected: boolean;
    error: string | null;
  }>({
    connected: false,
    error: null,
  });
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get('gsc_connected') === '1';
    const error = params.get('gsc_error') || params.get('error');
    setGscOauthNotice({ connected, error });
    if (!connected && !error) return;
    params.delete('gsc_connected');
    params.delete('gsc_error');
    params.delete('error');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
    );
    // The callback landed inside the OAuth popup: the original tab polls and
    // advances on its own, so this window can close itself.
    if (connected && window.opener) window.close();
  }, []);
  const gscConnections = useQuery({
    ...gscWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
    refetchInterval: awaitingAuth ? 3_000 : false,
  });
  const workspaceConnections = (gscConnections.data?.connections ?? []).filter(
    (c) => c.status !== 'disconnected',
  );
  const activeGscConnection = workspaceConnections.find((c) => c.status === 'active');
  const gscWorkspaceConnection = activeGscConnection ?? workspaceConnections[0];
  const gscReauthorizationRequired =
    gscDoctor.data?.grant_status === 'reconnect_required' ||
    (!activeGscConnection && workspaceConnections.some((c) => c.status === 'reconnect_required'));
  const reconnectConnectionUid =
    gscDoctor.data?.grant_status === 'reconnect_required' && gscDoctor.data?.grant_uid
      ? gscDoctor.data.grant_uid
      : !activeGscConnection
        ? workspaceConnections.find((c) => c.status === 'reconnect_required')?.connection_uid
        : undefined;
  const gscWorkspaceAuthorized = Boolean(activeGscConnection || gsc.data?.googleConnected);
  const gscAuthorizationPending = gscConnections.isPending && !gsc.data?.googleConnected;
  const properties = useQuery({
    ...siteGscPropertiesQueryOptions(workspaceId, siteId),
    enabled: Boolean(gscWorkspaceAuthorized && !gsc.data?.linked),
    staleTime: 5 * 60_000,
  });
  useEffect(() => {
    if (gscProperty) return;
    const matchingProperties = properties.data?.properties ?? [];
    if (matchingProperties.length === 0) return;
    // A domain property covers every subdomain and protocol, so it is the
    // safer default when several properties match the site domain.
    const preferred =
      matchingProperties.find((property) => property.siteUrl.startsWith('sc-domain:')) ??
      matchingProperties[0];
    setGscProperty(encodeGooglePropertyOptionValue(preferred.siteUrl, preferred.connection_uid));
  }, [gscProperty, properties.data?.properties]);
  const selectedMatch = (properties.data?.properties ?? []).find(
    (property) =>
      encodeGooglePropertyOptionValue(property.siteUrl, property.connection_uid) === gscProperty,
  );
  const linkProperty = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/gsc/link`, {
        method: 'POST',
        body: JSON.stringify({
          property: selectedMatch?.siteUrl ?? gscProperty,
          ...(selectedMatch?.connection_id != null
            ? { connection_id: selectedMatch.connection_id }
            : {}),
          ...(selectedMatch?.connection_uid
            ? { connection_uid: selectedMatch.connection_uid }
            : {}),
        }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc-doctor'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'gsc-connections'],
        }),
      ]);
    },
  });
  const gscMatches = properties.data?.properties ?? [];
  const sortedGscMatches = [...gscMatches].sort(
    (left, right) =>
      Number(right.siteUrl.startsWith('sc-domain:')) -
      Number(left.siteUrl.startsWith('sc-domain:')),
  );
  const gscGoogleEmail =
    workspaceConnections
      .map((c) => c.google_email)
      .filter(Boolean)
      .join(', ') ||
    gsc.data?.googleEmail ||
    '';
  const connect = useMutation({
    mutationFn: (connectionUid?: string) =>
      apiFetch<{ url: string }>('/api/gsc/connections/connect', {
        method: 'POST',
        body: JSON.stringify({
          site_id: siteId,
          ...(connectionUid ? { connection_uid: connectionUid } : {}),
        }),
      }),
    onSuccess: ({ url }) => {
      setAwaitingAuth(true);
      openConnectorPopup(url, 'arcops-gsc-oauth', {
        onClosed: () => {
          void gscConnections.refetch();
          void gsc.refetch();
          void gscDoctor.refetch();
          void properties.refetch();
        },
      });
    },
  });
  useEffect(() => {
    return subscribeConnectorCompletion((event) => {
      if (event.provider !== 'gsc') return;
      void gscConnections.refetch();
      void gsc.refetch();
      void gscDoctor.refetch();
      void properties.refetch();
    });
  }, [gsc, gscConnections, gscDoctor, properties]);
  useEffect(() => {
    // The popup completed the OAuth grant: stop polling; the property
    // auto-match flow below takes over. Completion is the workspace-level
    // active connection because that is the query being polled.
    if (awaitingAuth && activeGscConnection) setAwaitingAuth(false);
  }, [awaitingAuth, activeGscConnection]);
  const gscSyncCheck = gscDoctor.data?.checks.find((check) => check.code === 'sync_freshness');
  const gscCredentialIssue = gscReauthorizationRequired;
  const gscReadiness =
    gscAuthorizationPending || gsc.isPending || gscDoctor.isPending
      ? 'checking'
      : gsc.isError || gscDoctor.isError || gscConnections.isError
        ? 'unavailable'
        : gscCredentialIssue
          ? 'reconnect_required'
          : !gsc.data?.linked
            ? gscWorkspaceAuthorized
              ? 'select_property'
              : 'not_connected'
            : gscSyncCheck?.status !== 'pass'
              ? 'sync_pending'
              : 'ready';
  const gscBadge: { variant: BadgeVariant; label: string } =
    gscReadiness === 'checking'
      ? { variant: 'neutral', label: 'Checking…' }
      : gscReadiness === 'unavailable'
        ? { variant: 'error', label: 'Unavailable' }
        : gscReadiness === 'reconnect_required'
          ? { variant: 'warning', label: 'Reconnect required' }
          : gscReadiness === 'ready'
            ? { variant: 'success', label: 'Connected' }
            : gscReadiness === 'sync_pending'
              ? { variant: 'warning', label: 'Sync delayed' }
              : gscReadiness === 'select_property'
                ? { variant: 'warning', label: 'Link property' }
                : { variant: 'neutral', label: 'Not connected' };
  return (
    <div
      className={`arcops-kumo-content arcops-integration-provider-page${embedded ? ' is-embedded' : ''}`}
    >
      <div className="arcops-integration-detail">
        <IntegrationCard
          className="arcops-integration-card-wide arcops-gsc-integration-card"
          icon={<SiGooglesearchconsole className="arcops-brand-mark-google" aria-hidden="true" />}
          title="Google Search Console"
          description="Organic search performance, keyword movement, and content opportunities."
          status={gscBadge}
        >
          {gsc.isError || gscDoctor.isError ? (
            <DashboardError
              title="Search Console status is unavailable"
              error={gsc.error || gscDoctor.error}
              onRetry={() => {
                void gsc.refetch();
                void gscDoctor.refetch();
              }}
            />
          ) : (
            <>
              {gscOauthNotice.error && (
                <div className="arcops-integration-error" role="alert">
                  {gscOauthNotice.error}
                </div>
              )}
              <div className="arcops-gsc-account-summary">
                <div>
                  <span>
                    {workspaceConnections.length > 1
                      ? 'Workspace Google accounts'
                      : 'Workspace Google account'}
                  </span>
                  <strong>
                    {gscAuthorizationPending
                      ? 'Checking Workspace authorization…'
                      : gscGoogleEmail ||
                        (gscWorkspaceAuthorized ? 'Connected account' : 'Not connected')}
                  </strong>
                </div>
                <div className="arcops-gsc-account-actions">
                  {(!gscWorkspaceAuthorized || gscReauthorizationRequired) &&
                    !gscAuthorizationPending && (
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        loading={connect.isPending}
                        onClick={() => setConsentOpen(true)}
                      >
                        {gscReauthorizationRequired ? 'Reconnect Google' : 'Connect Google'}
                      </Button>
                    )}
                  <IntegrationActionLink
                    href={route.path('/settings/integrations/google-search-console')}
                    label="Manage"
                  />
                </div>
              </div>
              {gscOauthNotice.connected && !gsc.data?.linked && (
                <div className="arcops-gsc-inline-notice" role="status">
                  Google authorization completed. Link the matching property for this Site.
                </div>
              )}
              {gscWorkspaceAuthorized && !gsc.data?.linked && (
                <section className="arcops-gsc-link-setup" aria-labelledby="gsc-property-heading">
                  {properties.isPending ? (
                    <div className="arcops-gsc-link-heading">
                      <h3 id="gsc-property-heading">Link a Search Console property</h3>
                      <p>Finding properties that match {site.domain}…</p>
                    </div>
                  ) : gscMatches.length === 0 ? (
                    <>
                      <div className="arcops-gsc-link-heading">
                        <h3 id="gsc-property-heading">
                          No Search Console property for {site.domain}
                        </h3>
                        <p>
                          {gscGoogleEmail ? (
                            <>
                              <strong>{gscGoogleEmail}</strong> has no verified property for{' '}
                              {site.domain}.
                            </>
                          ) : (
                            <>
                              The connected Google account has no verified property for{' '}
                              {site.domain}.
                            </>
                          )}
                        </p>
                      </div>
                      <div className="arcops-gsc-link-controls">
                        <div className="arcops-gsc-zero-path">
                          <strong>Verify {site.domain} in Search Console</strong>
                          <span>Then return here and check again.</span>
                          <a
                            className="arcops-gsc-ext-link"
                            href="https://search.google.com/search-console"
                            target="_blank"
                            rel="noreferrer"
                          >
                            Open Search Console <ArrowSquareOutIcon size={13} aria-hidden="true" />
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
                        <h3 id="gsc-property-heading">Link a Search Console property</h3>
                        <p>
                          {gscMatches.length === 1
                            ? `Arcops found one property that matches ${site.domain}.`
                            : `Arcops found ${gscMatches.length} properties that match ${site.domain}. Choose which one belongs to this Site.`}
                        </p>
                      </div>
                      <div className="arcops-gsc-link-controls">
                        {gscMatches.length === 1 ? (
                          <div className="arcops-gsc-match-card">
                            <strong>{describeGscProperty(gscMatches[0]).name}</strong>
                            <span>
                              {[
                                gscMatches[0].google_email,
                                describeGscProperty(gscMatches[0]).type,
                                describeGscProperty(gscMatches[0]).permission,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>
                        ) : (
                          <div
                            className="arcops-gsc-choice-list"
                            role="radiogroup"
                            aria-label="Matching Search Console properties"
                          >
                            {sortedGscMatches.map((property) => {
                              const description = describeGscProperty(property);
                              const isDomainProperty = property.siteUrl.startsWith('sc-domain:');
                              const optionValue = encodeGooglePropertyOptionValue(
                                property.siteUrl,
                                property.connection_uid,
                              );
                              const selected = gscProperty === optionValue;
                              return (
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={selected}
                                  className={`arcops-gsc-choice${selected ? ' is-selected' : ''}`}
                                  key={optionValue}
                                  onClick={() => setGscProperty(optionValue)}
                                  disabled={linkProperty.isPending}
                                >
                                  <span className="arcops-gsc-choice-radio" aria-hidden="true" />
                                  <span className="arcops-gsc-choice-copy">
                                    <strong>
                                      {description.name}
                                      {isDomainProperty && (
                                        <em className="arcops-gsc-choice-badge">Recommended</em>
                                      )}
                                    </strong>
                                    <small>
                                      {property.google_email ? `${property.google_email} · ` : ''}
                                      {isDomainProperty
                                        ? 'Domain property · Covers all subdomains and protocols'
                                        : 'URL-prefix property · Covers only this exact prefix'}
                                    </small>
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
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
                            disabled={!gscProperty || linkProperty.isPending}
                          >
                            Link property
                          </Button>
                        </form>
                        <p className="arcops-gsc-link-note">
                          This links the property to {site.name} without changing its Google
                          permissions.
                        </p>
                      </div>
                    </>
                  )}
                </section>
              )}
              {gsc.data?.linked && gsc.data.link && (
                <div className="arcops-gsc-linked-property">
                  <span>Linked property</span>
                  <strong>{describeGscProperty({ siteUrl: gsc.data.link.property }).name}</strong>
                  <small>
                    {[
                      gsc.data.googleEmail,
                      describeGscProperty({ siteUrl: gsc.data.link.property }).type,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </div>
              )}
              {(gscConnections.isError ||
                properties.isError ||
                linkProperty.isError ||
                connect.isError) && (
                <div className="arcops-integration-error" role="alert">
                  {gscConnections.error?.message ||
                    properties.error?.message ||
                    linkProperty.error?.message ||
                    connect.error?.message}
                </div>
              )}
              <ConnectorConsentDialog
                icon={
                  <SiGooglesearchconsole className="arcops-brand-mark-google" aria-hidden="true" />
                }
                open={consentOpen}
                pending={connect.isPending}
                content={gscConsentContent(
                  'To show real queries, pages, and indexing for this website, Arcops reads its Search Console data.',
                )}
                onOpenChange={setConsentOpen}
                onContinue={() => {
                  setConsentOpen(false);
                  connect.mutate(gscReauthorizationRequired ? reconnectConnectionUid : undefined);
                }}
              />
            </>
          )}
        </IntegrationCard>
      </div>
    </div>
  );
}
