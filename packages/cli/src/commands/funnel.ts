import { resolveAuth } from '../config';
import { apiGet, apiPost } from '../api';
import { detectOutputFormat, printJson, printTable, error, emitError, info, success, warn } from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';

export type FunnelStepInput = {
  type: 'pageview' | 'event';
  value: string;
  label?: string;
};

export type FunnelResultRow = {
  index?: number;
  type: string;
  value: string;
  label?: string;
  visitors?: number;
  conv_from_first?: number;
  conv_from_prev?: number;
  drop_off?: number;
};

export type FunnelShowResponse = {
  funnel: Record<string, unknown>;
  results?: FunnelResultRow[];
  period?: string;
  truncated?: boolean;
};

function formatPercent(ratio: unknown): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '-';
  const pct = ratio * 100;
  if (pct === 0 || pct === 100 || Number.isInteger(pct)) return `${pct}%`;
  return `${pct.toFixed(1)}%`;
}

export function formatFunnelStepsSummary(steps: unknown): string {
  if (!Array.isArray(steps) || steps.length === 0) return '-';
  const parts: string[] = [];
  for (const s of steps) {
    if (!s || typeof s !== 'object') continue;
    const item = s as Record<string, unknown>;
    const type = typeof item.type === 'string' ? item.type.trim() : '';
    const value = typeof item.value === 'string' ? item.value.trim() : '';
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const base = type && value ? `${type}:${value}` : value || type || '?';
    parts.push(label ? `${base} (${label})` : base);
  }
  return parts.length > 0 ? parts.join(' -> ') : '-';
}

export function formatFunnelResultRows(
  results: readonly FunnelResultRow[],
): Record<string, unknown>[] {
  return results.map((r, i) => ({
    step: typeof r.index === 'number' ? r.index + 1 : i + 1,
    label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : '-',
    target: `${r.type}:${r.value}`,
    visitors: typeof r.visitors === 'number' ? r.visitors : 0,
    conv_prev: formatPercent(r.conv_from_prev),
    conv_total: formatPercent(r.conv_from_first),
    drop_off: typeof r.drop_off === 'number' ? r.drop_off : 0,
  }));
}

/**
 * Parses `--steps` input as either:
 *   1. A JSON array of `{ type: 'pageview' | 'event', value: string, label?: string }`
 *   2. Compact comma-separated spec: `pageview:/,event:signup,event:checkout_completed`
 */
export function parseFunnelStepsArg(raw: string): FunnelStepInput[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return null;
      const out: FunnelStepInput[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') return null;
        if (item.type !== 'pageview' && item.type !== 'event') return null;
        const val = typeof item.value === 'string' ? item.value.trim() : '';
        if (!val) return null;
        out.push({
          type: item.type,
          value: val,
          ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim() } : {}),
        });
      }
      return out.length >= 2 ? out : null;
    } catch {
      return null;
    }
  }

  const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
  const out: FunnelStepInput[] = [];
  for (const part of parts) {
    const colon = part.indexOf(':');
    if (colon <= 0) return null;
    const type = part.slice(0, colon).trim();
    const value = part.slice(colon + 1).trim();
    if ((type !== 'pageview' && type !== 'event') || !value) return null;
    out.push({ type, value });
  }
  return out.length >= 2 ? out : null;
}

export async function ls(args: {
  site?: string; token?: string; api?: string; workspace?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const data = await apiGet<{ funnels: Record<string, unknown>[] }>(
    `/api/sites/${site.id}/funnels`,
    { api: auth.api, token: auth.token },
  );
  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data.funnels);
  printTable(data.funnels, ['id', 'label', 'step_count']);
}

