import { brand } from '@/ui/brand';
import { isCloudOrigin } from '@/ui/runtime-origin';

import type {
  DocsHeading,
  DocsPageEntry,
  DocsSearchEntry,
  DocsSectionId,
  DocsSidebarSection,
} from './types';

export function slugifyHeading(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\d+\.\s+/, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
  return normalized || 'section';
}

export function extractHeadingsFromMarkdown(
  markdown: string,
  overrides?: Record<string, string>,
): DocsHeading[] {
  const headings: DocsHeading[] = [];
  const seen = new Map<string, number>();
  let inFence = false;

  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{2,3})\s+(.+)$/.exec(line);
    if (!match) continue;
    const level = match[1].length as 2 | 3;
    const text = match[2]
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    const forcedId = overrides?.[text];
    const base = forcedId ?? slugifyHeading(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count + 1}`;
    headings.push({ id, text, level });
  }
  return headings;
}

const QUICKSTART_MD = `# Quickstart

Arcops is an open-source operations control plane for agent-native teams. It unifies first-party web analytics, multi-engine search health (Google Search Console, Bing, Yandex, and AI crawler checks), server-verified Stripe revenue attribution, and an Email + Telegram support inbox behind human approval guardrails.

- **Open-source core (AGPL-3.0)**: Full-featured server with zero \`ee/\` gating, backed by PostgreSQL 17.
- **Companion tooling (MIT)**: \`@arcolab/arcops\` CLI, \`public/t.js\` first-party tracker, and Agent Skills.
- **Two deployment modes**: Run [Arcops Cloud](https://arcops.cc) for managed OAuth, mail routing, and PostgreSQL, or [self-host with Docker Compose](/docs/self-hosting).

## Choose how to run Arcops

| Path | Best for | Setup time |
| --- | --- | --- |
| **Arcops Cloud** | Immediate setup with pre-approved Google/Bing/GitHub OAuth and \`@arcops.cc\` support mailboxes | ~2 minutes |
| **Self-Hosted (Docker)** | Full data residency on your own server with unlimited products and team members | ~5 minutes |

## Option A: Connect an AI client via MCP Connector

If you already have an Arcops Cloud workspace, connect Claude, ChatGPT, Codex, Google Antigravity, or Cursor using the OAuth 2.1 MCP Connector:

\`\`\`text
https://arcops.cc/api/mcp/connector
\`\`\`

Your AI client discovers OAuth metadata automatically, opens your browser to sign in and choose a workspace, and receives scoped access to 14 zero-destructive operational tools plus the interactive Ops Pulse MCP App. See the [MCP Connector guide](/docs/connector) for client-specific instructions.

## Option B: Install the CLI and Agent Skill

For local coding agents (Claude Code, Codex, OpenCode) or terminal workflows, install the companion CLI and skill:

\`\`\`bash
npm install -g @arcolab/arcops
arcops auth login --token <your-api-key>
npx skills add arcolabs/arcops --skill arcops -g
\`\`\`

If you are connecting to a self-hosted server, pass \`--api\`:

\`\`\`bash
arcops auth login --token <your-api-key> --api https://ops.example.com
\`\`\`

Verify connectivity with read-only checks first:

\`\`\`bash
arcops auth status
arcops site ls
arcops integration ls
\`\`\`

## Option C: Self-host with Docker Compose

Clone the repository, generate two 32-byte hex secrets, and boot the single-container Bun/Nitro server with PostgreSQL 17:

\`\`\`bash
git clone https://github.com/arcolabs/arcops.git
cd arcops
cp .env.example .env
openssl rand -hex 32   # BETTER_AUTH_SECRET
openssl rand -hex 32   # ENCRYPTION_KEY
docker compose up -d
\`\`\`

Visit \`http://localhost:8080/login\`. The first account created on a fresh instance automatically becomes the initial organization owner and bypasses \`INVITE_ONLY=1\`. In local mode, login OTP codes print to \`docker compose logs -f arcops-server | grep auth-email\`.

## Onboard your first product

Once authenticated with a \`write\` API key inside a product repository, create the product site, install the first-party tracker, and run the onboarding verification check:

\`\`\`bash
arcops site create example.com --output json
arcops facts push example.com --file docs/arcops-facts.json
arcops site onboard example.com --output json
\`\`\`

Add the lightweight \`t.js\` script (<2 KB) to your product \`<head>\`:

\`\`\`html
<script defer src="https://arcops.cc/t.js" data-site="YOUR_SITE_ID"></script>
\`\`\`

After sign-in in your application, identify the product user and optional B2B account:

\`\`\`js
window.ts.identify({
  user: { id: user.id, email: user.email },
  account: { id: workspace.id, name: workspace.name, role: membership.role },
});
\`\`\`

## Next steps

- Configure OAuth 2.1 in Claude, ChatGPT, Antigravity, or Cursor with [MCP Connector](/docs/connector).
- Inspect the interactive approval card in [Interactive MCP App](/docs/mcp-app).
- Run a local always-on support loop with [CLI, Skills & Daemon](/docs/cli).
- Connect Stripe, Search Console, Email, and Telegram in [Integrations](/docs/integrations).
`;

