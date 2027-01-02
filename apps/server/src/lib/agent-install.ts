import { CLOUD_ORIGIN } from '@/ui/runtime-origin';

function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '');
  return trimmed || CLOUD_ORIGIN;
}

export function buildAgentInstallPrompt(origin = CLOUD_ORIGIN): string {
  const base = normalizeOrigin(origin);
  return `Install the Arcops CLI and Skills by following every step in ${base}/agent-install.txt`;
}

export const AGENT_INSTALL_PROMPT = buildAgentInstallPrompt(CLOUD_ORIGIN);

export const AGENT_ONBOARD_PRODUCT_PROMPT =
  'Use the Arcops CLI and Skill to onboard this repository as a new product in Arcops: inspect the repo, create the site if needed, install the /t.js tracking snippet, generate and push docs/arcops-facts.json, run `arcops site onboard <domain> --output json`, guide me through any browser-only integrations (Cloudflare Email, Google Search Console, Stripe) with direct links, and re-verify once connected.';

export function buildAgentInstallText(origin = CLOUD_ORIGIN): string {
  const base = normalizeOrigin(origin);
  return `Arcops v2 agent installation
============================

Arcops connects your workspace to interactive coding agents and always-on
support daemons running on your own compute.

1. Install the Arcops CLI

    npm install -g @arcolab/arcops

2. Interactive Coding Agent (Claude Code / Codex / OpenCode)

Create a scoped (\`read\` or \`write\`) API key in your Arcops workspace settings.
Keep the key in your local credential store and never paste secrets into an
agent conversation.

Authenticate the CLI:

    arcops auth login --token <key> --api ${base}

Install the Arcops Skill:

    npx skills add arcolabs/arcops --skill arcops -g

Agent-specific shortcuts:

    npx skills add arcolabs/arcops --skill arcops -g -a claude-code -y
    npx skills add arcolabs/arcops --skill arcops -g -a codex -y

Run read-only checks first:

    arcops auth status
    arcops site ls
    arcops inbox ls <site>
    arcops facts show <site>

Treat missing billing coverage as unavailable data, not zero revenue. Do not
execute writes without user approval.

3. Always-on Support Daemon (arcops daemon)

Create a site-scoped \`agent_runtime\` API key in your Arcops workspace (Agents
or Workspace Settings) and save the token to a restricted file:

    mkdir -p ~/.arcops
    printf '{"token":"%s","api":"${base}"}\\n' "<your-agent-runtime-key>" > ~/.arcops/daemon-<site>.json
    chmod 600 ~/.arcops/daemon-<site>.json

Run the support daemon for that site:

    arcops daemon --token-file ~/.arcops/daemon-<site>.json

Optionally include a local diagnostic command to enrich draft context:

    arcops daemon --token-file ~/.arcops/daemon-<site>.json --diag-cmd "<your-diag-command>"

4. Onboard a New Product

Once authenticated with a \`write\` key inside your product repository:

    arcops site create <domain> --output json
    # Install the returned /t.js embed_snippet into the site <head>
    arcops facts push <domain> --file docs/arcops-facts.json
    arcops site onboard <domain> --output json

The onboarding checklist splits requirements into Core (site, /t.js tracker,
Product Fact Sheet), Recommended (Cloudflare/Resend Email, Stripe, Google Search
Console), and Optional (Bing, Telegram bot, Support Daemon). Complete OAuth and
secret entry via the returned Web \`manage_url\` deep links (never paste secrets
into agent chat), then re-run \`arcops site onboard <domain>\` to verify.

Documentation: ${base}/agent-install.txt`;
}

export const AGENT_INSTALL_TEXT = buildAgentInstallText(CLOUD_ORIGIN);
