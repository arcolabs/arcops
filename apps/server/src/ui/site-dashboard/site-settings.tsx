import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@cloudflare/kumo/components/button';
import { Select } from '@cloudflare/kumo/components/select';

import { DashboardError, DashboardLoading, DashboardPanel } from '@/ui/dashboard';
import { apiFetch } from '@/ui/query-request';
import { SettingsDialog } from '@/ui/workspace-settings';
import { SiteMark } from '@/ui/site-mark';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  siteAgentPolicyQueryOptions,
  siteConfigQueryOptions,
  sitesQueryOptions,
} from '@/ui/query-options';

import { SaveRow } from './integrations/form';
import {
  AUTOMATION_SURFACES,
  stageAutomationErrorMessage,
  stageAutomationFormDirty,
  stageAutomationFormState,
  stageAutomationPolicyPayload,
  type StageAutomationForm,
} from './stage-automation-policy';

export function SiteSettingsDashboard({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: number;
}) {
  const navigate = useNavigate();
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const config = useQuery({
    ...siteConfigQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const automationPolicy = useQuery({
    ...siteAgentPolicyQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const siteInventory = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const [automationForm, setAutomationForm] = useState<StageAutomationForm>({
    scheduled_start: 'automatic',
    calendar_workday: 'automatic',
    discovery: 'automatic',
    onboarding: 'automatic',
  });
  const [automationInitial, setAutomationInitial] = useState(automationForm);
  const [automationSaved, setAutomationSaved] = useState(false);
  useEffect(() => {
    if (!automationPolicy.data) return;
    const state = stageAutomationFormState(
      automationPolicy.data.policy?.stageAutomationJson ?? null,
    );
    setAutomationForm(state.form);
    setAutomationInitial(state.form);
  }, [automationPolicy.data]);
  const archiveSite = useMutation({
    mutationFn: (archived: boolean) =>
      apiFetch(`/api/sites/${siteId}`, { method: 'PUT', body: JSON.stringify({ archived }) }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'overview'] }),
      ]);
      await navigate({ to: route.path('/sites'), search: { create: undefined } });
    },
  });
  const saveAutomationPolicy = useMutation({
    mutationFn: async () => {
      await apiFetch(`/api/sites/${siteId}/agent-policy`, {
        method: 'PUT',
        body: JSON.stringify({ stageAutomationJson: stageAutomationPolicyPayload(automationForm) }),
      });
    },
    onSuccess: async () => {
      setAutomationSaved(true);
      await queryClient.invalidateQueries({
        queryKey: siteAgentPolicyQueryOptions(workspaceId, siteId).queryKey,
      });
    },
  });

  if (config.isPending) {
    return (
      <DashboardLoading
        title="Product details"
        description="Manage this product's identity and lifecycle."
        metrics={0}
        panels={2}
        showHeader={false}
      />
    );
  }
  if (config.isError) {
    return (
      <DashboardError
        title="Product details are unavailable"
        error={config.error}
        onRetry={() => void config.refetch()}
      />
    );
  }
  const siteOverview = siteInventory.data?.sites.find((site) => site.id === siteId);
  const logoUrl = siteOverview?.logo_url;
  const automationState = automationPolicy.data
    ? stageAutomationFormState(automationPolicy.data.policy?.stageAutomationJson ?? null)
    : null;
  return (
    <div className="settings-dashboard arcops-settings-dashboard">
      <DashboardPanel
        headingLevel={1}
        title="Product details"
        description="The identity Arcops uses across this workspace."
      >
        <div className="arcops-product-identity">
          <SiteMark
            name={config.data.site.name}
            domain={config.data.site.domain}
            logoUrl={logoUrl}
            size="large"
            className="arcops-product-details-logo"
          />
          <div className="arcops-product-identity-field">
            <span className="arcops-product-identity-label">Product name</span>
            <strong>{config.data.site.name}</strong>
          </div>
          <div className="arcops-product-identity-field">
            <span className="arcops-product-identity-label">Domain</span>
            <span>{config.data.site.domain}</span>
          </div>
        </div>
      </DashboardPanel>

      <DashboardPanel
        title="Automation policy"
        description="Control whether unattended drivers may start new work for this product."
      >
        <p className="settings-panel-copy">
          Manual pauses every unattended driver for this product. Human actions such as Start now,
          Execute, and the onboarding request remain available. Changes apply only to new automated
          claims and never recall work already in flight. Coding execution is always human-only.
        </p>
        {automationPolicy.isPending && <p>Loading automation policy…</p>}
        {automationPolicy.isError && (
          <div className="form-error" role="alert">
            {automationPolicy.error.message}
            <Button
              type="button"
              variant="secondary"
              onClick={() => void automationPolicy.refetch()}
            >
              Retry
            </Button>
          </div>
        )}
        {automationPolicy.data && (
          <form
            className="settings-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (stageAutomationFormDirty(automationForm, automationInitial)) {
                setAutomationSaved(false);
                saveAutomationPolicy.mutate();
              }
            }}
          >
            <p className="settings-form-note">
              {automationState?.source === 'unset' || automationState?.source === 'malformed'
                ? 'Loaded with automatic defaults. Unset or invalid policy values resolve to automatic.'
                : 'Current policy loaded. Unset or invalid policy values resolve to automatic.'}
            </p>
            <Select
              label="Unattended automation"
              // A mixed legacy policy (some surfaces manual) reads as Manual here;
              // saving flattens every surface to the selected mode.
              value={
                AUTOMATION_SURFACES.every(({ key }) => automationForm[key] === 'automatic')
                  ? 'automatic'
                  : 'manual'
              }
              items={[
                { value: 'automatic' as const, label: 'Automatic' },
                { value: 'manual' as const, label: 'Manual' },
              ]}
              onValueChange={(value) =>
                value &&
                setAutomationForm({
                  scheduled_start: value,
                  calendar_workday: value,
                  discovery: value,
                  onboarding: value,
                })
              }
            />
            {automationSaved && <p role="status">Automation policy saved.</p>}
            <SaveRow
              mutation={{
                isPending: saveAutomationPolicy.isPending,
                isError: saveAutomationPolicy.isError,
                error: saveAutomationPolicy.error
                  ? new Error(stageAutomationErrorMessage(saveAutomationPolicy.error))
                  : null,
                mutate: () => saveAutomationPolicy.mutate(),
              }}
              label="Save automation policy"
              disabled={!stageAutomationFormDirty(automationForm, automationInitial)}
            />
          </form>
        )}
      </DashboardPanel>

      <DashboardPanel
        title="Archive product"
        description="Hide this product from active workspace views without deleting its data."
        className="danger-panel"
      >
        <div className="danger-action">
          <div>
            <strong>
              {config.data.site.archived_at ? 'This product is archived' : 'Archive this product'}
            </strong>
            <p>You can restore an archived product from the product inventory.</p>
          </div>
          <Button
            variant={config.data.site.archived_at ? 'secondary' : 'destructive'}
            type="button"
            loading={archiveSite.isPending}
            disabled={archiveSite.isPending}
            onClick={() => setShowArchiveConfirm(true)}
          >
            {config.data.site.archived_at ? 'Restore product' : 'Archive product'}
          </Button>
        </div>
      </DashboardPanel>
      {showArchiveConfirm && (
        <SettingsDialog
          title={config.data.site.archived_at ? 'Restore product' : 'Archive product'}
          onClose={() => !archiveSite.isPending && setShowArchiveConfirm(false)}
        >
          <div className="settings-confirm">
            <p>
              <strong>{config.data.site.name}</strong>
              {config.data.site.archived_at
                ? ' will return to active workspace views.'
                : ' will be hidden from active workspace views. Its data will be retained.'}
            </p>
            {archiveSite.isError && <div className="form-error">{archiveSite.error.message}</div>}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={archiveSite.isPending}
                onClick={() => setShowArchiveConfirm(false)}
              >
                Cancel
              </Button>
              <Button
                variant={config.data.site.archived_at ? 'primary' : 'destructive'}
                type="button"
                loading={archiveSite.isPending}
                disabled={archiveSite.isPending}
                onClick={() => archiveSite.mutate(!config.data.site.archived_at)}
              >
                {archiveSite.isPending
                  ? config.data.site.archived_at
                    ? 'Restoring…'
                    : 'Archiving…'
                  : config.data.site.archived_at
                    ? 'Restore product'
                    : 'Archive product'}
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}
