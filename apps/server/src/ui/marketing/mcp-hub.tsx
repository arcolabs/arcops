import {
  ArrowRightIcon,
  ArrowsLeftRightIcon,
  CheckIcon,
  CopyIcon,
  KeyIcon,
  LockKeyIcon,
  PencilSimpleIcon,
  ShieldCheckIcon,
  XIcon,
} from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import { brand } from '@/ui/brand';

import {
  AI_CLIENT_META,
  AiClientAppTile,
  AiClientMark,
  ArcopsAppTile,
  type AiClientId,
} from './ai-client-marks';

const CONNECTOR_URL = `${brand.url}/api/mcp/connector`;

type HubClientId = 'claude' | 'chatgpt' | 'codex' | 'antigravity' | 'cursor' | 'cli';

interface SetupSpec {
  mode: 'mcp' | 'cli-skill';
  label: string;
  codeTitle: string;
  command: string;
  summary: string;
  steps: readonly string[];
}

interface ClientConfig {
  id: HubClientId;
  tabLabel: string;
  headlineClient: string;
  subtitle: string;
  docSlug?: 'mcp-app' | 'cli';
  docLabel: string;
  setupModes: readonly SetupSpec[];
}

const CLI_SKILL_SETUP: SetupSpec = {
  mode: 'cli-skill',
  label: 'CLI & Skill',
  codeTitle: 'Terminal',
  command: `npm install -g @arcolab/arcops\narcops auth login --token <your-api-key>\nnpx skills add arcolabs/arcops --skill arcops -g`,
  summary:
    'Install the MIT companion CLI and load the Arcops Agent Skill for local coding sessions and self-hosted instances.',
  steps: [
    'Create a scoped read or write API key in Workspace Settings.',
    'Run arcops auth status and arcops site ls to verify access.',
    'Add --api https://ops.example.com when targeting a self-hosted server.',
  ],
};

