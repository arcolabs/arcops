import { and, count, eq, max } from 'drizzle-orm';

import {
  agentRuntimes,
  organization,
  pageViews,
  siteAgentPolicies,
  sites,
  telegramBots,
} from '@/db/schema';
import { AGENT_RUNTIME_STALE_MS, isAutoDraftEnabledByPolicy } from '@/lib/agent-jobs';
import { systemDb } from '@/lib/db/tenant';
import { getSiteFactSheet, type SiteFactSheet } from '@/lib/facts';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';
import {
  listIntegrationReadback,
  type IntegrationListItem,
} from '@/lib/integration-control-plane/readback';

export type OnboardingTier = 'core' | 'recommended' | 'optional';
export type OnboardingStatus = 'done' | 'needs_attention' | 'pending';
export type OnboardingActor = 'agent' | 'human_browser';

export type OnboardingPillarKey =
  | 'site'
  | 'tracker'
  | 'facts'
  | 'email'
  | 'stripe'
  | 'search_console'
  | 'bing'
  | 'telegram'
  | 'support_daemon';

export interface OnboardingPillar {
  key: OnboardingPillarKey;
  tier: OnboardingTier;
  title: string;
  status: OnboardingStatus;
  actor: OnboardingActor;
  summary: string;
  observed: Record<string, unknown>;
  manage_url: string;
  cli_hint: string | null;
  human_steps: string[];
}

export interface OnboardingTierCount {
  done: number;
  total: number;
}

export interface OnboardingNextAgentAction {
  key: OnboardingPillarKey;
  title: string;
  cli_hint: string | null;
  summary: string;
}

export interface OnboardingNextHumanAction {
  key: OnboardingPillarKey;
  title: string;
  tier: OnboardingTier;
  manage_url: string;
  summary: string;
  human_steps: string[];
}

export interface SiteOnboardingResponse {
  site: {
    id: number;
    domain: string;
    name: string;
    workspace_slug: string | null;
    embed_snippet: string;
  };
  summary: {
    core: OnboardingTierCount;
    recommended: OnboardingTierCount;
    optional: OnboardingTierCount;
    core_complete: boolean;
    next_agent_actions: OnboardingNextAgentAction[];
    next_human_actions: OnboardingNextHumanAction[];
  };
  pillars: OnboardingPillar[];
}

export interface BuildSiteOnboardingInput {
  site: {
    id: number;
    domain: string;
    name: string;
  };
  workspaceSlug: string | null;
  appOrigin: string;
  pageviewCount: number;
  lastPageviewAt: string | null;
  factSheet: SiteFactSheet;
  integrations: IntegrationListItem[];
  telegramBots: Array<{
    id: number;
    botUsername: string | null;
    status: string;
    lastError: string | null;
  }>;
  onlineRuntimeCount: number;
  autoDraftEnabled: boolean;
}

function normalizeOrigin(raw: string | undefined | null): string {
  const cleaned = (raw ?? '').trim().replace(/\/+$/, '');
  return cleaned || 'https://arcops.cc';
}

function toIsoStringOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return null;
}

function integrationDeepLink(
  origin: string,
  workspaceSlug: string | null,
  siteId: number,
  providerSegment: string,
): string {
  if (workspaceSlug) {
    return `${origin}/w/${workspaceSlug}/sites/${siteId}/integrations/${providerSegment}`;
  }
  return `${origin}/sites/${siteId}/integrations/${providerSegment}`;
}

function siteOverviewUrl(origin: string, workspaceSlug: string | null, siteId: number): string {
  if (workspaceSlug) {
    return `${origin}/w/${workspaceSlug}/sites/${siteId}/overview`;
  }
  return `${origin}/sites/${siteId}/overview`;
}

function agentsWorkspaceUrl(origin: string, workspaceSlug: string | null): string {
  if (workspaceSlug) {
    return `${origin}/w/${workspaceSlug}/agents`;
  }
  return `${origin}/agents`;
}

