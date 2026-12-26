---
name: arcops
description: 'Operate software products through Arcops: inspect portfolio traffic, multi-engine search and AI Search (GEO) health, growth attribution and funnels, verified Stripe revenue, ops issues, authority placements, integration status, product setup, and Email/Telegram support threads, and create safety-checked support and social drafts.'
---

# Arcops

Use the Arcops remote connector (`https://arcops.cc/api/mcp/connector`) to monitor products, track operational issues, review growth attribution, and prepare safety-checked customer support and social drafts inside the signed-in workspace.

## Tools

| Tool                        | Scope        | Purpose                                                                                                                                                      |
| --------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_ops_pulse`             | Read         | Portfolio summary, product health statuses, and pending support drafts (renders the interactive Arcops Pulse view when supported by the host).               |
| `get_product_metrics`       | Read         | Traffic, pageviews, MRR, charges, refunds, and churn metrics for one product over `24h`, `7d`, `30d`, or `90d`.                                              |
| `get_search_health`         | Read         | Multi-engine search visibility (Google Search Console, Bing, cached Yandex), technical SEO audit findings, AI Search / GEO citation gaps, and opportunities. |
| `get_growth_attribution`    | Read         | UTM campaign performance, conversion funnel progress, and first-touch attribution health diagnostics for one product over `7` to `90` days.                  |
| `get_product_context`       | Read         | Accumulated product context tree markdown and durable learned rules.                                                                                         |
| `list_support_threads`      | Read         | Email and Telegram support threads filtered by product, channel, status, unread state, or search text.                                                       |
| `get_support_thread`        | Read         | Full message stream for a single support thread with optional Customer 360 dossier context.                                                                  |
| `draft_support_reply`       | Write        | Creates a human-approval-gated reply draft after deterministic outbound safety checks. Never sends email or Telegram messages automatically.                 |
| `draft_social_post`         | Write        | Validates X or YouTube copy against public outbound safety guardrails and saves a draft for human review. Never publishes automatically.                     |
| `list_authority_placements` | Read         | External directories, registries, and articles tracked for a product, plus unclaimed channels and summary counts.                                            |
| `check_integration_health`  | Read         | Cached integration grants, bindings, health status, and freshness checks for Email, Search Console, Bing, and Stripe.                                        |
| `manage_ops_issues`         | Read / Write | Lists operational issues across accessible products (`list` on read scope) or logs a new operational issue for a product (`create` requires write scope).    |
| `manage_product_setup`      | Read / Write | Retrieves tracking snippets or lists share links on read scope; creates read-only share links or registers a new product on write scope.                     |
| `site_memory_rules`         | Read / Write | Lists or adds durable product-scoped operational rules (`add` requires write scope). Remove rules from the Arcops dashboard.                                 |

## Boundaries and safety rules

- **OAuth scopes**: The remote connector grants `arcops:read` and optionally `arcops:write`. It never grants outbound `send` or social publish permission.
- **Zero destructive actions**: Every connector tool is non-destructive (`destructiveHint: false`, `openWorldHint: false`). Destructive actions such as deleting memory rules, archiving products, or revoking links stay in the Arcops dashboard.
- **No automatic sends or publishes**: `draft_support_reply` only persists drafts with `pending_approval` status, and `draft_social_post` only persists drafts with `published: false` and `status: "draft"`. Humans review and send or publish separately.
- **Deterministic safety checks**: Support and social drafts are scanned server-side for secret leaks, local filesystem paths, internal database names, forbidden site terms, and public PII before saving. If a draft is blocked, fix the flagged issue instead of retrying verbatim.
- **Product scoping**: Always pass the numeric `siteId` returned by `get_ops_pulse` when inspecting or updating a specific product. Credentials constrained to specific products cannot access others or register new products.
- **Honest reporting**: Distinguish cached snapshots from live provider health. Never invent metrics, revenue figures, or customer records when an integration is unconfigured or returns empty data.
- **No destructive billing actions**: Arcops tools never trigger Stripe refunds, alter payment settings, or modify customer billing records.

## Workflows

### Portfolio triage

Call `get_ops_pulse` and `manage_ops_issues` (`action: "list"`) to review product metrics, integration health, open issues, and pending support drafts. Focus on products with critical issues, unhealthy integrations, or unread customer threads.

### Support drafting

1. Call `list_support_threads` with `unreadOnly: true` or the relevant status filter.
2. Call `get_support_thread` with `includeCustomerDossier: true` to inspect the full conversation and verified customer context.
3. Call `get_product_context` if product facts or policy rules are relevant to the answer.
4. Call `draft_support_reply` with a concise, accurate reply and optional `investigationSummary`. Confirm clearly to the user that the reply is saved as a pending draft and has not been sent.

### Search, GEO, and growth review

Use `get_search_health`, `get_growth_attribution`, `get_product_metrics`, and `list_authority_placements` together when diagnosing organic acquisition changes, AI Search citation gaps, funnel drop-offs, or attribution health issues.

### Social drafting and product setup

- Call `draft_social_post` with `platform` (`"x"` or `"youtube"`) and `tweets` to stage a safety-checked social draft for human review.
- Call `manage_product_setup` with `action: "get_snippet"`, `"list_share_links"`, `"create_share_link"`, or `"create_product"` to onboard products and manage read-only report links.

### Integration diagnostics

Call `check_integration_health` with no `provider` argument for an overview, or specify `email`, `search-console`, `bing`, or `stripe` to read the cached diagnostic snapshot.
