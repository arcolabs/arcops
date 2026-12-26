import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { SiStripe } from 'react-icons/si';

import { DashboardError } from '@/ui/dashboard';
import { apiFetch } from '@/ui/query-request';
import { IntegrationActionLink } from '@/ui/integration-action';
import { IntegrationStatus } from '@/ui/integration-status';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  sitePaymentsQueryOptions,
  siteStripeDoctorQueryOptions,
  stripeWorkspaceConnectionsQueryOptions,
  type SiteConfig,
  type SiteStripeDoctor,
} from '@/ui/query-options';

import { IntegrationCard } from './integration-card';
import { ApiKeyConnect } from './api-key-connect';
import {
  CANONICAL_PAYMENT_PROVIDER_OPTIONS,
  buildCanonicalPaymentSnippet,
  formatStripeAppAliases,
  parseStripeAppAliasesInput,
  resolveRuntimeOrigin,
} from './payments-settings-state';

const STRIPE_WEBHOOK_EVENTS = [
  'customer.created',
  'customer.updated',
  'customer.deleted',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  'invoice.finalized',
  'invoice.voided',
  'charge.succeeded',
  'charge.updated',
  'charge.captured',
  'charge.refunded',
  'refund.created',
  'refund.updated',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.closed',
  'payment_intent.succeeded',
] as const;