function isRouteHealthy(item: IntegrationListItem | undefined): boolean {
  if (!item) return false;
  return item.effective_route.status === 'active' || item.effective_route.status === 'observed';
}

function isRouteDegradedOrConfigured(item: IntegrationListItem | undefined): boolean {
  if (!item) return false;
  if (isRouteHealthy(item)) return true;
  if (item.effective_route.status === 'attention') return true;
  if (item.binding_status !== 'unconfigured' && item.binding_status !== 'disabled') return true;
  if (item.grant_status !== 'not_connected' && item.grant_status !== 'disconnected') return true;
  return false;
}

function buildEmailPillar(
  items: IntegrationListItem[],
  domain: string,
  manageUrl: string,
): OnboardingPillar {
  const receive = items.find(
    (item) => item.provider === 'email' && item.capability === 'email_receive',
  );
  const send = items.find((item) => item.provider === 'email' && item.capability === 'email_send');
  const receiveActive = isRouteHealthy(receive);
  const sendActive = isRouteHealthy(send);
  const anyStarted = isRouteDegradedOrConfigured(receive) || isRouteDegradedOrConfigured(send);

  let status: OnboardingStatus = 'pending';
  let summary =
    'Support email routing is not configured yet (connect Cloudflare for inbound and Resend for outbound).';
  if (receiveActive && sendActive) {
    status = 'done';
    summary = 'Inbound (Cloudflare) and outbound (Resend) email routes are both active.';
  } else if (receiveActive && !sendActive) {
    status = 'needs_attention';
    summary =
      'Inbound email routing is active, but outbound sending (Resend) still needs setup or verification.';
  } else if (!receiveActive && sendActive) {
    status = 'needs_attention';
    summary =
      'Outbound email sending is active, but inbound email routing (Cloudflare) is not active yet.';
  } else if (anyStarted) {
    status = 'needs_attention';
    summary = 'Email integration is partially configured and requires browser attention.';
  }

  return {
    key: 'email',
    tier: 'recommended',
    title: 'Support email (Cloudflare & Resend)',
    status,
    actor: 'human_browser',
    summary,
    observed: {
      receive_route_status: receive?.effective_route.status ?? 'unconfigured',
      receive_grant_status: receive?.grant_status ?? 'not_connected',
      send_route_status: send?.effective_route.status ?? 'unconfigured',
      send_grant_status: send?.grant_status ?? 'not_connected',
    },
    manage_url: manageUrl,
    cli_hint: `arcops integration doctor email --site ${domain}`,
    human_steps:
      status === 'done'
        ? []
        : [
            `Open the Email integration page: ${manageUrl}`,
            'Connect Cloudflare (for inbound Email Routing and DNS provisioning) and/or Resend (for verified outbound sending) in the browser.',
            `Provision the inbound address (e.g. support@${domain}) and outbound sending domain, then verify DNS records pass.`,
          ],
  };
}

function buildStripePillar(
  items: IntegrationListItem[],
  domain: string,
  manageUrl: string,
): OnboardingPillar {
  const stripe = items.find((item) => item.provider === 'stripe');
  const healthy =
    Boolean(stripe) && (isRouteHealthy(stripe) || stripe?.binding_status === 'active');
  const started = isRouteDegradedOrConfigured(stripe);

  let status: OnboardingStatus = 'pending';
  let summary = 'Stripe is not connected yet (skip if this product does not bill through Stripe).';
  if (healthy) {
    status = 'done';
    summary = 'Stripe billing connection is active and synced.';
  } else if (started) {
    status = 'needs_attention';
    summary = 'Stripe connection exists but needs browser attention or claim completion.';
  }

  return {
    key: 'stripe',
    tier: 'recommended',
    title: 'Stripe revenue & billing',
    status,
    actor: 'human_browser',
    summary,
    observed: {
      grant_status: stripe?.grant_status ?? 'not_connected',
      binding_status: stripe?.binding_status ?? 'unconfigured',
      route_status: stripe?.effective_route.status ?? 'unconfigured',
    },
    manage_url: manageUrl,
    cli_hint: `arcops integration doctor stripe --site ${domain}`,
    human_steps:
      status === 'done'
        ? []
        : [
            `Open the Stripe integration page (${manageUrl}) and use the "Create restricted key" button (grants read access for Charges, Refunds, Customers, Subscriptions, Invoices, Disputes, Credit Notes, Payment Intents, plus Webhook Endpoints write).`,
            'Paste the generated rk_live_... Restricted API Key directly in the browser (never paste API secrets into agent chat).',
            'Save and verify the Stripe webhook endpoint so revenue and subscription events sync in real time.',
          ],
  };
}

