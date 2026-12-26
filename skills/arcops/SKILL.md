---
name: arcops
description: Drive the Arcops open-source product ops control plane CLI (@arcolab/arcops) from any AI coding agent. Observe and act on analytics, revenue, attribution, Search Console, Bing, IndexNow, Yandex, webhooks, events, billing, channels, ops issues, and the customer inbox.
---

# arcops — open-source product ops control plane CLI

`arcops` is the terminal interface to [Arcops](https://github.com/arcolabs/arcops):
the deterministic data and action layer that lets an AI agent monitor product
health, traffic, revenue, attribution, search indexing (GSC, Bing, IndexNow,
Yandex), outbound webhooks and events, workspace billing, email/Telegram
channels, ops issues, and the customer inbox as structured, scriptable commands.

This skill teaches AI coding agents how to install, authenticate, and drive `arcops` without human hand-holding. The verb reference below is generated from the same registry that `arcops verbs --json` serializes, so it can never drift from the binary.

## Choose Remote MCP vs Local CLI

| Surface | Endpoint / Package | Auth | Best for |
| --- | --- | --- | --- |
| **Remote MCP** | `https://arcops.cc/api/mcp/connector` | OAuth 2.1 (browser consent) | Remote chat/agent clients (Claude, ChatGPT, hosted agents) using **14 zero-destructive tools** with no local install |
| **Local CLI** | `@arcolab/arcops` (`arcops`) | Org-scoped API key (`~/.arcops/credentials.json`) | Local coding and automation agents needing full parity across all read/write/send verbs, pipes, `--output json`, scripts, and `arcops daemon` |

Rule of thumb: use Remote MCP when the agent runs in a hosted chat interface or only needs safe, OAuth-scoped tools. Use the local CLI when working in a terminal, CI, or repository where you need full verb coverage, structured JSON piping, or outbound send/webhook management.

## Install

```bash
npm install -g @arcolab/arcops
arcops --version
```

Requires Node 20+. The published binary is a single ESM bundle with one runtime dependency (`picocolors`).

## Authenticate

API keys are minted server-side; the CLI never creates them. A key is scoped to an organization at one of three scope tiers. As of the S7 migration the server dual-reads the `Authorization: Bearer <key>` header: a `ts_`-prefixed value is a **legacy token** (verified by the pre-S7 path), any other value is a **newly issued org-scoped Better Auth API key** (minted at `/api/auth/api-keys`, verified via Better Auth's `verifyApiKey`). The CLI itself is prefix-agnostic - it stores and sends the key verbatim, and the server discriminates by the `ts_` prefix. Do not assume a prefix for a newly minted key; copy the plaintext from the server exactly once when it is created (legacy `ts_…` tokens are still accepted via dual-read but are no longer issued).

Three scope tiers (`read` < `write` < `send`):

| Scope | Allows | Typical use |
| --- | --- | --- |
| `read` | All `read` verbs (`site ls`, `revenue`, `gsc query`, `inbox show`, …) | Dashboards, monitoring agents |
| `write` | `read` + state mutations (`campaign create`, `inbox archive/spam/assign/snooze`, `attribution backfill`, …) | Ops automation |
| `send` | `read` + `write` + outbound email (`inbox send`, `inbox reply`, `inbox draft send`) | Full postmaster automation |

A higher scope implies every lower scope. The server enforces; the CLI does not pre-filter - a `403 Insufficient scope` comes back as a structured error (see [Output contract](#output-contract)).

```bash
arcops auth login --token <api-key>
```

Saves `{ token, api }` to `~/.arcops/credentials.json` (mode `0600`) and sanity-checks the key against `/api/sites` - invalid keys fail fast (rendered via the standard error envelope under `--output json`).

```bash
arcops auth status            # human summary
arcops auth status --output json   # { authenticated, api, site_count }
arcops auth logout
```

API URL overrides (default is `https://arcops.cc`):

```bash
arcops auth login --token <api-key> --api https://arcops.cc   # persisted to credentials
ARCOPS_API=https://arcops.cc arcops site ls                # per-command override
```

`ARCOPS_API` is the canonical env override; `QUAY_API` is read as a one-version backward-compat shim. **Never put the token in an env var** - the CLI only accepts `--token` or the credentials file, by design (avoid ambient secrets in shells). On first run an existing `~/.quay/` dir is migrated to `~/.arcops/` automatically (the legacy dir is left as a backup).

## Quickstart (Arcops V2)

Get from a new workspace to live telemetry and agent automation in four steps:

1. **Sign in to Arcops.** Open `https://arcops.cc/login` in a browser and continue with Email OTP or Google (or your self-hosted instance). Authentication is an intentional human boundary; an agent must never ask for, scrape, or persist OTP codes or Google credentials.

2. **Mint an org-scoped API key.** Open **Agents** (`/w/<workspace>/agents` → **Coding Agent** tab), create a key with the minimum scope needed (`read`, `write`, or `send`), and copy the plaintext value **exactly once**. Newly issued keys are Better Auth organization keys; legacy `ts_…` tokens remain accepted via dual-read for compatibility.

3. **Install and authenticate the CLI.**
   ```bash
   npm install -g @arcolab/arcops
   arcops auth login --token <api-key>   # saved to ~/.arcops/credentials.json (0600)
   arcops auth status --output json      # { authenticated, api, site_count }
   ```

4. **Create a site, install `/t.js`, and inspect data.**
   ```bash
   arcops site create acme.com --output json
   arcops site snippet acme.com --output json   # tracking + optional Stripe attribution snippets
   arcops site ls --output json
   arcops traffic acme.com --days 7
   arcops revenue acme.com --days 30
   arcops billing status --output json
   arcops verbs --json                          # full capability catalog
   ```
   `--name` is optional (defaults to the domain). `<site>` accepts either the exact domain or a numeric site id; the CLI resolves it against your workspace site list and exits non-zero when nothing matches.

> Some sensitive operations (approving/rejecting pending actions via `/api/actions/:id/{approve,reject}`, Stripe deep diagnostics, search-engine property linking/submissions, and share-link management) are intentionally browser-admin-only and refuse org-scoped API keys. Use `arcops action ls` to inspect pending approvals, then approve/reject in the browser.

## Onboard a new product

When a founder asks you to onboard a new product repository into Arcops, follow this tiered 4-step workflow. Keep **browser OAuth and credential entry strictly in the user's browser** — never ask the user to paste OAuth codes, Stripe keys, Cloudflare API keys, or Telegram bot tokens into agent chat.

### Tiers

- **Core (required for every product)**
  1. **Site row**: `arcops site create <domain> --output json`
  2. **First-party tracking (`/t.js`)**: Install the returned `embed_snippet` (`<script src="https://arcops.cc/t.js" data-site="<id>" defer></script>`) in the app's `<head>`, deploy to production, and confirm pageviews arrive (`arcops traffic <domain> --days 7`).
  3. **Product Fact Sheet**: Inspect verified product code/docs/pricing (never guess unverified specs), author `docs/arcops-facts.json` (plus optional `.github/workflows/sync-arcops-facts.yml`), and push via `arcops facts push <domain> --file docs/arcops-facts.json`.
- **Recommended (recommend based on repo inspection)**
  - **Support Email (Cloudflare Email Routing + Resend)**: Inbound address (e.g. `support@<domain>`) + verified outbound sender.
  - **Google Search Console (GSC)**: Confirm domain verification in GSC, complete Google OAuth in the browser, and link the property.
  - **Stripe Revenue & Billing** (only if the repo uses Stripe): Have the user create a **Restricted API Key** (`rk_live_...`) via the Arcops Stripe setup page (read access for Charges, Refunds, Customers, Subscriptions, Invoices, Disputes, Credit Notes, Payment Intents, plus Webhook Endpoints write) and enter it directly in the Arcops Web UI. Optionally offer the attribution snippet from `GET /api/sites/:id/snippet` (`ts_visitor_id`, `ts_session_id`, `arcops_user_id`, `arcops_account_id`).
- **Optional (suggest only when relevant)**
  - **Bing Webmaster Tools** (SEO coverage).
  - **Telegram Support Bot** (bot created via `@BotFather`, configured in the browser).
  - **Always-on Support Daemon (`arcops daemon`)** (mint a site-scoped `agent_runtime` key in **Agents → Support Daemon**, store it in `chmod 600 ~/.arcops/daemon-<site-id>.json`, optionally pass `--diag-cmd` for read-only local diagnostics).

### 4-step Agent Onboarding Loop

1. **Inspect the repo**: Identify domain(s), web framework (for `/t.js` placement), whether Stripe is used, public support channels, and verified pricing/FAQ/limits.
2. **Execute Core setup**: Create the site (if missing), install `/t.js` in `<head>`, and generate + push `docs/arcops-facts.json`.
3. **Run the onboarding checklist**:
   ```bash
   arcops site onboard <domain> --output json
   ```
   Use `summary.next_agent_actions` for remaining CLI/repo work, and give the user **one concise bundled list** from `summary.next_human_actions` containing only the relevant integrations, their direct `manage_url` deep links, and exact browser steps.
4. **Re-verify after user confirmation**: Once the user confirms browser integrations are connected, re-run:
   ```bash
   arcops site onboard <domain> --output json
   arcops integration doctor email --site <domain> --output json
   arcops integration doctor search-console --site <domain> --output json
   arcops integration doctor stripe --site <domain> --output json
   ```
   Confirm `core_complete` is `true` and every requested recommended/optional pillar reports `done`.

## Agent-first contract

1. **Failures exit non-zero.** Every command is audited; argument errors exit `2`, runtime/API errors exit `1`.
2. **Structured errors.** Server errors are passed through as `{ error: { code, message, detail? } }` on **stderr** when stdout is piped or `--output json` is used - never a bare status or `undefined`.
3. **Verify-after-send.** `inbox send`, `inbox reply`, and `inbox draft send` re-fetch the thread and confirm the outbound message landed before exiting `0`.
4. **Non-interactive under pipes.** Confirmation prompts and `$EDITOR` body input refuse to run when stdin is not a TTY. For unattended use, pass `--yes` or one of `--body`, `--body-file`, `--template`.
5. **Version / intercept detection.** Non-JSON or redirected responses are reported as version-mismatch/intercept instead of silent `undefined`.

## Output contract

- **stdout = data only.** stderr carries diagnostics, spinners, success ticks, and errors.
- TTY -> human-readable text; pipe/redirect -> JSON. Override with `--output text|json`.
- `NO_COLOR=1` disables stderr color. stdout is never colored.
- **Send verbs always leave a success marker on stdout.** `inbox reply`, `inbox send`, and
  `inbox draft send` write the result to stdout in every mode: `--output json` (or a pipe)
  emits the full `{messageId, delivery?}` object; text mode emits one stable line
  (`Reply sent (message #102), delivery idl_abc`). A send verb that exits `0` has already
  verified the outbound message landed (verify-after-send) - do not treat an empty stdout as
  "not sent" and resend; the Idempotency-Key makes a retry safe, but it is unnecessary after
  exit `0`.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Success (for send verbs: outbound message confirmed landed) |
| `1` | Runtime / API error (rendered via the error envelope below) |
| `2` | Argument / usage error |

Error envelope (stderr, JSON mode):

```json
{
  "error": {
    "code": "site_not_found",
    "message": "Site 'foo' not found or ambiguous",
    "detail": { "candidates": ["foo.com", "foobar.com"] }
  }
}
```

Common codes:

- `auth_required` / `unauthorized` - token missing, expired, or wrong scope.
- `site_not_found` - domain/id did not match a unique site.
- `request_intercepted` - a proxy (e.g., Cloudflare Access on a legacy domain) intercepted the request; check `--api`.
- `request_timeout` - fetch exceeded `ARCOPS_TIMEOUT_MS` (default 30s).
- `send_aborted` - user/agent declined the type-to-confirm gate.

Pipe-friendly examples:

```bash
arcops site ls --output json | jq '.sites[].domain'
arcops revenue example.com --days 30 --output json | jq '.mrr.committed_cents'
```

## Idempotency

The three `send`-scope verbs - `inbox send`, `inbox reply`, `inbox draft send` - attach an `Idempotency-Key` header so the server dedupes retries of the same logical write instead of dispatching a second email:

- The CLI **auto-derives** a stable key from the logical payload (site, thread, body, recipients, and attachment content hashes). A genuine retry (same content) reuses the key; a distinct email gets a distinct key. (`inbox draft send` keys off the draft id, the natural stable identifier.)
- `--idempotency-key <value>` overrides the derived key - e.g. to pin a client-side correlation id across an explicit retry.
- Read verbs ignore the key; non-send writes (`campaign create`, inbox state mutations) do not carry one.

Because of verify-after-send, a retry after a network blip is safe: same key -> the server replays the first result, no duplicate outbound. When a send verb exits `0`, the outbound message has already been confirmed present on the thread.

## Common tasks

### Portfolio inspection (巡检)

```bash
arcops site ls --output json | jq '.sites[].domain'   # every site in the org
arcops overview --days 7 --output json                # org-wide rollup
arcops revenue <site> --days 30 --output json | jq '.mrr'
arcops attribution diag <site> --output json          # attribution coverage health
```

### Inbox triage (收件箱)

```bash
arcops inbox ls <site> --status open --unread --output json
arcops inbox search <term> --output json               # cross-site: which site does this mail live on?
arcops inbox show <site> <thread-id> --output json
arcops inbox show <site> <thread-id> --full --output json   # full bodies (body_text/body_html); truncated messages carry body_truncated=true
arcops inbox reply <site> <thread-id> --body "Thanks - looking into this." --yes   # replies to the LAST inbound sender only
arcops inbox reply <site> <thread-id> --body "Thanks." --yes --reply-all           # cc the other participants
arcops inbox draft create <site> <thread-id> --body "Thanks - looking into this."
arcops inbox draft send <site> <thread-id> <draft-id> --yes   # send scope; verify-after-send
```

For agent use, always provide the body via `--body`, `--body-file`, or `--template`. Never rely on `$EDITOR` in a non-TTY session.

**Reply recipients (preview = reality).** `inbox reply` replies to the **last inbound
sender only** by default - third-party helpdesks on the thread are NOT cc'd. Pass
`--reply-all` to cc the other participants. The preview shows the exact recipients
(`To:` / `Cc:`, own-domain addresses filtered), and the wire request carries the same
`replyAll` value, so what the preview says is what gets sent.

### Revenue (营收)

```bash
arcops revenue <site> --days 30 --output json                       # MRR / ARR / churn / LTV
arcops revenue <site> --days 90 --group-by month --output json      # monthly trend
arcops customer ls <site> --output json                             # customer list
```

### Ops Issues (Gear 1 Local Agent Loop)

Use `arcops issue` (alias `arcops issues`) to triage, claim, fix, and verify workspace ops issues detected by Arcops:

```bash
arcops issue ls --status attention --output json                    # 1. inspect open/attention issues
arcops issue show <issueId>                                         # 2. read evidence, playbook steps & commands, handoff_prompt
arcops issue claim <issueId> --label claude-maco --output json      # 3. claim before editing code
# 4. fix the root cause in the target product repo and open a PR
arcops issue submit <issueId> --pr <pr-url> --note "Short summary"  # 5. attach PR & trigger verification
arcops issue verify <issueId> --output json                         # 6. re-run probe / check verification
```

Other lifecycle verbs:
- `arcops issue dismiss <issueId> --snooze 24 --reason "..."` — snooze (`1..720` hours) or permanently dismiss false positives.
- `arcops issue create <site> --title "..." --summary "..." [--kind ...] [--severity ...]` — log a new issue manually or from a probe.

### Coding Worktree Daemon (Gear 3)

By default `arcops daemon` is support-only (`draft_reply` only). To opt a daemon into `fix_issue` jobs dispatched from the Arcops web UI, pass `--coding` and bind each allowed site domain to a local git repo (`--repo <domain>=<abs_path>` or `--repos-file <json_path>`):

```bash
arcops daemon --coding --repo acme.com=/path/to/acme --max-turns 25 --coding-timeout 900
arcops daemon --coding --coding-only --repos-file ~/.arcops/repos.json --driver auto
```

Safety invariants:
- `fix_issue` is disabled unless `--coding` is explicitly passed (`--coding-only` requires `--coding`).
- **Zero-trust shared dispatch guard**: By default (`--allow-shared-dispatch` is `false`), `arcops daemon` fails closed (`error_message: "shared_dispatch_refused_locally"`) before touching git or creating any worktree if `runtime_owner_user_id` is missing/unverified OR `dispatched_by_user_id !== runtime_owner_user_id`. Even with `--allow-shared-dispatch`, unowned runtimes (`!runtime_owner_user_id`) are always refused locally. When `--allow-shared-dispatch` runs a teammate-dispatched job, the prompt includes `Dispatched by <name> <<email>>` and instructs the Draft PR body to attribute the dispatcher.
- Heartbeats send `bound_domains` (lowercase domains ONLY — local paths never leave the machine) and auto-detected `driver` (`claude` / `codex` / `opencode`).
- Each `fix_issue` job runs inside an isolated temporary `git worktree` (`arcops/issue-<id>-<shortuid>`), never modifying the primary checkout, and removes the temporary worktree in `finally`.
- Prompts instruct Draft PR creation (`gh pr create --draft`) and forbid auto-merge or deploys; `--max-turns` is capped at `50` and `--coding-timeout` at `1800`s.

### Managed Authority & SEO Tools

```bash
arcops authority snapshot <site> [--refresh] [--output json|table]
arcops authority broken <site> [--output json|table]
arcops seo audit <site> [--output json|table]
arcops seo keywords <site> --seeds "k1,k2" [--country US] [--language en] [--output json|table]
arcops seo serp <site> --queries "q1,q2" [--country US] [--language en] [--output json|table]
arcops tools usage [--days 30] [--output json|table]
```

## Verb reference

The table below is generated from `src/verbs/registry.ts` - the same source `arcops verbs --json` serializes. Run `bun run gen:skill` to regenerate after changing the registry; a drift test fails CI if they diverge. For full per-verb arguments, run `arcops <verb> --help`.

<!-- BEGIN VERB REFERENCE - generated by `bun run gen:skill`; do not edit by hand -->

### Auth (local)

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops auth login` | `write` | local | Save API token to ~/.arcops/credentials.json |
| `arcops auth status` | `read` | local | Show current auth state |
| `arcops auth logout` | `write` | local | Clear stored credentials |

### Sites & overview

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops site ls` | `read` | remote | List all sites |
| `arcops overview` | `read` | remote | Show overview analytics |
| `arcops site show` | `read` | remote | Show a single site |
| `arcops site profile` | `read` | remote | Show the site marketing profile |
| `arcops site submissions` | `read` | remote | Show directory submission status (deprecated: use authority placement ls) |
| `arcops site create` | `write` | remote | Create a site in your org |
| `arcops site onboard` | `read` | remote | Show tiered onboarding status and next steps for a site |
| `arcops site move` | `write` | remote | Move a site to another organization (human-admin only) |
| `arcops directory ls` | `read` | remote | List the global directory catalog |
| `arcops site snippet` | `read` | remote | Print the /t.js tracking tag and optional Stripe attribution snippet for a site |

**`arcops site show`**: Shows a single site (id, domain, integration fields) plus `embed_snippet`: the copy-pasteable first-party tracking tag `<script src="<api>/t.js" data-site="<id>" defer></script>` for the site's <head> (KEH-201). The collector script reads `data-site` and POSTs pageviews/events to /api/collect; the snippet src follows the resolved API base (`--api` / ARCOPS_API).
**`arcops site submissions`**: Deprecated: use `arcops authority placement ls <site>` for the unified placement ledger.
**`arcops site create`**: Creates a site in the caller's organization via the public collection endpoint (POST /api/sites). The server stamps org_id from the request's tenant context (never from input), normalizes the domain (strips scheme + trailing slash), and returns the created site (id, domain, name, org_id). A duplicate domain in the same org is refused with 409. --name is an optional display label; when omitted it defaults to the domain, so `arcops site create acme.com` works as a one-arg command. This is step 1 of the product value path ("connect your first site"). The success output includes the site's tracking embed tag (`embed_snippet` in JSON, an `embed:` line in text; KEH-201) - paste it into the site's <head> to start first-party collection. Note: this only creates the site row; wiring a data source (Stripe key / GSC) is a separate step.
**`arcops site onboard`**: Returns a tiered onboarding checklist (core, recommended, optional) for an existing site via GET /api/sites/:siteId/onboarding. Separates agent-automatable actions (tracking embed, Product Fact Sheet, daemon check) from browser-only OAuth or secret entry steps (Cloudflare/Resend Email, Stripe, Google Search Console, Bing, Telegram), providing direct manage_url deep links and step-by-step instructions.
**`arcops site move`**: Re-homes a site (and its site-level integrations) to another organization via the public site-move endpoint (arcops-server #23 / KEH-161). The server requires an IDENTIFIED HUMAN admin: a ts_ token bridged to a Better Auth user who is owner/admin of BOTH the source and target orgs. Org-scoped BA api-keys are refused with 403 move_requires_human_admin (no personal identity to prove dual-admin) - so this verb uses the normal `arcops auth login` human token, not an org-scoped key. Everything keyed by site_id alone (analytics, Stripe, GSC) follows the site automatically; outbound_events history stays attributed to the emitting org. The response reports retired_site_keys: source-org BA keys constrained to this site that are now inert (org mismatch fails closed) - re-issue them under the target org. Not idempotent: a retry after a successful move 422s (already_in_org) or 404s (cross-org from the source token). Gated by a typed confirm (site domain) unless --yes is passed.

### Analytics

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops revenue` | `read` | remote | Show revenue analytics |
| `arcops traffic` | `read` | remote | Show traffic analytics |

### Campaigns & funnels

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops campaign ls` | `read` | remote | List campaigns for a site |
| `arcops campaign show` | `read` | remote | Show a campaign |
| `arcops campaign create` | `write` | remote | Create tracked campaign URL |
| `arcops funnel ls` | `read` | remote | List funnels for a site |
| `arcops funnel show` | `read` | remote | Show a funnel |
| `arcops funnel create` | `write` | remote | Create a conversion funnel for a site |
| `arcops funnel suggest` | `read` | remote | Suggest starter funnels from observed site events and entry pages |

### Search (GSC)

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops gsc query` | `read` | remote | GSC top queries (use --page to verify cannibalization) |
| `arcops gsc page` | `read` | remote | GSC top pages |
| `arcops gsc country` | `read` | remote | GSC top countries |
| `arcops gsc anomalies` | `read` | remote | Check deterministic 7d-vs-28d GSC drops and URL indexability anomalies |
| `arcops gsc sitemaps` | `read` | remote | Show GSC sitemap status, submitted/indexed counts, and errors |
| `arcops gsc index-health` | `read` | remote | Show stratified GSC URL Inspection index health and coverage breakdown |

### Search (Bing, IndexNow & Yandex)

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops bing data` | `read` | remote | Show Bing Webmaster search performance snapshot for a site |
| `arcops bing doctor` | `read` | remote | Check Bing Webmaster integration grant, binding, and health |
| `arcops bing quota` | `read` | remote | Show Bing URL submission daily and monthly quota for a site |
| `arcops indexnow doctor` | `read` | remote | Check IndexNow credential status and health for a site |
| `arcops yandex data` | `read` | remote | Show Yandex Webmaster search snapshot for a site |
| `arcops yandex doctor` | `read` | remote | Check Yandex Webmaster integration grant, binding, and health |
| `arcops yandex quota` | `read` | remote | Show Yandex Webmaster recrawl quota for a site |

### Integrations

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops integration ls` | `read` | remote | List integration grants, bindings, and effective routes |
| `arcops integration doctor` | `read` | remote | Read a cached Integration Doctor snapshot |

**`arcops integration ls`**: Read-only workspace or site integration inventory. It never refreshes credentials, calls a provider, or executes remediation.
**`arcops integration doctor`**: Returns deterministic grant, binding, route, health, and freshness checks. Credential writes and remediation remain Web-only human-admin actions.

### Channels

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops channel email ls` | `read` | remote | List configured inbound/outbound email channels and effective routing for a site |
| `arcops channel telegram ls` | `read` | remote | List configured Telegram support bots for a site |

### Customers & attribution

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops customer ls` | `read` | remote | List customers |
| `arcops attribution diag` | `read` | remote | Attribution coverage health for a site |
| `arcops attribution backfill` | `write` | remote | Retroactive first-touch UTM for unattributed customers |

### Inbox lifecycle

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops inbox ls` | `read` | remote | List inbox threads (cursor-paginated via --cursor) |
| `arcops inbox search` | `read` | local | Search thread subjects across all sites (subject match) |
| `arcops inbox show` | `read` | remote | Show thread + messages (does not mark read; use `inbox read`) |
| `arcops inbox read` | `write` | remote | Mark thread as read (clears unread_for_ops) |
| `arcops inbox snooze` | `write` | remote | Snooze thread until --until (3d / tomorrow / ISO) |
| `arcops inbox assign` | `write` | remote | Assign thread to operator email |
| `arcops inbox unassign` | `write` | remote | Clear thread assignee |
| `arcops inbox archive` | `write` | remote | Archive (close) an inbox thread |
| `arcops inbox unarchive` | `write` | remote | Reopen a closed thread |
| `arcops inbox spam` | `write` | remote | Mark an inbox thread as spam (undo: inbox unarchive) |
| `arcops inbox block` | `write` | remote | Block a sender email or @domain and mark its threads spam (workspace admin) |
| `arcops inbox unblock` | `write` | remote | Remove a sender email or @domain from the blocklist (workspace admin) |
| `arcops inbox blocklist` | `read` | remote | List blocked sender patterns for a site |
| `arcops inbox reply` | `send` | remote | Queue reply (send scope; preview + typed-confirm unless --yes) |
| `arcops inbox send` | `send` | remote | Queue a new email - creates a fresh thread (send scope) |
| `arcops inbox delivery show` | `read` | remote | Show durable outbound delivery state |
| `arcops inbox delivery retry` | `send` | remote | Retry a failed delivery or explicitly retry an uncertain delivery (send scope) |

**`arcops inbox spam`**: Sets the thread status to spam, clears unread and snooze, and retires unsent drafts (retired drafts stay retired). Affects only this thread; a later message on it reopens it. To block the sender for future mail use `inbox block` (workspace admin). `inbox unarchive <site> <thread-id>` reopens a spam thread.
**`arcops inbox block`**: Adds the pattern to the site inbox blocklist: future mail from it lands as spam. By default existing threads from the sender are marked spam too; --keep-existing leaves them. Requires an identified workspace owner/admin (browser session or a legacy ts_ token mapped to one); org-scoped API keys always get workspace_admin_required.
**`arcops inbox unblock`**: Removes the pattern from the site inbox blocklist. Threads already marked spam stay spam; reopen them with `inbox unarchive`. Requires an identified workspace owner/admin (browser session or a legacy ts_ token mapped to one); org-scoped API keys always get workspace_admin_required.

### Inbox drafts

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops inbox draft create` | `write` | remote | Save a draft reply |
| `arcops inbox draft ls` | `read` | remote | List pending drafts on a thread |
| `arcops inbox draft show` | `read` | remote | Print a draft body |
| `arcops inbox draft send` | `send` | remote | Queue a draft as an outbound reply (send scope) |
| `arcops inbox draft approve` | `send` | remote | Approve (and optionally send) a draft with safety checks (send scope) |
| `arcops inbox draft reject` | `write` | remote | Reject a pending draft |
| `arcops inbox draft rm` | `write` | remote | Discard a draft |

### Webhooks & events

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops webhook ls` | `read` | remote | List org outbound webhook, Lark, and Slack event destinations |
| `arcops webhook show` | `read` | remote | Show a single outbound event destination (secret is never returned) |
| `arcops webhook create` | `write` | remote | Create an outbound webhook, Lark, or Slack destination (secret shown once) |
| `arcops webhook update` | `write` | remote | Update an event destination, toggle status, or rotate its signing secret |
| `arcops webhook delete` | `write` | remote | Delete an outbound event destination (confirm unless --yes) |
| `arcops webhook ping` | `write` | remote | Send a synchronous test ping event to verify an endpoint end-to-end |
| `arcops event ls` | `read` | remote | List org outbound events (newest first, cursor-paginated) |
| `arcops event show` | `read` | remote | Show an outbound event envelope and its per-endpoint deliveries |
| `arcops event deliveries` | `read` | remote | List delivery attempts for a webhook endpoint |
| `arcops event retry` | `write` | remote | Re-arm a failed or dead webhook delivery for retry |

### Actions & billing

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops action ls` | `read` | remote | List actions awaiting human approval (approve/reject is browser-admin-only) |
| `arcops billing status` | `read` | remote | Show current workspace plan, billing status, and usage summary |

**`arcops action ls`**: Lists actions in the workspace approval queue via GET /api/actions?status=required[&siteId=...]. Approve and reject (/api/actions/:id/{approve,reject}) are intentionally browser-admin-only by security design and are not exposed via CLI API keys.

### Templates (local)

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops template ls` | `read` | local | List reply templates in ~/.arcops/templates |
| `arcops template show` | `read` | local | Print a template body |
| `arcops template edit` | `read` | local | Open template in $EDITOR (creates if missing) |

### Capability discovery (local)

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops verbs` | `read` | local | Print the verb registry (use --json for machine-readable catalog) |

### Audit

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops audit ls` | `read` | remote | Show send/write scope operations for a site (what agents did) |

### Invite administration

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops invite create` | `write` | remote | Create an invite code (plaintext shown once) |
| `arcops invite ls` | `read` | remote | List invite codes (code plaintext never shown) |
| `arcops invite revoke` | `write` | remote | Revoke an invite code (idempotent) |
| `arcops invite stats` | `read` | remote | Aggregate invite-code counts by status |

**`arcops invite create`**: Codes are single-use per email by default. v1 form limits: (1) max-uses>1 is bound to the invitation email - only that address can spend the uses on the email signup path (others get EMAIL_MISMATCH), so multi-use is only meaningful for repeated signups of the SAME email; (2) the OAuth redeem path does NOT enforce email binding - whoever holds the invite cookie consumes the code. --org-name provisions a new org on redeem (redeemer becomes owner); omit it for a user-only code.

### Organizations

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops org ls` | `read` | remote | List orgs you own or admin |
| `arcops org create` | `write` | remote | Create an org with you as owner (human-admin only) |

**`arcops org ls`**: Lists organizations where the caller is an owner or admin member via the org-admin wrap endpoint (GET /api/orgs, arcops-server #35 / KEH-197). The server requires an IDENTIFIED HUMAN admin - a ts_ token bridged to a Better Auth user, or a browser/CF-Access session; org-scoped BA api-keys are refused with 403 org_admin_required (no attributable user to list orgs for) - so this verb uses the normal `arcops auth login` human token, not an org-scoped key. Cross-tenant safe by construction: the query JOINs on the caller's member rows, so a non-member's org is never returned (no existence leak); plain-member orgs are excluded - only orgs you own/admin appear. Returns id, name, slug, your role (owner/admin), and createdAt.
**`arcops org create`**: Creates an organization with the caller as owner via the org-admin wrap endpoint (POST /api/orgs, arcops-server #35 / KEH-197). The server requires an IDENTIFIED HUMAN admin - a ts_ token bridged to a Better Auth user, or a browser/CF-Access session; org-scoped BA api-keys are refused with 403 org_admin_required (no attributable creator to own the org), and a read-scope key is refused earlier with 403 insufficient_scope - so this verb uses the normal `arcops auth login` human token, not an org-scoped key. Reuses the better-auth organization plugin's own createOrganization (system-action mode), so the org is indistinguishable from one created in the UI. --name is required (1-100 chars); --slug is optional and must be lowercase letters, digits, and single hyphens between (e.g. my-org, <= 60 chars) - when omitted it is derived from the name (e.g. "My Org" -> my-org). A duplicate slug is refused with 409 org_already_exists; bad name/slug returns 422 invalid_input (with detail.field). Returns the created org (id, name, slug, your owner role, createdAt).

### Product identity

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops growth identity upsert` | `write` | remote | Upsert product user/account identity and trusted Stripe link |

**`arcops growth identity upsert`**: Creates or updates stable product users/accounts, optional account membership, anonymous visitor linkage, and an authenticated Stripe customer link.

### Product facts & daemon

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops facts show` | `read` | remote | Show Product Fact Sheet (derived facts and policy cards) |
| `arcops facts push` | `write` | remote | Push auto-derived facts from a JSON or Markdown file |
| `arcops daemon` | `write` | local | Run sandboxed local agent daemon for draft_reply and optional fix_issue jobs |

### Ops issues

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops issue ls` | `read` | remote | List workspace ops issues |
| `arcops issue show` | `read` | remote | Show an ops issue and its handoff prompt |
| `arcops issue claim` | `write` | remote | Claim an ops issue for local agent work |
| `arcops issue submit` | `write` | remote | Submit a fix (PR URL / note) for an ops issue |
| `arcops issue verify` | `write` | remote | Run verification probe on an ops issue |
| `arcops issue dismiss` | `write` | remote | Dismiss or snooze an ops issue |
| `arcops issue create` | `write` | remote | Create an ops issue for a site |

### Authority & SEO tools

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops authority snapshot` | `read` | remote | Show latest authority & backlink snapshot (pass --refresh to fetch live) |
| `arcops authority broken` | `read` | remote | List verified broken backlink targets from authority snapshot |
| `arcops authority placement ls` | `read` | remote | List authority placements and unclaimed channels for a site |
| `arcops authority placement upsert` | `write` | remote | Create or update one or more authority placements |
| `arcops authority placement verify` | `write` | remote | Run live verification probes on authority placements |
| `arcops authority placement retire` | `write` | remote | Retire an authority placement by placement key |
| `arcops seo audit` | `read` | remote | Show latest site SEO audit snapshot and findings |
| `arcops seo keywords` | `write` | remote | Research keyword demand for seed terms via ToolGateway |
| `arcops seo serp` | `write` | remote | Inspect Google organic SERP results for queries via ToolGateway |
| `arcops tools usage` | `read` | remote | Show workspace managed tool usage and billing ledger |

**`arcops authority snapshot`**: Reads cached site authority metrics via GET /api/sites/:siteId/tools/authority, or triggers a billed/BYOK refresh via POST /api/sites/:siteId/tools/authority/refresh when --refresh is passed.

### GEO & Evidence Network

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops geo overview` | `read` | remote | Show unified GEO overview (AI referrals, revenue, GSC AI, crawlers, gaps) |
| `arcops geo referrals` | `read` | remote | Break down AI assistant referral sessions and Stripe revenue by engine |
| `arcops geo crawlers` | `read` | remote | Show AI crawler telemetry and latest robots/WAF/llms.txt readiness snapshot |
| `arcops geo crawlers probe` | `write` | remote | Run live AI crawler, robots.txt, WAF, and llms.txt readiness probes |
| `arcops geo prompts ls` | `read` | remote | List tracked GEO prompts with rolling 28-day Wilson 95% CI stats |
| `arcops geo prompts add` | `write` | remote | Add or update a tracked GEO prompt for a site |
| `arcops geo prompts rm` | `write` | remote | Delete a tracked GEO prompt by id |
| `arcops geo run` | `write` | remote | Run metered grounded prompt visibility probes via ToolGateway |
| `arcops geo gaps` | `write` | remote | List ranked third-party citation gaps or promote one into authority placements |
| `arcops geo import-runs` | `write` | remote | Import external prompt probe captures (JSON) and recompute citation gaps |

### Social

| Command | Scope | Kind | Summary |
| --- | --- | --- | --- |
| `arcops social status` | `read` | remote | Show X connection status, permissions, and post counts by status |
| `arcops social ls` | `read` | remote | List social drafts, scheduled posts, published posts, and articles |
| `arcops social upload` | `write` | remote | Upload an image, GIF, or MP4 video to R2 for social posts |
| `arcops social draft` | `write` | remote | Create a social post, thread, or X Article draft |
| `arcops social schedule` | `send` | remote | Set or clear scheduled publish time on a social draft (send scope) |
| `arcops social publish` | `send` | remote | Publish a social draft to X (send scope; preview + confirm unless --yes) |
| `arcops social mark-published` | `write` | remote | Mark a social post or X Article as manually published with its X URL |
| `arcops social sync` | `write` | remote | Sync engagement metrics for published social posts |
| `arcops social preview` | `read` | remote | Download rendered PNG preview for a social draft tweet |

**`arcops social draft`**: Creates a post, thread, or X Article draft. Passing --schedule or --plug requires a send-scope API key (plain drafts require write scope).

<!-- END VERB REFERENCE -->

## Capability discovery

- `arcops verbs --json` - the full registry as `{ verbs: VerbDef[] }` (local verbs included).
- `arcops verbs` - a compact TTY table (`id`, `scope`, `kind`, `idempotent`, `summary`).
- `arcops <verb> --help` - per-verb usage: positionals, flags, examples, and the required scope badge.
- `arcops --help` - the root command catalog with `[read]`/`[write]`/`[send]` scope badges.

## Templates

Reply templates live in `~/.arcops/templates/<name>.md` as plain Markdown with `{{var}}` placeholders. Three variables are rendered by the inbox verbs that consume templates:

- `{{thread_subject}}` - the thread subject (omitted / left literal for `inbox send`, which starts a new thread).
- `{{customer_email}}` - the sender of the most recent inbound message, falling back to the thread's first participant.
- `{{site_domain}}` - the resolved site's domain (rendered consistently in `inbox reply`, `inbox draft create`, and `inbox send`).

Unknown placeholders are intentionally left as-is, so a customer message containing `{{...` is not mangled and typos surface visibly in the preview.

```bash
arcops template ls
arcops template show welcome
arcops template edit welcome     # open in $EDITOR (creates if missing)
arcops inbox reply example.com 123 --template welcome --yes
```

## MCP

Arcops provides two MCP surfaces depending on how your agent connects:

- **Remote MCP Connector (`https://arcops.cc/api/mcp/connector`)** — OAuth 2.1 browser consent flow exposing **14 zero-destructive tools** for hosted chat and remote agent clients.
- **API-Key MCP Endpoint (`https://arcops.cc/api/mcp`)** — authenticated with `Bearer <api-key>` for direct integrations.

For full command parity (including Bing/IndexNow/Yandex diagnostics, webhooks, outbound events, billing status, channels, and `send`-scope inbox operations), use the `@arcolab/arcops` CLI documented above.

## Quick verification checklist

From a clean environment, the following should all work without human interaction:

```bash
npm install -g @arcolab/arcops
arcops --version
arcops auth login --token <api-key>
arcops auth status --output json
arcops site ls --output json
arcops revenue example.com --days 30 --output json
arcops verbs --json
```

Replace `<api-key>` and `example.com` with real values; `arcops revenue` will return an empty shape if the site has no Stripe data yet, but a `0` exit and valid JSON prove the auth + request path is working.
