import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Select } from '@cloudflare/kumo/components/select';
import { Table } from '@cloudflare/kumo/components/table';
import { GlobeIcon, PaperPlaneTiltIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { SiSlack } from 'react-icons/si';

import { DashboardError } from '@/ui/dashboard';
import { ProviderDetailHeader } from '@/ui/provider-detail';
import {
  eventDeliveriesQueryOptions,
  eventDestinationsQueryOptions,
  sitesQueryOptions,
  type EventDestination,
  type EventDestinationTransport,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { SettingsDialog } from '@/ui/workspace-settings';

const EVENT_OPTIONS = [
  { value: 'payments.charge.succeeded', label: '💰 Payment charge succeeded' },
  { value: 'payments.refund.created', label: '↩️ Payment refund created' },
  { value: 'payments.dispute.created', label: '🚨 Payment dispute created' },
  { value: 'revenue.anomaly', label: '⚠️ Revenue anomaly detected' },
  { value: 'product.user.created', label: '👤 New user signup identified' },
  { value: 'inbox.message.received', label: '📬 Inbound customer email received' },
  { value: 'inbox.draft.ready', label: '📝 Agent reply draft ready for review' },
  { value: 'ops.issue.opened', label: '🛠️ Operational issue opened' },
  { value: 'integration.health.changed', label: 'Integration health changed' },
] as const;

const TRANSPORT_OPTIONS: Array<{ value: EventDestinationTransport; label: string }> = [
  { value: 'webhook', label: 'Webhook' },
  { value: 'lark', label: 'Lark' },
  { value: 'slack', label: 'Slack' },
];

export function EventDeliverySettings({
  workspaceId,
  currentRole,
  transport,
}: {
  workspaceId: string;
  currentRole: string;
  transport: EventDestinationTransport;
}) {
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [editTarget, setEditTarget] = useState<EventDestination | null>(null);
  const [activityTarget, setActivityTarget] = useState<EventDestination | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EventDestination | null>(null);
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const destinations = useQuery(eventDestinationsQueryOptions(workspaceId));
  const sites = useQuery(sitesQueryOptions(workspaceId, false));
  const rows = (destinations.data?.endpoints ?? []).filter((row) => row.transport === transport);
  const active = rows.filter((row) => row.status === 'active').length;
  const attention = rows.filter(
    (row) => row.status === 'auto_disabled' || row.consecutive_failures > 0,
  ).length;
  const coveredProducts = new Set(rows.flatMap((row) => row.site_filter ?? [])).size;
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
    });
  const providerLabel =
    TRANSPORT_OPTIONS.find((item) => item.value === transport)?.label ?? 'Webhook';
  const providerIcon =
    transport === 'slack' ? (
      <SiSlack className="arcops-brand-mark-slack" aria-hidden="true" />
    ) : transport === 'lark' ? (
      <img className="arcops-brand-image" src="/brands/lark.png" alt="" aria-hidden="true" />
    ) : (
      <GlobeIcon className="arcops-brand-mark-webhook" aria-hidden="true" />
    );
  const providerStatus = destinations.isPending
    ? { variant: 'neutral' as const, label: 'Checking…' }
    : destinations.isError
      ? { variant: 'error' as const, label: 'Unavailable' }
      : attention > 0
        ? { variant: 'warning' as const, label: 'Needs attention' }
        : active > 0
          ? { variant: 'success' as const, label: 'Connected' }
          : { variant: 'neutral' as const, label: 'Not connected' };
  const setStatus = useMutation({
    mutationFn: ({
      endpoint,
      status,
    }: {
      endpoint: EventDestination;
      status: 'active' | 'disabled';
    }) =>
      apiFetch(`/api/webhook-endpoints/${encodeURIComponent(endpoint.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }),
    onSuccess: refresh,
  });
  const test = useMutation({
    mutationFn: (endpoint: EventDestination) =>
      apiFetch<{ outcome: string }>(
        `/api/webhook-endpoints/${encodeURIComponent(endpoint.id)}/test`,
        { method: 'POST' },
      ),
    onSuccess: async (_result, endpoint) => {
      await Promise.all([
        refresh(),
        queryClient.invalidateQueries({
          queryKey: eventDeliveriesQueryOptions(workspaceId, endpoint.id).queryKey,
        }),
      ]);
    },
  });
  const remove = useMutation({
    mutationFn: (endpoint: EventDestination) =>
      apiFetch(`/api/webhook-endpoints/${encodeURIComponent(endpoint.id)}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setDeleteTarget(null);
      await refresh();
    },
  });

  return (
    <div className="settings-dashboard arcops-workspace-provider-page">
      <ProviderDetailHeader
        icon={providerIcon}
        title={providerLabel}
        description={`Route deterministic workspace events to ${providerLabel} destinations.`}
        status={providerStatus}
        headingLevel={1}
        action={
          canManage ? (
            <Button variant="primary" icon={PlusIcon} onClick={() => setShowCreate(true)}>
              Add destination
            </Button>
          ) : undefined
        }
      />
      <dl className="arcops-integration-overview-summary">
        <div>
          <dt>Destinations</dt>
          <dd>{destinations.isPending || destinations.isError ? '—' : rows.length}</dd>
        </div>
        <div>
          <dt>Active</dt>
          <dd>{destinations.isPending || destinations.isError ? '—' : active}</dd>
        </div>
        <div>
          <dt>Product filters</dt>
          <dd>{destinations.isPending || destinations.isError ? '—' : coveredProducts}</dd>
        </div>
        <div>
          <dt>Needs attention</dt>
          <dd>{destinations.isPending || destinations.isError ? '—' : attention}</dd>
        </div>
      </dl>

      <LayerCard className="arcops-integration-inventory" render={<section />}>
        <header className="arcops-integration-inventory-head arcops-event-delivery-head">
          <div>
            <h2>{providerLabel} destinations</h2>
            <p>
              Add multiple destinations when separate teams or product scopes need independent
              routes.
            </p>
          </div>
        </header>
        {!canManage && (
          <div className="arcops-members-access-note">
            Only Workspace owners and admins can change delivery destinations.
          </div>
        )}
        {destinations.isPending && (
          <div className="state arcops-event-delivery-state">Loading destinations…</div>
        )}
        {destinations.isError && (
          <div className="arcops-event-delivery-state">
            <DashboardError
              title="Delivery destinations are unavailable"
              error={destinations.error}
              onRetry={() => void destinations.refetch()}
            />
          </div>
        )}
        {!destinations.isPending && !destinations.isError && rows.length === 0 && (
          <div className="state settings-empty arcops-event-delivery-empty">
            <PaperPlaneTiltIcon aria-hidden="true" />
            <div>
              <strong>No delivery destinations</strong>
              <span>Add a destination to route operational events outside Arcops.</span>
            </div>
          </div>
        )}
        {rows.length > 0 && (
          <div className="arcops-integration-inventory-table arcops-event-delivery-table">
            <Table aria-label="Event delivery destinations">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Destination</Table.Head>
                  <Table.Head>Events</Table.Head>
                  <Table.Head>Product scope</Table.Head>
                  <Table.Head>Status</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {rows.map((row) => {
                  const state = destinationStatus(row);
                  return (
                    <Table.Row key={row.id}>
                      <Table.Cell>
                        <DestinationIdentity destination={row} />
                      </Table.Cell>
                      <Table.Cell>{eventSummary(row.enabled_events)}</Table.Cell>
                      <Table.Cell>{scopeSummary(row.site_filter, sites.data?.sites)}</Table.Cell>
                      <Table.Cell>
                        <Badge variant={state.variant} appearance="dot">
                          {state.label}
                        </Badge>
                      </Table.Cell>
                      <Table.Cell>
                        <div className="arcops-event-delivery-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setActivityTarget(row)}
                          >
                            Activity
                          </Button>
                          {canManage && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setEditTarget(row)}
                            >
                              Manage
                            </Button>
                          )}
                          {canManage && (
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={test.isPending && test.variables?.id === row.id}
                              disabled={row.status !== 'active'}
                              onClick={() => test.mutate(row)}
                            >
                              Test
                            </Button>
                          )}
                          {canManage && (
                            <Button
                              variant="ghost"
                              size="sm"
                              loading={
                                setStatus.isPending && setStatus.variables?.endpoint.id === row.id
                              }
                              onClick={() =>
                                setStatus.mutate({
                                  endpoint: row,
                                  status: row.status === 'active' ? 'disabled' : 'active',
                                })
                              }
                            >
                              {row.status === 'active' ? 'Disable' : 'Enable'}
                            </Button>
                          )}
                          {canManage && (
                            <Button
                              variant="ghost"
                              shape="square"
                              size="sm"
                              icon={TrashIcon}
                              aria-label={`Delete ${row.name}`}
                              onClick={() => setDeleteTarget(row)}
                            />
                          )}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>

      <div className="arcops-email-scope-note">
        Destinations belong to the Workspace. Product filters only narrow which product-scoped
        events reach a destination; Workspace-level events are delivered only to unfiltered
        destinations.
      </div>

      {showCreate && (
        <CreateDestinationDialog
          workspaceId={workspaceId}
          transport={transport}
          sites={sites.data?.sites ?? []}
          onClose={() => setShowCreate(false)}
        />
      )}
      {editTarget && (
        <EditDestinationDialog
          workspaceId={workspaceId}
          destination={editTarget}
          sites={sites.data?.sites ?? []}
          onClose={() => setEditTarget(null)}
        />
      )}
      {activityTarget && (
        <DestinationActivityDialog
          workspaceId={workspaceId}
          destination={activityTarget}
          onClose={() => setActivityTarget(null)}
        />
      )}
      {deleteTarget && (
        <SettingsDialog
          title="Delete destination"
          onClose={() => !remove.isPending && setDeleteTarget(null)}
        >
          <div className="settings-confirm">
            <p>
              <strong>{deleteTarget.name}</strong> will stop receiving events immediately. Its
              delivery history is removed with the destination.
            </p>
            {remove.isError && <div className="form-error">{remove.error.message}</div>}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                onClick={() => setDeleteTarget(null)}
                disabled={remove.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={remove.isPending}
                onClick={() => remove.mutate(deleteTarget)}
              >
                Delete destination
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}

function EditDestinationDialog({
  workspaceId,
  destination,
  sites,
  onClose,
}: {
  workspaceId: string;
  destination: EventDestination;
  sites: Array<{ id: number; name: string; domain: string }>;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(destination.name);
  const [events, setEvents] = useState<string[]>(destination.enabled_events);
  const [scope, setScope] = useState<'all' | 'selected'>(
    destination.site_filter == null ? 'all' : 'selected',
  );
  const [siteIds, setSiteIds] = useState<string[]>((destination.site_filter ?? []).map(String));
  const update = useMutation({
    mutationFn: () =>
      apiFetch(`/api/webhook-endpoints/${encodeURIComponent(destination.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: name.trim(),
          enabled_events: events,
          site_filter: scope === 'all' ? null : siteIds.map(Number),
        }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
      });
      onClose();
    },
  });
  const valid = name.trim() && events.length > 0 && (scope === 'all' || siteIds.length > 0);
  return (
    <SettingsDialog
      className="arcops-event-destination-dialog"
      title="Manage delivery destination"
      onClose={onClose}
    >
      <form
        className="settings-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) update.mutate();
        }}
      >
        <div className="arcops-event-destination-summary">
          <DestinationIdentity destination={destination} />
          <span>
            Destination URLs stay encrypted and are never returned to the browser. Recreate the
            destination to change its URL or provider credential.
          </span>
        </div>
        <Input
          label="Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={100}
        />
        <Checkbox.Group
          legend="Events"
          value={events}
          onValueChange={setEvents}
          className="arcops-event-checkboxes"
        >
          {EVENT_OPTIONS.map((option) => (
            <Checkbox.Item key={option.value} value={option.value} label={option.label} />
          ))}
        </Checkbox.Group>
        <Select<'all' | 'selected'>
          label="Product scope"
          value={scope}
          items={[
            { value: 'all', label: 'All products and Workspace events' },
            { value: 'selected', label: 'Selected products only' },
          ]}
          onValueChange={(value) => value && setScope(value)}
        />
        {scope === 'selected' && (
          <Checkbox.Group
            legend="Products"
            value={siteIds}
            onValueChange={setSiteIds}
            className="arcops-event-checkboxes"
          >
            {sites.map((site) => (
              <Checkbox.Item
                key={site.id}
                value={String(site.id)}
                label={`${site.name} · ${site.domain}`}
              />
            ))}
          </Checkbox.Group>
        )}
        {update.isError && <div className="form-error">{update.error.message}</div>}
        <div className="settings-dialog-actions arcops-event-destination-actions">
          <Button variant="secondary" type="button" onClick={onClose} disabled={update.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            loading={update.isPending}
            disabled={!valid || update.isPending}
          >
            Save changes
          </Button>
        </div>
      </form>
    </SettingsDialog>
  );
}

function CreateDestinationDialog({
  workspaceId,
  transport,
  sites,
  onClose,
}: {
  workspaceId: string;
  transport: EventDestinationTransport;
  sites: Array<{ id: number; name: string; domain: string }>;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<string[]>([
    'payments.charge.succeeded',
    'payments.refund.created',
    'payments.dispute.created',
    'revenue.anomaly',
    'product.user.created',
    'inbox.message.received',
    'inbox.draft.ready',
    'ops.issue.opened',
  ]);
  const [scope, setScope] = useState<'all' | 'selected'>('all');
  const [siteIds, setSiteIds] = useState<string[]>([]);
  const [webhookSecret, setWebhookSecret] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () =>
      apiFetch<{ secret?: string }>('/api/webhook-endpoints', {
        method: 'POST',
        body: JSON.stringify({
          transport,
          name: name.trim(),
          url: url.trim(),
          ...(transport === 'lark' && secret.trim() ? { secret: secret.trim() } : {}),
          enabled_events: events,
          site_filter: scope === 'all' ? null : siteIds.map(Number),
        }),
      }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({
        queryKey: eventDestinationsQueryOptions(workspaceId).queryKey,
      });
      if (result.secret) setWebhookSecret(result.secret);
      else onClose();
    },
  });
  const valid =
    name.trim() && url.trim() && events.length > 0 && (scope === 'all' || siteIds.length > 0);

  if (webhookSecret) {
    return (
      <SettingsDialog title="Save signing secret" onClose={onClose}>
        <div className="api-key-reveal">
          <p className="settings-dialog-copy">
            Arcops shows this signing secret once. Store it in the receiving service and verify
            every webhook signature.
          </p>
          <code>{webhookSecret}</code>
          <div className="settings-dialog-actions">
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      </SettingsDialog>
    );
  }

  return (
    <SettingsDialog
      className="arcops-event-destination-dialog"
      title="Add delivery destination"
      onClose={onClose}
    >
      <form
        className="settings-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) create.mutate();
        }}
      >
        <Input
          label="Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={
            transport === 'webhook'
              ? 'Operations webhook'
              : transport === 'lark'
                ? 'Growth team Lark'
                : 'Revenue alerts Slack'
          }
          maxLength={100}
        />
        <Input
          label={transport === 'webhook' ? 'Endpoint URL' : 'Incoming webhook URL'}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="https://"
          inputMode="url"
        />
        {transport === 'lark' && (
          <Input
            label="Signing secret (optional)"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            type="password"
            description="Use this when signature verification is enabled for the Lark custom bot."
          />
        )}
        <Checkbox.Group
          legend="Events"
          value={events}
          onValueChange={setEvents}
          className="arcops-event-checkboxes"
        >
          {EVENT_OPTIONS.map((option) => (
            <Checkbox.Item key={option.value} value={option.value} label={option.label} />
          ))}
        </Checkbox.Group>
        <Select<'all' | 'selected'>
          label="Product scope"
          value={scope}
          items={[
            { value: 'all', label: 'All products and Workspace events' },
            { value: 'selected', label: 'Selected products only' },
          ]}
          onValueChange={(value) => value && setScope(value)}
        />
        {scope === 'selected' && (
          <Checkbox.Group
            legend="Products"
            value={siteIds}
            onValueChange={setSiteIds}
            className="arcops-event-checkboxes"
          >
            {sites.map((site) => (
              <Checkbox.Item
                key={site.id}
                value={String(site.id)}
                label={`${site.name} · ${site.domain}`}
              />
            ))}
          </Checkbox.Group>
        )}
        {create.isError && <div className="form-error">{create.error.message}</div>}
        <div className="settings-dialog-actions arcops-event-destination-actions">
          <Button variant="secondary" type="button" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            loading={create.isPending}
            disabled={!valid || create.isPending}
          >
            Add destination
          </Button>
        </div>
      </form>
    </SettingsDialog>
  );
}

function DestinationActivityDialog({
  workspaceId,
  destination,
  onClose,
}: {
  workspaceId: string;
  destination: EventDestination;
  onClose: () => void;
}) {
  const activity = useQuery(eventDeliveriesQueryOptions(workspaceId, destination.id));
  return (
    <SettingsDialog
      className="arcops-event-activity-dialog"
      title={`${destination.name} activity`}
      onClose={onClose}
    >
      {activity.isPending && <div className="state">Loading delivery activity…</div>}
      {activity.isError && (
        <DashboardError
          title="Delivery activity is unavailable"
          error={activity.error}
          onRetry={() => void activity.refetch()}
        />
      )}
      {activity.data?.deliveries.length === 0 && (
        <div className="state settings-empty">
          <GlobeIcon aria-hidden="true" />
          <div>
            <strong>No delivery attempts</strong>
            <span>Run a test or wait for a subscribed event.</span>
          </div>
        </div>
      )}
      {activity.data && activity.data.deliveries.length > 0 && (
        <div className="arcops-event-activity-table">
          <Table>
            <Table.Header variant="compact">
              <Table.Row>
                <Table.Head>Event</Table.Head>
                <Table.Head>Status</Table.Head>
                <Table.Head>Attempts</Table.Head>
                <Table.Head>Time</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {activity.data.deliveries.map((delivery) => (
                <Table.Row key={delivery.id}>
                  <Table.Cell>
                    <div className="arcops-email-product-name">
                      <strong>{delivery.event_id ?? `Delivery ${delivery.id}`}</strong>
                      {delivery.last_error && <small>{delivery.last_error}</small>}
                    </div>
                  </Table.Cell>
                  <Table.Cell>
                    <Badge
                      variant={
                        delivery.status === 'succeeded'
                          ? 'success'
                          : delivery.status === 'pending'
                            ? 'neutral'
                            : 'error'
                      }
                      appearance="dot"
                    >
                      {delivery.status}
                    </Badge>
                  </Table.Cell>
                  <Table.Cell>{delivery.attempt_count}</Table.Cell>
                  <Table.Cell>
                    {formatTime(delivery.delivered_at ?? delivery.created_at)}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
      )}
    </SettingsDialog>
  );
}

function DestinationIdentity({ destination }: { destination: EventDestination }) {
  const icon =
    destination.transport === 'slack' ? (
      <SiSlack className="arcops-brand-mark-slack" aria-hidden="true" />
    ) : destination.transport === 'lark' ? (
      <img className="arcops-brand-image" src="/brands/lark.png" alt="" aria-hidden="true" />
    ) : (
      <GlobeIcon className="arcops-brand-mark-webhook" aria-hidden="true" />
    );
  return (
    <div className="arcops-integration-provider-cell">
      <span className="arcops-integration-brand-logo">{icon}</span>
      <div>
        <strong>{destination.name}</strong>
        <small>
          {TRANSPORT_OPTIONS.find((item) => item.value === destination.transport)?.label} ·{' '}
          {destination.url_host ?? 'Encrypted destination'}
        </small>
      </div>
    </div>
  );
}

function destinationStatus(destination: EventDestination): {
  variant: BadgeVariant;
  label: string;
} {
  if (destination.status === 'auto_disabled') return { variant: 'error', label: 'Auto-disabled' };
  if (destination.status === 'disabled') return { variant: 'neutral', label: 'Disabled' };
  if (destination.consecutive_failures > 0)
    return { variant: 'warning', label: 'Delivery failures' };
  return { variant: 'success', label: 'Active' };
}

function eventSummary(events: string[]): string {
  if (events.includes('*')) return 'All events';
  if (events.length === 1)
    return EVENT_OPTIONS.find((item) => item.value === events[0])?.label ?? events[0];
  return `${events.length} event types`;
}

function scopeSummary(
  filter: number[] | null,
  sites: Array<{ id: number; name: string }> | undefined,
): string {
  if (!filter) return 'All products';
  if (filter.length === 1) return sites?.find((site) => site.id === filter[0])?.name ?? '1 product';
  return `${filter.length} products`;
}

function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    date,
  );
}