// Store-compliance invariant: zero monetization terms (pricing/credits/trial/free/upgrade/$/subscription)
// and zero em-dashes. Kept in sync with src/routes/docs.connector.tsx.
const CONNECTOR_MD = `# Arcops MCP Connector

Endpoint: \`${brand.url}/api/mcp/connector\`

Connect Arcops to Claude, ChatGPT, Codex, Antigravity, or Cursor using OAuth 2.1 to inspect traffic, multi-engine search health, verified Stripe revenue, and customer support drafts.

## 1. What the connector does

The Arcops MCP connector gives your AI client fourteen zero-destructive scoped operational tools for the workspace you authorize. Every request is isolated to your authorized organization and product boundaries.

- **Get Portfolio Ops Pulse** (\`get_ops_pulse\`): portfolio health snapshot across your products, including traffic, revenue summaries, search signals, and pending support drafts.
- **Get Product Traffic and Revenue** (\`get_product_metrics\`): visitor, pageview, and server-verified Stripe revenue metrics for a product over a requested time window.
- **Get Multi-Engine Search Health** (\`get_search_health\`): Google Search Console, Bing Webmaster, cached Yandex Webmaster snapshots, technical SEO audits, AI Search / GEO citation gaps, and organic opportunity signals for a product.
- **Get Growth Attribution and Funnels** (\`get_growth_attribution\`): UTM campaign performance, conversion funnel progress, and first-touch attribution health diagnostics over a selected lookback window.
- **Get Product Context and Rules** (\`get_product_context\`): saved product profile, context notes, and learned operational rules.
- **List Support Inbox Threads** (\`list_support_threads\`): list email and Telegram support conversations filtered by product, channel, status, or search query.
- **Get Support Thread and Customer 360** (\`get_support_thread\`): inspect full messages in a support thread with an optional customer dossier.
- **Draft Support Reply for Approval** (\`draft_support_reply\`): run outbound safety checks and save a support reply draft to the human approval queue. This tool never sends an email or Telegram message directly.
- **Draft Social Post for Approval** (\`draft_social_post\`): run public outbound safety checks and save an X or YouTube draft for human review. This tool never publishes directly.
- **List Authority Placements** (\`list_authority_placements\`): read directory, article, and registry placement records for a product.
- **Check Integration Health** (\`check_integration_health\`): verify connectivity and sync status for email, Search Console, Bing, and Stripe integrations.
- **Manage Product Ops Issues** (\`manage_ops_issues\`): list open operational issues across the workspace or log a new operational issue for a product.
- **Manage Product Setup and Share Links** (\`manage_product_setup\`): retrieve tracking snippets, list or create read-only report share links, or register a new product in the workspace.
- **Manage Product Memory Rules** (\`site_memory_rules\`): list or add durable operational preference rules for a product. Remove rules from the Arcops dashboard.

## 2. How to connect

The connector uses OAuth 2.1 with Dynamic Client Registration (DCR), mandatory PKCE S256, and refresh token rotation. Your AI client never sees your Arcops sign-in credentials, and you can disconnect it at any time.

- **Claude**: open Connectors or Plugins, add a custom connector pointing to \`${brand.url}/api/mcp/connector\`, sign in to Arcops, select your workspace, and choose Allow.
- **ChatGPT and Codex**: open the plugin directory, connect Arcops, sign in to your Arcops account, select your workspace, and choose Allow.
- **Google Antigravity**: install the Arcops plugin or configure \`${brand.url}/api/mcp/connector\`, complete OAuth sign-in in the browser window, and choose Allow.
- **Cursor**: add the Arcops MCP plugin pointing to \`${brand.url}/api/mcp/connector\`, sign in to Arcops, and approve the callback to Cursor.

## 3. OAuth scopes and safety boundaries

- \`arcops:read\`: read traffic, search health, GEO citation gaps, growth attribution and funnels, verified Stripe revenue summaries, product context, integration status, authority placements, operational issues, tracking snippets, and support threads in the authorized workspace.
- \`arcops:write\`: create support reply drafts and social post drafts in the approval queue, log operational issues, and add product memory rules (workspace owner or admin only). Destructive deletion is never exposed over OAuth.
- \`arcops:manage\`: register new products and list or create read-only report share links (workspace owner or admin only; requires explicit consent).
- \`openid\`, \`email\`, \`profile\`: OpenID Connect identity claims so the client can display which Arcops account is connected and apply workspace sign-in policies.

External MCP OAuth tokens never receive outbound send or social publish permission. Customer replies and social drafts created by an AI client are screened for outbound safety and saved as drafts waiting for human review in Arcops.

## 4. Data sent and returned

**What your AI client sends to Arcops:** each tool call sends only the structured arguments for that tool (such as a product identifier, date period, thread identifier, search filter, draft text, or memory rule text) together with the OAuth 2.1 Bearer access token issued when you approved the connection. Arcops does not receive your local files, unrelated conversations, or client memory.

**What Arcops returns:** structured operational metrics, search signals, integration diagnostics, support threads, draft confirmation metadata, or memory rules scoped strictly to the workspace you selected during consent. When OpenID Connect scopes are requested during sign-in, Arcops also returns your account identifier, email address, verification status, and display name.

Review our [Privacy Policy](/privacy-policy), [Terms of Service](/terms-of-service), and [Data Processing Addendum](/data-processing-addendum) for full details on data handling and retention.

## 5. Example prompts

- Show me the portfolio ops pulse across all products.
- Check 30-day traffic, Stripe revenue, and growth attribution funnels for product 12.
- List unread support threads and draft a reply for thread 48.
- Check Search Console, Bing, Yandex, and AI Search citation gaps for product 12.
- List open ops issues or create a read-only share link for product 12.

## 6. Troubleshooting

- **Sign-in prompts again or returns unauthorized:** reconnect the connector and complete the Arcops sign-in and workspace approval step.
- **Product not found:** verify that the product belongs to the workspace you selected on the consent screen.
- **Draft blocked by safety checks:** review the returned safety flags, adjust the draft text to remove prohibited content, and resubmit.

## 7. Support

For connector help, security reports, or access revocation requests, email [${brand.contact.email}](mailto:${brand.contact.email}).
`;

const MCP_APP_MD = `# Interactive MCP App

When you connect to Arcops over the OAuth 2.1 connector (\`/api/mcp/connector\`), Arcops registers an interactive MCP App alongside its 14 zero-destructive operational tools. Compatible AI hosts render **Arcops Pulse** directly inside the conversation, side pane, or global app view so you can review portfolio health and triage pending support drafts without leaving your client.

## Architecture and resource registration

In connector mode, the Arcops MCP server registers one sandboxed HTML resource and attaches it to \`get_ops_pulse\`:

| Property | Value |
| --- | --- |
| **Resource name** | \`ops-pulse-app\` |
| **Resource URI** | \`ui://arcops/ops-pulse.html\` |
| **MIME type** | \`text/html;profile=mcp-app\` |
| **Bound tool** | \`get_ops_pulse\` (\`visibility: ["model", "app"]\`) |
| **App-only tool** | \`app_manage_pending_draft\` (\`visibility: ["app"]\`) |

When the model calls \`get_ops_pulse\`, Arcops returns both a concise text summary for the LLM and structured JSON (\`generated_at\`, \`summary\`, \`products\`, and \`pending_approvals\`) that hydrates the interactive UI resource.

## What Arcops Pulse displays

- **Portfolio summary strip**: aggregated visitors, verified Stripe revenue, organic search clicks, open support threads, and pending draft count across accessible products.
- **Per-product health rows**: individual product status, search/integration health indicators, and quick filtering by \`siteId\`.
- **Pending support draft queue**: inspect customer context, read the agent's \`investigationSummary\`, edit the draft text inline, or reject with an optional operator note. Final human approval and outbound delivery stay in the authenticated Arcops Inbox.

## App-only draft actions (\`app_manage_pending_draft\`)

The interactive UI communicates with the server through an app-only tool that is hidden from autonomous LLM tool selection (\`visibility: ["app"]\`):

\`\`\`json
{
  "siteId": 12,
  "threadId": 48,
  "draftId": 91,
  "action": "edit",
  "bodyText": "Verified customer invoice number and updated the reply."
}
\`\`\`

Supported \`action\` values:

- \`edit\`: updates \`bodyText\` (up to 50,000 characters) with optimistic concurrency check (\`expectedBodySha256\`), clears any stale HTML body, re-runs outbound safety checks, and keeps the draft in \`pending_approval\`.
- \`reject\`: rejects the pending draft and records the optional operator \`reason\` in the audit log.

Every call requires \`arcops:write\` scope, enforces organization and site isolation, writes an \`inbox.draft.<action>\` audit event, and returns a refreshed \`OpsPulsePayload\`. Neither the model nor the MCP App can approve drafts or send outbound email or Telegram messages over OAuth.

## Sandbox CSP and host theming

The MCP App HTML bundle ships with zero external network dependencies:

- **Strict CSP**: \`connectDomains: []\`, \`resourceDomains: []\`, \`frameDomains: []\`, and \`baseUriDomains: []\`.
- **Host theme inheritance**: styles bind to standard MCP App CSS custom properties (\`--color-background-primary\`, \`--color-text-primary\`, \`--color-border-primary\`, \`--font-sans\`) with clean light and dark fallbacks so the panel adapts to Claude, ChatGPT, or Google Antigravity automatically.
- **Google Antigravity entrypoints**: declares \`aux_pane\` (side panel with \`hideFloatingComposer: true\`) and \`global\` entrypoints under \`com.google.antigravity/ui\`.

## Triggering the app

Ask your connected client to run a portfolio snapshot:

\`\`\`text
Show me the portfolio ops pulse across all products.
\`\`\`

To narrow the panel to a single product, pass or mention its product site ID (for example, \`get_ops_pulse\` with \`siteId: 12\`).
`;

