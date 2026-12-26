# Changelog

All notable changes to Arcops are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0] - 2026-12-26

Initial open-source release of Arcops (`AGPL-3.0` server + `MIT` companion CLI, first-party tracker, plugin bundles, and Agent Skills).

### Added

- **Self-Hostable Control Plane (`apps/server`)**: Full-feature TanStack Start + Drizzle + PostgreSQL 17 application with zero enterprise feature gating, single-command `docker compose up -d` setup, and Coolify / Dokploy deployment templates.
- **Multi-Product Traffic & Search Telemetry**: First-party tracker (`public/t.js`), Google Search Console, GA4, Bing Webmaster, Yandex Webmaster, backlink and authority tracking, campaigns, and funnels.
- **Server-Verified Revenue Attribution**: Stripe webhook and API reconciliation tied to first-party traffic and campaign attribution.
- **Email & Telegram Support Inbox**: Generic inbound email webhook, Resend and Cloudflare Email Routing, Telegram bot polling and webhooks, local agent triage and drafting, PII guardrails, and 1-tap human approval.
- **OAuth 2.1 Remote MCP Connector & MCP App**: Streamable HTTP endpoint (`/api/mcp/connector`) with Dynamic Client Registration, PKCE S256, OIDC discovery, 10 curated tools, and the interactive Arcops Pulse UI (`ui://arcops/ops-pulse.html`).
- **Companion CLI, Plugins & Skills (`MIT`)**: `@arcolab/arcops` CLI (`packages/cli/`), `skills/arcops/SKILL.md`, and distribution bundles for Claude, ChatGPT/Codex, Antigravity, Cursor, Docker MCP Registry, and Cline.
- **Multi-Arch Container Releases**: Automated `linux/amd64` and `linux/arm64` image publishing to `ghcr.io/arcolabs/arcops`.