export function StripeProviderPanel({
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
  const stripeDoctor = useQuery({
    ...siteStripeDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const [stripeKey, setStripeKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [editingStripeCredentials, setEditingStripeCredentials] = useState(false);
  const save = useMutation({
    mutationFn: ({ patch }: { target: 'stripe'; patch: Record<string, string> }) =>
      apiFetch<{ site: SiteConfig }>(`/api/sites/${siteId}`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      }),
    onSuccess: async (_, variables) => {
      setStripeKey('');
      setWebhookSecret('');
      if (variables.target === 'stripe') setEditingStripeCredentials(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
      ]);
    },
  });
  const stripeWebhookUrl = `${resolveRuntimeOrigin()}/api/stripe/webhook/${siteId}`;
  const stripeConnected = Boolean(site.stripe_secret_key && site.stripe_webhook_secret);
  const stripeStatus: { variant: BadgeVariant; label: string } = stripeDoctor.isPending
    ? { variant: 'neutral', label: 'Checking…' }
    : stripeDoctor.isError
      ? { variant: 'error', label: 'Unavailable' }
      : stripeDoctor.data?.enabled
        ? stripeDoctor.data.effective_route.source === 'legacy_observed'
          ? { variant: 'success', label: 'Legacy active' }
          : stripeDoctor.data.effective_route.status === 'active'
            ? { variant: 'success', label: 'Connected' }
            : stripeDoctor.data.checks.some((check) => check.status === 'fail')
              ? { variant: 'warning', label: 'Attention required' }
              : { variant: 'neutral', label: 'Setup pending' }
        : {
            variant: stripeConnected ? 'success' : 'neutral',
            label: stripeConnected ? 'Configured' : 'Setup pending',
          };
  return (
    <div
      className={`arcops-kumo-content arcops-integration-provider-page arcops-integration-local-page${embedded ? ' is-embedded' : ''}`}
    >
      <div className="arcops-integration-detail">
        <IntegrationCard
          className="arcops-integration-card-wide"
          icon={<SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />}
          title="Stripe"
          description="Payments, subscriptions, refunds, disputes, and reconciliation for this Product."
          status={stripeStatus}
        >
          {stripeDoctor.data?.enabled ? (
            <StripeV2SiteBindingPanel
              workspaceId={workspaceId}
              siteId={siteId}
              webhookUrl={stripeWebhookUrl}
              doctor={stripeDoctor.data}
              pending={stripeDoctor.isPending}
              error={stripeDoctor.error}
              onRetry={() => void stripeDoctor.refetch()}
            />
          ) : stripeDoctor.isPending || stripeDoctor.isError ? (
            <div className="arcops-integration-summary" role="status">
              <strong>
                {stripeDoctor.isPending
                  ? 'Reading the Stripe runtime route…'
                  : 'Stripe runtime readback is unavailable.'}
              </strong>
              <span>
                {stripeDoctor.isError
                  ? stripeDoctor.error.message
                  : 'The legacy credential form stays hidden until the authoritative route is known.'}
              </span>
            </div>
          ) : stripeConnected && !editingStripeCredentials ? (
            <LegacyStripeConnectedPanel
              webhookUrl={stripeWebhookUrl}
              backfillStatus={site.stripe_backfill_status}
              lastReconciledAt={site.stripe_last_reconciled_at}
              onEdit={() => setEditingStripeCredentials(true)}
            />
          ) : (
            <LegacyStripeSetupPanel
              webhookUrl={stripeWebhookUrl}
              apiConfigured={Boolean(site.stripe_secret_key)}
              webhookConfigured={Boolean(site.stripe_webhook_secret)}
              backfillStatus={site.stripe_backfill_status}
              lastReconciledAt={site.stripe_last_reconciled_at}
              stripeKey={stripeKey}
              webhookSecret={webhookSecret}
              saving={save.isPending && save.variables?.target === 'stripe'}
              error={save.isError && save.variables?.target === 'stripe' ? save.error : null}
              onStripeKeyChange={setStripeKey}
              onWebhookSecretChange={setWebhookSecret}
              onCancel={
                stripeConnected
                  ? () => {
                      setStripeKey('');
                      setWebhookSecret('');
                      setEditingStripeCredentials(false);
                    }
                  : undefined
              }
              onSave={() =>
                save.mutate({
                  target: 'stripe',
                  patch: Object.fromEntries(
                    [
                      stripeKey ? ['stripe_secret_key', stripeKey] : null,
                      webhookSecret ? ['stripe_webhook_secret', webhookSecret] : null,
                    ].filter(Boolean) as Array<[string, string]>,
                  ),
                })
              }
            />
          )}
        </IntegrationCard>

        <StripeAppAliasesCard workspaceId={workspaceId} siteId={siteId} site={site} />
        <CanonicalPaymentsPanel workspaceId={workspaceId} siteId={siteId} />
      </div>
    </div>
  );
}

export function StripeAppAliasesCard({
  workspaceId,
  siteId,
  site,
}: {
  workspaceId: string;
  siteId: number;
  site: SiteConfig;
}) {
  const queryClient = useQueryClient();
  const [aliasesInput, setAliasesInput] = useState(() =>
    formatStripeAppAliases(site.stripe_app_aliases),
  );
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  useEffect(() => {
    setAliasesInput(formatStripeAppAliases(site.stripe_app_aliases));
  }, [site.stripe_app_aliases]);

  const saveAliases = useMutation({
    mutationFn: () => {
      const parsed = parseStripeAppAliasesInput(aliasesInput);
      return apiFetch<{ site: SiteConfig }>(`/api/sites/${siteId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          stripe_app_aliases: parsed.length > 0 ? parsed : null,
        }),
      });
    },
    onSuccess: async () => {
      setSavedMessage('Saved Stripe app aliases.');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
      ]);
    },
    onError: () => {
      setSavedMessage(null);
    },
  });

  const parsedPreview = parseStripeAppAliasesInput(aliasesInput);

  return (
    <IntegrationCard
      className="arcops-integration-card-wide"
      icon={<SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />}
      title="Stripe App Isolation Aliases"
      description="Optional metadata.app aliases routed to this Product when sharing one Stripe account across multiple products."
      status={{
        variant: parsedPreview.length > 0 ? 'success' : 'neutral',
        label:
          parsedPreview.length > 0 ? `${parsedPreview.length} configured` : 'Default domain only',
      }}
    >
      <form
        className="arcops-integration-form"
        onSubmit={(event) => {
          event.preventDefault();
          saveAliases.mutate();
        }}
      >
        <div className="arcops-integration-fields">
          <Input
            id={`stripe-app-aliases-${siteId}`}
            label="Stripe metadata.app aliases (comma-separated)"
            value={aliasesInput}
            placeholder="e.g. my-brand, legacy-app-slug"
            onChange={(event) => {
              setAliasesInput(event.target.value);
              setSavedMessage(null);
            }}
          />
        </div>
        <p className="arcops-integration-note">
          Matches <code>metadata.app</code> on Stripe customers, subscriptions, invoices, and
          charges in addition to the canonical slug for <code>{site.domain}</code>.
        </p>
        <div className="arcops-integration-actions">
          {saveAliases.isError && (
            <span className="arcops-integration-error" role="alert">
              {saveAliases.error instanceof Error
                ? saveAliases.error.message
                : 'Failed to save Stripe app aliases.'}
            </span>
          )}
          {savedMessage && <span className="arcops-integration-note">{savedMessage}</span>}
          <Button variant="secondary" type="submit" loading={saveAliases.isPending}>
            Save app aliases
          </Button>
        </div>
      </form>
    </IntegrationCard>
  );
}

export function CanonicalPaymentsPanel({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: number;
}) {
  const queryClient = useQueryClient();
  const paymentsQuery = useQuery({
    ...sitePaymentsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });
  const [provider, setProvider] = useState<string>('oxapay');
  const [customSecret, setCustomSecret] = useState('');
  const [mintedSecret, setMintedSecret] = useState<string | null>(null);
  const [snippetKind, setSnippetKind] = useState<'charge' | 'subscription_active'>('charge');

  useEffect(() => {
    const serverProvider = paymentsQuery.data?.payments?.provider;
    if (serverProvider) setProvider(serverProvider);
  }, [paymentsQuery.data?.payments?.provider]);

  const invalidatePayments = () =>
    queryClient.invalidateQueries({
      queryKey: sitePaymentsQueryOptions(workspaceId, siteId).queryKey,
    });

  const provisionSecret = useMutation({
    mutationFn: (action: 'provision_secret' | 'rotate_secret') =>
      apiFetch<{ payments: unknown; secret: string }>(`/api/sites/${siteId}/payments/ingest`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          provider,
          ...(customSecret.trim() ? { webhook_secret: customSecret.trim() } : {}),
        }),
      }),
    onSuccess: async (data) => {
      setCustomSecret('');
      setMintedSecret(data.secret);
      await invalidatePayments();
    },
  });

  const disableWebhook = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/payments/ingest`, {
        method: 'DELETE',
      }),
    onSuccess: async () => {
      setMintedSecret(null);
      await invalidatePayments();
    },
  });

  const payments = paymentsQuery.data?.payments;
  const origin = resolveRuntimeOrigin();
  const ingestUrl = payments?.ingest_url || `${origin}/api/sites/${siteId}/payments/ingest`;
  const webhookUrl = payments?.webhook_url || `${origin}/api/payments/webhook/${siteId}`;
  const snippet = buildCanonicalPaymentSnippet({
    webhookUrl,
    ingestUrl,
    provider,
    kind: snippetKind,
    secret: mintedSecret,
  });

  const status: { variant: BadgeVariant; label: string } = paymentsQuery.isPending
    ? { variant: 'neutral', label: 'Checking…' }
    : paymentsQuery.isError
      ? { variant: 'error', label: 'Unavailable' }
      : payments?.connected
        ? { variant: 'success', label: `Active (${payments.provider})` }
        : { variant: 'neutral', label: 'Not configured' };

  return (
    <IntegrationCard
      className="arcops-integration-card-wide"
      icon={<SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />}
      title="Canonical Payment Push (OxaPay, Waffo, Paddle, Custom)"
      description="Push normalized multi-currency charges, refunds, and subscription MRR from any non-Stripe checkout into Arcops."
      status={status}
    >
      <div className="arcops-stripe-connected">
        <dl className="arcops-stripe-connected-facts">
          <div>
            <dt>Webhook URL (Bearer or HMAC)</dt>
            <dd>
              <ClipboardText
                text={webhookUrl}
                size="sm"
                tooltip={{ text: 'Copy webhook URL', copiedText: 'Webhook URL copied' }}
              />
            </dd>
          </div>
          <div>
            <dt>Authenticated Ingest API</dt>
            <dd>
              <ClipboardText
                text={ingestUrl}
                size="sm"
                tooltip={{ text: 'Copy ingest URL', copiedText: 'Ingest URL copied' }}
              />
            </dd>
          </div>
          <div>
            <dt>Webhook secret</dt>
            <dd>{payments?.secret_hint ? `Configured (${payments.secret_hint})` : 'Not set'}</dd>
          </div>
          <div>
            <dt>External charges recorded</dt>
            <dd>{payments?.stats?.external_charges ?? 0}</dd>
          </div>
        </dl>

        <form
          className="arcops-integration-form"
          onSubmit={(event) => {
            event.preventDefault();
            provisionSecret.mutate(payments?.connected ? 'rotate_secret' : 'provision_secret');
          }}
        >
          <div className="arcops-integration-fields">
            <Select<string>
              label="Primary external provider"
              value={provider}
              items={[...CANONICAL_PAYMENT_PROVIDER_OPTIONS]}
              onValueChange={(value) => {
                if (value) setProvider(value);
              }}
            />
            <Input
              id={`canonical-payment-secret-${siteId}`}
              label="Custom webhook secret (optional — leave blank to auto-generate)"
              type="password"
              value={customSecret}
              autoComplete="off"
              passwordManagerIgnore
              placeholder="Merchant key or leave blank to mint"
              onChange={(event) => setCustomSecret(event.target.value)}
            />
          </div>
          <div className="arcops-integration-actions">
            {(provisionSecret.isError || disableWebhook.isError) && (
              <span className="arcops-integration-error" role="alert">
                {(provisionSecret.error ?? disableWebhook.error)?.message}
              </span>
            )}
            <Button variant="primary" type="submit" loading={provisionSecret.isPending}>
              {payments?.connected ? 'Rotate webhook secret' : 'Provision webhook secret'}
            </Button>
            {payments?.connected && (
              <Button
                variant="secondary"
                type="button"
                loading={disableWebhook.isPending}
                onClick={() => disableWebhook.mutate()}
              >
                Disable webhook
              </Button>
            )}
          </div>
        </form>

        {mintedSecret && (
          <div className="arcops-stripe-connected-endpoint">
            <div>
              <strong>New webhook secret (shown once)</strong>
              <span>Use as Bearer token or HMAC-SHA256 key with X-Arcops-Timestamp (±300s).</span>
            </div>
            <ClipboardText
              text={mintedSecret}
              size="sm"
              tooltip={{ text: 'Copy secret', copiedText: 'Secret copied' }}
            />
          </div>
        )}

        <section className="arcops-integration-guide">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <h3>Canonical Payment Push Snippet</h3>
              <p>
                Requires explicit <code>currency</code>, <code>product_type</code> (for charges),
                and ISO-8601 <code>occurred_at</code>. Partial refunds require unique{' '}
                <code>external_refund_id</code>.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                variant={snippetKind === 'charge' ? 'primary' : 'secondary'}
                type="button"
                onClick={() => setSnippetKind('charge')}
              >
                Charge
              </Button>
              <Button
                variant={snippetKind === 'subscription_active' ? 'primary' : 'secondary'}
                type="button"
                onClick={() => setSnippetKind('subscription_active')}
              >
                Subscription MRR
              </Button>
            </div>
          </div>
          <code className="arcops-integration-event-list" style={{ whiteSpace: 'pre-wrap' }}>
            {snippet}
          </code>
          <ClipboardText
            text={snippet}
            size="sm"
            tooltip={{ text: 'Copy snippet', copiedText: 'Snippet copied' }}
          />
        </section>
      </div>
    </IntegrationCard>
  );
}

function LegacyStripeConnectedPanel({
  webhookUrl,
  backfillStatus,
  lastReconciledAt,
  onEdit,
}: {
  webhookUrl: string;
  backfillStatus: string | null;
  lastReconciledAt: string | null;
  onEdit: () => void;
}) {
  return (
    <div className="arcops-stripe-connected">
      <div className="arcops-stripe-connected-heading">
        <div>
          <h3>Stripe is connected</h3>
          <p>
            API access supplies history and reconciliation; the webhook supplies realtime payment
            events.
          </p>
        </div>
        <IntegrationStatus variant="success" label="Connected" />
      </div>
      <dl className="arcops-stripe-connected-facts">
        <div>
          <dt>API access</dt>
          <dd>Configured</dd>
        </div>
        <div>
          <dt>Webhook delivery</dt>
          <dd>Configured</dd>
        </div>
        <div>
          <dt>Stored history</dt>
          <dd>{formatStripeBackfillStatus(backfillStatus)}</dd>
        </div>
        <div>
          <dt>Last reconcile</dt>
          <dd>{lastReconciledAt ? new Date(lastReconciledAt).toLocaleString() : 'Not recorded'}</dd>
        </div>
      </dl>
      <div className="arcops-stripe-connected-endpoint">
        <div>
          <strong>Webhook endpoint</strong>
          <span>Keep this destination active in Stripe to receive realtime events.</span>
        </div>
        <ClipboardText
          text={webhookUrl}
          size="sm"
          tooltip={{ text: 'Copy endpoint', copiedText: 'Endpoint copied' }}
        />
      </div>
      <div className="arcops-stripe-connected-actions">
        <Button variant="secondary" type="button" onClick={onEdit}>
          Update credentials
        </Button>
      </div>
    </div>
  );
}

function LegacyStripeSetupPanel({
  webhookUrl,
  apiConfigured,
  webhookConfigured,
  backfillStatus,
  lastReconciledAt,
  stripeKey,
  webhookSecret,
  saving,
  error,
  onStripeKeyChange,
  onWebhookSecretChange,
  onCancel,
  onSave,
}: {
  webhookUrl: string;
  apiConfigured: boolean;
  webhookConfigured: boolean;
  backfillStatus: string | null;
  lastReconciledAt: string | null;
  stripeKey: string;
  webhookSecret: string;
  saving: boolean;
  error: Error | null;
  onStripeKeyChange: (value: string) => void;
  onWebhookSecretChange: (value: string) => void;
  onCancel?: () => void;
  onSave: () => void;
}) {
  const hasApiAccess = apiConfigured || Boolean(stripeKey.trim());
  const hasWebhookDelivery = webhookConfigured || Boolean(webhookSecret.trim());
  const hasChanges = Boolean(stripeKey.trim() || webhookSecret.trim());

  return (
    <form
      className="arcops-stripe-setup"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <div className="arcops-stripe-setup-intro">
        <div>
          <h3>
            {apiConfigured || webhookConfigured
              ? 'Complete the Stripe connection'
              : 'Connect Stripe'}
          </h3>
          <p>
            Configure both data sources so Arcops can reconcile historical revenue and receive new
            payment events.
          </p>
        </div>
        {(backfillStatus || lastReconciledAt) && (
          <p className="arcops-stripe-stored-data">
            Stored history: {formatStripeBackfillStatus(backfillStatus)}
            {lastReconciledAt
              ? ` · Last reconciled ${new Date(lastReconciledAt).toLocaleString()}`
              : ''}
          </p>
        )}
      </div>

      <section className="arcops-stripe-setup-step" aria-labelledby="stripe-api-access-heading">
        <header className="arcops-stripe-step-heading">
          <div>
            <h3 id="stripe-api-access-heading">API access</h3>
            <p>
              Use a restricted key for historical transactions, reconciliation, and recovery from
              missed webhooks.
            </p>
          </div>
          <IntegrationStatus
            variant={apiConfigured ? 'success' : 'neutral'}
            label={apiConfigured ? 'Configured' : 'Not configured'}
          />
        </header>
        <div className="arcops-stripe-step-body">
          <div className="arcops-stripe-step-action">
            <span>Create a restricted key in Stripe, then paste it below.</span>
            <LinkButton
              href="https://dashboard.stripe.com/apikeys/create?name=Arcops&permissions[]=rak_charge_read&permissions[]=rak_refund_read&permissions[]=rak_customer_read&permissions[]=rak_subscription_read&permissions[]=rak_invoice_read&permissions[]=rak_dispute_read&permissions[]=rak_credit_note_read&permissions[]=rak_payment_intent_read&permissions[]=rak_webhook_core_write&permissions[]=rak_webhook_write"
              variant="secondary"
              external
            >
              Create restricted key
            </LinkButton>
          </div>
          <Input
            id="stripe-key"
            label="Restricted API key"
            type="password"
            value={stripeKey}
            autoComplete="off"
            passwordManagerIgnore
            placeholder={
              apiConfigured ? 'Enter a new key to replace the current credential' : 'rk_live_…'
            }
            onValueChange={onStripeKeyChange}
          />
        </div>
      </section>

      <section className="arcops-stripe-setup-step" aria-labelledby="stripe-webhook-heading">
        <header className="arcops-stripe-step-heading">
          <div>
            <h3 id="stripe-webhook-heading">Webhook delivery</h3>
            <p>
              Create a Stripe webhook destination for realtime payment, subscription, refund, and
              dispute events.
            </p>
          </div>
          <IntegrationStatus
            variant={webhookConfigured ? 'success' : 'neutral'}
            label={webhookConfigured ? 'Configured' : 'Not configured'}
          />
        </header>
        <div className="arcops-stripe-step-body">
          <div className="arcops-stripe-webhook-endpoint">
            <span>Endpoint URL</span>
            <ClipboardText
              text={webhookUrl}
              size="sm"
              tooltip={{ text: 'Copy endpoint', copiedText: 'Endpoint copied' }}
            />
          </div>
          <div className="arcops-stripe-step-action">
            <span>Create the destination in Stripe and subscribe it to the required events.</span>
            <LinkButton href="https://dashboard.stripe.com/webhooks" variant="secondary" external>
              Open Stripe webhooks
            </LinkButton>
          </div>
          <div className="arcops-stripe-events">
            <Collapsible.Root>
              <Collapsible.DefaultTrigger>
                {STRIPE_WEBHOOK_EVENTS.length} required event types
              </Collapsible.DefaultTrigger>
              <Collapsible.DefaultPanel>
                <code className="arcops-integration-event-list">
                  {STRIPE_WEBHOOK_EVENTS.join('\n')}
                </code>
              </Collapsible.DefaultPanel>
            </Collapsible.Root>
          </div>
          <Input
            id="stripe-webhook"
            label="Webhook signing secret"
            type="password"
            value={webhookSecret}
            autoComplete="off"
            passwordManagerIgnore
            placeholder={
              webhookConfigured ? 'Enter a new secret to replace the current credential' : 'whsec_…'
            }
            onValueChange={onWebhookSecretChange}
          />
        </div>
      </section>

      <div className="arcops-stripe-metadata">
        <Collapsible.Root>
          <Collapsible.DefaultTrigger>Attribution metadata</Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel>
            <p className="arcops-stripe-metadata-note">
              Add <code>arcops_user_id</code> and <code>arcops_account_id</code> to Stripe customer
              metadata so paid outcomes join the same product identity graph.
            </p>
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      </div>

      <div className="arcops-stripe-setup-actions">
        {error && (
          <span className="arcops-integration-error" role="alert">
            {error.message}
          </span>
        )}
        {onCancel && (
          <Button variant="secondary" type="button" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button
          variant="primary"
          type="submit"
          loading={saving}
          disabled={saving || !hasApiAccess || !hasWebhookDelivery || !hasChanges}
        >
          {apiConfigured && webhookConfigured
            ? 'Save credential changes'
            : 'Save Stripe connection'}
        </Button>
      </div>
    </form>
  );
}

function StripeV2SiteBindingPanel({
  workspaceId,
  siteId,
  webhookUrl,
  doctor,
  pending,
  error,
  onRetry,
}: {
  workspaceId: string;
  siteId: number;
  webhookUrl: string;
  doctor: SiteStripeDoctor;
  pending: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const connections = useQuery({
    ...stripeWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const [connectionUid, setConnectionUid] = useState(doctor.grant_uid ?? '');
  const [webhookSecret, setWebhookSecret] = useState('');

  useEffect(() => {
    setConnectionUid(doctor.grant_uid ?? '');
  }, [doctor.grant_uid]);

  const activeConnections = (connections.data?.connections ?? []).filter(
    (connection) => connection.status === 'active',
  );

  useEffect(() => {
    // A freshly created grant becomes the obvious bind target.
    if (connectionUid || activeConnections.length !== 1) return;
    setConnectionUid(activeConnections[0].connection_uid);
  }, [activeConnections, connectionUid]);

  // Inline grant creation (S4): paste the key once on the product surface;
  // the binding form below continues automatically.
  const connect = useMutation({
    mutationFn: (apiToken: string) =>
      apiFetch('/api/stripe/connections', {
        method: 'POST',
        body: JSON.stringify({ api_token: apiToken }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: stripeWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: siteStripeDoctorQueryOptions(workspaceId, siteId).queryKey,
        }),
      ]);
    },
  });

  const bind = useMutation({
    mutationFn: () =>
      apiFetch<{ binding: { bindingUid: string; claimVersion: number } }>(
        `/api/sites/${siteId}/stripe`,
        {
          method: 'PUT',
          body: JSON.stringify({
            connection_uid: connectionUid,
            webhook_secret: webhookSecret.trim(),
          }),
        },
      ),
    onSuccess: async () => {
      setWebhookSecret('');
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: siteStripeDoctorQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: stripeWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
        }),
      ]);
    },
  });

  if (pending) return <div className="state">Reading the Stripe runtime route…</div>;
  if (error)
    return (
      <DashboardError title="Stripe readback is unavailable" error={error} onRetry={onRetry} />
    );

  const selectedConnection = activeConnections.find(
    (connection) => connection.connection_uid === connectionUid,
  );
  const routeActive = doctor.effective_route.status === 'active';
  const legacyObserved = doctor.effective_route.source === 'legacy_observed';

  return (
    <>
      <div className="arcops-integration-summary">
        <div>
          <span>Effective route</span>
          <strong>
            {legacyObserved
              ? 'Legacy product credential (observed)'
              : routeActive
                ? 'Workspace Stripe grant → product binding'
                : 'No active product binding'}
          </strong>
        </div>
        <div>
          <span>Binding health</span>
          <strong>
            {doctor.checks.some((check) => check.status === 'fail')
              ? 'Needs attention'
              : legacyObserved
                ? 'Migration pending'
                : routeActive
                  ? 'Ready'
                  : 'Setup pending'}
          </strong>
        </div>
        <IntegrationActionLink href={route.path('/settings/integrations/stripe')} label="Manage" />
      </div>
      {connections.isError && (
        <DashboardError
          title="Stripe workspace grants are unavailable"
          error={connections.error}
          onRetry={() => void connections.refetch()}
        />
      )}
      {!connections.isPending && !connections.isError && activeConnections.length === 0 && (
        <ApiKeyConnect
          id="stripe-api-key"
          heading="Connect a Stripe account"
          hint="Paste a secret or restricted key from the Stripe dashboard — Arcops validates it before saving."
          helpHref="https://dashboard.stripe.com/apikeys"
          helpLabel="Open Stripe API keys"
          fieldLabel="API key"
          placeholder="rk_live_… or sk_live_…"
          pending={connect.isPending}
          error={connect.isError ? connect.error : null}
          onSubmit={(token) => connect.mutate(token)}
        />
      )}
      {!connections.isError && activeConnections.length > 0 && (
        <form
          className="arcops-integration-form"
          onSubmit={(event) => {
            event.preventDefault();
            bind.mutate();
          }}
        >
          <div className="arcops-integration-fields">
            <Select<string>
              label="Workspace Stripe account"
              placeholder={connections.isPending ? 'Loading accounts…' : 'Choose an account'}
              value={connectionUid || null}
              items={activeConnections.map((connection) => ({
                value: connection.connection_uid,
                label: connection.account?.label || 'Stripe account',
              }))}
              loading={connections.isPending}
              onValueChange={(value) => setConnectionUid(value ?? '')}
            />
            <Input
              id="stripe-v2-webhook"
              label="Webhook signing secret"
              type="password"
              value={webhookSecret}
              autoComplete="off"
              passwordManagerIgnore
              placeholder={
                legacyObserved
                  ? 'Enter secret to migrate'
                  : routeActive
                    ? 'Enter a new secret to rotate'
                    : 'whsec_…'
              }
              onChange={(event) => setWebhookSecret(event.target.value)}
            />
          </div>
          <div className="arcops-integration-actions">
            {bind.isError && (
              <span className="arcops-integration-error" role="alert">
                {bind.error.message}
              </span>
            )}
            <Button
              variant="primary"
              type="submit"
              loading={bind.isPending}
              disabled={bind.isPending || !selectedConnection || !webhookSecret.trim()}
            >
              {legacyObserved
                ? 'Migrate to managed binding'
                : routeActive
                  ? 'Update product binding'
                  : 'Bind Stripe account'}
            </Button>
          </div>
        </form>
      )}
      <StripeWebhookGuide webhookUrl={webhookUrl} />
    </>
  );
}

function StripeWebhookGuide({ webhookUrl }: { webhookUrl: string }) {
  return (
    <section className="arcops-integration-guide">
      <div>
        <h3>Webhook signing secret</h3>
        <p>
          Create a Stripe webhook destination for this Site, subscribe to the required events, then
          paste its signing secret above. Webhooks provide real-time events; the API key covers
          history and reconciliation.
        </p>
      </div>
      <ClipboardText
        text={webhookUrl}
        size="sm"
        tooltip={{ text: 'Copy endpoint', copiedText: 'Endpoint copied' }}
      />
      <Collapsible.Root>
        <Collapsible.DefaultTrigger>
          {STRIPE_WEBHOOK_EVENTS.length} required event types
        </Collapsible.DefaultTrigger>
        <Collapsible.DefaultPanel>
          <code className="arcops-integration-event-list">{STRIPE_WEBHOOK_EVENTS.join('\n')}</code>
        </Collapsible.DefaultPanel>
      </Collapsible.Root>
      <p className="arcops-integration-note">
        Add <code>arcops_user_id</code> and <code>arcops_account_id</code> to customer metadata so
        paid outcomes join the same product identity graph.
      </p>
    </section>
  );
}

function formatStripeBackfillStatus(status: string | null): string {
  if (status === 'completed') return 'History loaded';
  if (status === 'running') return 'History sync running';
  if (status === 'pending') return 'History sync pending';
  if (status === 'failed') return 'History sync failed';
  return 'Waiting for API key';
}
