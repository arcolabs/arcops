import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import type { AnalyticsRange } from '@/ui/analytics-range';
import { DashboardError, DashboardPanel } from '@/ui/dashboard';
import { ArcopsEChart, type ArcopsEChartOption } from '@/ui/echart';
import { formatCount } from '@/ui/format';
import { siteFlowQueryOptions, type FlowNode } from '@/ui/query-options';
import { SelectMenu } from '@/ui/select-menu';

export function FlowView({
  workspaceId,
  siteId,
  range,
  includeRevenue = true,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  includeRevenue?: boolean;
}) {
  const [root, setRoot] = useState<string | null>(null);
  const [convertersOnly, setConvertersOnly] = useState(false);
  const effectiveConvertersOnly = includeRevenue ? convertersOnly : false;
  const flow = useQuery({
    ...siteFlowQueryOptions(workspaceId, siteId, root, effectiveConvertersOnly, range),
    enabled: Boolean(workspaceId),
  });
  const sankeyOption = useMemo<ArcopsEChartOption | null>(
    () => buildSankeyOption(flow.data?.root ?? null),
    [flow.data?.root],
  );

  return (
    <DashboardPanel
      title="Visitor flow"
      description="The most common ordered paths visitors take through the product."
    >
      <div className="flow-toolbar">
        {includeRevenue && (
          <label className="flow-check">
            <input
              type="checkbox"
              checked={convertersOnly}
              onChange={(event) => setConvertersOnly(event.target.checked)}
            />
            Paying visitors only
          </label>
        )}
        <SelectMenu
          className="compact-select-menu flow-root-select"
          value={flow.data?.root?.pathname || flow.data?.entryOptions[0]?.pathname || 'loading'}
          options={
            flow.data?.entryOptions.length
              ? flow.data.entryOptions.map((option) => ({
                  value: option.pathname,
                  label: option.pathname,
                  meta: `${formatCount(option.visitors)} visitors`,
                }))
              : [
                  {
                    value: 'loading',
                    label: flow.isPending ? 'Loading entry pages' : 'No entry pages',
                  },
                ]
          }
          ariaLabel="Visitor flow entry page"
          disabled={!flow.data?.entryOptions.length}
          onChange={setRoot}
        />
      </div>
      {flow.isPending ? (
        <div className="state">Computing visitor paths…</div>
      ) : flow.isError ? (
        <DashboardError
          title="Visitor flow is unavailable"
          error={flow.error}
          onRetry={() => void flow.refetch()}
        />
      ) : !flow.data?.root ? (
        <div className="state">No multi-page visitor flow exists in this period.</div>
      ) : (
        <>
          {flow.data.truncated && (
            <div className="flow-warning">
              High-volume sample: the visualization uses the endpoint safety ceiling.
            </div>
          )}
          {sankeyOption && (
            <ArcopsEChart
              className="flow-sankey"
              option={sankeyOption}
              ariaLabel="Visitor navigation flow"
              onClick={(params) => {
                const pathname = (params.data as { pathname?: string } | undefined)?.pathname;
                if (params.dataType === 'node' && pathname) setRoot(pathname);
              }}
            />
          )}
          <div className="flow-summary">
            <strong>{formatCount(flow.data.totalVisitors)}</strong> visitors analyzed ·{' '}
            <strong>{formatCount(flow.data.root.visitors)}</strong> reached{' '}
            {flow.data.root.pathname}
          </div>
        </>
      )}
    </DashboardPanel>
  );
}

function compactPath(value: string): string {
  if (value.length <= 24) return value;
  return `${value.slice(0, 21)}…`;
}

type SankeyNodeSpec = {
  key: string;
  pathname: string;
  visitors: number;
  depth: number;
};

/**
 * The flow payload is a tree, but the same pathname can appear at several
 * depths and under several parents. Sankey node names must be unique and
 * acyclic, so nodes are keyed by their full ancestry chain (`/a›/b›/c`) and
 * `layoutIterations: 0` pins each node to its depth column.
 */
function buildSankeyOption(root: FlowNode | null): ArcopsEChartOption | null {
  if (!root) return null;
  const nodes: SankeyNodeSpec[] = [];
  const links: Array<{ source: string; target: string; value: number }> = [];
  const visit = (node: FlowNode, depth: number, parentKey: string | null) => {
    const key = parentKey == null ? node.pathname : `${parentKey}›${node.pathname}`;
    nodes.push({ key, pathname: node.pathname, visitors: node.visitors, depth });
    if (parentKey != null) links.push({ source: parentKey, target: key, value: node.visitors });
    node.children?.forEach((child) => visit(child, depth + 1, key));
  };
  visit(root, 0, null);

  const leafName = (key: string | undefined) => key?.split('›').pop() ?? '';

  return {
    tooltip: {
      trigger: 'item',
      borderColor: 'var(--border-strong)',
      backgroundColor: 'var(--surface)',
      textStyle: { color: 'var(--text)' },
      formatter: (params: unknown) => {
        const point = params as {
          dataType: string;
          data: { pathname?: string; source?: string; target?: string; value?: number };
        };
        if (point.dataType === 'edge') {
          const from = leafName(point.data.source);
          const to = leafName(point.data.target);
          return `${from} → ${to}<br/><strong>${formatCount(point.data.value ?? 0)}</strong> visitors`;
        }
        return `${point.data.pathname ?? ''}<br/><strong>${formatCount(point.data.value ?? 0)}</strong> visitors`;
      },
    },
    series: [
      {
        type: 'sankey',
        left: 16,
        right: 120,
        top: 12,
        bottom: 12,
        nodeWidth: 14,
        nodeGap: 10,
        layoutIterations: 0,
        emphasis: { focus: 'adjacency' },
        data: nodes.map((node) => ({
          name: node.key,
          depth: node.depth,
          value: node.visitors,
          pathname: node.pathname,
          itemStyle: {
            color: 'var(--text)',
            opacity: node.depth === 0 ? 1 : 0.72,
            borderRadius: 3,
          },
          label: {
            color: 'var(--text-2)',
            fontSize: 11,
            formatter: () => `${compactPath(node.pathname)}  ${formatCount(node.visitors)}`,
          },
        })),
        links: links.map((link) => ({
          ...link,
          lineStyle: { color: 'var(--border-strong)', opacity: 0.28 },
        })),
      },
    ],
  };
}
