export const CLOUD_ORIGIN = 'https://arcops.cc';
export const SELF_HOSTED_FALLBACK_ORIGIN = 'http://localhost:8080';

export type RuntimeOriginOptions = {
  fallback?: string;
  env?: Record<string, string | undefined>;
  windowOrigin?: string | null;
};

function normalizeOrigin(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Ignore malformed URLs and fall through to fallback selection.
  }
  return null;
}

function readProcessEnv(): Record<string, string | undefined> | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  return process.env;
}

function isSelfHostedEnv(env?: Record<string, string | undefined>): boolean {
  const raw = env?.ARCOPS_SELF_HOSTED?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function isCloudOrigin(origin: string): boolean {
  const normalized = normalizeOrigin(origin);
  return normalized?.toLowerCase() === CLOUD_ORIGIN;
}

/**
 * Resolve the active instance origin without silently hardcoding Cloud in
 * self-hosted deployments.
 *
 * Resolution order:
 * 1. Browser runtime: `window.location.origin`
 * 2. SSR / server runtime: `process.env.BETTER_AUTH_URL`
 * 3. Self-hosted SSR fallback: explicit non-cloud fallback or `http://localhost:8080`
 * 4. Cloud SSR fallback: explicit fallback or `https://arcops.cc`
 */
export function resolveRuntimeOrigin(fallbackOrOpts?: string | RuntimeOriginOptions): string {
  const opts: RuntimeOriginOptions =
    typeof fallbackOrOpts === 'string' ? { fallback: fallbackOrOpts } : (fallbackOrOpts ?? {});

  const browserOrigin =
    opts.windowOrigin !== undefined
      ? normalizeOrigin(opts.windowOrigin)
      : typeof window !== 'undefined'
        ? normalizeOrigin(window.location?.origin)
        : null;
  if (browserOrigin) {
    return browserOrigin;
  }

  const env = opts.env ?? readProcessEnv();
  const envOrigin = normalizeOrigin(env?.BETTER_AUTH_URL);
  if (envOrigin) {
    return envOrigin;
  }

  const explicitFallback = normalizeOrigin(opts.fallback);
  if (isSelfHostedEnv(env)) {
    if (explicitFallback && !isCloudOrigin(explicitFallback)) {
      return explicitFallback;
    }
    return SELF_HOSTED_FALLBACK_ORIGIN;
  }

  return explicitFallback ?? CLOUD_ORIGIN;
}