function buildSearchConsolePillar(
  items: IntegrationListItem[],
  domain: string,
  manageUrl: string,
): OnboardingPillar {
  const gsc = items.find((item) => item.provider === 'google_gsc');
  const healthy = Boolean(gsc) && isRouteHealthy(gsc) && gsc?.binding_status === 'active';
  const workspaceConnected = gsc?.grant_status === 'active';
  const started = isRouteDegradedOrConfigured(gsc);

  let status: OnboardingStatus = 'pending';
  let summary = 'Google Search Console is not connected yet.';
  if (healthy) {
    status = 'done';
    summary = 'Google Search Console property is linked and syncing.';
  } else if (workspaceConnected) {
    status = 'needs_attention';
    summary = `Workspace Google OAuth is active; open the integration page to link the ${domain} property.`;
  } else if (started) {
    status = 'needs_attention';
    summary = 'Google Search Console requires attention in the browser.';
  }

  return {
    key: 'search_console',
    tier: 'recommended',
    title: 'Google Search Console',
    status,
    actor: 'human_browser',
    summary,
    observed: {
      grant_status: gsc?.grant_status ?? 'not_connected',
      binding_status: gsc?.binding_status ?? 'unconfigured',
      route_status: gsc?.effective_route.status ?? 'unconfigured',
      sync_status: gsc?.sync_freshness.status ?? 'missing',
    },
    manage_url: manageUrl,
    cli_hint: `arcops integration doctor search-console --site ${domain}`,
    human_steps:
      status === 'done'
        ? []
        : [
            `Confirm ${domain} is verified as a property in Google Search Console.`,
            `Open the Google Search Console integration page: ${manageUrl}`,
            workspaceConnected
              ? `Select and link the ${domain} Search Console property.`
              : `Complete Google OAuth consent in the browser and link the ${domain} property.`,
          ],
  };
}

function buildBingPillar(
  items: IntegrationListItem[],
  domain: string,
  manageUrl: string,
): OnboardingPillar {
  const bingItems = items.filter((item) => item.provider === 'bing_webmaster');
  const healthy = bingItems.some(
    (item) => isRouteHealthy(item) && item.binding_status === 'active',
  );
  const started = bingItems.some((item) => isRouteDegradedOrConfigured(item));

  let status: OnboardingStatus = 'pending';
  let summary = 'Bing Webmaster Tools is not connected yet (optional SEO source).';
  if (healthy) {
    status = 'done';
    summary = 'Bing Webmaster Tools is connected and active.';
  } else if (started) {
    status = 'needs_attention';
    summary = 'Bing Webmaster Tools requires attention or property binding in the browser.';
  }

  return {
    key: 'bing',
    tier: 'optional',
    title: 'Bing Webmaster Tools',
    status,
    actor: 'human_browser',
    summary,
    observed: {
      grant_status: bingItems[0]?.grant_status ?? 'not_connected',
      binding_status: bingItems[0]?.binding_status ?? 'unconfigured',
      route_status: bingItems[0]?.effective_route.status ?? 'unconfigured',
    },
    manage_url: manageUrl,
    cli_hint: `arcops integration doctor bing --site ${domain}`,
    human_steps:
      status === 'done'
        ? []
        : [
            `Open the Bing Webmaster Tools integration page: ${manageUrl}`,
            `Connect your Bing API key or OAuth grant in the browser and link ${domain}.`,
          ],
  };
}

