import { readFileSync } from 'node:fs';
import { apiDelete, apiGet, apiPost } from '../api';
import { resolveAuth } from '../config';
import { resolveSiteOrExit } from '../lib/site-resolve';
import { detectOutputFormat, info, printJson, printTable } from '../output';

type BaseArgs = {
  site?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
};

function parseCsv(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export async function overview(args: BaseArgs & { days?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args.days) query.days = Number(args.days);
  const data = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/geo/overview`, {
    api: auth.api,
    token: auth.token,
    query,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  const ref = (data.referrals ?? {}) as Record<string, number>;
  const gsc = (data.gsc_generative_ai ?? {}) as Record<string, number>;
  const crawlers = (data.crawlers ?? {}) as Record<string, unknown>;
  info(`GEO Overview — ${data.site_domain ?? site.domain}`);
  info(
    `AI Referrals: ${ref.ai_sessions ?? 0} sessions, ${ref.ai_paying_customers ?? 0} customers, $${((ref.ai_gross_cents ?? 0) / 100).toFixed(2)} (${ref.ai_revenue_share_pct ?? 0}% of gross)`,
  );
  info(`GSC Generative AI (Web subset): ${gsc.clicks ?? 0} clicks, ${gsc.impressions ?? 0} impressions`);
  info(
    `Crawlers: ${crawlers.requests ?? 0} hits, readiness=${crawlers.readiness_status ?? 'none'}, llms_txt_valid=${crawlers.llms_txt_valid ?? 'n/a'}`,
  );
  info(`Active Prompts: ${data.prompts_active ?? 0} | Open Citation Gaps: ${data.open_citation_gaps ?? 0}`);
}

export async function referrals(args: BaseArgs & { days?: string; touch?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args.days) query.days = Number(args.days);
  if (args.touch) query.touch = args.touch;
  const data = await apiGet<{
    site_domain: string;
    totals: Record<string, number>;
    engines: Array<Record<string, unknown>>;
    gsc_generative_ai: Record<string, unknown>;
  }>(`/api/sites/${site.id}/geo/referrals`, { api: auth.api, token: auth.token, query });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  info(
    `AI Referrals (${args.touch ?? 'first'}-touch) — ${data.site_domain}: ${data.totals.ai_sessions ?? 0} sessions (${data.totals.ai_session_share_pct ?? 0}%), $${((data.totals.ai_gross_cents ?? 0) / 100).toFixed(2)} (${data.totals.ai_revenue_share_pct ?? 0}% of gross)`,
  );
  printTable(
    data.engines.map((e) => ({
      engine: e.engine,
      sessions: e.sessions,
      visitors: e.visitors,
      customers: e.paying_customers,
      charges: e.charge_count,
      gross_usd: `$${((Number(e.gross_cents) || 0) / 100).toFixed(2)}`,
    })),
    ['engine', 'sessions', 'visitors', 'customers', 'charges', 'gross_usd'],
  );
}

function renderCrawlers(
  data: {
    site_domain: string;
    readiness: Record<string, unknown> | null;
    bots: Array<Record<string, unknown>>;
  },
  output?: string,
) {
  if (detectOutputFormat(output) === 'json') return printJson(data);
  const r = data.readiness;
  if (r) {
    info(
      `Readiness (${r.checkedDate ?? r.checked_date ?? 'live'}): ${r.summaryStatus ?? r.summary_status} | robots=${r.robotsStatus ?? r.robots_status} | llms.txt=${r.llmsTxtStatus ?? r.llms_txt_status} (valid=${r.llmsTxtValid ?? r.llms_txt_valid}) | static_html=${r.staticHtmlOk ?? r.static_html_ok}`,
    );
    const probes = (r.crawlerProbes ?? r.crawlerProbesJson ?? []) as Array<Record<string, unknown>>;
    if (probes.length > 0) {
      printTable(
        probes.map((p) => ({
          bot: p.name,
          purpose: p.purpose,
          critical: p.critical,
          http: p.httpStatus ?? p.error ?? 'err',
          robots_allow: p.robotsAllowed,
          blocked: p.blocked,
        })),
        ['bot', 'purpose', 'critical', 'http', 'robots_allow', 'blocked'],
      );
    }
  }
  if (data.bots.length > 0) {
    printTable(data.bots, ['botName', 'botPurpose', 'verification', 'requests', 'status2xx', 'status4xx']);
  }
}

export async function crawlers(args: BaseArgs & { days?: string; 'live-probe'?: string }) {
  if (args['live-probe'] === 'true' || args['live-probe'] === '1') {
    return crawlersProbe(args);
  }
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args.days) query.days = Number(args.days);
  const data = await apiGet<{
    site_domain: string;
    readiness: Record<string, unknown> | null;
    bots: Array<Record<string, unknown>>;
  }>(`/api/sites/${site.id}/geo/crawlers`, { api: auth.api, token: auth.token, query });
  renderCrawlers(data, args.output);
}

export async function crawlersProbe(args: BaseArgs & { days?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args.days) query.days = Number(args.days);
  const data = await apiPost<{
    site_domain: string;
    readiness: Record<string, unknown> | null;
    bots: Array<Record<string, unknown>>;
  }>(`/api/sites/${site.id}/geo/crawlers`, { api: auth.api, token: auth.token, body: {}, query });
  renderCrawlers(data, args.output);
}

export const prompts = {
  async ls(args: BaseArgs) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const data = await apiGet<{ prompts: Array<Record<string, unknown>> }>(
      `/api/sites/${site.id}/geo/prompts`,
      { api: auth.api, token: auth.token },
    );
    if (detectOutputFormat(args.output) === 'json') return printJson(data);
    printTable(
      data.prompts.map((p) => {
        const s = (p.stats_28d ?? {}) as { runs?: number; mention?: { rate?: number } };
        return {
          id: p.id,
          stage: p.funnel_stage,
          tier: p.tier,
          cadence: p.cadence,
          runs_28d: s.runs ?? 0,
          mention_rate: s.mention?.rate ?? 0,
          prompt: String(p.prompt_text ?? '').slice(0, 60),
        };
      }),
      ['id', 'stage', 'tier', 'cadence', 'runs_28d', 'mention_rate', 'prompt'],
    );
  },

  async add(
    args: BaseArgs & {
      prompt?: string;
      cluster?: string;
      stage?: string;
      tier?: string;
      cadence?: string;
      engines?: string;
      aliases?: string;
      competitors?: string;
    },
  ) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const body: Record<string, unknown> = { prompt_text: args.prompt };
    if (args.cluster) body.cluster_slug = args.cluster;
    if (args.stage) body.funnel_stage = args.stage;
    if (args.tier) body.tier = args.tier;
    if (args.cadence) body.cadence = args.cadence;
    const engines = parseCsv(args.engines);
    if (engines) body.engines = engines;
    const aliases = parseCsv(args.aliases);
    if (aliases) body.brand_aliases = aliases;
    const competitors = parseCsv(args.competitors);
    if (competitors) body.competitor_domains = competitors;
    const data = await apiPost<Record<string, unknown>>(`/api/sites/${site.id}/geo/prompts`, {
      api: auth.api,
      token: auth.token,
      body,
    });
    if (detectOutputFormat(args.output) === 'json') return printJson(data);
    info(`Prompt #${data.id} saved (${data.funnel_stage}/${data.tier}): ${data.prompt_text}`);
  },

  async rm(args: BaseArgs & { prompt_id?: string }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const id = Number(args.prompt_id);
    const data = await apiDelete<Record<string, unknown>>(
      `/api/sites/${site.id}/geo/prompts/${id}`,
      { api: auth.api, token: auth.token },
    );
    if (detectOutputFormat(args.output) === 'json') return printJson(data);
    info(`Deleted prompt #${id}`);
  },
};

