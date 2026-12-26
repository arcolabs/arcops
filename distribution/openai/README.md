# Arcops OpenAI Plugin Bundle

Builds the ChatGPT & Codex plugin ZIP for upload at `https://platform.openai.com/plugins`.

## Build & Validate

```bash
bun run distribution/openai/build.ts
```

Output: `distribution/openai/dist/arcops-openai-plugin.zip` (excluded from Git/OSS exports via `dist` skip rule).

## Submission Notes

1. Bump `version` in `plugin.json` before every re-upload.
2. Domain verification serves the challenge token at `https://arcops.cc/.well-known/openai-apps-challenge` (DB-backed via `apps/server/scripts/set-openai-challenge.ts`).
3. OAuth 2.1 connects via Dynamic Client Registration (`https://arcops.cc/api/mcp/connector`) with PKCE S256 and OIDC discovery (`/.well-known/openid-configuration`).
4. Keep `commerce: false` and zero pricing, trial, credit, or upgrade copy inside listing copy, skills, or tool descriptions.
