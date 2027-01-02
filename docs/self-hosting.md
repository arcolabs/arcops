# Self-Hosting Arcops

Arcops runs as a single Bun/Nitro application (`arcops-server`) backed by PostgreSQL 17. All core features—multi-product search & authority signals, server-verified Stripe revenue attribution, unified Email + Telegram support inbox, team RBAC, scoped agent API keys, CLI, and Streamable HTTP MCP—are included in the AGPL-3.0 open-source build with no enterprise feature gating.

---

## 1. Docker Compose Quickstart

### Prerequisites

- Docker Engine 24+ and Docker Compose v2
- Unique secrets for PostgreSQL, authentication, and credential encryption

### Setup

```bash
git clone https://github.com/arcolabs/arcops.git
cd arcops
cp .env.example .env
```

Generate `POSTGRES_PASSWORD`, `BETTER_AUTH_SECRET`, and `ENCRYPTION_KEY` (64 hex characters each) and add them to `.env`. `docker-compose.yml` requires all three secrets to be non-empty and fails fast if any is missing (for existing v2.0.0/v2.0.1 volumes, keep the existing PostgreSQL password in `.env` or rotate it via `ALTER USER` inside PostgreSQL before changing `POSTGRES_PASSWORD`):

```bash
openssl rand -hex 32   # POSTGRES_PASSWORD
openssl rand -hex 32   # BETTER_AUTH_SECRET
openssl rand -hex 32   # ENCRYPTION_KEY
```

Set `BETTER_AUTH_URL` to the URL where you access the app (default `http://localhost:8080`), then start the stack:

```bash
docker compose up -d
```

By default, `docker-compose.yml` publishes the server on loopback only (`127.0.0.1:${PORT:-8080}`). Put a local reverse proxy (Caddy, Nginx, Traefik, or Cloudflare Tunnel) in front for public HTTPS, or set `BIND_HOST=0.0.0.0` in `.env` if you intentionally want direct network binding.

On startup, `arcops-server` waits for PostgreSQL 17 to pass its `pg_isready` healthcheck, runs all Drizzle migrations automatically (`ARCOPS_MIGRATIONS_FOLDER=/app/ops/migrations`), and listens on port `8080` (`/healthz` healthcheck).

### First-User Onboarding

Visit `http://localhost:8080/login`. The **first account** created on a fresh instance automatically bypasses `INVITE_ONLY=1` and becomes the initial organization owner. Subsequent signups require an invite code while `INVITE_ONLY=1` is active (set `INVITE_ONLY=0` to allow open registration).

---

## 2. Coolify 1-Click Setup

Use [`deploy/coolify/docker-compose.yml`](../deploy/coolify/docker-compose.yml) as a Docker Compose stack in Coolify pointing to `https://github.com/arcolabs/arcops`.

Coolify automatically provisions and injects the magic environment variables referenced by the template:

- `SERVICE_FQDN_ARCOPS` — assigned public hostname (used for `BETTER_AUTH_URL` and default `AUTH_EMAIL_FROM`)
- `SERVICE_PASSWORD_64_BETTERAUTH` — 64-character session signing secret (`BETTER_AUTH_SECRET`)
- `SERVICE_PASSWORD_64_ENCRYPTION` — 64-character encryption secret (`ENCRYPTION_KEY`)
- `SERVICE_PASSWORD_POSTGRES` — PostgreSQL 17 password

PostgreSQL 17 healthchecks, automatic schema migrations, `ARCOPS_SELF_HOSTED=1`, and `/healthz` checks are preconfigured. If you supply your own 64-hex `ENCRYPTION_KEY` manually, it is used verbatim.

---

## 3. Dokploy 1-Click Setup

Use [`deploy/dokploy/docker-compose.yml`](../deploy/dokploy/docker-compose.yml) paired with [`deploy/dokploy/template.toml`](../deploy/dokploy/template.toml).

`template.toml` defines:

- Domain routing (`[[config.domains]]`) on container port `8080`
- Generated secrets (`postgres_password`, `better_auth_secret`, `encryption_key`)
- Default environment variables (`ARCOPS_SELF_HOSTED=1`, `INVITE_ONLY=1`, `BETTER_AUTH_URL=https://${main_domain}`, `AUTH_EMAIL_FROM=Arcops <noreply@${main_domain}>`)

---

## 4. Auth Email & OTP Delivery

Arcops uses passwordless Email OTP (plus optional Google/GitHub OAuth). In self-hosted mode (`ARCOPS_SELF_HOSTED=1`), transport selection follows `AUTH_OTP_TRANSPORT`:

| `AUTH_OTP_TRANSPORT`                             | Required Variables                  | Behavior                                                                           |
| ------------------------------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------- |
| `console` (default when no mail provider is set) | None                                | Logs OTP codes to stdout (`[auth-email] code for <email>: <otp>`)                  |
| `smtp`                                           | `SMTP_URL`, `AUTH_EMAIL_FROM`       | Sends mail directly over SMTP/SMTPS (e.g. `smtp://user:pass@smtp.example.com:587`) |
| `resend`                                         | `RESEND_API_KEY`, `AUTH_EMAIL_FROM` | Sends via Resend REST API                                                          |
| `webhook`                                        | `AUTH_EMAIL_WEBHOOK_URL`            | POSTs JSON `{ to, subject, text, html }` to your webhook                           |

