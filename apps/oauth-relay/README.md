# Arcops Cloudflare OAuth relay

This Worker is a narrow egress relay for the Arcops Cloudflare Email OAuth
client. The production Zeabur/Hetzner runtime can receive a Cloudflare edge
challenge when it calls the dashboard token endpoint directly; the Worker
keeps token exchange and revocation on Cloudflare's public network path.

URL: `https://arcops-cloudflare-oauth-relay.relay.example.invalid`

## Contract

- `GET /healthz` is public and reports only process availability.
- `POST /oauth/token` accepts authorization-code and refresh-token form
  grants.
- `POST /oauth/revoke` accepts a token and an optional RFC 7009 token hint.
- Both OAuth routes require `Authorization: Bearer <RELAY_AUTH_SECRET>`.
- The Worker supplies Cloudflare client authentication from its own secrets.
  The caller cannot choose an upstream URL or add arbitrary form fields.
- OAuth request bodies, authorization codes, refresh tokens, access tokens,
  client secrets, and relay secrets are never logged or cached.

Required Worker secrets are declared in `wrangler.jsonc` and validated on
deploy:

- `CLOUDFLARE_OAUTH_CLIENT_ID`
- `CLOUDFLARE_OAUTH_CLIENT_SECRET`
- `RELAY_AUTH_SECRET`

Arcops holds only the relay origin and the matching relay secret:

- `CLOUDFLARE_EMAIL_OAUTH_RELAY_URL`
- `CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET`

## Verify

```bash
cd workers/cloudflare-oauth-relay
bun run typecheck
bun run test
bun run deploy
```

After deployment, verify all three boundaries without printing secrets:

1. `/healthz` returns 200.
2. An OAuth request without the relay bearer secret returns 401.
3. An authenticated refresh request with a deliberately invalid token returns
   Cloudflare OAuth JSON `400 invalid_grant`.

The third check is the release signal. A 403 HTML response with
`cf-mitigated: challenge` means the request did not escape the challenged
path. A JSON 404 from the Worker subrequest usually means
`global_fetch_strictly_public` was removed from the compatibility flags.

## Rollback and rotation

To restore direct Cloudflare token exchange, remove both relay variables from
the Arcops service and deploy Arcops. Do not leave a partial pair; Arcops fails
closed on incomplete relay configuration.

To rotate relay access, generate one new random secret, write it to the Worker
with `wrangler secret put RELAY_AUTH_SECRET`, update the Arcops relay-secret
variable, then deploy Arcops. Keep command output redirected because Zeabur's
variable update confirmation can echo all service variables.
