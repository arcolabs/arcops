import type { BetterAuthOptions } from 'better-auth';

// arcops.cc is itself a site in Arcops. Its own accounts are reported to that
// site in-process, the same way products report through the trusted identity
// API, so its signup cards are announced and numbered from the real user table
// (issue #515). Disabled unless ARCOPS_SELF_SITE_ID is set (production only).

export type SelfSignupUser = {
  id: string;
  email?: string | null;
  createdAt?: Date | string | null;
};
type Reporter = (user: SelfSignupUser) => Promise<void>;

export function arcopsSelfSiteId(): number | null {
  const raw = Number(process.env.ARCOPS_SELF_SITE_ID);
  return Number.isInteger(raw) && raw > 0 ? raw : null;
}

function toIso(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export async function reportArcopsSelfSignup(user: SelfSignupUser): Promise<void> {
  const siteId = arcopsSelfSiteId();
  if (!siteId) return;
  const email = user.email?.trim() || null;
  try {
    // Loaded lazily: the database client connects at import time.
    const [{ systemDb }, { upsertProductIdentity }] = await Promise.all([
      import('@/lib/db/tenant'),
      import('./identity'),
    ]);
    await upsertProductIdentity(
      systemDb,
      siteId,
      {
        user: {
          id: user.id,
          ...(email ? { email } : {}),
          signed_up_at: toIso(user.createdAt) ?? new Date().toISOString(),
        },
      },
      { trusted: true, allowStripeLink: false },
    );
  } catch (err) {
    console.error(
      '[self-signup] Failed to record arcops.cc signup:',
      err instanceof Error ? err.name : 'unknown',
    );
  }
}

// Wrap Better Auth database hooks so every created user is also reported,
// after the existing user.create.after hook runs. Never awaited by signup and
// never throws into it.
export function withSelfSignupReport(
  hooks: BetterAuthOptions['databaseHooks'],
  reporter: Reporter = reportArcopsSelfSignup,
): BetterAuthOptions['databaseHooks'] {
  const previous = hooks?.user?.create?.after;
  return {
    ...hooks,
    user: {
      ...hooks?.user,
      create: {
        ...hooks?.user?.create,
        after: async (user, ctx) => {
          if (previous) await previous(user, ctx);
          void reporter({ id: user.id, email: user.email, createdAt: user.createdAt }).catch(
            () => {},
          );
        },
      },
    },
  };
}
