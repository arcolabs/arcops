import { apiGet } from '../api';
import { resolveAuth } from '../config';
import {
  detectOutputFormat,
  error,
  formatUsdCents,
  info,
  printJson,
  printTable,
  type OutputFormat,
} from '../output';

export interface WorkspaceToolsUsageResponse {
  days: number;
  since: string;
  summary: {
    total_calls: number;
    succeeded_calls: number;
    cache_hits: number;
    failed_calls: number;
    refunded_calls: number;
    total_raw_cost_micros: number;
    total_billed_cents: number;
    by_tool: Array<{
      tool_name: string;
      calls: number;
      cache_hits: number;
      raw_cost_micros: number;
      billed_cents: number;
    }>;
    by_billing_mode: Array<{
      billing_mode: string;
      calls: number;
      raw_cost_micros: number;
      billed_cents: number;
    }>;
  };
  entries: Array<{
    usage_uid: string;
    site_id: number | null;
    site_domain: string | null;
    actor_type: string;
    tool_name: string;
    provider: string;
    billing_mode: string;
    cache_hit: boolean;
    raw_cost_micros: number;
    billed_cents: number;
    status: string;
    created_at: string;
    completed_at: string | null;
  }>;
}

function outputFormat(flag?: string): OutputFormat {
  return detectOutputFormat(flag === 'table' ? 'text' : flag);
}

function formatMicrosUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

export async function usage(args: {
  days?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  let days: number | undefined;
  if (args.days !== undefined) {
    const trimmed = args.days.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
      error(`Invalid --days "${args.days}" (expected integer 1..365).`);
      process.exit(2);
    }
    days = parsed;
  }

  const auth = resolveAuth(args);
  const result = await apiGet<WorkspaceToolsUsageResponse>('/api/workspace/tools/usage', {
    api: auth.api,
    token: auth.token,
    query: days !== undefined ? { days } : undefined,
  });

  if (outputFormat(args.output) === 'json') return printJson(result);

  const s = result.summary;
  info(
    `Workspace tool usage (${result.days}d since ${result.since}): calls=${s.total_calls}, ` +
      `succeeded=${s.succeeded_calls}, cache_hits=${s.cache_hits}, failed=${s.failed_calls}, ` +
      `refunded=${s.refunded_calls}, raw_cost=${formatMicrosUsd(s.total_raw_cost_micros)}, ` +
      `billed=${formatUsdCents(s.total_billed_cents)}`,
  );

  if (s.by_tool.length > 0) {
    info('By tool:');
    printTable(
      s.by_tool.map((t) => ({
        tool_name: t.tool_name,
        calls: t.calls,
        cache_hits: t.cache_hits,
        raw_cost_usd: formatMicrosUsd(t.raw_cost_micros),
        billed: formatUsdCents(t.billed_cents),
      })),
      ['tool_name', 'calls', 'cache_hits', 'raw_cost_usd', 'billed'],
    );
  }

  info('Recent entries:');
  printTable(
    result.entries.map((e) => ({
      usage_uid: e.usage_uid,
      tool_name: e.tool_name,
      site: e.site_domain ?? (e.site_id != null ? `#${e.site_id}` : 'workspace'),
      billing_mode: e.billing_mode,
      status: e.status,
      billed: formatUsdCents(e.billed_cents),
      created_at: e.created_at,
    })),
    ['usage_uid', 'tool_name', 'site', 'billing_mode', 'status', 'billed', 'created_at'],
  );
}