const CLIENTS: readonly ClientConfig[] = [
  {
    id: 'claude',
    tabLabel: 'Claude',
    headlineClient: 'Claude',
    subtitle:
      'Give Claude live product traffic, multi-engine search health, verified Stripe revenue, and approval-gated customer support over OAuth 2.1.',
    docLabel: 'Connector docs',
    setupModes: [
      {
        mode: 'mcp',
        label: 'OAuth 2.1 MCP',
        codeTitle: 'Remote MCP Connector URL',
        command: CONNECTOR_URL,
        summary:
          'Add Arcops as a custom connector in Claude Desktop or Web. Dynamic Client Registration and PKCE S256 complete workspace sign-in in your browser.',
        steps: [
          'Open Connectors or Plugins in Claude and choose Add custom connector.',
          'Paste the endpoint URL above and click Connect.',
          'Sign in to Arcops, pick your workspace, and approve arcops:read, arcops:write, or arcops:manage.',
        ],
      },
      {
        ...CLI_SKILL_SETUP,
        command: `npm install -g @arcolab/arcops\narcops auth login --token <your-api-key>\nnpx skills add arcolabs/arcops --skill arcops -g -a claude-code -y`,
      },
    ],
  },
  {
    id: 'chatgpt',
    tabLabel: 'ChatGPT',
    headlineClient: 'ChatGPT',
    subtitle:
      'Connect ChatGPT to your live Arcops workspace with OAuth 2.1 and OIDC identity claims, complete with the interactive Arcops Pulse approval card.',
    docLabel: 'Connector docs',
    setupModes: [
      {
        mode: 'mcp',
        label: 'OAuth 2.1 MCP',
        codeTitle: 'Remote MCP Connector URL',
        command: CONNECTOR_URL,
        summary:
          'Connect Arcops from the ChatGPT plugin directory or register the streamable HTTP connector directly.',
        steps: [
          'Open Connectors in ChatGPT and add the Arcops connector endpoint.',
          'Complete OAuth 2.1 sign-in and select your Arcops workspace.',
          'Run portfolio pulse, Stripe revenue, or support draft prompts right in chat.',
        ],
      },
      CLI_SKILL_SETUP,
    ],
  },
  {
    id: 'codex',
    tabLabel: 'Codex',
    headlineClient: 'Codex',
    subtitle:
      'Pair Codex with the Arcops CLI, Agent Skill, and Remote MCP connector so repo changes stay grounded in real traffic, search, and customer issues.',
    docSlug: 'cli',
    docLabel: 'CLI & Skill docs',
    setupModes: [
      {
        mode: 'mcp',
        label: 'OAuth 2.1 MCP',
        codeTitle: 'Remote MCP Connector URL',
        command: CONNECTOR_URL,
        summary:
          'Point Codex MCP configuration at the OAuth 2.1 connector or install the global Codex skill in one command.',
        steps: [
          'Configure Arcops as a streamable HTTP MCP server using the URL above.',
          'Approve workspace access in the browser consent window.',
          'Use read-only checks before drafting replies or proposing context updates.',
        ],
      },
      {
        ...CLI_SKILL_SETUP,
        command: `npm install -g @arcolab/arcops\narcops auth login --token <your-api-key>\nnpx skills add arcolabs/arcops --skill arcops -g -a codex -y`,
      },
    ],
  },
  {
    id: 'antigravity',
    tabLabel: 'Antigravity',
    headlineClient: 'Antigravity',
    subtitle:
      'Install the official Arcops plugin for Google Antigravity to get all 14 zero-destructive tools and the interactive Arcops Pulse side pane (aux_pane).',
    docSlug: 'mcp-app',
    docLabel: 'MCP App docs',
    setupModes: [
      {
        mode: 'mcp',
        label: 'OAuth 2.1 MCP',
        codeTitle: 'Antigravity Plugin CLI',
        command: 'agy plugin install https://github.com/arcops-hq/arcops-plugin',
        summary:
          'Install the signed plugin manifest pointing at https://arcops.cc/api/mcp/connector with native aux_pane and global MCP App entrypoints.',
        steps: [
          'Run the agy plugin install command above.',
          'Finish OAuth 2.1 browser sign-in and choose your workspace.',
          'Trigger Arcops Pulse inline or dock it in the Antigravity side pane.',
        ],
      },
      CLI_SKILL_SETUP,
    ],
  },
  {
    id: 'cursor',
    tabLabel: 'Cursor',
    headlineClient: 'Cursor',
    subtitle:
      'Connect Cursor directly over Streamable HTTP MCP with native cursor:// OAuth callback support and zero static keys in dotfiles.',
    docLabel: 'Connector docs',
    setupModes: [
      {
        mode: 'mcp',
        label: 'OAuth 2.1 MCP',
        codeTitle: '.cursor/mcp.json',
        command: `{\n  "mcpServers": {\n    "arcops": {\n      "url": "${CONNECTOR_URL}"\n    }\n  }\n}`,
        summary:
          'Add the Arcops server entry to Cursor MCP config and approve the native cursor://anysphere.cursor-mcp/oauth/callback redirect.',
        steps: [
          'Save the snippet above to ~/.cursor/mcp.json or your project .cursor/mcp.json.',
          'Click Connect in Cursor MCP settings to open Arcops consent.',
          'Approve workspace access; refresh tokens rotate automatically.',
        ],
      },
      CLI_SKILL_SETUP,
    ],
  },
  {
    id: 'cli',
    tabLabel: 'CLI & Skills',
    headlineClient: 'your CLI agents',
    subtitle:
      'Equip Claude Code, Codex, OpenCode, or headless servers with the MIT @arcolab/arcops CLI, Agent Skill, and always-on support daemon.',
    docSlug: 'cli',
    docLabel: 'CLI & Daemon docs',
    setupModes: [
      CLI_SKILL_SETUP,
      {
        mode: 'mcp',
        label: 'Bearer MCP',
        codeTitle: 'Static API-Key MCP Endpoint',
        command: `POST https://arcops.cc/api/mcp\nAuthorization: Bearer <your-api-key>`,
        summary:
          'Connect custom scripts or self-hosted automation to /api/mcp using an org-scoped Better Auth API key.',
        steps: [
          'Create a read or write key under Workspace Settings -> API Keys.',
          'Optionally constrain the key to specific product site IDs.',
          'Use /api/mcp/connector whenever OAuth 2.1 user consent is available.',
        ],
      },
    ],
  },
];