const CLI_MD = `# CLI, Skills & Daemon

The companion \`@arcolab/arcops\` CLI (MIT) connects local terminals, coding agents (Claude Code, Codex, OpenCode), and always-on support daemons to Arcops Cloud or your self-hosted server.

## Install the CLI

\`\`\`bash
npm install -g @arcolab/arcops
\`\`\`

Create an organization-scoped API key in Workspace Settings (\`/settings/api-keys\`) with the minimum required scope (\`read\` or \`write\`). Store keys locally and never paste secrets into an agent chat.

Authenticate the CLI:

\`\`\`bash
arcops auth login --token <api-key>
\`\`\`

To target a self-hosted deployment instead of \`https://arcops.cc\`:

\`\`\`bash
arcops auth login --token <api-key> --api https://ops.example.com
\`\`\`

Credentials are saved to \`~/.arcops/credentials.json\`. You can override \`--api\` or \`--token\` on any single invocation.

## Install the Agent Skill

Give local coding agents structured instructions for Arcops workflows:

\`\`\`bash
# Interactive installer
npx skills add arcolabs/arcops --skill arcops -g

# Agent-specific shortcuts
npx skills add arcolabs/arcops --skill arcops -g -a claude-code -y
npx skills add arcolabs/arcops --skill arcops -g -a codex -y
\`\`\`

You can also hand an agent the plain-text bootstrap guide at [\`https://arcops.cc/agent-install.txt\`](/agent-install.txt).

## Common CLI workflows

Run read-only inspection commands first to confirm workspace access and data coverage:

\`\`\`bash
arcops auth status
arcops site ls
arcops integration ls
arcops inbox ls <site>
arcops facts show <site>
\`\`\`

### Onboard a new product from its repository

With a \`write\` key inside your product repo:

\`\`\`bash
arcops site create <domain> --output json
# Add the returned /t.js embed_snippet to your site <head>
arcops facts push <domain> --file docs/arcops-facts.json
arcops site onboard <domain> --output json
\`\`\`

The onboarding check categorizes setup into **Core** (site record, \`/t.js\` tracker, Product Fact Sheet), **Recommended** (Cloudflare/Resend Email, Stripe, Google Search Console), and **Optional** (Bing, Telegram bot, Support Daemon). Browser-only OAuth and secret steps return direct Web \`manage_url\` deep links.

## Always-on Support Daemon (\`arcops daemon\`)

Run \`arcops daemon\` on your own machine or server to monitor incoming customer support threads, run local read-only diagnostics, and file safety-checked reply drafts for human approval.

1. Create a site-scoped \`agent_runtime\` API key in your Arcops workspace (**Agents** or **Workspace Settings**).
2. Store the token in a restricted file:

\`\`\`bash
mkdir -p ~/.arcops
printf '{"token":"%s","api":"https://arcops.cc"}\\n' "<your-agent-runtime-key>" > ~/.arcops/daemon-<site>.json
chmod 600 ~/.arcops/daemon-<site>.json
\`\`\`

3. Start the daemon for that product:

\`\`\`bash
arcops daemon --token-file ~/.arcops/daemon-<site>.json
\`\`\`

4. Optionally attach a local diagnostic command to enrich draft context (for example, checking user account status or recent service logs):

\`\`\`bash
arcops daemon --token-file ~/.arcops/daemon-<site>.json --diag-cmd "<your-diag-command>"
\`\`\`

## Static Bearer MCP endpoint (\`/api/mcp\`)

While first-party AI app directories connect through the OAuth 2.1 endpoint (\`/api/mcp/connector\`), local CLI tooling and custom MCP clients can connect directly to the Streamable HTTP endpoint using an org API key:

\`\`\`text
POST https://arcops.cc/api/mcp
Authorization: Bearer <api-key>
\`\`\`

\`/api/mcp\` exposes all 14 curated connector tools plus backward-compatible workspace automation tools (\`list_sites\`, \`get_site_context\`, \`list_inbox_threads\`, \`get_inbox_thread\`, \`integration_list\`, \`integration_doctor\`, \`upsert_authority_placements\`, and \`propose_context_update\`).
`;

