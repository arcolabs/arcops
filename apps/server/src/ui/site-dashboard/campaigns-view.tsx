import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { Button } from '@cloudflare/kumo/components/button';

import type { AnalyticsRange } from '@/ui/analytics-range';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  PeriodBadge,
  DashboardStateNotice,
} from '@/ui/dashboard';
import { formatCount, formatMoneyCard, formatMoneyCents, formatPercent } from '@/ui/format';
import { apiFetch } from '@/ui/query-request';
import { SettingsDialog } from '@/ui/workspace-settings';
import {
  siteCampaignsQueryOptions,
  siteUnknownCampaignsQueryOptions,
  type Campaign,
} from '@/ui/query-options';

type CampaignDraft = {
  label: string;
  destination: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_term: string;
  utm_content: string;
  notes: string;
};

const EMPTY_DRAFT: CampaignDraft = {
  label: '',
  destination: '',
  utm_source: '',
  utm_medium: '',
  utm_campaign: '',
  utm_term: '',
  utm_content: '',
  notes: '',
};

export function CampaignsView({
  workspaceId,
  siteId,
  range,
  readOnly = false,
  includeRevenue = true,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  readOnly?: boolean;
  includeRevenue?: boolean;
}) {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<CampaignDraft>(EMPTY_DRAFT);
  const [selected, setSelected] = useState<Campaign | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const campaigns = useQuery({
    ...siteCampaignsQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const unknown = useQuery({
    ...siteUnknownCampaignsQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const queryKey = siteCampaignsQueryOptions(workspaceId, siteId, range).queryKey;
  const createCampaign = useMutation({
    mutationFn: () =>
      apiFetch<{ campaign: Campaign }>(`/api/sites/${siteId}/campaigns`, {
        method: 'POST',
        body: JSON.stringify(draft),
      }),
    onSuccess: async () => {
      setDraft(EMPTY_DRAFT);
      setCreating(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({
          queryKey: siteUnknownCampaignsQueryOptions(workspaceId, siteId, range).queryKey,
        }),
      ]);
    },
  });
  const deleteCampaign = useMutation({
    mutationFn: (campaignId: number) =>
      apiFetch<{ ok: true }>(`/api/sites/${siteId}/campaigns/${campaignId}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setShowDeleteConfirm(false);
      setSelected(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({
          queryKey: siteUnknownCampaignsQueryOptions(workspaceId, siteId, range).queryKey,
        }),
      ]);
    },
  });
  if (campaigns.isPending) {
    return (
      <DashboardLoading
        title="Campaigns"
        description="Create durable tracked links and compare acquisition performance by campaign."
        metrics={4}
        panels={2}
        showHeader={false}
        toolbar
      />
    );
  }
  if (campaigns.isError) {
    return (
      <DashboardError
        title="Campaigns are unavailable"
        error={campaigns.error}
        onRetry={() => void campaigns.refetch()}
      />
    );
  }
  const rows = campaigns.data.campaigns;
  const totals = rows.reduce(
    (sum, row) => ({
      sessions: sum.sessions + row.sessions,
      conversions: sum.conversions + row.conversions,
      revenue: sum.revenue + row.revenue,
    }),
    { sessions: 0, conversions: 0, revenue: 0 },
  );

  return (
    <div className="site-dashboard">
      {!readOnly && (
        <div className="arcops-dashboard-local-toolbar">
          <button
            type="button"
            onClick={() => setCreating((value) => !value)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 30,
              padding: '0 14px',
              borderRadius: 999,
              border: 0,
              background: '#18181b',
              color: '#fff',
              font: 'inherit',
              fontSize: 12.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {creating ? 'Cancel' : 'New campaign'}
          </button>
        </div>
      )}
      {rows.length === 0 ? (
        <DashboardStateNotice
          title="No campaign links are tracked yet."
          body="Campaigns measure first-touch attribution for links you create here, so nothing is attributed until at least one link exists."
          action={
            !readOnly ? (
              <Button variant="secondary" size="sm" type="button" onClick={() => setCreating(true)}>
                Create a campaign link
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="dashboard-metrics">
          <DashboardMetric
            label="Campaigns"
            definitionId="campaigns"
            value={formatCount(rows.length)}
            detail="Saved tracked links"
          />
          <DashboardMetric
            label="Sessions"
            definitionId="campaignSessions"
            value={formatCount(totals.sessions)}
            detail="Campaign-attributed sessions"
          />
          <DashboardMetric
            label="Conversions"
            definitionId="campaignConversions"
            value={formatCount(totals.conversions)}
            detail={
              totals.sessions
                ? `${formatPercent(totals.conversions / totals.sessions)} conversion rate`
                : 'No campaign sessions'
            }
          />
          {includeRevenue && (
            <DashboardMetric
              label="Revenue"
              definitionId="campaignRevenue"
              value={formatMoneyCard(totals.revenue)}
              detail="First-touch campaign revenue"
            />
          )}
        </div>
      )}

      <DashboardPanel
        title="Campaign links"
        description="Create durable UTM links and compare their traffic and revenue."
      >
        {creating && (
          <form
            className="campaign-form"
            onSubmit={(event) => {
              event.preventDefault();
              createCampaign.mutate();
            }}
          >
            <CampaignField
              label="Label"
              value={draft.label}
              onChange={(value) => setDraft({ ...draft, label: value })}
              placeholder="Product Hunt launch"
              required
            />
            <CampaignField
              label="Destination"
              value={draft.destination}
              onChange={(value) => setDraft({ ...draft, destination: value })}
              placeholder="https://example.com/pricing"
              type="url"
              required
            />
            <CampaignField
              label="Source"
              value={draft.utm_source}
              onChange={(value) => setDraft({ ...draft, utm_source: value })}
              placeholder="producthunt"
              required
            />
            <CampaignField
              label="Medium"
              value={draft.utm_medium}
              onChange={(value) => setDraft({ ...draft, utm_medium: value })}
              placeholder="referral"
            />
            <CampaignField
              label="Campaign"
              value={draft.utm_campaign}
              onChange={(value) => setDraft({ ...draft, utm_campaign: value })}
              placeholder="launch_2026"
            />
            <CampaignField
              label="Term"
              value={draft.utm_term}
              onChange={(value) => setDraft({ ...draft, utm_term: value })}
              placeholder="automation_tools"
            />
            <CampaignField
              label="Content"
              value={draft.utm_content}
              onChange={(value) => setDraft({ ...draft, utm_content: value })}
              placeholder="hero_button"
            />
            <div className="campaign-form-notes">
              <label className="label" htmlFor="campaign-notes">
                Notes
              </label>
              <textarea
                className="input"
                id="campaign-notes"
                value={draft.notes}
                onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
              />
            </div>
            <div className="campaign-form-actions">
              {createCampaign.isError && (
                <span className="form-error">{createCampaign.error.message}</span>
              )}
              <button className="btn btn-primary" type="submit" disabled={createCampaign.isPending}>
                {createCampaign.isPending ? 'Creating…' : 'Create campaign'}
              </button>
            </div>
          </form>
        )}
        {rows.length === 0 ? (
          <div className="state">No campaigns configured for this product.</div>
        ) : (
          <div className="arcops-data-table">
            <table className="campaigns-table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>UTM</th>
                  <th className="num">Sessions</th>
                  <th className="num">Conversions</th>
                  {includeRevenue && <th className="num">Revenue</th>}
                  {!readOnly && <th className="num">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((campaign) => (
                  <tr key={campaign.id}>
                    <td>
                      <span className="traffic-source-name">{campaign.label}</span>
                      <small className="table-subline">{campaign.destination}</small>
                    </td>
                    <td>
                      <span className="traffic-source-name">{campaign.utm_source}</span>
                      <small className="table-subline">
                        {[campaign.utm_medium, campaign.utm_campaign].filter(Boolean).join(' · ') ||
                          'Source only'}
                      </small>
                    </td>
                    <td className="num">{formatCount(campaign.sessions)}</td>
                    <td className="num">
                      {formatCount(campaign.conversions)}
                      <small className="table-subline">{formatPercent(campaign.conv_rate)}</small>
                    </td>
                    {includeRevenue && (
                      <td className="num">{formatMoneyCents(campaign.revenue)}</td>
                    )}
                    {!readOnly && (
                      <td className="num">
                        <button
                          className="table-text-action"
                          type="button"
                          onClick={() => setSelected(campaign)}
                        >
                          Open
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DashboardPanel>

      {unknown.isError && (
        <div className="dashboard-diagnostic" role="status">
          <strong>Unmanaged campaign traffic is unavailable.</strong>
          <span>{unknown.error?.message}</span>
        </div>
      )}

      {(unknown.data?.unknown.length ?? 0) > 0 && (
        <DashboardPanel
          title="Unmanaged UTM traffic"
          description="Tracked UTM tuples seen in sessions but not covered by a saved campaign."
          action={
            <PeriodBadge>{formatCount(unknown.data?.unknown.length ?? 0)} discovered</PeriodBadge>
          }
        >
          <div className="arcops-data-table">
            <table className="unknown-campaigns-table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Medium</th>
                  <th>Campaign</th>
                  <th className="num">Visitors</th>
                  <th className="num">Sessions</th>
                  {!readOnly && <th className="num">Action</th>}
                </tr>
              </thead>
              <tbody>
                {unknown.data?.unknown.map((row, index) => (
                  <tr key={`${row.utm_source}-${row.utm_medium}-${row.utm_campaign}-${index}`}>
                    <td>
                      <span className="traffic-source-name">{row.utm_source}</span>
                    </td>
                    <td>{row.utm_medium || 'Not set'}</td>
                    <td>{row.utm_campaign || 'Not set'}</td>
                    <td className="num">{formatCount(Number(row.visitors))}</td>
                    <td className="num">{formatCount(Number(row.sessions))}</td>
                    {!readOnly && (
                      <td className="num">
                        <button
                          className="table-text-action"
                          type="button"
                          onClick={() => {
                            setDraft({
                              ...EMPTY_DRAFT,
                              label: row.utm_campaign || row.utm_source,
                              utm_source: row.utm_source,
                              utm_medium: row.utm_medium,
                              utm_campaign: row.utm_campaign,
                            });
                            setCreating(true);
                          }}
                        >
                          Manage
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </DashboardPanel>
      )}

      {selected && (
        <CampaignDetail
          campaign={selected}
          deleting={deleteCampaign.isPending}
          onClose={() => {
            setShowDeleteConfirm(false);
            setSelected(null);
          }}
          onDelete={() => setShowDeleteConfirm(true)}
        />
      )}
      {selected && showDeleteConfirm && (
        <SettingsDialog
          title="Delete campaign"
          onClose={() => !deleteCampaign.isPending && setShowDeleteConfirm(false)}
        >
          <div className="settings-confirm">
            <p>
              <strong>{selected.label}</strong> will no longer be managed in Arcops. Existing shared
              links will keep their UTM parameters.
            </p>
            {deleteCampaign.isError && (
              <div className="form-error">{deleteCampaign.error.message}</div>
            )}
            <div className="settings-dialog-actions">
              <button
                className="btn btn-secondary"
                type="button"
                disabled={deleteCampaign.isPending}
                onClick={() => setShowDeleteConfirm(false)}
              >
                Cancel
              </button>
              <button
                className="btn btn-danger"
                type="button"
                disabled={deleteCampaign.isPending}
                onClick={() => deleteCampaign.mutate(selected.id)}
              >
                {deleteCampaign.isPending ? 'Deleting…' : 'Delete campaign'}
              </button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}

function CampaignField({
  label,
  value,
  onChange,
  placeholder,
  required = false,
  type = 'text',
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  required?: boolean;
  type?: string;
}) {
  const id = `campaign-${label.toLowerCase()}`;
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input
        className="input"
        id={id}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        required={required}
      />
    </div>
  );
}

function CampaignDetail({
  campaign,
  deleting,
  onClose,
  onDelete,
}: {
  campaign: Campaign;
  deleting: boolean;
  onClose: () => void;
  onDelete: () => void;
}) {
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let active = true;
    void QRCode.toDataURL(campaign.url, {
      width: 240,
      margin: 2,
      color: { dark: '#111111', light: '#ffffff' },
    }).then((value) => {
      if (active) setQr(value);
    });
    return () => {
      active = false;
    };
  }, [campaign.url]);
  return (
    <DashboardPanel title={campaign.label} description="Tracked link and QR code">
      <div className="campaign-detail">
        <div>
          <label className="label" htmlFor="campaign-url">
            Tracked URL
          </label>
          <div className="copy-row">
            <input className="input" id="campaign-url" value={campaign.url} readOnly />
            <button
              className="btn btn-secondary"
              type="button"
              onClick={() =>
                void navigator.clipboard.writeText(campaign.url).then(() => setCopied(true))
              }
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div className="setting-list campaign-detail-facts">
            <div className="setting-row">
              <span className="setting-label">Destination</span>
              <span className="setting-value">{campaign.destination}</span>
              <span />
            </div>
            <div className="setting-row">
              <span className="setting-label">Performance</span>
              <span className="setting-value">
                {formatCount(campaign.sessions)} sessions · {formatCount(campaign.conversions)}{' '}
                conversions · {formatMoneyCents(campaign.revenue)}
              </span>
              <span />
            </div>
          </div>
          <div className="campaign-detail-actions">
            <button className="btn btn-secondary" type="button" onClick={onClose}>
              Close
            </button>
            <button className="btn btn-danger" type="button" onClick={onDelete} disabled={deleting}>
              {deleting ? 'Deleting…' : 'Delete campaign'}
            </button>
          </div>
        </div>
        <div className="campaign-qr">
          {qr ? (
            <img src={qr} alt={`QR code for ${campaign.label}`} />
          ) : (
            <div className="skeleton" />
          )}
        </div>
      </div>
    </DashboardPanel>
  );
}