interface PromptExample {
  id: string;
  chipLabel: string;
  prompt: string;
  tools: readonly string[];
  providers: readonly { src: string; alt: string }[];
  kpis: readonly { label: string; value: string }[];
  summary: string;
  showApproval: boolean;
}

const PROMPT_EXAMPLES: readonly PromptExample[] = [
  {
    id: 'pulse',
    chipLabel: 'Portfolio pulse + draft',
    prompt: "Check my portfolio pulse and draft a reply for Riley's VAT invoice ticket.",
    tools: ['get_ops_pulse', 'draft_support_reply'],
    providers: [
      { src: '/brand/providers/stripe.svg', alt: 'Stripe' },
      { src: '/brand/providers/google-search-console.svg', alt: 'Search Console' },
      { src: '/brand/providers/telegram.svg', alt: 'Telegram' },
    ],
    kpis: [
      { label: 'Visitors (30d)', value: '48.2k' },
      { label: 'Verified Stripe', value: '$18,420' },
      { label: 'Open threads', value: '3 open' },
    ],
    summary:
      'Draft #91 queued for ClipForge (Riley Chen): confirmed April invoice #INV-2041 updated with EU VAT ID and re-attached in Stripe portal. PII and safety checks passed.',
    showApproval: true,
  },
  {
    id: 'search',
    chipLabel: 'Multi-engine search health',
    prompt:
      'Check Search Console, Bing, and AI crawler health for ClipForge over the last 30 days.',
    tools: ['get_search_health', 'list_authority_placements'],
    providers: [
      { src: '/brand/providers/google-search-console.svg', alt: 'Google Search Console' },
      { src: '/brand/providers/bing.svg', alt: 'Bing' },
      { src: '/brand/providers/yandex.svg', alt: 'Yandex' },
    ],
    kpis: [
      { label: 'GSC clicks', value: '14.6k' },
      { label: 'Bing clicks', value: '2.1k' },
      { label: 'Live placements', value: '28 live' },
    ],
    summary:
      'AI crawler checks pass for GPTBot, ClaudeBot, and PerplexityBot. Three high-impression pages dropped 2 positions on mobile and have fresh opportunity briefs ready.',
    showApproval: false,
  },
  {
    id: 'integrations',
    chipLabel: 'Stripe & sync doctor',
    prompt: 'Verify whether Stripe webhooks, Email routing, and Search Console syncs are healthy.',
    tools: ['check_integration_health', 'get_product_metrics'],
    providers: [
      { src: '/brand/providers/stripe.svg', alt: 'Stripe' },
      { src: '/brand/providers/cloudflare.svg', alt: 'Cloudflare' },
      { src: '/brand/providers/resend.svg', alt: 'Resend' },
    ],
    kpis: [
      { label: 'Stripe sync', value: '4m ago' },
      { label: 'Email inbox', value: 'Healthy' },
      { label: 'Net revenue', value: '+14.2%' },
    ],
    summary:
      'All workspace grants are active and encrypted. Stripe hourly reconciliation caught zero dropped events; Cloudflare Email Routing and Resend webhooks verified.',
    showApproval: false,
  },
];

interface ToolGroup {
  title: string;
  description: string;
  tools: readonly {
    name: string;
    mode: 'Read-only' | 'Approval-gated';
    description: string;
    iconSrc: string;
    iconAlt: string;
  }[];
}