const PERMISSIONS_MD = `# Scopes & Guardrails

Arcops separates agent execution from human authority. Local agents and remote MCP clients can inspect operational telemetry and prepare drafts, while destructive actions, credential changes, and outbound customer delivery remain behind explicit permission boundaries.

## Two authentication planes

| Plane | Endpoint | Token type | Max scope |
| --- | --- | --- | --- |
| **OAuth 2.1 Connector** | \`/api/mcp/connector\` | User-consented OAuth access token | \`arcops:write\` (never \`send\`) |
| **Org API Keys** | \`/api/mcp\`, CLI, REST API | Better Auth org API key | \`read < write < send\` |

Manage API keys in **Workspace Settings -> API Keys** (\`/settings/api-keys\`). Plaintext keys are displayed once at creation and can be revoked immediately.

## Scope ladder (\`read < write < send\`)

- **\`read\`**: inspect portfolio metrics, traffic, search health, GEO citation gaps, growth attribution and funnels, authority placements, operational issues, product context, integration diagnostics, tracking snippets, share links, and support inbox threads.
- **\`write\`**: everything in \`read\`, plus creating support reply drafts and social post drafts in the approval queue, logging operational issues (\`manage_ops_issues\`), creating share links or registering products (\`manage_product_setup\`), managing product memory rules (\`site_memory_rules\`), pushing product facts, upserting authority placements, and calling \`POST /api/managed-tools/execute\`.
- **\`send\`**: required for sending outbound inbox messages over API or CLI. External OAuth connector tokens can never request or obtain \`send\`.

## Per-product key isolation

Org API keys can be constrained to one or more specific product \`siteId\` values. When a site-constrained key calls an MCP tool or REST endpoint:

- Authorization runs before telemetry or database reads.
- Portfolio-wide tools (\`get_ops_pulse\`, \`list_support_threads\`, \`list_sites\`) automatically filter results to the authorized site set.
- Any request targeting a product outside the key's allowlist fails closed with \`McpSiteConstraintError\`.

## Human-admin-gated operations

Certain site management operations deliberately reject machine API keys, even keys with \`write\` scope:

- Updating integration credentials (Stripe keys, webhook secrets, email transport credentials).
- Archiving or deleting a product site.
- Managing workspace members, roles, or invite codes.

These mutations require an attributable browser session belonging to an organization owner or admin.

## Outbound support safety and approval queue

Every AI-authored reply submitted through \`draft_support_reply\` or edited via \`app_manage_pending_draft\` passes through deterministic outbound safety validation before saving:

- Blocked drafts return structured \`safetyFlags\` and \`details\` without queuing a message.
- Passing drafts are saved with pending approval status and an audit trail (\`inbox.draft.create\`).
- A human reviews and sends the reply from Arcops Web or approves the draft from the Ops Pulse MCP App.

## OAuth 2.1 security controls

The \`/api/mcp/connector\` authorization server implements strict OAuth 2.1 + OpenID Connect hardening:

- **Mandatory PKCE S256**: plain challenges and missing challenges are rejected.
- **RFC 8707 resource indicators**: access tokens are audience-bound to \`https://arcops.cc/api/mcp/connector\` and rejected if replayed against another resource.
- **RFC 9207 issuer identification**: authorization responses include the \`iss\` parameter on both success and error redirects.
- **Refresh token rotation with replay detection**: replaying a previously rotated refresh token revokes the entire token family without affecting unrelated grants.
- **Live membership verification**: removing a user from a workspace immediately invalidates their OAuth access tokens (fail closed).
- **Strict redirect URI allowlist**: only HTTPS callbacks, RFC 8252 loopback HTTP, and verified native schemes (such as \`cursor://anysphere.cursor-mcp/oauth/callback\`) are accepted during Dynamic Client Registration.
`;

const SELF_HOSTING_MD = `# Self-Hosting

Arcops runs as a single Bun/Nitro application (\`arcops-server\`) backed by PostgreSQL 17. All core features (multi-product search and authority signals, server-verified Stripe revenue attribution, unified Email + Telegram support inbox, team RBAC, scoped agent API keys, CLI, and Streamable HTTP MCP) are included in the AGPL-3.0 open-source build with zero enterprise feature gating.

## 1. Docker Compose quickstart

### Prerequisites

- Docker Engine 24+ and Docker Compose v2
- Two 32-byte hex secrets for authentication and credential encryption

### Setup

\`\`\`bash
git clone https://github.com/arcolabs/arcops.git
cd arcops
cp .env.example .env
\`\`\`

Generate \`BETTER_AUTH_SECRET\` and \`ENCRYPTION_KEY\` (64 hex characters each) and add them to \`.env\`:

\`\`\`bash
openssl rand -hex 32   # BETTER_AUTH_SECRET
openssl rand -hex 32   # ENCRYPTION_KEY
\`\`\`

Set \`BETTER_AUTH_URL\` to the URL where you access the app (default \`http://localhost:8080\`), then start the stack:

\`\`\`bash
docker compose up -d
\`\`\`

On startup, \`arcops-server\` waits for PostgreSQL 17 to pass its \`pg_isready\` healthcheck, runs all Drizzle migrations automatically (\`ARCOPS_MIGRATIONS_FOLDER=/app/ops/migrations\`), and listens on port \`8080\` (\`/healthz\` healthcheck).

### First-user onboarding

Visit \`http://localhost:8080/login\`. The **first account** created on a fresh instance automatically bypasses \`INVITE_ONLY=1\` and becomes the initial organization owner. Subsequent signups require an invite code while \`INVITE_ONLY=1\` is active (set \`INVITE_ONLY=0\` to allow open registration).

## 2. Coolify 1-click setup

Use \`deploy/coolify/docker-compose.yml\` as a Docker Compose stack in Coolify pointing to \`https://github.com/arcolabs/arcops\`.

Coolify automatically provisions and injects the magic environment variables referenced by the template:

- \`SERVICE_FQDN_ARCOPS\`: assigned public hostname (used for \`BETTER_AUTH_URL\` and default \`AUTH_EMAIL_FROM\`)
- \`SERVICE_PASSWORD_64_BETTERAUTH\`: 64-character session signing secret (\`BETTER_AUTH_SECRET\`)
- \`SERVICE_PASSWORD_64_ENCRYPTION\`: 64-character encryption secret (\`ENCRYPTION_KEY\`)
- \`SERVICE_PASSWORD_POSTGRES\`: PostgreSQL 17 password

PostgreSQL 17 healthchecks, automatic schema migrations, \`ARCOPS_SELF_HOSTED=1\`, and \`/healthz\` checks are preconfigured. If you supply your own 64-hex \`ENCRYPTION_KEY\` manually, it is used verbatim.

## 3. Dokploy 1-click setup

Use \`deploy/dokploy/docker-compose.yml\` paired with \`deploy/dokploy/template.toml\`.

\`template.toml\` defines:

- Domain routing (\`[[config.domains]]\`) on container port \`8080\`
- Generated secrets (\`postgres_password\`, \`better_auth_secret\`, \`encryption_key\`)
- Default environment variables (\`ARCOPS_SELF_HOSTED=1\`, \`INVITE_ONLY=1\`, \`BETTER_AUTH_URL=https://\${main_domain}\`, \`AUTH_EMAIL_FROM=Arcops <noreply@\${main_domain}>\`)

## 4. Auth Email & OTP delivery

Arcops uses passwordless Email OTP (plus optional Google/GitHub OAuth). In self-hosted mode (\`ARCOPS_SELF_HOSTED=1\`), transport selection follows \`AUTH_OTP_TRANSPORT\`:

| \`AUTH_OTP_TRANSPORT\` | Required Variables | Behavior |
| --- | --- | --- |
| \`console\` (default when no mail provider is set) | None | Logs OTP codes to stdout (\`[auth-email] code for <email>: <otp>\`) |
| \`smtp\` | \`SMTP_URL\`, \`AUTH_EMAIL_FROM\` | Sends mail directly over SMTP/SMTPS (for example \`smtp://user:pass@smtp.example.com:587\`) |
| \`resend\` | \`RESEND_API_KEY\`, \`AUTH_EMAIL_FROM\` | Sends via Resend REST API |
| \`webhook\` | \`AUTH_EMAIL_WEBHOOK_URL\` | POSTs JSON \`{ to, subject, text, html }\` to your webhook |

When \`AUTH_OTP_TRANSPORT\` is omitted, Arcops auto-selects \`resend\` -> \`smtp\` -> \`webhook\` -> \`console\` (only falling back to \`console\` when \`ARCOPS_SELF_HOSTED=1\`).

To read OTP codes in console mode:

\`\`\`bash
docker compose logs -f arcops-server | grep auth-email
\`\`\`

## 5. Key environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| \`ARCOPS_SELF_HOSTED\` | Yes (\`1\`) | Enables self-hosted defaults (local OTP fallback, BYOK/proxy tool mode) |
| \`DATABASE_URL\` | Yes | PostgreSQL 17 connection string |
| \`BETTER_AUTH_URL\` | Yes | Public base URL of your Arcops instance |
| \`BETTER_AUTH_SECRET\` | Yes | 64-char hex secret for session signing |
| \`ENCRYPTION_KEY\` | Yes | 64-char hex AES-256-GCM key for encrypting stored provider credentials |
| \`INVITE_ONLY\` | Optional | Defaults to \`1\`; first user bypasses automatically |
| \`GOOGLE_OAUTH_CID\` / \`GOOGLE_OAUTH_SECRET\` | Optional | Enable Google sign-in |
| \`GITHUB_OAUTH_CID\` / \`GITHUB_OAUTH_SECRET\` | Optional | Enable GitHub sign-in |
| \`INBOX_GENERIC_WEBHOOK_SECRET\` | Optional | Shared secret for \`POST /api/inbox/webhook/generic\` |
| \`ARCOPS_TOOL_KEY\` / \`ARCOPS_TOOL_URL\` | Optional | Connect to [Managed Tool Credits](/docs/tool-credits) without local DataForSEO keys |

## 6. Connect CLI and MCP to your instance

\`\`\`bash
npm install -g @arcolab/arcops
arcops auth login --token <api-key> --api https://ops.example.com
npx skills add arcolabs/arcops
\`\`\`

Your self-hosted server exposes Streamable HTTP MCP at \`https://ops.example.com/api/mcp\` authenticated with \`Authorization: Bearer <api-key>\`.
`;

