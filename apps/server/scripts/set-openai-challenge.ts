/**
 * Stores (or clears) the OpenAI plugin portal domain-verification token served at
 * `/.well-known/openai-apps-challenge`.
 *
 * Usage (anywhere with DATABASE_URL configured):
 *   OPENAI_APPS_CHALLENGE=<token> bun run apps/server/scripts/set-openai-challenge.ts
 *   OPENAI_APPS_CHALLENGE= bun run apps/server/scripts/set-openai-challenge.ts   # clear
 */
import {
  createPostgresOpenAiChallengeStore,
  validateOpenAiChallengeToken,
} from '../src/lib/mcp-oauth/challenge';

const token = process.env.OPENAI_APPS_CHALLENGE?.trim() ?? '';
if (token && !validateOpenAiChallengeToken(token)) {
  throw new Error('The challenge token must be 8-512 printable ASCII characters with no spaces');
}

const store = createPostgresOpenAiChallengeStore();
await store.set(token || null);
console.log(JSON.stringify({ ok: true, set: Boolean(token), length: token.length }));
process.exit(0);