const TOOL_GROUPS: readonly ToolGroup[] = [
  {
    title: 'Signals & Revenue',
    description:
      'Server-verified Stripe billing, traffic trends, operational issues, and integration sync diagnostics.',
    tools: [
      {
        name: 'get_ops_pulse',
        mode: 'Read-only',
        description:
          'Multi-product operations snapshot across traffic, revenue, search clicks, support threads, and pending drafts. Renders the Arcops Pulse MCP App.',
        iconSrc: '/arcops-icon.png',
        iconAlt: 'Arcops',
      },
      {
        name: 'get_product_metrics',
        mode: 'Read-only',
        description:
          'Visitor and session trends paired with server-verified Stripe gross/net revenue, refunds, disputes, and churn over 24h to 90d.',
        iconSrc: '/brand/providers/stripe.svg',
        iconAlt: 'Stripe',
      },
      {
        name: 'check_integration_health',
        mode: 'Read-only',
        description:
          'Cached grants, bindings, sync freshness, and deterministic doctor snapshots for Email, Search Console, Bing, and Stripe.',
        iconSrc: '/brand/providers/cloudflare.svg',
        iconAlt: 'Cloudflare',
      },
      {
        name: 'manage_ops_issues',
        mode: 'Approval-gated',
        description:
          'List open operational issues across the workspace or log a new product issue. Creating issues requires write scope.',
        iconSrc: '/brand/providers/webhook.svg',
        iconAlt: 'Ops issues',
      },
    ],
  },
  {
    title: 'Search & Growth',
    description:
      'Multi-engine organic rankings, AI Search / GEO citation gaps, funnels, attribution health, and authority placements.',
    tools: [
      {
        name: 'get_search_health',
        mode: 'Read-only',
        description:
          'Google Search Console metrics, Bing Webmaster data, cached Yandex snapshots, AI Search / GEO citation gaps, technical SEO findings, and organic opportunities.',
        iconSrc: '/brand/providers/google-search-console.svg',
        iconAlt: 'Google Search Console',
      },
      {
        name: 'get_growth_attribution',
        mode: 'Read-only',
        description:
          'UTM campaign performance, conversion funnel progress, and first-touch attribution health diagnostics over 7 to 90 days.',
        iconSrc: '/brand/providers/bing.svg',
        iconAlt: 'Growth attribution',
      },
      {
        name: 'list_authority_placements',
        mode: 'Read-only',
        description:
          'Directory, registry, and article placement ledger, unclaimed channels, and referral summaries for a product.',
        iconSrc: '/brand/providers/ahrefs.svg',
        iconAlt: 'Authority',
      },
      {
        name: 'get_product_context',
        mode: 'Read-only',
        description:
          'Accumulated product profile, positioning context markdown, and saved learned rules for advisory, content, and support tasks.',
        iconSrc: '/brand/providers/github.svg',
        iconAlt: 'Product context',
      },
    ],
  },
  {
    title: 'Support & Social Drafts',
    description:
      'Unified Email + Telegram triage and safety-screened support and social drafts waiting for human review.',
    tools: [
      {
        name: 'list_support_threads',
        mode: 'Read-only',
        description:
          'List customer conversations across Email and Telegram filtered by product, channel, status, unread state, or search query.',
        iconSrc: '/brand/providers/resend.svg',
        iconAlt: 'Email inbox',
      },
      {
        name: 'get_support_thread',
        mode: 'Read-only',
        description:
          'Inspect the full message stream, unsent drafts, and optional Customer 360 history for one support thread.',
        iconSrc: '/brand/providers/telegram.svg',
        iconAlt: 'Telegram inbox',
      },
      {
        name: 'draft_support_reply',
        mode: 'Approval-gated',
        description:
          'Runs deterministic PII and outbound safety validation and queues a pending human approval draft. Never sends directly.',
        iconSrc: '/brand/providers/webhook.svg',
        iconAlt: 'Approval queue',
      },
      {
        name: 'draft_social_post',
        mode: 'Approval-gated',
        description:
          'Validates X or YouTube copy against public outbound safety checks and saves a draft for human review. Never publishes automatically.',
        iconSrc: '/brand/providers/github.svg',
        iconAlt: 'Social draft',
      },
    ],
  },
  {
    title: 'Workspace Setup & Rules',
    description:
      'Non-destructive product onboarding, tracking snippets, shareable read-only reports, and durable operational rules.',
    tools: [
      {
        name: 'manage_product_setup',
        mode: 'Approval-gated',
        description:
          'Retrieve first-party tracking snippets, list or create read-only share links, or register a new product in the workspace.',
        iconSrc: '/brand/providers/cloudflare.svg',
        iconAlt: 'Product setup',
      },
      {
        name: 'site_memory_rules',
        mode: 'Approval-gated',
        description:
          'List or add durable product-level operational rules for your team and agents. Remove rules from the Arcops dashboard.',
        iconSrc: '/arcops-icon.png',
        iconAlt: 'Memory rules',
      },
    ],
  },
];

