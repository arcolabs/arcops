import { resolveAuth } from '../config';
import { apiGet } from '../api';
import { detectOutputFormat, info, printJson, printTable } from '../output';
import { parsePositiveSiteId, resolveSiteOrExit } from '../lib/site-resolve';

type AuthArgs = {
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
};

export async function ls(args: AuthArgs & { site?: string; status?: string }) {
  const auth = resolveAuth(args);
  const query: Record<string, string | number | undefined> = {
    status: args.status ?? 'required',
  };
  if (args.site) {
    const numeric = parsePositiveSiteId(args.site);
    query.siteId = numeric ?? (await resolveSiteOrExit(args.site, auth)).id;
  }
  const data = await apiGet<{ actions: Record<string, unknown>[] }>('/api/actions', {
    api: auth.api,
    token: auth.token,
    query,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  info(`Pending approval actions: ${data.actions.length} (approve/reject is browser-admin-only)`);
  printTable(
    data.actions.map((a) => ({
      id: a.id ?? '-',
      site_id: a.siteId ?? a.site_id ?? '-',
      kind: a.actionType ?? a.kind ?? '-',
      state: a.approvalState ?? a.state ?? '-',
      status: a.executionStatus ?? a.status ?? '-',
      created_at: a.createdAt ?? a.created_at ?? '-',
    })),
    ['id', 'site_id', 'kind', 'state', 'status', 'created_at'],
  );
}

export async function billingStatus(args: AuthArgs) {
  const auth = resolveAuth(args);
  const data = await apiGet<Record<string, unknown>>('/api/billing/workspace', auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  const access = (data.access ?? {}) as Record<string, unknown>;
  const sub = (data.subscription ?? {}) as Record<string, unknown>;
  printTable(
    [
      {
        tier: access.plan_tier ?? data.plan_tier ?? sub.plan_tier ?? 'unknown',
        source: access.source ?? '-',
        status: sub.status ?? access.status ?? '-',
        interval: sub.interval ?? '-',
      },
    ],
    ['tier', 'source', 'status', 'interval'],
  );
}