const INTEGRATIONS_MD = `# Integrations

Arcops connects your product telemetry, billing ledger, search engines, and customer support channels into one tenant-isolated workspace. Every integration credential is encrypted at rest with AES-256-GCM (\`ENCRYPTION_KEY\`).

## First-party Web Tracker (\`public/t.js\`)

Add the <2 KB script to your product \`<head>\`:

\`\`\`html
<script defer src="https://arcops.cc/t.js" data-site="YOUR_SITE_ID"></script>
\`\`\`

- Automatically tracks pageviews across multi-page apps and SPAs (via \`history.pushState\`, \`replaceState\`, and \`popstate\`).
- Sends custom events with \`window.ts.track(name, props)\` (event names up to 200 chars, JSON payload up to 4 KB).
- Attaches canonical product identity after login via \`window.ts.identify\`:

\`\`\`js
window.ts.identify({
  user: { id: user.id, email: user.email },
  account: { id: workspace.id, name: workspace.name, role: membership.role },
});
\`\`\`

Requests to \`/api/collect\` validate the browser \`Origin\` against the site's configured \`allowed_origins\` and enforce a 4 KB body cap.

## Server-to-Server Events (\`POST /api/sites/:id/events\`)

Record backend conversion milestones (such as \`pack_purchased\` or \`subscription_started\`) from your product server using a \`write\` API key and a mandatory per-event \`idempotency_key\`:

\`\`\`bash
curl -X POST https://arcops.cc/api/sites/12/events \\
  -H "Authorization: Bearer $ARCOPS_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "events": [
      {
        "name": "subscription_started",
        "idempotency_key": "evt-example-001",
        "user_id": "usr_42",
        "account_id": "org_9",
        "props": { "plan": "growth" }
      }
    ]
  }'
\`\`\`

Server events never fabricate browser sessions or revenue rows; paid revenue always comes from server-verified billing sources.

## Stripe Revenue Attribution

Webhooks (\`/api/stripe/webhook/:siteId\`) are the primary ledger, while the restricted API key powers historical backfill and hourly reconciliation.

1. Open **Site Settings -> Integrations -> Stripe** to launch a prefilled Stripe restricted key link with read scopes (\`charge\`, \`refund\`, \`customer\`, \`subscription\`, \`invoice\`, \`dispute\`, \`credit_note\`, \`payment_intent\`) plus \`webhook_core_write\`.
2. When \`BETTER_AUTH_URL\` is public HTTPS, Arcops provisions the Stripe webhook endpoint automatically and stores both keys encrypted.
3. Attach canonical IDs on Stripe customers so revenue links to acquisition and product users:

\`\`\`js
const customer = await stripe.customers.create({
  email: user.email,
  metadata: {
    arcops_user_id: user.id,
    arcops_account_id: workspace.id,
  },
});
\`\`\`

Net revenue is calculated cash-basis: \`gross - succeeded refunds - dispute_withdrawn + dispute_reversed\`.

## Multi-Engine Search (GSC, Bing, Yandex)

- **Google Search Console**: Workspace-scoped OAuth grants (\`GSC_OAUTH_CID\` / \`GSC_OAUTH_SECRET\` on self-hosted; pre-approved on Arcops Cloud) bound per product property. Syncs twice daily across page, country, device, and query+page dimensions with 365-day retention.
- **Bing Webmaster & Yandex Webmaster**: Connect per workspace or site to track non-Google organic clicks and indexing coverage alongside Google data.
- **AI Crawler Checks**: Inspect \`robots.txt\` and crawler accessibility signals through \`get_search_health\`.

## Generic Inbound Email Webhook

Self-hosted installs can ingest customer support emails from any mail relay, Cloudflare Email Worker, Postmark, or custom script via \`POST /api/inbox/webhook/generic\`.

Authenticate with either:

1. **Global or per-site webhook secret**: set \`INBOX_GENERIC_WEBHOOK_SECRET\` and/or \`INBOX_GENERIC_WEBHOOK_SITE_SECRETS\` (JSON \`{"1":"secret-a"}\` or comma-separated \`1:secret-a\`). Send \`Authorization: Bearer <secret>\` or an HMAC-SHA256 header (\`X-Webhook-Signature: t=<unix>,v1=<hex>\` or \`sha256=<hex>\`).
2. **Scoped API key**: send \`Authorization: Bearer <arcops-api-key>\` (\`write\` or \`send\` scope) with \`X-Arcops-Site-Id\`, \`?siteId=\`, or JSON \`siteId\`.

\`\`\`bash
curl -X POST https://ops.example.com/api/inbox/webhook/generic \\
  -H "Authorization: Bearer $INBOX_GENERIC_WEBHOOK_SECRET" \\
  -H "Content-Type: application/json" \\
  -d '{
    "siteId": 1,
    "envelopeTo": "support@example.com",
    "from": { "email": "customer@acme.test", "name": "Alex" },
    "to": ["support@example.com"],
    "subject": "Billing question",
    "text": "Can you resend our last invoice?",
    "messageId": "<msg-001@acme.test>"
  }'
\`\`\`

The endpoint also accepts raw RFC 5322 MIME payloads (\`raw\` field in JSON or \`message/rfc822\` / \`text/plain\` body with \`X-Envelope-To\`).

## Telegram Support Bot

Connect a bot created with \`@BotFather\` inside **Site Settings -> Telegram**. Two ingest modes are supported:

- **Webhook mode (\`webhook\`)**: recommended when your server has public HTTPS (\`BETTER_AUTH_URL=https://...\`). Arcops registers \`/api/inbox/telegram/webhook/<botUid>\` with a per-bot \`secretToken\`.
- **Polling mode (\`polling\`)**: ideal for private, local, or firewalled self-hosted deployments with no public ingress. Arcops clears any webhook and polls \`getUpdates\` on the built-in \`telegram-poll\` schedule.

Disable polling or buffered flush explicitly with \`TELEGRAM_POLL_ENABLED=0\` and \`TELEGRAM_FLUSH_ENABLED=0\`. For group chat support, turn off Privacy Mode in \`@BotFather\` (\`/setprivacy\` -> \`Disable\`) before activating the bot.

## Workspace Event Webhooks (Webhook, Lark, Slack)

Arcops emits workspace-owned operational events (such as \`inbox.message.received\` and revenue anomaly alerts) to generic signed HTTP webhooks, Lark, or Slack destinations with optional per-site filters.
`;

