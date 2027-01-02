# Changelog

All notable changes to Arcops are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.2] - 2027-01-02

White-box security audit remediation, dependency CVE upgrades, Docker Compose hardening, and CLI test isolation release.

### Security

- **White-Box Audit Remediation & Layer 1 Route/Egress Guards**: Hardened inbound email webhooks (including recipient ownership checks on legacy Resend webhooks and unused probe stream cleanup), enforced org-admin RBAC guards on sensitive site and webhook-endpoint management routes (preserving unrestricted `write`/`send` workspace API keys on webhook-endpoint mutations only when their server-recorded creator still holds live `owner`/`admin` membership, while denying read-only, site-scoped, unattributed, and non-admin-minted keys), tightened SSRF/egress URL guards across site inspection and DataForSEO clients, hardened email HTML frame sandboxing and canonical-host/self-host origin guards, and added comprehensive Layer 1 route-security matrix and self-host origin guard test suites.
- **Runtime Dependency CVE Upgrades**: Upgraded `better-auth` (`1.7.32`), `@tanstack/react-start` (`1.170.3`), `seroval` (`1.9.14`), `@modelcontextprotocol/sdk` (`1.32.3`), `dompurify` (`3.5.3`), `vite` (`8.1.7`), and root `zod` override (`4.6.7`).
- **Docker Compose Fail-Closed Defaults**: Required non-empty `POSTGRES_PASSWORD`, `BETTER_AUTH_SECRET`, and `ENCRYPTION_KEY` in `docker-compose.yml` (removing the hardcoded `arcops` database password fallback) and defaulted the published host port to loopback (`${BIND_HOST:-127.0.0.1}:${PORT:-8080}:8080`).

### Fixed

- **CLI Test HOME Isolation**: Resolved `HOME` dynamically in `@arcolab/arcops` CLI config so `bun test` never reads or mutates real user credentials.
- **GSC Generative-AI Sync Test Stability**: Derived the missed-date backfill window dynamically relative to the sync end date so tests do not fail across calendar year rollovers.

## [2.0.1] - 2026-12-31

Security hardening release for Arcops Server (`apps/server`) and companion CLI (`@arcolab/arcops` `0.13.1`). Zero database schema changes required for the security fixes.

### Security

- **Cross-Tenant API Path Normalization & Defense-in-Depth**: Added pre-router API path canonicalization (`api-path-guard.ts`) rejecting malformed percent-encoding, null bytes, encoded slashes, repeated slashes, and traversal segments (`400 bad_request`) and rejecting non-canonical casing or percent-encoding on API namespaces (`404 not_found`). Unified auth pathname normalization across `resolve-api-key.ts`, `share-link-auth.ts`, `withAuth.ts`, and `withAuthOrToken.ts`, added automatic `tdb.assertSiteInOrg(siteId)` inside `defineSiteRoute`, org-scoped all `sites/$id.ts` queries/mutations, and added handler-level tenant checks across site and analytics routes.
- **Platform Admin Fail-Closed Resolution & Self-Hosted Bootstrap Lock**: Removed the hardcoded `'arco-labs'` default for `INVITE_ADMIN_ORG_SLUG`. Platform admin resolution now fails closed across explicit `ARCOPS_PLATFORM_ADMIN_BA_IDS`, `PLATFORM_ADMIN_ORG_ID`, persisted `app_settings['platform_admin_org_id']` (locked atomically to the first user's workspace UUID in self-hosted mode), oldest self-hosted bootstrap user fallback, and exact-case configured `INVITE_ADMIN_ORG_SLUG`. Enforced canonical immutable organization slugs and blocked self-service squatting of reserved admin slugs.
- **Server-Enforced Human Approval Boundary for Inbox Outbound Messaging**: Blocked API keys from approving inbox drafts (`403 human_approval_required`), required verified human approval metadata for API-key draft sends on both sync and async durable delivery paths (preserving idempotent replay and human attribution), and required explicit per-site human browser admin opt-in (`allowApiKeyDirectSend`, default `false`) for API-key direct replies and sends across both `/inbox/decision-policy` and `/agent-policy`.
- **Self-Hosted Zero-Leak Origin & CLI Credential Protection (`@arcolab/arcops` `0.13.1`)**: Replaced hardcoded `https://arcops.cc/t.js`, `https://arcops.cc/api/mcp`, and widget embed origin fallbacks in dashboard UI, widget service, and `/docs` with runtime-origin resolution, issued deterministic `arcsh_` prefixes for self-hosted API keys, and updated `@arcolab/arcops` CLI to require explicit `--api <url>` / `ARCOPS_API` / `--cloud` for logins and ad-hoc tokens while hard-blocking `arcsh_` keys from ever being transmitted to `arcops.cc`.
- **Web Widget Guest & Multi-User Discord Identity Isolation**: Blocked unverified web-widget guest emails from resolving Stripe billing or cross-channel threads in inbox context and agent jobs, resolved active Discord speakers from the latest inbound message rather than thread opener, and routed Discord/web-widget draft approvals through channel delivery when no email provider is configured.
- **Auth & Managed Mailbox Anti-Abuse**: Added disposable/burner email domain blocking on new OTP and OAuth signups and blocked dotless managed mailbox routing and auth OTP ingestion.

### Added

- **Omnichannel Support Inbox**: Added Discord bot integration and moderation, Telegram moderation and ticketing reopen indexing, and embeddable Web Widget support (`w.js`, `widget-frame.js`, `widget-frame.css`).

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
