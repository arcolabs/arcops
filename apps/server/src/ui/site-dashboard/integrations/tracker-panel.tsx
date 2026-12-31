import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { InputArea } from '@cloudflare/kumo/components/input';

import { DashboardError } from '@/ui/dashboard';
import { formatRelative } from '@/ui/format';
import { apiFetch } from '@/ui/query-request';
import { IntegrationStatus } from '@/ui/integration-status';
import { ArcopsMark } from '@/ui/logo';
import { sitesQueryOptions, type SiteConfig } from '@/ui/query-options';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

import { IntegrationCard } from './integration-card';

export function TrackerProviderPanel({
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
  const queryClient = useQueryClient();
  const siteInventory = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const [trackerOrigins, setTrackerOrigins] = useState('');
  const [editingTrackerOrigins, setEditingTrackerOrigins] = useState(false);
  useEffect(() => {
    setTrackerOrigins(site.allowed_origins || '');
  }, [site]);
  const saveTrackerOrigins = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}`, {
        method: 'PUT',
        body: JSON.stringify({ allowed_origins: trackerOrigins.trim() }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
      ]);
      setEditingTrackerOrigins(false);
    },
  });
  const productAnalyticsSite = siteInventory.data?.sites.find(
    (candidate) => candidate.id === siteId,
  );
  const trackerOrigin = resolveRuntimeOrigin();
  const trackerSnippet = `<script defer src="${trackerOrigin}/t.js" data-site="${siteId}"></script>`;
  const trackerOriginsDirty = trackerOrigins.trim() !== (site.allowed_origins || '').trim();
  const explicitTrackerOrigins = trackerOrigins
    .split(/\r?\n|,/)
    .map((origin) => origin.trim())
    .filter(Boolean);
  const trackerReceiving = Boolean(productAnalyticsSite?.last_event_at);
  // The header badge and the install step must not disagree about the same fact.
  // "Verified" used to mean only "some event arrived at some point": a tracker
  // that stopped reporting months ago still read as verified while the badge
  // directly above it said "Needs attention". Both now read one state, and
  // staleness comes from the site payload's own `is_stale` rather than a second
  // rule written here.
  // The badge and the sentence beside it describe one fact, so they are derived
  // from one pair of inputs. The sentence used to assert "Landing and session
  // facts are reaching Arcops" unconditionally, which contradicted its own badge
  // whenever the tracker had never reported or had gone quiet.
  // Two cases, not three: this section only renders once something has arrived
  // (`trackerReceiving` gates it), so the sentence never has to describe "nothing
  // yet" - the install steps above are what a silent tracker sees.
  const trackerIngestionDetail = productAnalyticsSite?.is_stale
    ? 'Landing and session facts stopped arriving; the badge shows when the last one landed.'
    : 'Landing and session facts are reaching Arcops.';

  const trackerStepStatus: { variant: BadgeVariant; label: string } = !trackerReceiving
    ? { variant: 'neutral', label: 'Action needed' }
    : productAnalyticsSite?.is_stale
      ? {
          variant: 'warning',
          label: productAnalyticsSite.last_event_at
            ? `Stale · last event ${formatRelative(productAnalyticsSite.last_event_at)}`
            : 'Stale',
        }
      : { variant: 'success', label: 'Verified' };

  const trackerStatus: { variant: BadgeVariant; label: string } = siteInventory.isPending
    ? { variant: 'neutral', label: 'Checking…' }
    : siteInventory.isError
      ? { variant: 'error', label: 'Unavailable' }
      : !trackerReceiving
        ? { variant: 'neutral', label: 'Waiting for first event' }
        : productAnalyticsSite?.is_stale
          ? { variant: 'warning', label: 'Needs attention' }
          : { variant: 'success', label: 'Receiving data' };
  return (
    <div
      className={`arcops-kumo-content arcops-integration-provider-page${embedded ? ' is-embedded' : ''}`}
    >
      <div className="arcops-integration-detail">
        <IntegrationCard
          className="arcops-integration-card-wide"
          icon={<ArcopsMark className="arcops-brand-image" />}
          title="Arcops Tracker"
          description="First-party landing, session, and attribution collection when an existing analytics source does not provide that evidence."
          status={trackerStatus}
          action={
            <Button
              variant={trackerReceiving ? 'secondary' : 'primary'}
              size="sm"
              loading={siteInventory.isFetching}
              onClick={() => void siteInventory.refetch()}
            >
              Check connection
            </Button>
          }
        >
          <div className="arcops-provider-document">
            {siteInventory.isError && (
              <div className="arcops-provider-diagnostic">
                <DashboardError
                  title="Tracker status is unavailable"
                  error={siteInventory.error}
                  onRetry={() => void siteInventory.refetch()}
                />
              </div>
            )}

            {trackerReceiving && !siteInventory.isError && (
              <section className="arcops-provider-section" aria-labelledby="tracker-health-heading">
                <header className="arcops-provider-section-heading">
                  <div>
                    <h3 id="tracker-health-heading">Health</h3>
                    <p>Server-confirmed collection state for this Product.</p>
                  </div>
                </header>
                <div className="arcops-provider-detail-rows">
                  <div className="arcops-provider-detail-row">
                    <div>
                      <strong>Ingestion</strong>
                      <span>{trackerIngestionDetail}</span>
                    </div>
                    <IntegrationStatus
                      variant={trackerStatus.variant}
                      label={trackerStatus.label}
                    />
                  </div>
                  <div className="arcops-provider-detail-row">
                    <div>
                      <strong>Latest event</strong>
                      <span>{new Date(productAnalyticsSite!.last_event_at!).toLocaleString()}</span>
                    </div>
                  </div>
                </div>
              </section>
            )}

            <section className="arcops-provider-section" aria-labelledby="tracker-install-heading">
              <header className="arcops-provider-section-heading">
                <div>
                  <h3 id="tracker-install-heading">
                    {trackerReceiving ? 'Installation' : 'Complete setup'}
                  </h3>
                  <p>
                    {trackerReceiving
                      ? 'Review the installed snippet and production origin boundary.'
                      : 'Install the tracker, confirm the origin boundary, then wait for the first real event.'}
                  </p>
                </div>
              </header>
              <div className="arcops-provider-setup-list">
                <article className="arcops-provider-setup-step">
                  <span className="arcops-provider-step-index" aria-hidden="true">
                    1
                  </span>
                  <div className="arcops-provider-step-copy">
                    <strong>Install the hosted tracker</strong>
                    <span>
                      Add this to capture first-party pageviews, acquisition sessions, and custom
                      events.
                    </span>
                  </div>
                  <IntegrationStatus
                    variant={trackerStepStatus.variant}
                    label={trackerStepStatus.label}
                  />
                  <div className="arcops-provider-code-surface">
                    <span>Hosted snippet</span>
                    <ClipboardText
                      text={trackerSnippet}
                      size="sm"
                      tooltip={{ text: 'Copy tracking snippet', copiedText: 'Snippet copied' }}
                    />
                  </div>
                </article>

                <article className="arcops-provider-setup-step">
                  <span className="arcops-provider-step-index" aria-hidden="true">
                    2
                  </span>
                  <div className="arcops-provider-step-copy">
                    <strong>Allow production origins</strong>
                    <span>
                      {explicitTrackerOrigins.length
                        ? explicitTrackerOrigins.join(' · ')
                        : `Domain default: https://${site.domain} and https://www.${site.domain}`}
                    </span>
                  </div>
                  <div className="arcops-provider-step-action">
                    <IntegrationStatus
                      variant="success"
                      label={explicitTrackerOrigins.length ? 'Configured' : 'Domain default'}
                    />
                    {!editingTrackerOrigins && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setEditingTrackerOrigins(true)}
                      >
                        Edit
                      </Button>
                    )}
                  </div>
                  {editingTrackerOrigins && (
                    <form
                      className="arcops-provider-inline-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (trackerOriginsDirty) saveTrackerOrigins.mutate();
                      }}
                    >
                      <InputArea
                        label="Allowed origins"
                        description="Enter one complete origin per line. Leave empty to allow the Product domain and its www subdomain."
                        value={trackerOrigins}
                        placeholder={`https://${site.domain}`}
                        autoResize
                        minRows={3}
                        maxRows={7}
                        onValueChange={setTrackerOrigins}
                      />
                      <div className="arcops-provider-inline-actions">
                        <Button
                          variant="secondary"
                          type="button"
                          disabled={saveTrackerOrigins.isPending}
                          onClick={() => {
                            setTrackerOrigins(site.allowed_origins || '');
                            setEditingTrackerOrigins(false);
                            saveTrackerOrigins.reset();
                          }}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="primary"
                          type="submit"
                          loading={saveTrackerOrigins.isPending}
                          disabled={!trackerOriginsDirty || saveTrackerOrigins.isPending}
                        >
                          Save origins
                        </Button>
                      </div>
                      {saveTrackerOrigins.isError && (
                        <div className="form-error" role="alert">
                          {saveTrackerOrigins.error.message}
                        </div>
                      )}
                    </form>
                  )}
                </article>

                {!trackerReceiving && (
                  <article className="arcops-provider-setup-step">
                    <span className="arcops-provider-step-index" aria-hidden="true">
                      3
                    </span>
                    <div className="arcops-provider-step-copy">
                      <strong>Receive the first event</strong>
                      <span>
                        Visit the production Product after installation, then check the connection
                        again.
                      </span>
                    </div>
                    <IntegrationStatus variant="neutral" label="Waiting" />
                  </article>
                )}
              </div>
            </section>

            <section
              className="arcops-provider-section"
              aria-labelledby="tracker-ownership-heading"
            >
              <header className="arcops-provider-section-heading">
                <div>
                  <h3 id="tracker-ownership-heading">Data ownership</h3>
                  <p>
                    Assign each fact family to one source so Arcops does not count the same behavior
                    twice.
                  </p>
                </div>
              </header>
              <dl className="arcops-provider-ownership-list">
                <div>
                  <dt>Acquisition sessions</dt>
                  <dd>Arcops Tracker</dd>
                </div>
                <div>
                  <dt>Custom product events</dt>
                  <dd>Arcops Tracker or Server Events API</dd>
                </div>
              </dl>
            </section>

            <section className="arcops-provider-section" aria-labelledby="tracker-advanced-heading">
              <header className="arcops-provider-section-heading">
                <div>
                  <h3 id="tracker-advanced-heading">Advanced</h3>
                  <p>Current delivery and identity boundaries for diagnostics.</p>
                </div>
              </header>
              <dl className="arcops-provider-ownership-list">
                <div>
                  <dt>Delivery</dt>
                  <dd>Hosted first-party script</dd>
                </div>
                <div>
                  <dt>Collector</dt>
                  <dd>
                    <code>/api/collect</code>
                  </dd>
                </div>
                <div>
                  <dt>Browser identity</dt>
                  <dd>Untrusted analytics claims; trusted server identity remains authoritative</dd>
                </div>
              </dl>
            </section>
          </div>
        </IntegrationCard>
      </div>
    </div>
  );
}