const TOOL_CREDITS_MD = `# Managed Tool Credits

Managed Tool Credits let both **Arcops Cloud** and **Self-Hosted** workspaces run external SEO and authority intelligence (\`seo.keywords\`, \`seo.serp\`, and \`authority.summary\`) without maintaining separate third-party DataForSEO or Ahrefs subscriptions.

## Included allowances and prepaid packs

Paid Arcops Cloud workspaces include a monthly Tool Credits allowance, and any Cloud or Self-Hosted workspace can add prepaid top-up packs:

| Plan / Pack | Included / Prepaid | Notes |
| --- | --- | --- |
| **Starter ($19/mo)** | $5 / mo bundled | Included monthly allowance |
| **Growth ($49/mo)** | $15 / mo bundled | Included monthly allowance |
| **Studio ($99/mo)** | $35 / mo bundled | Included monthly allowance |
| **Starter Pack** | $10 one-time | Prepaid balance for Cloud or Self-Hosted |
| **Growth Pack** | $25 one-time | Prepaid balance for Cloud or Self-Hosted |
| **Studio Pack** | $100 one-time | High-volume prepaid balance |

See the [Pricing page](/pricing#tool-credits) for full plan comparisons.

## Using Managed Tool Credits on Self-Hosted installs

Self-hosted deployments can supply local DataForSEO credentials (\`DATAFORSEO_LOGIN\` and \`DATAFORSEO_PASSWORD\`) **or** proxy calls through Arcops Cloud using a single Tools Key.

Add these variables to your self-hosted \`.env\`:

\`\`\`bash
ARCOPS_SELF_HOSTED=1
ARCOPS_TOOL_KEY=your_tools_key_here
ARCOPS_TOOL_URL=https://arcops.cc
\`\`\`

When \`ARCOPS_SELF_HOSTED=1\` is active, \`ARCOPS_TOOL_KEY\` is set, and local DataForSEO credentials are absent, Arcops automatically forwards \`seo.keywords\`, \`seo.serp\`, and \`authority.summary\` requests to \`\${ARCOPS_TOOL_URL}/api/managed-tools/execute\`.

## Direct API reference (\`POST /api/managed-tools/execute\`)

Authenticate with a \`write\` scoped API key (or browser session) using \`Authorization: Bearer <key>\`. Shared report links cannot invoke managed tools.

### Supported tools

| \`tool_name\` | Required \`params\` | Org cache TTL |
| --- | --- | --- |
| \`seo.keywords\` | \`seeds\` (1 to 20 strings), optional \`country\`, \`language\`, \`limit\` (1 to 100) | 24 hours |
| \`seo.serp\` | \`queries\` (1 to 10 strings), optional \`country\`, \`language\` | 12 hours |
| \`authority.summary\` | None (uses \`domain\`) | 1 hour |

### Example request

\`\`\`bash
curl -X POST https://arcops.cc/api/managed-tools/execute \\
  -H "Authorization: Bearer $ARCOPS_TOOL_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "tool_name": "seo.keywords",
    "domain": "example.com",
    "params": {
      "seeds": ["open source analytics", "stripe revenue attribution"],
      "country": "United States",
      "language": "English",
      "limit": 25
    }
  }'
\`\`\`

Pass \`"bypass_cache": true\` to force a fresh upstream lookup.

### Response shape and usage receipts

Every successful call returns \`{ tool_name, domain, data, usage }\` where \`usage\` records exact ledger accounting:

\`\`\`json
{
  "usage_uid": "tuse_...",
  "billing_mode": "included_quota",
  "cache_hit": false,
  "raw_cost_micros": 12000,
  "billed_cents": 0
}
\`\`\`

## Caching, atomic settlement, and refunds

- **Org-scoped cache**: identical queries within the cache window return \`billing_mode: "cache_hit"\` with \`billed_cents: 0\` and zero upstream spend.
- **Included quota first**: Cloud plans draw from weekly included headroom before touching prepaid credit balances.
- **Atomic settlement & automatic refunds**: credits are reserved inside a serialized workspace transaction before the upstream call runs, reconciled to actual provider cost on success, and automatically refunded (\`status: "refunded"\`) if the upstream provider call fails or times out.
- **Monthly spend cap**: workspaces can configure a monthly additional spend cap; calls that exceed remaining balance or cap fail cleanly with HTTP \`402\` (\`quota_exhausted\`).
`;

