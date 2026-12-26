import { eq } from 'drizzle-orm';
import { appSettings } from '@/db/schema';

async function getSystemDb() {
  return (await import('@/lib/db/tenant')).systemDb;
}

export const OPENAI_APPS_CHALLENGE_SETTING_KEY = 'openai_apps_challenge';

export interface OpenAiChallengeStore {
  get(): Promise<string | null>;
  set(token: string | null): Promise<void>;
}

export function createPostgresOpenAiChallengeStore(): OpenAiChallengeStore {
  return {
    async get(): Promise<string | null> {
      const systemDb = await getSystemDb();
      const [row] = await systemDb
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(eq(appSettings.key, OPENAI_APPS_CHALLENGE_SETTING_KEY))
        .limit(1);
      return row?.value?.trim() || null;
    },

    async set(token: string | null): Promise<void> {
      const systemDb = await getSystemDb();
      const normalized = token?.trim() ?? '';
      if (!normalized) {
        await systemDb
          .delete(appSettings)
          .where(eq(appSettings.key, OPENAI_APPS_CHALLENGE_SETTING_KEY));
        return;
      }
      await systemDb
        .insert(appSettings)
        .values({
          key: OPENAI_APPS_CHALLENGE_SETTING_KEY,
          value: normalized,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: {
            value: normalized,
            updatedAt: new Date(),
          },
        });
    },
  };
}

export function validateOpenAiChallengeToken(token: string): boolean {
  return /^[\x21-\x7e]{8,512}$/.test(token);
}

/**
 * Resolves the OpenAI plugin portal domain-verification token for
 * `/.well-known/openai-apps-challenge`.
 * Env `OPENAI_APPS_CHALLENGE` takes precedence (for local testing), falling back to DB.
 */
export async function resolveOpenAiAppsChallenge(opts?: {
  env?: Record<string, string | undefined>;
  store?: Pick<OpenAiChallengeStore, 'get'>;
}): Promise<string | null> {
  const env = opts?.env ?? process.env;
  const fromEnv = env.OPENAI_APPS_CHALLENGE?.trim();
  if (fromEnv) return fromEnv;
  const store = opts?.store ?? createPostgresOpenAiChallengeStore();
  return (await store.get())?.trim() || null;
}

export async function handleOpenAiAppsChallengeRequest(opts?: {
  method?: string;
  env?: Record<string, string | undefined>;
  store?: Pick<OpenAiChallengeStore, 'get'>;
}): Promise<Response> {
  const token = await resolveOpenAiAppsChallenge(opts);
  if (!token) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const headers = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (opts?.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(token, { status: 200, headers });
}