export function McpHub() {
  const [activeClientId, setActiveClientId] = useState<HubClientId>('claude');
  const [setupMode, setSetupMode] = useState<'mcp' | 'cli-skill'>('mcp');
  const [promptIndex, setPromptIndex] = useState(0);
  const [draftDecision, setDraftDecision] = useState<
    'pending' | 'approved' | 'edited' | 'rejected'
  >('pending');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const client = CLIENTS.find((item) => item.id === activeClientId) ?? CLIENTS[0];
  const clientMeta = AI_CLIENT_META[client.id as AiClientId];
  const activeSetup =
    client.setupModes.find((item) => item.mode === setupMode) ?? client.setupModes[0];
  const activePrompt = PROMPT_EXAMPLES[promptIndex] ?? PROMPT_EXAMPLES[0];

  const handleSelectClient = (id: HubClientId) => {
    setActiveClientId(id);
    const nextClient = CLIENTS.find((item) => item.id === id) ?? CLIENTS[0];
    setSetupMode(nextClient.setupModes[0].mode);
  };

  const copyValue = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  return (
    <main className="mcp-main">
      {/* 1. Centered Hero with Floating Client Switcher + Paired Icon Bridge */}
      <section className="mcp-section" aria-labelledby="mcp-hero-heading">
        <div className="mcp-rail mcp-hero-rail">
          <div className="mcp-client-bar" role="tablist" aria-label="Choose an AI client">
            {CLIENTS.map((item) => {
              const isActive = item.id === client.id;
              const meta = AI_CLIENT_META[item.id as AiClientId];
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => handleSelectClient(item.id)}
                  style={
                    isActive
                      ? {
                          backgroundColor: meta.pillBg,
                          borderColor: meta.pillBorder,
                        }
                      : undefined
                  }
                  className={`mcp-client-pill${isActive ? ' is-active' : ''}`}
                >
                  <AiClientMark id={item.id as AiClientId} size={16} />
                  <span>{item.tabLabel}</span>
                </button>
              );
            })}
          </div>

          <div className="mcp-bridge" aria-hidden="true">
            <ArcopsAppTile size={52} />
            <span className="mcp-bridge-arrows">
              <ArrowsLeftRightIcon size={15} weight="bold" />
            </span>
            <AiClientAppTile id={client.id as AiClientId} size={52} />
          </div>

          <h1 id="mcp-hero-heading" className="mcp-hero-title">
            Connect Arcops to {client.headlineClient}
          </h1>

          <p className="mcp-hero-sub">{client.subtitle}</p>

          <div className="mcp-hero-actions">
            <button
              type="button"
              onClick={() => copyValue(activeSetup.command, `hero-${client.id}`)}
              className="mcp-hero-btn-primary"
            >
              {copiedKey === `hero-${client.id}` ? (
                <>
                  <CheckIcon size={15} aria-hidden="true" />
                  <span>Copied setup</span>
                </>
              ) : (
                <>
                  <CopyIcon size={15} aria-hidden="true" />
                  <span>Copy setup</span>
                </>
              )}
            </button>

            {client.docSlug ? (
              <Link
                to="/docs/$slug"
                params={{ slug: client.docSlug }}
                className="mcp-hero-btn-secondary"
              >
                <span>{client.docLabel}</span>
                <ArrowRightIcon size={14} aria-hidden="true" />
              </Link>
            ) : (
              <Link to="/docs/connector" className="mcp-hero-btn-secondary">
                <span>{client.docLabel}</span>
                <ArrowRightIcon size={14} aria-hidden="true" />
              </Link>
            )}
          </div>

          <div className="mcp-hero-meta">
            <span className="mcp-hero-meta-item">
              <ShieldCheckIcon
                size={15}
                weight="bold"
                style={{ color: clientMeta.accentHex }}
                aria-hidden="true"
              />
              <span>OAuth 2.1 + PKCE S256</span>
            </span>
            <span className="mcp-hero-meta-item">
              <span>1-tap human approval</span>
            </span>
            <span className="mcp-hero-meta-url">{CONNECTOR_URL}</span>
          </div>
        </div>
      </section>

      {/* 2. 2-Column Interactive Setup & Live Prompt Stage */}
      <section className="mcp-section" aria-labelledby="mcp-stage-heading">
        <div className="mcp-rail">
          <div className="mcp-stage-head">
            <h2 id="mcp-stage-heading" className="mcp-section-title">
              Connect once. Operate in plain English.
            </h2>
            <p className="mcp-section-sub">
              One remote MCP endpoint or companion CLI gives {client.headlineClient} read-first
              visibility across your portfolio without handing over raw credentials or send rights.
            </p>
          </div>

          <div className="mcp-stage-grid">
            {/* Step 01: Connect */}
            <div className="mcp-stage-card">
              <div>
                <div className="mcp-step-top">
                  <div className="mcp-step-id">
                    <span className="mcp-step-num">01</span>
                    <span className="mcp-step-label">Connect {client.tabLabel}</span>
                  </div>

                  {client.setupModes.length > 1 && (
                    <div className="mcp-mode-switch" role="tablist" aria-label="Connection mode">
                      {client.setupModes.map((modeItem) => {
                        const selected = modeItem.mode === activeSetup.mode;
                        return (
                          <button
                            key={modeItem.mode}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            onClick={() => setSetupMode(modeItem.mode)}
                            className={`mcp-mode-btn${selected ? ' is-active' : ''}`}
                          >
                            {modeItem.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <h3 className="mcp-step-heading">
                  {activeSetup.mode === 'cli-skill'
                    ? `Install CLI & Skill for ${client.tabLabel}`
                    : `Connect ${client.tabLabel} over MCP`}
                </h3>
                <p className="mcp-step-desc">{activeSetup.summary}</p>

                <div className="mcp-code-box">
                  <div className="mcp-code-head">
                    <span className="mcp-code-title">{activeSetup.codeTitle}</span>
                    <button
                      type="button"
                      onClick={() =>
                        copyValue(activeSetup.command, `step-${client.id}-${activeSetup.mode}`)
                      }
                      className="mcp-code-copy-btn"
                    >
                      {copiedKey === `step-${client.id}-${activeSetup.mode}` ? (
                        <>
                          <CheckIcon size={12} aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <CopyIcon size={12} aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="mcp-code-pre">
                    <code>{activeSetup.command}</code>
                  </pre>
                </div>

                <ol className="mcp-step-list">
                  {activeSetup.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>

              <div className="mcp-step-footer">
                <p className="mcp-step-foot-note">
                  Works with Arcops Cloud and Self-Hosted Docker.
                </p>
                <div className="mcp-step-foot-links">
                  <button
                    type="button"
                    onClick={() => copyValue(CONNECTOR_URL, 'copy-connector-url')}
                    className="mcp-inline-btn"
                  >
                    {copiedKey === 'copy-connector-url' ? 'Copied MCP URL' : 'Copy MCP URL'}
                  </button>
                  <Link to="/docs/connector" className="mcp-inline-link">
                    <span>Full guide</span>
                    <ArrowRightIcon size={13} aria-hidden="true" />
                  </Link>
                </div>
              </div>
            </div>

            {/* Step 02: Ask in plain English + live Arcops Pulse response */}
            <div className="mcp-stage-card">
              <div>
                <div className="mcp-step-top">
                  <div className="mcp-step-id">
                    <span className="mcp-step-num">02</span>
                    <span className="mcp-step-label">Ask {client.tabLabel} in plain English</span>
                  </div>
                  <span className="mcp-trace-chip">ui://arcops/ops-pulse.html</span>
                </div>

                <h3 className="mcp-step-heading">
                  Inspect live metrics &amp; approve drafts inline
                </h3>
                <p className="mcp-step-desc">
                  Compatible hosts render the sandboxed Arcops Pulse MCP App so you can review live
                  numbers and approve, edit, or reject pending support drafts without auto-sending.
                </p>

                <div className="mcp-chat-stage">
                  <div className="mcp-chat-user-row">
                    <div className="mcp-chat-user-bubble">{activePrompt.prompt}</div>
                  </div>

                  <div className="mcp-chat-agent-row">
                    <span className="mcp-chat-agent-icon" aria-hidden="true">
                      <AiClientMark id={client.id as AiClientId} size={16} />
                    </span>

                    <div className="mcp-chat-agent-body">
                      <div className="mcp-tool-trace">
                        {activePrompt.tools.map((toolName) => (
                          <span key={toolName} className="mcp-trace-chip">
                            {toolName}
                          </span>
                        ))}
                      </div>

                      <div className="mcp-pulse-card">
                        <div className="mcp-pulse-head">
                          <span className="mcp-pulse-head-left">
                            <img
                              src="/arcops-icon.png"
                              alt=""
                              width={15}
                              height={15}
                              className="mcp-provider-img"
                              aria-hidden="true"
                            />
                            <span>Arcops Pulse</span>
                          </span>

                          <span className="mcp-pulse-providers">
                            {activePrompt.providers.map((provider) => (
                              <img
                                key={provider.alt}
                                src={provider.src}
                                alt={provider.alt}
                                title={provider.alt}
                                width={15}
                                height={15}
                                className="mcp-provider-img"
                              />
                            ))}
                          </span>
                        </div>

                        <div className="mcp-pulse-body">
                          <div className="mcp-pulse-kpis">
                            {activePrompt.kpis.map((kpi) => (
                              <div key={kpi.label} className="mcp-pulse-kpi">
                                <span className="mcp-pulse-kpi-label">{kpi.label}</span>
                                <strong className="mcp-pulse-kpi-val">{kpi.value}</strong>
                              </div>
                            ))}
                          </div>

                          <p className="mcp-pulse-summary">{activePrompt.summary}</p>

                          {activePrompt.showApproval && (
                            <div className="mcp-pulse-actions">
                              <div className="mcp-pulse-btn-row">
                                <button
                                  type="button"
                                  onClick={() => setDraftDecision('approved')}
                                  className="mcp-pulse-btn mcp-pulse-btn-primary"
                                >
                                  <CheckIcon size={12} aria-hidden="true" />
                                  <span>Approve</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDraftDecision('edited')}
                                  className="mcp-pulse-btn"
                                >
                                  <PencilSimpleIcon size={12} aria-hidden="true" />
                                  <span>Edit</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDraftDecision('rejected')}
                                  className="mcp-pulse-btn"
                                >
                                  <XIcon size={12} aria-hidden="true" />
                                  <span>Reject</span>
                                </button>
                              </div>

                              <span className="mcp-pulse-status">
                                {draftDecision === 'pending' && 'Queued · never auto-sends'}
                                {draftDecision === 'approved' && 'Approved via MCP App'}
                                {draftDecision === 'edited' && 'Saved edited draft'}
                                {draftDecision === 'rejected' && 'Rejected & audited'}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <p className="mcp-prompt-picker-label">Try another prompt</p>
                <div className="mcp-prompt-chips">
                  {PROMPT_EXAMPLES.map((example, idx) => (
                    <button
                      key={example.id}
                      type="button"
                      onClick={() => {
                        setPromptIndex(idx);
                        setDraftDecision('pending');
                      }}
                      className={`mcp-prompt-chip${idx === promptIndex ? ' is-active' : ''}`}
                    >
                      {example.chipLabel}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. Scannable 14-Tool Editorial Reference on pure white */}
      <section className="mcp-section" aria-labelledby="mcp-tools-heading">
        <div className="mcp-rail">
          <div className="mcp-tools-head">
            <h2 id="mcp-tools-heading" className="mcp-section-title">
              Fourteen scoped tools, organized by operational loop.
            </h2>
            <p className="mcp-section-sub">
              Every call on /api/mcp/connector is zero-destructive and enforces tenant isolation,
              explicit read/write annotations, and audit logging.
            </p>
          </div>

          <div className="mcp-tool-groups">
            {TOOL_GROUPS.map((group) => (
              <div key={group.title} className="mcp-tool-group">
                <div className="mcp-tool-group-meta">
                  <h3 className="mcp-tool-group-title">{group.title}</h3>
                  <p className="mcp-tool-group-desc">{group.description}</p>
                </div>

                <div className="mcp-tool-rows">
                  {group.tools.map((tool) => (
                    <div key={tool.name} className="mcp-tool-row">
                      <span className="mcp-tool-icon-tile" aria-hidden="true">
                        <img
                          src={tool.iconSrc}
                          alt={tool.iconAlt}
                          width={18}
                          height={18}
                          style={{ width: 18, height: 18, objectFit: 'contain', display: 'block' }}
                        />
                      </span>

                      <div className="mcp-tool-row-body">
                        <div className="mcp-tool-row-top">
                          <code className="mcp-tool-row-name">{tool.name}</code>
                          <span
                            className={`mcp-tool-tag${
                              tool.mode === 'Approval-gated'
                                ? ' mcp-tool-tag-gated'
                                : ' mcp-tool-tag-read'
                            }`}
                          >
                            {tool.mode}
                          </span>
                        </div>
                        <p className="mcp-tool-row-desc">{tool.description}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 4. Minimal 3-Column Security & Scope Section on pure white */}
      <section className="mcp-section" aria-labelledby="mcp-security-heading">
        <div className="mcp-rail">
          <h2 id="mcp-security-heading" className="mcp-section-title">
            Least-privilege access built for autonomous workflows.
          </h2>

          <div className="mcp-security-grid">
            <div className="mcp-security-col">
              <span className="mcp-security-icon" aria-hidden="true">
                <LockKeyIcon size={19} />
              </span>
              <h3 className="mcp-security-title">OAuth 2.1 + PKCE S256</h3>
              <p className="mcp-security-desc">
                Dynamic Client Registration, mandatory PKCE S256, RFC 8707 audience locking, RFC
                9207 issuer verification, refresh token rotation with replay revocation, and
                fail-closed workspace membership checks.
              </p>
            </div>

            <div className="mcp-security-col">
              <span className="mcp-security-icon" aria-hidden="true">
                <KeyIcon size={19} />
              </span>
              <h3 className="mcp-security-title">Scoped keys (read &lt; write &lt; send)</h3>
              <p className="mcp-security-desc">
                Remote MCP connectors separate <code>arcops:read</code>, <code>arcops:write</code>,
                and owner/admin <code>arcops:manage</code>, and never grant raw <code>send</code>.
                Org API keys isolate agents per product site ID while share links, credential
                changes, and deletion stay human-admin-gated.
              </p>
            </div>

            <div className="mcp-security-col">
              <span className="mcp-security-icon" aria-hidden="true">
                <ShieldCheckIcon size={19} />
              </span>
              <h3 className="mcp-security-title">Deterministic safety guardrails</h3>
              <p className="mcp-security-desc">
                Every AI-authored customer reply passes deterministic PII, secret, and policy checks
                before entering the approval queue, with full audit trails on create, edit, approve,
                and reject.
              </p>
            </div>
          </div>

          <div className="mcp-security-foot">
            <Link to="/docs/$slug" params={{ slug: 'permissions' }} className="mcp-inline-link">
              <span>Read full Scopes &amp; Guardrails docs</span>
              <ArrowRightIcon size={14} aria-hidden="true" />
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}