const RAW_PAGES: ReadonlyArray<{
  slug: string;
  title: string;
  navLabel: string;
  sectionId: DocsSectionId;
  sectionTitle: string;
  description: string;
  keywords: readonly string[];
  commands?: readonly string[];
  tools?: readonly string[];
  markdown: string;
  headingOverrides?: Record<string, string>;
}> = [
  {
    slug: 'index',
    title: 'Quickstart',
    navLabel: 'Quickstart',
    sectionId: 'getting-started',
    sectionTitle: 'Getting Started',
    description:
      'Connect Arcops to your AI agents or deploy your own Docker + PostgreSQL 17 instance in minutes.',
    keywords: [
      'quickstart',
      'getting started',
      'docker compose',
      'install',
      't.js',
      'tracker',
      'identify',
      'onboarding',
    ],
    commands: [
      'npm install -g @arcolab/arcops',
      'arcops auth login --token <key>',
      'npx skills add arcolabs/arcops --skill arcops -g',
      'docker compose up -d',
      'arcops site create <domain> --output json',
      'arcops site onboard <domain> --output json',
    ],
    markdown: QUICKSTART_MD,
  },
  {
    slug: 'connector',
    title: 'MCP Connector',
    navLabel: 'MCP Connector',
    sectionId: 'getting-started',
    sectionTitle: 'Getting Started',
    description:
      'Connect Arcops to Claude, ChatGPT, Codex, Antigravity, or Cursor using OAuth 2.1 to inspect traffic, multi-engine search health, verified Stripe revenue, and customer support drafts.',
    keywords: [
      'mcp',
      'connector',
      'oauth 2.1',
      'dcr',
      'pkce',
      'claude',
      'chatgpt',
      'codex',
      'antigravity',
      'cursor',
      'arcops:read',
      'arcops:write',
      'arcops:manage',
    ],
    tools: [
      'get_ops_pulse',
      'get_product_metrics',
      'get_search_health',
      'get_growth_attribution',
      'get_product_context',
      'list_support_threads',
      'get_support_thread',
      'draft_support_reply',
      'draft_social_post',
      'list_authority_placements',
      'check_integration_health',
      'manage_ops_issues',
      'manage_product_setup',
      'site_memory_rules',
    ],
    markdown: CONNECTOR_MD,
    headingOverrides: {
      '7. Support': 'support',
    },
  },
  {
    slug: 'mcp-app',
    title: 'Interactive MCP App',
    navLabel: 'Interactive MCP App',
    sectionId: 'getting-started',
    sectionTitle: 'Getting Started',
    description:
      'Render the sandboxed Arcops Ops Pulse card inside Claude, ChatGPT, and Google Antigravity to review metrics and approve pending drafts.',
    keywords: [
      'mcp app',
      'ops pulse',
      'ui://arcops/ops-pulse.html',
      'approval card',
      'antigravity',
      'aux_pane',
      'csp',
    ],
    tools: ['get_ops_pulse', 'app_manage_pending_draft'],
    markdown: MCP_APP_MD,
  },
  {
    slug: 'cli',
    title: 'CLI, Skills & Daemon',
    navLabel: 'CLI, Skills & Daemon',
    sectionId: 'connect-agents',
    sectionTitle: 'Connect Your Agents',
    description:
      'Install @arcolab/arcops, load the Agent Skill into Claude Code or Codex, and run the always-on arcops daemon.',
    keywords: [
      'cli',
      'skills',
      'daemon',
      'agent_runtime',
      'claude code',
      'codex',
      'opencode',
      'bearer mcp',
      '/api/mcp',
    ],
    commands: [
      'npm install -g @arcolab/arcops',
      'arcops auth login --token <api-key>',
      'arcops auth status',
      'arcops site ls',
      'arcops inbox ls <site>',
      'arcops facts show <site>',
      'arcops facts push <domain> --file docs/arcops-facts.json',
      'arcops site onboard <domain> --output json',
      'arcops integration ls',
      'arcops daemon --token-file ~/.arcops/daemon-<site>.json',
    ],
    tools: [
      'list_sites',
      'get_site_context',
      'list_inbox_threads',
      'get_inbox_thread',
      'integration_list',
      'integration_doctor',
      'upsert_authority_placements',
      'propose_context_update',
    ],
    markdown: CLI_MD,
  },
  {
    slug: 'permissions',
    title: 'Scopes & Guardrails',
    navLabel: 'Scopes & Guardrails',
    sectionId: 'connect-agents',
    sectionTitle: 'Connect Your Agents',
    description:
      'Understand the read < write < send scope ladder, per-product API key isolation, OAuth 2.1 security controls, and outbound draft safety.',
    keywords: [
      'permissions',
      'scopes',
      'guardrails',
      'read write send',
      'site constraints',
      'pkce',
      'rfc 8707',
      'rfc 9207',
      'approval',
      'pii',
      'audit',
    ],
    markdown: PERMISSIONS_MD,
  },
  {
    slug: 'self-hosting',
    title: 'Self-Hosting',
    navLabel: 'Self-Hosting',
    sectionId: 'self-hosting-ops',
    sectionTitle: 'Self-Hosting & Ops',
    description:
      'Deploy the AGPL-3.0 open-source server on Docker Compose, Coolify, or Dokploy with PostgreSQL 17 and configurable OTP transports.',
    keywords: [
      'self-hosting',
      'docker',
      'compose',
      'coolify',
      'dokploy',
      'postgres',
      'agpl-3.0',
      'smtp',
      'resend',
      'otp',
      'env',
    ],
    commands: [
      'git clone https://github.com/arcolabs/arcops.git',
      'openssl rand -hex 32',
      'docker compose up -d',
      'docker compose logs -f arcops-server | grep auth-email',
    ],
    markdown: SELF_HOSTING_MD,
  },
  {
    slug: 'integrations',
    title: 'Integrations',
    navLabel: 'Integrations',
    sectionId: 'self-hosting-ops',
    sectionTitle: 'Self-Hosting & Ops',
    description:
      'Configure first-party tracking, server events, Stripe revenue webhooks, Search Console, Bing, generic inbound email, Telegram bots, and workspace webhooks.',
    keywords: [
      'integrations',
      'stripe',
      'gsc',
      'google search console',
      'bing',
      'yandex',
      'telegram',
      'webhook',
      'inbound email',
      'lark',
      'slack',
      't.js',
    ],
    markdown: INTEGRATIONS_MD,
  },
  {
    slug: 'tool-credits',
    title: 'Managed Tool Credits',
    navLabel: 'Managed Tool Credits',
    sectionId: 'self-hosting-ops',
    sectionTitle: 'Self-Hosting & Ops',
    description:
      'Run DataForSEO keyword demand, SERP inspection, and domain authority lookups across Cloud and Self-Hosted installs with ARCOPS_TOOL_KEY.',
    keywords: [
      'managed tool credits',
      'ARCOPS_TOOL_KEY',
      'ARCOPS_TOOL_URL',
      'dataforseo',
      'ahrefs',
      'seo.keywords',
      'seo.serp',
      'authority.summary',
      'prepaid',
      'cache',
    ],
    tools: ['seo.keywords', 'seo.serp', 'authority.summary'],
    markdown: TOOL_CREDITS_MD,
  },
];

