# Arcops Plugin

Connect AI coding and chat assistants to [Arcops](https://arcops.cc) for unified product traffic, multi-engine search health, server-verified Stripe revenue, integration diagnostics, and approval-gated Email/Telegram customer support.

## Install

### Antigravity

```bash
agy plugin install https://github.com/arcops-hq/arcops-plugin
```

### Remote MCP Endpoint

Any MCP client that supports Streamable HTTP and OAuth 2.1 (with Dynamic Client Registration and PKCE S256) can connect directly to:

```text
https://arcops.cc/api/mcp/connector
```

This repository ships side-by-side manifests for:

- **Antigravity**: `.antigravity-plugin/plugin.json` and `mcp_config.json`
- **Claude Directory**: `.claude-plugin/plugin.json` (inlined `mcpServers`)
- **Cursor Marketplace**: `.cursor-plugin/plugin.json` and `.cursor-plugin/mcp.json`
- **Shared Skill**: `skills/arcops/SKILL.md`

## What is included

| Component              | Purpose                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote connector       | Fourteen zero-destructive curated tools covering portfolio health, traffic/revenue metrics, multi-engine search and AI Search (GEO) health, growth attribution and funnels, ops issues, product context, authority placements, integration health, support threads, approval-gated support and social drafting, product setup and share links, and non-destructive product memory rules. |
| `Arcops Pulse` MCP App | Interactive `ui://arcops/ops-pulse.html` view for reviewing portfolio metrics and approving, editing, or rejecting pending support drafts in-queue.                                                                                                                                                                                                                                      |
| `arcops` skill         | Provider-neutral workflow guidance and safety boundaries in `skills/arcops/SKILL.md`.                                                                                                                                                                                                                                                                                                    |

## Setup

1. Install this plugin in your assistant or register `https://arcops.cc/api/mcp/connector`.
2. Sign in to your Arcops workspace in the OAuth browser window and approve the requested scopes (`arcops:read`, optionally `arcops:write`).
3. Ask your assistant for an ops pulse, search health check, or unread support thread summary.

Documentation: https://arcops.cc/docs/connector

## Data handled

This plugin contains no local executables, hooks, or scripts. Every tool call sends only the arguments chosen by the assistant and your OAuth access token to `https://arcops.cc/api/mcp/connector`.

- Outbound Email replies, Telegram replies, and social posts are never sent or published automatically; `draft_support_reply` and `draft_social_post` create drafts scanned by deterministic safety checks.
- Every connector tool is zero-destructive; the connector never grants `send` scope, never deletes saved rules, and never mutates Stripe billing or refunds.
- Full details on data sent per tool call: https://arcops.cc/docs/connector

## Links

- Privacy Policy: https://arcops.cc/privacy-policy
- Terms of Service: https://arcops.cc/terms-of-service
- Support: support@arcops.cc
- License: MIT (see [LICENSE](LICENSE))