When `AUTH_OTP_TRANSPORT` is omitted, Arcops auto-selects `resend` -> `smtp` -> `webhook` -> `console` (only falling back to `console` when `ARCOPS_SELF_HOSTED=1`).

To read OTP codes in console mode:

```bash
docker compose logs -f arcops-server | grep auth-email
```

---

## 5. Generic Inbound Email Webhook

Self-hosted installs can ingest customer support emails from any mail relay, Cloudflare Email Worker, Postmark, or custom script via:

```
POST /api/inbox/webhook/generic
```

### Authentication Options

1. **Global or per-site webhook secret**:
   - Set `INBOX_GENERIC_WEBHOOK_SECRET` (shared secret) and/or `INBOX_GENERIC_WEBHOOK_SITE_SECRETS` (JSON `{"1":"secret-a"}` or comma-separated `1:secret-a`).
   - Send either `Authorization: Bearer <secret>` or an HMAC-SHA256 signature in `X-Webhook-Signature` / `X-Arcops-Signature`:
     - `t=<unix_seconds>,v1=<hex>` (HMAC over `<t>.<rawBody>`, 5-minute replay window), or
     - `sha256=<hex>` (with optional `X-Webhook-Timestamp` / `X-Arcops-Timestamp`).
2. **Scoped API key**:
   - Send `Authorization: Bearer <arcops-api-key>` (`write` or `send` scope) together with the target site ID (`X-Arcops-Site-Id`, `?siteId=`, or JSON `siteId`).

### Example JSON Request

```bash
curl -X POST https://ops.example.com/api/inbox/webhook/generic \
  -H "Authorization: Bearer $INBOX_GENERIC_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "siteId": 1,
    "envelopeTo": "support@example.com",
    "from": { "email": "customer@acme.test", "name": "Alex" },
    "to": ["support@example.com"],
    "subject": "Billing question",
    "text": "Can you resend our last invoice?",
    "messageId": "<msg-001@acme.test>"
  }'
```

The endpoint also accepts raw RFC 5322 MIME payloads (`raw` field in JSON or `message/rfc822` / `text/plain` body with `X-Envelope-To`).

---

## 6. Telegram Support Bot (Polling & Webhook)

Connect a bot created with `@BotFather` inside **Site Settings -> Telegram**. Two ingest modes are supported:

- **Webhook mode (`webhook`)**: Ideal when your server is reachable over public HTTPS (`BETTER_AUTH_URL=https://...`). On activation, Arcops calls Telegram `setWebhook` pointing to `/api/inbox/telegram/webhook/<botUid>` with a per-bot `secretToken`.
- **Polling mode (`polling`)**: Ideal for private/local or firewalled self-hosted deployments with no public ingress. On activation, Arcops clears any webhook (`deleteWebhook`) and polls `getUpdates` on the built-in `telegram-poll` schedule.

Polling and buffered-message flush can be disabled explicitly with `TELEGRAM_POLL_ENABLED=0` and `TELEGRAM_FLUSH_ENABLED=0`. For group chat monitoring, disable Privacy Mode in `@BotFather` (`/setprivacy` -> `Disable`) before activating the bot.

---

## 7. Optional Managed Tool Credits (`ARCOPS_TOOL_KEY`)

Self-hosted installs can supply local DataForSEO credentials (`DATAFORSEO_LOGIN` / `DATAFORSEO_PASSWORD`) **or** connect to **Arcops Managed Tool Credits** with a single Tools Key—no separate third-party SEO API subscriptions required.

Add your key from Workspace Settings on Arcops Cloud (`https://arcops.cc`) to `.env`:

```bash
ARCOPS_SELF_HOSTED=1
ARCOPS_TOOL_KEY=your_tools_key_here
ARCOPS_TOOL_URL=https://arcops.cc
```

When `ARCOPS_SELF_HOSTED=1`, `ARCOPS_TOOL_KEY` is configured, and local DataForSEO credentials are absent, Arcops automatically proxies `seo.keywords`, `seo.serp`, and `authority.summary` calls through `${ARCOPS_TOOL_URL}/api/managed-tools/execute`.

---

## 8. CLI, MCP & Agent Skills

Connect local coding agents (`Claude Code`, `Codex`, `OpenCode`) to your self-hosted instance:

```bash
# Install companion CLI (MIT)
npm install -g @arcolab/arcops
arcops auth login --token <api-key> --api https://ops.example.com

# Install Agent Skill
npx skills add arcolabs/arcops
```

Your self-hosted server also exposes a Streamable HTTP MCP endpoint at:

```
https://ops.example.com/api/mcp
```

Authenticate MCP requests with `Authorization: Bearer <api-key>` using an org-scoped key created under **Agents** (`/w/<workspace>/agents`).