export const DOCS_PAGES: readonly DocsPageEntry[] = RAW_PAGES.map((page) => ({
  slug: page.slug,
  title: page.title,
  navLabel: page.navLabel,
  sectionId: page.sectionId,
  sectionTitle: page.sectionTitle,
  description: page.description,
  path: page.slug === 'index' ? '/docs' : `/docs/${page.slug}`,
  mdPath: page.slug === 'index' ? '/docs/index.md' : `/docs/${page.slug}.md`,
  keywords: page.keywords,
  commands: page.commands,
  tools: page.tools,
  markdown: page.markdown,
  headings: extractHeadingsFromMarkdown(page.markdown, page.headingOverrides),
}));

const DOCS_PAGE_MAP = new Map<string, DocsPageEntry>(DOCS_PAGES.map((p) => [p.slug, p]));

const SECTION_ORDER: ReadonlyArray<{ id: DocsSectionId; title: string }> = [
  { id: 'getting-started', title: 'Getting Started' },
  { id: 'connect-agents', title: 'Connect Your Agents' },
  { id: 'self-hosting-ops', title: 'Self-Hosting & Ops' },
];

export const DOCS_SIDEBAR_SECTIONS: readonly DocsSidebarSection[] = SECTION_ORDER.map(
  (section) => ({
    id: section.id,
    title: section.title,
    items: DOCS_PAGES.filter((page) => page.sectionId === section.id),
  }),
);

export function rewriteDocsMarkdownForOrigin(markdown: string, origin: string): string {
  const base = origin.trim().replace(/\/+$/, '');
  if (!base || isCloudOrigin(base)) {
    return markdown;
  }

  return markdown
    .replace(
      /https:\/\/arcops\.cc(?=\/(?:t\.js\b|api\/mcp(?:\/connector)?\b|api\/sites\/|agent-install\.txt\b))/g,
      base,
    )
    .replace(/"api":"https:\/\/arcops\.cc"/g, `"api":"${base}"`)
    .replace(/^(arcops auth login --token <[^>]+>)$/gm, `$1 --api ${base}`);
}

export function getDocPage(slug: string, origin?: string): DocsPageEntry | null {
  const normalized = slug.trim().toLowerCase();
  const page =
    normalized === '' || normalized === 'quickstart'
      ? (DOCS_PAGE_MAP.get('index') ?? null)
      : (DOCS_PAGE_MAP.get(normalized) ?? null);
  if (!page) return null;

  const effectiveOrigin = origin ? origin.trim().replace(/\/+$/, '') : '';
  if (!effectiveOrigin || isCloudOrigin(effectiveOrigin)) {
    return page;
  }

  return {
    ...page,
    markdown: rewriteDocsMarkdownForOrigin(page.markdown, effectiveOrigin),
    ...(page.commands
      ? {
          commands: page.commands.map((cmd) =>
            /^arcops auth login --token <[^>]+>$/.test(cmd)
              ? `${cmd} --api ${effectiveOrigin}`
              : cmd,
          ),
        }
      : {}),
  };
}

export function getDocNeighbors(slug: string): {
  prev: DocsPageEntry | null;
  next: DocsPageEntry | null;
} {
  const page = getDocPage(slug);
  if (!page) return { prev: null, next: null };
  const idx = DOCS_PAGES.findIndex((entry) => entry.slug === page.slug);
  if (idx === -1) return { prev: null, next: null };
  return {
    prev: idx > 0 ? DOCS_PAGES[idx - 1] : null,
    next: idx < DOCS_PAGES.length - 1 ? DOCS_PAGES[idx + 1] : null,
  };
}

export function buildDocsSearchIndex(): readonly DocsSearchEntry[] {
  const entries: DocsSearchEntry[] = [];

  for (const page of DOCS_PAGES) {
    entries.push({
      id: `page:${page.slug}`,
      kind: 'page',
      title: page.title,
      subtitle: `${page.sectionTitle} · ${page.path}`,
      to: page.path,
      keywords: [page.title, page.description, page.sectionTitle, page.slug, ...page.keywords].join(
        ' ',
      ),
    });

    for (const heading of page.headings) {
      if (heading.level !== 2) continue;
      entries.push({
        id: `section:${page.slug}:${heading.id}`,
        kind: 'section',
        title: heading.text,
        subtitle: `${page.title} · #${heading.id}`,
        to: page.path,
        hash: heading.id,
        keywords: `${heading.text} ${page.title} ${page.sectionTitle}`,
      });
    }

    for (const tool of page.tools ?? []) {
      entries.push({
        id: `tool:${page.slug}:${tool}`,
        kind: 'tool',
        title: tool,
        subtitle: `Tool · ${page.title}`,
        to: page.path,
        keywords: `${tool} mcp tool ${page.title}`,
      });
    }

    for (const cmd of page.commands ?? []) {
      entries.push({
        id: `cmd:${page.slug}:${cmd}`,
        kind: 'command',
        title: cmd,
        subtitle: `CLI · ${page.title}`,
        to: page.path,
        keywords: `${cmd} cli command ${page.title}`,
      });
    }
  }

  return entries;
}

export const DOCS_SEARCH_INDEX: readonly DocsSearchEntry[] = buildDocsSearchIndex();