export async function run(
  args: BaseArgs & { 'prompt-id'?: string; engines?: string; 'bypass-cache'?: string },
) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const body: Record<string, unknown> = {};
  if (args['prompt-id']) body.prompt_ids = [Number(args['prompt-id'])];
  const engines = parseCsv(args.engines);
  if (engines) body.engines = engines;
  if (args['bypass-cache'] === 'true' || args['bypass-cache'] === '1') body.bypass_cache = true;
  const data = await apiPost<Record<string, unknown>>(`/api/sites/${site.id}/geo/prompts/run`, {
    api: auth.api,
    token: auth.token,
    body,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  info(
    `GEO run complete: runs_created=${data.runs_created ?? 0}, gaps_updated=${data.gaps_updated ?? 0}, errors=${Array.isArray(data.errors) ? data.errors.length : 0}`,
  );
}

export async function gaps(args: BaseArgs & { status?: string; promote?: string; limit?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  if (args.promote) {
    const gapId = Number(args.promote);
    const data = await apiPost<Record<string, unknown>>(
      `/api/sites/${site.id}/geo/citation-gaps/${gapId}/promote`,
      { api: auth.api, token: auth.token, body: {} },
    );
    if (detectOutputFormat(args.output) === 'json') return printJson(data);
    info(`Promoted gap #${gapId} -> placement #${data.placementId} (${data.placementKey})`);
    return;
  }
  const query: Record<string, string | number | undefined> = {};
  if (args.status) query.status = args.status;
  if (args.limit) query.limit = Number(args.limit);
  const data = await apiGet<{ gaps: Array<Record<string, unknown>> }>(
    `/api/sites/${site.id}/geo/citation-gaps`,
    { api: auth.api, token: auth.token, query },
  );
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  printTable(
    data.gaps.map((g) => ({
      id: g.id,
      score: g.priority_score,
      cites_30d: g.citations_30d,
      engines: g.engines_count,
      class: g.url_class,
      auth: g.ds_authority ?? '-',
      domain: g.source_domain,
      action: g.action_hint,
    })),
    ['id', 'score', 'cites_30d', 'engines', 'class', 'auth', 'domain', 'action'],
  );
}

export async function importRuns(args: BaseArgs & { file?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const raw = readFileSync(args.file ?? '', 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  const body = Array.isArray(parsed) ? { runs: parsed } : (parsed as Record<string, unknown>);
  const data = await apiPost<Record<string, unknown>>(`/api/sites/${site.id}/geo/runs/import`, {
    api: auth.api,
    token: auth.token,
    body,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  info(`Imported ${data.imported ?? 0} runs, gaps_updated=${data.gaps_updated ?? 0}`);
}