function buildTelegramPillar(
  bots: BuildSiteOnboardingInput['telegramBots'],
  manageUrl: string,
): OnboardingPillar {
  const activeBot = bots.find((bot) => bot.status === 'active');
  const anyBot = bots[0];

  let status: OnboardingStatus = 'pending';
  let summary = 'Telegram support bot is not configured (optional if you only use Email support).';
  if (activeBot) {
    status = 'done';
    summary = activeBot.botUsername
      ? `Telegram bot @${activeBot.botUsername.replace(/^@/, '')} is active.`
      : 'Telegram support bot is active.';
  } else if (anyBot) {
    status = 'needs_attention';
    summary = anyBot.lastError
      ? `Telegram bot (${anyBot.status}) has an error: ${anyBot.lastError}`
      : `Telegram bot exists in '${anyBot.status}' state and needs activation in the browser.`;
  }

  return {
    key: 'telegram',
    tier: 'optional',
    title: 'Telegram support bot',
    status,
    actor: 'human_browser',
    summary,
    observed: {
      bot_count: bots.length,
      active_bot_username: activeBot?.botUsername ?? null,
      statuses: bots.map((b) => b.status),
    },
    manage_url: manageUrl,
    cli_hint: null,
    human_steps:
      status === 'done'
        ? []
        : [
            'Create a bot token via @BotFather in Telegram (skip if already created).',
            `Open the Telegram integration page (${manageUrl}), enter the bot token and admin user IDs, and activate the webhook.`,
          ],
  };
}

function tierCounts(pillars: OnboardingPillar[], tier: OnboardingTier): OnboardingTierCount {
  const scoped = pillars.filter((p) => p.tier === tier);
  return {
    done: scoped.filter((p) => p.status === 'done').length,
    total: scoped.length,
  };
}