export async function show(args: {
  site?: string; id?: string; token?: string; api?: string; workspace?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  if (!args.id) { error('--id required'); process.exit(2); }
  const funnelId = Number(args.id);
  if (!Number.isFinite(funnelId)) { error('invalid funnel id'); process.exit(2); }
  const data = await apiGet<FunnelShowResponse>(
    `/api/sites/${site.id}/funnels/${funnelId}`,
    { api: auth.api, token: auth.token },
  );
  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data);

  const funnel = data.funnel;
  const stepCount = Array.isArray(funnel.steps) ? funnel.steps.length : (data.results?.length ?? 0);
  const period = typeof data.period === 'string' && data.period.trim() ? data.period.trim() : '30d';
  info(
    `Funnel #${String(funnel.id ?? funnelId)}: ${String(funnel.label ?? '')} (${period}, ${stepCount} steps)`,
  );
  if (typeof funnel.notes === 'string' && funnel.notes.trim()) {
    info(`Notes: ${funnel.notes.trim()}`);
  }
  if (data.truncated === true) {
    warn('Sample truncated at server row cap.');
  }
  if (Array.isArray(data.results) && data.results.length > 0) {
    printTable(formatFunnelResultRows(data.results), [
      'step',
      'label',
      'target',
      'visitors',
      'conv_prev',
      'conv_total',
      'drop_off',
    ]);
    return;
  }
  printTable(
    [
      {
        id: funnel.id,
        label: funnel.label,
        steps: formatFunnelStepsSummary(funnel.steps),
        notes: funnel.notes ?? '-',
        created_at: funnel.created_at ?? '-',
      },
    ],
    ['id', 'label', 'steps', 'notes', 'created_at'],
  );
}

export async function create(args: {
  site?: string;
  label?: string;
  steps?: string;
  notes?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const label = (args.label ?? '').trim();
  if (!label) {
    emitError(Object.assign(new Error('--label is required'), { code: 'invalid_argument' }), args.output);
    process.exit(2);
  }
  const steps = parseFunnelStepsArg(args.steps ?? '');
  if (!steps) {
    emitError(
      Object.assign(
        new Error('--steps must be 2+ steps (JSON array or comma-separated type:value, e.g. "pageview:/,event:signup")'),
        { code: 'invalid_argument' },
      ),
      args.output,
    );
    process.exit(2);
  }
  const body: Record<string, unknown> = { label, steps };
  if (args.notes && args.notes.trim()) body.notes = args.notes.trim();

  const data = await apiPost<{ funnel: Record<string, unknown> }>(
    `/api/sites/${site.id}/funnels`,
    { api: auth.api, token: auth.token, body },
  );
  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data.funnel);
  success(`Created funnel "${label}" (id=${String(data.funnel.id ?? '')}) on ${site.domain}`);
  printTable([data.funnel], ['id', 'label']);
}

export async function suggest(args: {
  site?: string;
  days?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args.days !== undefined) {
    const daysNum = Number(args.days);
    if (!Number.isInteger(daysNum) || daysNum < 1 || daysNum > 365) {
      emitError(
        Object.assign(new Error('--days must be an integer between 1 and 365'), { code: 'invalid_argument' }),
        args.output,
      );
      process.exit(2);
    }
    query.days = daysNum;
  }

  const data = await apiGet<{
    window_days: number;
    observed_events: Array<{ name: string; count: number; visitors: number }>;
    top_entry_pages: Array<{ pathname: string; sessions: number }>;
    suggestions: Array<{ label: string; notes: string; steps: FunnelStepInput[] }>;
  }>(`/api/sites/${site.id}/funnels/suggest`, { api: auth.api, token: auth.token, query });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data);

  info(
    `Funnel suggestions for ${site.domain} (${data.window_days}d): ${data.suggestions.length} suggestion(s), ${data.observed_events.length} custom event(s)`,
  );
  if (data.suggestions.length === 0) {
    info('No new funnel suggestions found.');
    return;
  }
  printTable(
    data.suggestions.map((s) => ({
      label: s.label,
      steps: s.steps.map((st) => `${st.type}:${st.value}`).join(' -> '),
      notes: s.notes,
    })),
    ['label', 'steps', 'notes'],
  );
}
