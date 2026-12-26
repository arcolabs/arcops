# Arcops

Arcops is an open-source product operations control plane uniting first-party traffic, multi-engine search health (Google Search Console, Bing), server-verified Stripe revenue, integration diagnostics, and approval-gated Email and Telegram customer support.

## Remote Endpoint

- URL: `https://arcops.cc/api/mcp/connector`
- Transport: Streamable HTTP
- Authentication: OAuth 2.1 with Dynamic Client Registration and PKCE S256
- Documentation: `https://arcops.cc/docs/connector`

Outbound Email and Telegram replies are never sent automatically. Reply drafts pass deterministic server-side safety checks and remain in a human approval queue.

## Source & License

- Repository: `https://github.com/arcolabs/arcops`
- License: AGPL-3.0 (server), MIT (CLI, tracker, and Agent Skills)
