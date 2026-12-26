---
name: arcops
description: 'Operate software products through Arcops: inspect portfolio traffic, multi-engine search health, verified Stripe revenue, authority placements, integration status, and Email/Telegram support threads, and create approval-gated reply drafts.'
---

# Arcops

Use the Arcops remote connector (`https://arcops.cc/api/mcp/connector`) to monitor products and prepare customer support replies inside the signed-in workspace.

## Tools

| Tool                        | Scope        | Purpose                                                                                                                                        |
| --------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_ops_pulse`             | Read         | Portfolio summary, product health statuses, and pending support drafts (renders the interactive Arcops Pulse view when supported by the host). |
| `get_product_metrics`       | Read         | Traffic, pageviews, MRR, charges, refunds, and churn metrics for one product over `24h`, `7d`, `30d`, or `90d`.                                |
| `get_search_health`         | Read         | Multi-engine search visibility (Google Search Console, Bing when configured), technical SEO audit state, and active organic opportunities.     |
| `get_product_context`       | Read         | Accumulated product context tree markdown and durable learned rules.                                                                           |
| `list_support_threads`      | Read         | Email and Telegram support threads filtered by product, channel, status, unread state, or search text.                                         |
| `get_support_thread`        | Read         | Full message stream for a single support thread with optional Customer 360 dossier context.                                                    |
| `draft_support_reply`       | Write        | Creates a human-approval-gated reply draft after deterministic outbound safety checks. Never sends email or Telegram messages automatically.   |
| `list_authority_placements` | Read         | External directories, registries, and articles tracked for a product, plus unclaimed channels and summary counts.                              |
| `check_integration_health`  | Read         | Cached integration grants, bindings, health status, and freshness checks for Email, Search Console, Bing, and Stripe.                          |
| `site_memory_rules`         | Read / Write | Lists, adds, or deletes durable product-scoped operational rules (`add` and `delete` require write scope).                                     |

## Boundaries and safety rules

- **OAuth scopes**: The remote connector grants `arcops:read` and optionally `arcops:write`. It never grants outbound `send` permission.
- **No automatic sends**: `draft_support_reply` only persists drafts with `pending_approval` status. Humans approve and send outbound Email or Telegram replies separately.
- **Deterministic safety checks**: Draft bodies are scanned server-side for secret leaks, local filesystem paths, internal database names, and public-group personal data before saving. If a draft is blocked, fix the flagged issue instead of retrying verbatim.
- **Product scoping**: Always pass the numeric `siteId` returned by `get_ops_pulse` when inspecting or updating a specific product. Workspace keys constrained to specific products cannot access others.
- **Honest reporting**: Distinguish cached snapshots from live provider health. Never invent metrics, revenue figures, or customer records when an integration is unconfigured or returns empty data.
- **No destructive billing actions**: Arcops tools never trigger Stripe refunds, alter payment settings, or modify customer billing records.

## Workflows

### Portfolio triage

Call `get_ops_pulse` to review product metrics, integration health, open issues, and pending support drafts. Focus on products with critical issues, unhealthy integrations, or unread customer threads.

### Support drafting

1. Call `list_support_threads` with `unreadOnly: true` or the relevant status filter.
2. Call `get_support_thread` with `includeCustomerDossier: true` to inspect the full conversation and verified customer context.
3. Call `get_product_context` if product facts or policy rules are relevant to the answer.
4. Call `draft_support_reply` with a concise, accurate reply and optional `investigationSummary`. Confirm clearly to the user that the reply is saved as a pending draft and has not been sent.

### Search and authority review

Use `get_search_health`, `get_product_metrics`, and `list_authority_placements` together when diagnosing organic acquisition changes, indexing issues, or unverified directory listings.

### Integration diagnostics

Call `check_integration_health` with no `provider` argument for an overview, or specify `email`, `search-console`, `bing`, or `stripe` to read the cached diagnostic snapshot.