export function buildSiteOnboardingChecklist(
  input: BuildSiteOnboardingInput,
): SiteOnboardingResponse {
  const origin = normalizeOrigin(input.appOrigin);
  const { site, workspaceSlug } = input;
  const embedSnippet = `<script src="${origin}/t.js" data-site="${site.id}" defer></script>`;

  const derivedCount = input.factSheet.derived.length;
  const policyCount = input.factSheet.policies.length;
  const factsStatus: OnboardingStatus =
    derivedCount > 0
      ? input.factSheet.has_stale_policies
        ? 'needs_attention'
        : 'done'
      : 'pending';

  const daemonReady = input.onlineRuntimeCount > 0 && input.autoDraftEnabled;
  const daemonPartial = input.onlineRuntimeCount > 0 || input.autoDraftEnabled;
  const daemonStatus: OnboardingStatus = daemonReady
    ? 'done'
    : daemonPartial
      ? 'needs_attention'
      : 'pending';

  const pillars: OnboardingPillar[] = [
    {
      key: 'site',
      tier: 'core',
      title: 'Site registered in Arcops',
      status: 'done',
      actor: 'agent',
      summary: `Site #${site.id} (${site.domain}) is registered.`,
      observed: { site_id: site.id, domain: site.domain, name: site.name },
      manage_url: siteOverviewUrl(origin, workspaceSlug, site.id),
      cli_hint: `arcops site show ${site.domain}`,
      human_steps: [],
    },
    {
      key: 'tracker',
      tier: 'core',
      title: 'First-party analytics tracker (/t.js)',
      status: input.pageviewCount > 0 ? 'done' : 'pending',
      actor: 'agent',
      summary:
        input.pageviewCount > 0
          ? `Receiving traffic (${input.pageviewCount} pageviews recorded).`
          : 'No pageviews recorded yet; install the /t.js embed snippet in the site <head>.',
      observed: {
        pageview_count: input.pageviewCount,
        last_pageview_at: input.lastPageviewAt,
        embed_snippet: embedSnippet,
      },
      manage_url: integrationDeepLink(origin, workspaceSlug, site.id, 'arcops-tracker'),
      cli_hint: `Install embed_snippet in your site <head> and verify with: arcops traffic ${site.domain} --days 7`,
      human_steps: [],
    },
    {
      key: 'facts',
      tier: 'core',
      title: 'Product Fact Sheet (docs/arcops-facts.json)',
      status: factsStatus,
      actor: 'agent',
      summary:
        factsStatus === 'done'
          ? `Loaded ${derivedCount} derived facts and ${policyCount} policy cards.`
          : factsStatus === 'needs_attention'
            ? `Loaded ${derivedCount} derived facts, but one or more policy cards are stale and need review.`
            : 'No Product Fact Sheet pushed yet; generate docs/arcops-facts.json from the repo and push it.',
      observed: {
        derived_count: derivedCount,
        policy_count: policyCount,
        has_stale_policies: input.factSheet.has_stale_policies,
      },
      manage_url: siteOverviewUrl(origin, workspaceSlug, site.id),
      cli_hint: `arcops facts push ${site.domain} --file docs/arcops-facts.json`,
      human_steps: [],
    },
    buildEmailPillar(
      input.integrations,
      site.domain,
      integrationDeepLink(origin, workspaceSlug, site.id, 'email'),
    ),
    buildStripePillar(
      input.integrations,
      site.domain,
      integrationDeepLink(origin, workspaceSlug, site.id, 'stripe'),
    ),
    buildSearchConsolePillar(
      input.integrations,
      site.domain,
      integrationDeepLink(origin, workspaceSlug, site.id, 'google-search-console'),
    ),
    buildBingPillar(
      input.integrations,
      site.domain,
      integrationDeepLink(origin, workspaceSlug, site.id, 'bing-webmaster'),
    ),
    buildTelegramPillar(
      input.telegramBots,
      integrationDeepLink(origin, workspaceSlug, site.id, 'telegram'),
    ),
    {
      key: 'support_daemon',
      tier: 'optional',
      title: 'Always-on Support Daemon & auto-draft',
      status: daemonStatus,
      actor: 'agent',
      summary: daemonReady
        ? `Online support daemon (${input.onlineRuntimeCount}) with auto-draft enabled.`
        : input.onlineRuntimeCount > 0
          ? `Online runtime detected (${input.onlineRuntimeCount}), but auto_draft_on_inbound is disabled for this product.`
          : input.autoDraftEnabled
            ? 'Auto-draft is enabled, but no online local daemon heartbeat was found.'
            : 'Optional: run a local arcops daemon to generate draft replies from verified Fact Sheets.',
      observed: {
        online_runtime_count: input.onlineRuntimeCount,
        auto_draft_enabled: input.autoDraftEnabled,
      },
      manage_url: agentsWorkspaceUrl(origin, workspaceSlug),
      cli_hint: `arcops daemon --token-file ~/.arcops/daemon-${site.id}.json`,
      human_steps: daemonReady
        ? []
        : input.onlineRuntimeCount === 0
          ? [
              `Open the Agents page (${agentsWorkspaceUrl(origin, workspaceSlug)}) -> Support Daemon tab to mint a site-scoped agent_runtime key.`,
              `Save the token in ~/.arcops/daemon-${site.id}.json (chmod 600), start the daemon, and toggle Auto-draft on for ${site.domain}.`,
            ]
          : [
              `Open the Agents page (${agentsWorkspaceUrl(origin, workspaceSlug)}) and toggle Auto-draft on for ${site.domain}.`,
            ],
    },
  ];

  const core = tierCounts(pillars, 'core');
  const recommended = tierCounts(pillars, 'recommended');
  const optional = tierCounts(pillars, 'optional');

  const next_agent_actions: OnboardingNextAgentAction[] = pillars
    .filter((p) => p.status !== 'done' && p.actor === 'agent')
    .map((p) => ({
      key: p.key,
      title: p.title,
      cli_hint: p.cli_hint,
      summary: p.summary,
    }));

  const next_human_actions: OnboardingNextHumanAction[] = pillars
    .filter((p) => p.status !== 'done' && p.actor === 'human_browser')
    .map((p) => ({
      key: p.key,
      title: p.title,
      tier: p.tier,
      manage_url: p.manage_url,
      summary: p.summary,
      human_steps: p.human_steps,
    }));

  return {
    site: {
      id: site.id,
      domain: site.domain,
      name: site.name,
      workspace_slug: workspaceSlug,
      embed_snippet: embedSnippet,
    },
    summary: {
      core,
      recommended,
      optional,
      core_complete: core.done === core.total,
      next_agent_actions,
      next_human_actions,
    },
    pillars,
  };
}

