// Shared OAuth state-cookie primitives for provider connect flows. The
// provider state FORMATS stay provider-owned (GSC embeds org/site routing,
// Bing is opaque); only the transport mechanics live here — they were two
// near-identical copies with subtly different secure-detection.

type OAuthRequest = {
  url?: string;
  headers?: Record<string, unknown>;
  socket?: { encrypted?: boolean };
};

// Behind the edge proxy the forwarded proto is authoritative; direct TLS and
// the request URL are dev-path fallbacks. Production always emits Secure.
export function oauthRequestIsSecure(req: OAuthRequest): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  const forwarded = String(req.headers?.['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (forwarded === 'https') return true;
  if (req.socket?.encrypted) return true;
  try {
    return req.url ? new URL(req.url).protocol === 'https:' : false;
  } catch {
    return false;
  }
}

export function buildOAuthStateCookie(input: {
  name: string;
  state: string | null;
  path: string;
  secure: boolean;
  maxAgeSeconds?: number;
}): string {
  return [
    `${input.name}=${input.state ?? ''}`,
    'HttpOnly',
    `Path=${input.path}`,
    `Max-Age=${input.state ? (input.maxAgeSeconds ?? 600) : 0}`,
    'SameSite=Lax',
    ...(input.secure ? ['Secure'] : []),
  ].join('; ');
}
