import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';
import { InputGroup } from '@cloudflare/kumo/components/input';

import { apiFetch } from '@/ui/query-request';
import { IntegrationStatus } from '@/ui/integration-status';
import {
  hasPendingReceiveAddressChanges,
  receiveAddressPresentation,
} from '@/ui/email-receive-address-state';
import { replacementConfirmationMatches } from '@/lib/email-integrations/replacement-confirmation';
import {
  siteEmailChannelsQueryOptions,
  type EmailChannel,
  type EmailReceiveAddress,
} from '@/ui/query-options';

import {
  EmailPlanReview,
  cloudflareRouteReplacements,
  type EmailProvisionPlanResult,
} from './plan-review';

/**
 * Receiving addresses for one Site channel. Adding or disabling an address
 * only changes desired state - nothing on Cloudflare moves until the user
 * reviews and applies a plan, so existing addresses keep working throughout.
 */
export function ReceivingAddressesPanel({
  workspaceId,
  siteId,
  channel,
  addresses,
  planResult,
  onPendingChange,
  onReview,
  onApply,
  reviewPending,
  provisionPending,
  reviewError,
  applyError,
}: {
  workspaceId: string;
  siteId: number;
  channel: EmailChannel;
  addresses: EmailReceiveAddress[];
  planResult: EmailProvisionPlanResult | null;
  onPendingChange: () => void;
  onReview: () => void;
  onApply: (options?: { replaceExistingRoute?: boolean }) => void;
  reviewPending: boolean;
  provisionPending: boolean;
  reviewError: Error | null;
  applyError: Error | null;
}) {
  const queryClient = useQueryClient();
  const channelQueryKey = siteEmailChannelsQueryOptions(workspaceId, siteId).queryKey;
  const [adding, setAdding] = useState(false);
  const [localPart, setLocalPart] = useState('');
  const [confirmDisableUid, setConfirmDisableUid] = useState<string | null>(null);
  const [confirmedReplacementPlanHash, setConfirmedReplacementPlanHash] = useState<string | null>(
    null,
  );
  const invalidate = () => queryClient.invalidateQueries({ queryKey: channelQueryKey });
  const localPartValid = localPart.length > 0 && localPart.length <= 64 && !/[\s@]/.test(localPart);
  const addMutation = useMutation({
    mutationFn: async (prefix: string) =>
      apiFetch<{ address: EmailReceiveAddress }>(
        `/api/sites/${siteId}/email/channels/receive/addresses`,
        { method: 'POST', body: JSON.stringify({ local_part: prefix }) },
      ),
    onSuccess: async () => {
      setLocalPart('');
      setAdding(false);
      await invalidate();
      onPendingChange();
    },
  });
  const desiredMutation = useMutation({
    mutationFn: async (input: { addressUid: string; desiredEnabled: boolean }) =>
      apiFetch<{ address: EmailReceiveAddress }>(
        `/api/sites/${siteId}/email/channels/receive/addresses/${encodeURIComponent(input.addressUid)}`,
        { method: 'PATCH', body: JSON.stringify({ desired_enabled: input.desiredEnabled }) },
      ),
    onSuccess: async () => {
      setConfirmDisableUid(null);
      await invalidate();
      setConfirmedReplacementPlanHash(null);
      onPendingChange();
    },
  });
  const pendingChanges = hasPendingReceiveAddressChanges(addresses);
  const routeReplacements = planResult ? cloudflareRouteReplacements(planResult.plan) : [];
  const hasReplacements = routeReplacements.length > 0;
  const replacementsConfirmed =
    hasReplacements &&
    replacementConfirmationMatches(planResult?.plan_hash, confirmedReplacementPlanHash);
  const apply = () => onApply(replacementsConfirmed ? { replaceExistingRoute: true } : undefined);
  const domain = channel.address.includes('@') ? (channel.address.split('@')[1] ?? '') : '';

  return (
    <section className="arcops-email-addresses" aria-labelledby="receiving-addresses-heading">
      <header className="arcops-email-addresses-head">
        <div>
          <h4 id="receiving-addresses-heading">Receiving addresses</h4>
          <p>
            Only the exact addresses below enter this Site Inbox. Catch-all routing is never enabled
            or changed, and all addresses share the same Inbox.
          </p>
        </div>
        <Button
          variant="secondary"
          type="button"
          disabled={addMutation.isPending}
          onClick={() => {
            setAdding((value) => !value);
            setLocalPart('');
            addMutation.reset();
          }}
        >
          {adding ? 'Cancel' : 'Add address'}
        </Button>
      </header>
      <ul className="arcops-email-addresses-list">
        {addresses.map((address) => {
          const presentation = receiveAddressPresentation(address);
          return (
            <li className="arcops-email-address-row" key={address.address_uid}>
              <span className="arcops-email-address-row-copy">
                <strong>{address.local_part}</strong>
                <span>@{domain}</span>
                {address.is_primary && <small>Primary</small>}
              </span>
              <IntegrationStatus variant={presentation.variant} label={presentation.label} />
              {address.status === 'active' && address.desired_enabled !== false && (
                <Button
                  variant="secondary"
                  type="button"
                  loading={desiredMutation.isPending}
                  disabled={desiredMutation.isPending}
                  onClick={() => setConfirmDisableUid(address.address_uid)}
                >
                  Disable
                </Button>
              )}
              {address.status === 'disabled' && address.desired_enabled === false && (
                <Button
                  variant="secondary"
                  type="button"
                  loading={desiredMutation.isPending}
                  disabled={desiredMutation.isPending}
                  onClick={() =>
                    desiredMutation.mutate({
                      addressUid: address.address_uid,
                      desiredEnabled: true,
                    })
                  }
                >
                  Enable
                </Button>
              )}
              {presentation.detail && (
                <span className="arcops-email-address-row-note">{presentation.detail}</span>
              )}
              {confirmDisableUid === address.address_uid && (
                <div className="arcops-email-address-confirm" role="alert">
                  <span>
                    Stop delivering {address.address}? The rule stays in Cloudflare until you review
                    and apply.
                  </span>
                  <Button
                    variant="primary"
                    type="button"
                    loading={desiredMutation.isPending}
                    onClick={() =>
                      desiredMutation.mutate({
                        addressUid: address.address_uid,
                        desiredEnabled: false,
                      })
                    }
                  >
                    Request disable
                  </Button>
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => setConfirmDisableUid(null)}
                  >
                    Keep
                  </Button>
                </div>
              )}
            </li>
          );
        })}
        {addresses.length === 0 && (
          <li className="arcops-email-address-row arcops-email-address-row-empty">
            No receiving addresses configured.
          </li>
        )}
      </ul>
      {desiredMutation.error && (
        <div className="arcops-integration-error arcops-email-operation-error" role="alert">
          Address change was not saved: {desiredMutation.error.message}
        </div>
      )}
      {adding && (
        <div className="arcops-email-address-add" role="form" aria-label="Add receiving address">
          <InputGroup
            className="arcops-email-address-add-control"
            label="Add receiving address"
            description={
              localPart.length > 0 && !localPartValid ? (
                <span className="arcops-email-field-error" role="alert">
                  Enter a valid address prefix.
                </span>
              ) : (
                'Only messages sent to this exact address will enter this Site Inbox.'
              )
            }
          >
            <InputGroup.Input
              type="text"
              inputMode="email"
              autoCapitalize="none"
              autoCorrect="off"
              maxLength={64}
              aria-invalid={localPart.length > 0 && !localPartValid}
              value={localPart}
              onChange={(event) =>
                setLocalPart(event.target.value.replace(/@.*$/, '').toLowerCase())
              }
              placeholder="legal"
            />
            <InputGroup.Suffix>@{domain}</InputGroup.Suffix>
          </InputGroup>
          <div className="arcops-email-address-add-actions">
            <Button
              variant="secondary"
              type="button"
              loading={addMutation.isPending}
              disabled={!localPartValid || addMutation.isPending}
              onClick={() => addMutation.mutate(localPart.trim().toLowerCase())}
            >
              Save address
            </Button>
            <span className="arcops-email-address-add-note">
              This saves a pending change. Cloudflare is updated only after Review and Apply.
            </span>
          </div>
          {addMutation.error && (
            <div className="arcops-integration-error arcops-email-operation-error" role="alert">
              Address was not saved: {addMutation.error.message}
            </div>
          )}
        </div>
      )}
      <div className="arcops-email-addresses-notices" role="note">
        <ul>
          <li>
            Only the listed exact addresses are received. Catch-all and other addresses are never
            enabled or changed.
          </li>
          <li>
            All addresses deliver into the same Site Inbox, preserving the original recipient
            (including +tags).
          </li>
          <li>Existing addresses keep working while new ones are added.</li>
          <li>Workers Paid is only required for Cloudflare Email Sending - never for Receiving.</li>
        </ul>
      </div>
      {pendingChanges && (
        <div className="arcops-email-addresses-review">
          <Button
            variant="secondary"
            type="button"
            loading={reviewPending}
            disabled={reviewPending || provisionPending}
            onClick={onReview}
          >
            Review pending changes
          </Button>
        </div>
      )}
      {reviewError && (
        <div className="arcops-integration-error arcops-email-operation-error" role="alert">
          Changes could not be reviewed: {reviewError.message}
        </div>
      )}
      {planResult && (
        <>
          <EmailPlanReview result={planResult} showRouteReplacements={false} />
          {hasReplacements && !replacementsConfirmed && (
            <div className="arcops-email-addresses-replace" role="status">
              <strong>Existing Cloudflare routes will be replaced</strong>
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
              <p>
                Confirm to apply. The existing rules are updated in place after the managed Worker
                is ready; DNS records do not change.
              </p>
              <div className="arcops-email-addresses-replace-actions">
                {routeReplacements.map((replacement) => {
                  const address = addresses.find(
                    (candidate) => candidate.address === replacement.address,
                  );
                  return address ? (
                    <Button
                      key={address.address_uid}
                      variant="secondary"
                      type="button"
                      disabled={desiredMutation.isPending || provisionPending}
                      onClick={() =>
                        desiredMutation.mutate({
                          addressUid: address.address_uid,
                          desiredEnabled: false,
                        })
                      }
                    >
                      Keep {address.address} unchanged
                    </Button>
                  ) : null;
                })}
                <Button
                  variant="primary"
                  type="button"
                  disabled={desiredMutation.isPending || provisionPending}
                  onClick={() => setConfirmedReplacementPlanHash(planResult.plan_hash)}
                >
                  Use Arcops Inbox for listed addresses
                </Button>
              </div>
            </div>
          )}
          {applyError && (
            <div className="arcops-integration-error arcops-email-operation-error" role="alert">
              Changes were not applied: {applyError.message}
            </div>
          )}
          <div className="arcops-email-addresses-apply">
            <Button
              variant="primary"
              type="button"
              loading={provisionPending}
              disabled={provisionPending || (hasReplacements && !replacementsConfirmed)}
              onClick={apply}
            >
              Apply changes
            </Button>
            <span className="arcops-email-addresses-apply-note">
              Each address is applied with its own provider readback. One failure never affects the
              others.
            </span>
          </div>
        </>
      )}
    </section>
  );
}