export async function getSiteOnboardingChecklist(
  db: typeof systemDb,
  input: {
    orgId: string;
    siteId: number;
    appOrigin?: string;
    listIntegrationsFn?: typeof listIntegrationReadback;
    getFactSheetFn?: typeof getSiteFactSheet;
  },
): Promise<SiteOnboardingResponse | null> {
  const [site] = await db
    .select({
      id: sites.id,
      domain: sites.domain,
      name: sites.name,
      orgId: sites.orgId,
    })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);

  if (!site) return null;

  const listIntegrations = input.listIntegrationsFn ?? listIntegrationReadback;
  const getFacts = input.getFactSheetFn ?? getSiteFactSheet;
  const nowMs = Date.now();

  const [[orgRow], [pvStats], factSheet, integrationResult, tgBots, runtimeRows, [policyRow]] =
    await Promise.all([
      db
        .select({ slug: organization.slug })
        .from(organization)
        .where(eq(organization.id, input.orgId))
        .limit(1),
      db
        .select({ count: count(), lastAt: max(pageViews.timestamp) })
        .from(pageViews)
        .where(eq(pageViews.siteId, site.id)),
      getFacts(db, site.id),
      listIntegrations({ orgId: input.orgId, siteId: site.id }),
      db
        .select({
          id: telegramBots.id,
          botUsername: telegramBots.botUsername,
          status: telegramBots.status,
          lastError: telegramBots.lastError,
        })
        .from(telegramBots)
        .where(and(eq(telegramBots.orgId, input.orgId), eq(telegramBots.siteId, site.id))),
      db
        .select({
          id: agentRuntimes.id,
          status: agentRuntimes.status,
          lastHeartbeatAt: agentRuntimes.lastHeartbeatAt,
        })
        .from(agentRuntimes)
        .where(eq(agentRuntimes.orgId, input.orgId)),
      db
        .select({ enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson })
        .from(siteAgentPolicies)
        .where(eq(siteAgentPolicies.siteId, site.id))
        .limit(1),
    ]);

  const onlineRuntimeCount = runtimeRows.filter((row) => {
    const hb = row.lastHeartbeatAt instanceof Date ? row.lastHeartbeatAt.getTime() : 0;
    return row.status === 'online' && nowMs - hb <= AGENT_RUNTIME_STALE_MS;
  }).length;

  return buildSiteOnboardingChecklist({
    site: {
      id: site.id,
      domain: site.domain,
      name: site.name,
    },
    workspaceSlug: orgRow?.slug ?? null,
    appOrigin: input.appOrigin || resolveRuntimeOrigin(),
    pageviewCount: Number(pvStats?.count ?? 0),
    lastPageviewAt: toIsoStringOrNull(pvStats?.lastAt),
    factSheet,
    integrations: integrationResult.items,
    telegramBots: tgBots,
    onlineRuntimeCount,
    autoDraftEnabled: isAutoDraftEnabledByPolicy(policyRow?.enabledWorkflowsJson),
  });
}
