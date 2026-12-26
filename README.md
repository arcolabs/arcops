<div align="center">
  <a href="https://arcops.cc">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/arcops-logo-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/arcops-logo.png" />
      <img src="docs/assets/brand/arcops-logo.png" alt="Arcops" height="44" />
    </picture>
  </a>

  <p><strong>Open-source product ops control plane for AI agents.</strong></p>
  <p>Unify multi-product traffic, search telemetry, server-verified Stripe revenue, and Email + Telegram customer support in one self-hostable workspace with deterministic approval gates.</p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-111111?style=flat-square" alt="License: AGPL-3.0" /></a>
    <a href="https://github.com/arcolabs/arcops/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/arcolabs/arcops/ci.yml?branch=main&label=CI&style=flat-square" alt="CI Status" /></a>
    <a href="https://github.com/arcolabs/arcops/pkgs/container/arcops"><img src="https://img.shields.io/badge/GHCR-arcolabs%2Farcops-eb4d1e?style=flat-square" alt="GHCR Container Image" /></a>
    <a href="docs/self-hosting.md"><img src="https://img.shields.io/badge/docs-self--hosting-111111?style=flat-square" alt="Self-Hosting Docs" /></a>
    <a href="https://arcops.cc"><img src="https://img.shields.io/badge/cloud-arcops.cc-111111?style=flat-square" alt="Arcops Cloud" /></a>
  </p>

  <p>
    <a href="#30-second-quickstart">Quickstart</a> ·
    <a href="#ai-agent-integrations">AI Agents &amp; MCP</a> ·
    <a href="#core-capabilities">Capabilities</a> ·
    <a href="#self-hosted-vs-cloud">Cloud &amp; Credits</a> ·
    <a href="docs/self-hosting.md">Self-Hosting Guide</a>
  </p>
</div>

<p align="center">
  <img src="docs/assets/arcops-hero-banner.png" alt="Arcops Control Plane Architecture" width="100%" />
</p>

## Why Arcops

Small product teams (1 to 5 people) operating multiple software products with AI coding and chat assistants spend too much time jumping between analytics dashboards, Search Console, Stripe, and support inboxes.

Arcops consolidates those operational signals into one control plane so AI agents can inspect live state, draft responses, and prepare actions while humans review and approve changes behind deterministic PII and permission boundaries.

- **Full-feature open source** (no `ee/` gating): Server licensed under **`AGPL-3.0`** ([`LICENSE`](LICENSE)). Companion CLI (`@arcolab/arcops`), first-party tracker (`t.js`), plugin manifests, and Agent Skills licensed under **`MIT`**.
- **Two optional commercial layers**: Managed hosting on [Arcops Cloud](https://arcops.cc) and prepaid Managed Tool Credits (`ARCOPS_TOOL_KEY`) that work on both Cloud and Self-Hosted instances.

---

## 30-Second Quickstart

Run Arcops locally or on any Docker host with PostgreSQL 17:

```bash
git clone https://github.com/arcolabs/arcops.git
cd arcops
cp .env.example .env
# Generate BETTER_AUTH_SECRET and ENCRYPTION_KEY:
# openssl rand -hex 32
docker compose up -d
```

Open `http://localhost:8080/login`. The first registered account bypasses `INVITE_ONLY=1` automatically. Login OTP codes print to stdout (`docker compose logs -f arcops-server`) until SMTP, Resend, or a webhook email transport is configured.

Using prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) from GHCR:

```bash
docker pull ghcr.io/arcolabs/arcops:latest
```

- **Full Self-Hosting Guide**: [`docs/self-hosting.md`](docs/self-hosting.md) (SMTP/console OTP, inbound email webhooks, Telegram polling and webhooks, `ARCOPS_TOOL_KEY`)
- **Coolify 1-Click Template**: [`deploy/coolify/docker-compose.yml`](deploy/coolify/docker-compose.yml)
- **Dokploy 1-Click Template**: [`deploy/dokploy/docker-compose.yml`](deploy/dokploy/docker-compose.yml) and [`deploy/dokploy/template.toml`](deploy/dokploy/template.toml)

---

## AI Agent Integrations

Connect Arcops directly to the coding and chat agents your team already uses:

