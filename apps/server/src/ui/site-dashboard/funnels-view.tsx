import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';

import type { AnalyticsRange } from '@/ui/analytics-range';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  DashboardStateNotice,
} from '@/ui/dashboard';
import { ArcopsEChart, type ArcopsEChartOption } from '@/ui/echart';
import { formatCount, formatPercent } from '@/ui/format';
import { apiFetch } from '@/ui/query-request';
import { GrokSelect } from '@/ui/grok-select';
import { SettingsDialog } from '@/ui/workspace-settings';
import { siteFunnelDetailQueryOptions, siteFunnelsQueryOptions } from '@/ui/query-options';

type StepDraft = {
  type: 'pageview' | 'event';
  value: string;
  label: string;
};

const NEW_STEPS: StepDraft[] = [
  { type: 'pageview', value: '/', label: 'Landing page' },
  { type: 'pageview', value: '/pricing', label: 'Pricing' },
];

export function FunnelsDashboard({
  workspaceId,
  siteId,
  range,
  readOnly = false,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  readOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [label, setLabel] = useState('');
  const [notes, setNotes] = useState('');
  const [steps, setSteps] = useState<StepDraft[]>(NEW_STEPS);
  const funnels = useQuery({
    ...siteFunnelsQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const detail = useQuery({
    ...siteFunnelDetailQueryOptions(workspaceId, siteId, selectedId ?? 0, range),
    enabled: Boolean(workspaceId && selectedId),
  });
  const listKey = siteFunnelsQueryOptions(workspaceId, siteId, range).queryKey;
  const createFunnel = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/funnels`, {
        method: 'POST',
        body: JSON.stringify({
          label,
          notes,
          steps: steps.map((step) => ({
            type: step.type,
            value: step.value,
            label: step.label || undefined,
          })),
        }),
      }),
    onSuccess: async () => {
      setLabel('');
      setNotes('');
      setSteps(NEW_STEPS);
      setCreating(false);
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });
  const deleteFunnel = useMutation({
    mutationFn: (funnelId: number) =>
      apiFetch(`/api/sites/${siteId}/funnels/${funnelId}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setShowDeleteConfirm(false);
      setSelectedId(null);
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  if (funnels.isPending) {
    return (
      <DashboardLoading
        title="Funnels"
        description="Measure strictly ordered product journeys from entry through completion."
        metrics={4}
        panels={2}
        showHeader={false}
        toolbar
      />
    );
  }
  if (funnels.isError) {
    return (
      <DashboardError
        title="Funnels are unavailable"
        error={funnels.error}
        onRetry={() => void funnels.refetch()}
      />
    );
  }
  const rows = funnels.data.funnels;
  const trackedVisitors = rows.reduce((sum, row) => sum + row.entry_visitors, 0);
  const completedVisitors = rows.reduce((sum, row) => sum + row.final_visitors, 0);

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
            {creating ? 'Cancel' : 'New funnel'}
          </button>
        </div>
      )}
      {funnels.data.truncated && (
        <div className="funnel-warning">
          High-volume sample: funnel counts and conversion ratios use the endpoint safety ceiling.
          Narrow the window for complete data.
        </div>
      )}
      {rows.length === 0 ? (
        <DashboardStateNotice
          title="No funnels are configured yet."
          body="A funnel needs at least two ordered steps before it can measure anything, so there is nothing to convert here yet."
          action={
            !readOnly ? (
              <Button variant="secondary" size="sm" type="button" onClick={() => setCreating(true)}>
                Create a funnel
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="dashboard-metrics">
          <DashboardMetric
            label="Funnels"
            definitionId="funnels"
            value={formatCount(rows.length)}
            detail="Active conversion paths"
          />
          <DashboardMetric
            label="Entrants"
            definitionId="entrants"
            value={formatCount(trackedVisitors)}
            detail="Visitors entering tracked funnels"
          />
          <DashboardMetric
            label="Completions"
            definitionId="completions"
            value={formatCount(completedVisitors)}
            detail="Visitors reaching final steps"
          />
          <DashboardMetric
            label="Blended conversion"
            definitionId="blendedConversion"
            value={trackedVisitors ? formatPercent(completedVisitors / trackedVisitors) : '0.0%'}
            detail="Across active funnels"
          />
        </div>
      )}

      <DashboardPanel
        title="Conversion funnels"
        description="Strictly ordered pageview and custom-event paths."
      >
        {creating && (
          <form
            className="funnel-form"
            onSubmit={(event) => {
              event.preventDefault();
              createFunnel.mutate();
            }}
          >
            <div className="funnel-form-meta">
              <div>
                <label className="label" htmlFor="funnel-label">
                  Name
                </label>
                <input
                  className="input"
                  id="funnel-label"
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder="Visit to checkout"
                  required
                />
              </div>
              <div>
                <label className="label" htmlFor="funnel-notes">
                  Notes
                </label>
                <input
                  className="input"
                  id="funnel-notes"
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder="Optional context"
                />
              </div>
            </div>
            <div className="funnel-step-editor">
              {steps.map((step, index) => (
                <div className="funnel-step-edit" key={index}>
                  <span className="funnel-step-number">{index + 1}</span>
                  <div style={{ minWidth: 140 }}>
                    <GrokSelect
                      value={step.type}
                      options={[
                        { value: 'pageview', label: 'Pageview' },
                        { value: 'event', label: 'Event' },
                      ]}
                      ariaLabel={`Step ${index + 1} type`}
                      onChange={(value) => updateStep(index, { type: value as StepDraft['type'] })}
                    />
                  </div>
                  <input
                    className="input"
                    value={step.value}
                    onChange={(event) => updateStep(index, { value: event.target.value })}
                    placeholder={step.type === 'pageview' ? '/pricing' : 'checkout_started'}
                    required
                  />
                  <input
                    className="input"
                    value={step.label}
                    onChange={(event) => updateStep(index, { label: event.target.value })}
                    placeholder="Display label"
                  />
                  <button
                    className="btn btn-ghost btn-sm"
                    type="button"
                    onClick={() =>
                      setSteps((current) => current.filter((_, stepIndex) => stepIndex !== index))
                    }
                    disabled={steps.length <= 2}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
            <div className="funnel-form-actions">
              <button
                className="btn btn-secondary"
                type="button"
                onClick={() =>
                  setSteps((current) => [...current, { type: 'pageview', value: '', label: '' }])
                }
              >
                Add step
              </button>
              {createFunnel.isError && (
                <span className="form-error">{createFunnel.error.message}</span>
              )}
              <button
                className="btn btn-primary"
                type="submit"
                disabled={createFunnel.isPending || steps.length < 2}
              >
                {createFunnel.isPending ? 'Creating…' : 'Create funnel'}
              </button>
            </div>
          </form>
        )}
        {rows.length === 0 ? (
          <div className="state">No funnels configured for this product.</div>
        ) : (
          <div className="arcops-data-table">
            <table className="funnels-table">
              <thead>
                <tr>
                  <th>Funnel</th>
                  <th className="num">Steps</th>
                  <th className="num">Entered</th>
                  <th className="num">Completed</th>
                  <th className="num">Conversion</th>
                  <th className="num">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((funnel) => (
                  <tr key={funnel.id}>
                    <td>
                      <span className="traffic-source-name">{funnel.label}</span>
                      <small className="table-subline">
                        {funnel.steps.map((step) => step.label || step.value).join(' → ')}
                      </small>
                    </td>
                    <td className="num">{formatCount(funnel.step_count)}</td>
                    <td className="num">{formatCount(funnel.entry_visitors)}</td>
                    <td className="num">{formatCount(funnel.final_visitors)}</td>
                    <td className="num">{formatPercent(funnel.overall_conv)}</td>
                    <td className="num">
                      <button
                        className="table-text-action"
                        type="button"
                        onClick={() => setSelectedId(funnel.id)}
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DashboardPanel>

      {selectedId && (
        <DashboardPanel
          title={detail.data?.funnel.label ?? 'Funnel detail'}
          description={detail.data?.funnel.notes || 'Step-by-step conversion and drop-off.'}
        >
          {detail.isPending ? (
            <div className="state">Computing funnel…</div>
          ) : detail.data ? (
            <>
              {detail.data.truncated && (
                <div className="funnel-warning">
                  High-volume sample: step counts use the endpoint safety ceiling. Narrow the window
                  for complete data.
                </div>
              )}
              <ArcopsEChart
                option={buildFunnelOption(detail.data.results)}
                ariaLabel={`Funnel ${detail.data.funnel.label} step conversion`}
              />
              <div className="funnel-detail-actions">
                <button
                  className="btn btn-secondary"
                  type="button"
                  onClick={() => setSelectedId(null)}
                >
                  Close
                </button>
                {!readOnly && (
                  <button
                    className="btn btn-danger"
                    type="button"
                    disabled={deleteFunnel.isPending}
                    onClick={() => setShowDeleteConfirm(true)}
                  >
                    Delete funnel
                  </button>
                )}
              </div>
            </>
          ) : detail.isError ? (
            <DashboardError
              title="Funnel detail is unavailable"
              error={detail.error}
              onRetry={() => void detail.refetch()}
            />
          ) : (
            <div className="state">Funnel detail is unavailable.</div>
          )}
        </DashboardPanel>
      )}
      {selectedId && detail.data && showDeleteConfirm && (
        <SettingsDialog
          title="Delete funnel"
          onClose={() => !deleteFunnel.isPending && setShowDeleteConfirm(false)}
        >
          <div className="settings-confirm">
            <p>
              <strong>{detail.data.funnel.label}</strong> and its saved definition will be removed.
            </p>
            {deleteFunnel.isError && <div className="form-error">{deleteFunnel.error.message}</div>}
            <div className="settings-dialog-actions">
              <button
                className="btn btn-secondary"
                type="button"
                disabled={deleteFunnel.isPending}
                onClick={() => setShowDeleteConfirm(false)}
              >
                Cancel
              </button>
              <button
                className="btn btn-danger"
                type="button"
                disabled={deleteFunnel.isPending}
                onClick={() => deleteFunnel.mutate(selectedId)}
              >
                {deleteFunnel.isPending ? 'Deleting…' : 'Delete funnel'}
              </button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );

  function updateStep(index: number, patch: Partial<StepDraft>) {
    setSteps((current) =>
      current.map((step, stepIndex) => (stepIndex === index ? { ...step, ...patch } : step)),
    );
  }
}

type FunnelStepResult = {
  index: number;
  type: 'pageview' | 'event';
  value: string;
  label?: string;
  visitors: number;
  conv_from_first: number;
  conv_from_prev: number;
  drop_off: number;
};

/** Orange sequential ramp: brand orange at the entry step fading lighter down
    the funnel, per the chart palette in docs/design/design.md §4. */
function funnelStepColor(index: number, count: number): string {
  const stops = ['#f6821f', '#f99845', '#fbad41', '#fcc26b', '#fdd79b'];
  if (count <= 1) return stops[0];
  const position = (index / (count - 1)) * (stops.length - 1);
  return stops[Math.round(position)];
}

function buildFunnelOption(results: FunnelStepResult[]): ArcopsEChartOption {
  return {
    tooltip: {
      trigger: 'item',
      borderColor: 'var(--border-strong)',
      backgroundColor: 'var(--surface)',
      textStyle: { color: 'var(--text)' },
      formatter: (params: unknown) => {
        const point = params as { data: { step: FunnelStepResult } };
        const step = point.data.step;
        const rows = [
          `<strong>${formatCount(step.visitors)}</strong> visitors · ${formatPercent(step.conv_from_first)} of entrants`,
        ];
        if (step.index > 0) {
          rows.push(
            `${formatCount(step.drop_off)} dropped · ${formatPercent(Math.max(0, 1 - step.conv_from_prev))} step loss`,
          );
        }
        rows.push(`<span style="color:var(--text-2)">${step.type} · ${step.value}</span>`);
        return `<div style="font-weight:600">${step.index + 1}. ${step.label || step.value}</div>${rows.map((row) => `<div>${row}</div>`).join('')}`;
      },
    },
    series: [
      {
        type: 'funnel',
        left: '22%',
        width: '56%',
        top: 8,
        bottom: 8,
        sort: 'none',
        gap: 4,
        minSize: '14%',
        label: {
          show: true,
          position: 'left',
          color: 'var(--text-2)',
          fontSize: 11,
          lineHeight: 15,
          formatter: (params: unknown) => {
            const point = params as { name: string; data: { step: FunnelStepResult } };
            const step = point.data.step;
            return `${step.index + 1}. ${point.name}\n${formatCount(step.visitors)} · ${formatPercent(step.conv_from_first)} of entrants`;
          },
        },
        labelLine: { lineStyle: { color: 'var(--border-strong)' } },
        itemStyle: { borderColor: 'var(--surface)', borderWidth: 2, borderRadius: 3 },
        emphasis: { label: { color: 'var(--text)' } },
        data: results.map((step) => ({
          name: step.label || step.value,
          value: step.visitors,
          step,
          itemStyle: { color: funnelStepColor(step.index, results.length) },
        })),
      },
    ],
  };
}