<table>
  <tr>
    <td align="center" width="16.6%">
      <img src="docs/assets/brand/claude-color.svg" alt="Claude" width="28" height="28" /><br />
      <strong>Claude</strong><br />
      <sub>MCP + Plugin</sub>
    </td>
    <td align="center" width="16.6%">
      <img src="docs/assets/brand/codex-color.svg" alt="ChatGPT & Codex" width="28" height="28" /><br />
      <strong>ChatGPT &amp; Codex</strong><br />
      <sub>MCP + Bundle</sub>
    </td>
    <td align="center" width="16.6%">
      <img src="docs/assets/brand/gemini-color.svg" alt="Antigravity" width="28" height="28" /><br />
      <strong>Antigravity</strong><br />
      <sub>MCP + Plugin</sub>
    </td>
    <td align="center" width="16.6%">
      <img src="docs/assets/brand/cursor.svg" alt="Cursor" width="28" height="28" /><br />
      <strong>Cursor</strong><br />
      <sub>MCP + Plugin</sub>
    </td>
    <td align="center" width="16.6%">
      <img src="docs/assets/brand/openclaw-color.svg" alt="OpenClaw" width="28" height="28" /><br />
      <strong>OpenClaw</strong><br />
      <sub>CLI + Skill</sub>
    </td>
    <td align="center" width="16.6%">
      <img src="docs/assets/brand/openai.svg" alt="MCP Clients" width="28" height="28" /><br />
      <strong>Any MCP Client</strong><br />
      <sub>OAuth 2.1 / Bearer</sub>
    </td>
  </tr>
</table>

### OAuth 2.1 Remote MCP Connector

Point any OAuth 2.1 Streamable HTTP MCP client at:

```text
https://arcops.cc/api/mcp/connector
```

- Supports Dynamic Client Registration, PKCE S256, and OIDC discovery (`/.well-known/openid-configuration`).
- Exposes 10 curated operational tools plus the interactive **Arcops Pulse** MCP App (`ui://arcops/ops-pulse.html`). See [`server.json`](server.json).
- Legacy API-key MCP clients can use `/api/mcp` with `Authorization: Bearer <api-key>` and scoped workspace or per-product keys (`read < write < send`) created in `/w/<workspace>/agents`.
- Store-ready plugin bundles live in [`distribution/plugins/`](distribution/plugins/) (Claude, Antigravity, Cursor), [`distribution/openai/`](distribution/openai/) (ChatGPT and Codex), and [`distribution/registries/`](distribution/registries/) (Docker MCP Registry and Cline).

### Companion CLI & Agent Skill

```bash
# Install the companion CLI (MIT)
npm install -g @arcolab/arcops
arcops auth login --token <api-key>
arcops site ls

# Install the Agent Skill for local coding agents
npx skills add arcolabs/arcops
```

---

## Core Capabilities

| Area                         | What Arcops Provides                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Traffic & Search Signals** | First-party lightweight tracker (`public/t.js`), Google Search Console, GA4, Bing Webmaster, Yandex Webmaster, backlink and authority tracking, campaigns, and funnels.                    |
| **Server-Verified Revenue**  | First-party attribution reconciled against Stripe webhooks and API backfill. Browser events are never treated as billing truth.                                                            |
| **Email + Telegram Support** | Generic inbound email webhook, Resend and Cloudflare Email Routing, Telegram bot (polling or webhook), local `arcops daemon` triage and drafting, PII red lines, and 1-tap human approval. |
| **Multi-Product Isolation**  | Workspace RBAC, site-constrained agent API keys, audit trail, and strict tenant boundary checks.                                                                                           |

---

## Self-Hosted vs Cloud

| Layer                              | License / Pricing                                                 | Included                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Self-Hosted Server**             | `AGPL-3.0` (`$0` forever)                                         | Unlimited products and seats on your own Docker + PostgreSQL 17 host with BYOK integrations.                                |
| **CLI, Tracker, Plugins & Skills** | `MIT`                                                             | `@arcolab/arcops` CLI (`packages/cli/`), `public/t.js`, `distribution/`, and `skills/arcops/SKILL.md`.                      |
| **Arcops Cloud**                   | `$0` Free / `$19` Starter / `$49` Growth / `$99` Studio (monthly) | Managed hosting (1 / 3 / 10 / 30 products), pre-approved OAuth apps, managed mail and Telegram webhooks, automated backups. |
| **Managed Tool Credits**           | `$10 / $25 / $100` prepaid packs (`ARCOPS_TOOL_KEY`)              | Metered DataForSEO, Ahrefs, and ops intelligence packs usable from both Cloud and Self-Hosted Docker deployments.           |

---

## Development & Verification

```bash
bun install --frozen-lockfile --ignore-scripts
bun run ci
```

Run individual checks as needed:

```bash
bun run typecheck
bun run lint
bun run test
bun run build
```

---

## Community, Security & License

- **Contributing**: Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a pull request.
- **Security**: Report vulnerabilities privately per [`SECURITY.md`](SECURITY.md).
- **Code of Conduct**: Participation is governed by [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- **Changelog**: Release history is tracked in [`CHANGELOG.md`](CHANGELOG.md).
- **License**: Server code is licensed under [`AGPL-3.0`](LICENSE); the companion CLI (`packages/cli/`), tracker (`public/t.js`), plugin manifests (`distribution/`), and Agent Skills (`skills/`) are licensed under [`MIT`](packages/cli/LICENSE).
