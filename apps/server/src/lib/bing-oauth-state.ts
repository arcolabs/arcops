import crypto from 'node:crypto';

import { sha256Hex } from '@/lib/hash';
import { buildOAuthStateCookie, oauthRequestIsSecure } from '@/lib/oauth-state-cookie';

const COOKIE_NAME = 'arcops_bing_oauth';

export function hashBingOAuthState(state: string): string {
  return sha256Hex(state);
}

export function createBingOAuthState(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function bingOAuthRedirectUri(req: {
  headers?: Record<string, unknown>;
  socket?: { encrypted?: boolean };
}): string {
  const proto = String(
    req.headers?.['x-forwarded-proto'] ?? (req.socket?.encrypted ? 'https' : 'http'),
  )
    .split(',')[0]
    .trim();
  const host = String(req.headers?.['x-forwarded-host'] ?? req.headers?.host ?? 'localhost:8080')
    .split(',')[0]
    .trim();
  return `${proto}://${host}/api/bing/oauth/callback`;
}

export function buildBingOAuthCookie(
  state: string | null,
  req: { headers?: Record<string, unknown>; socket?: { encrypted?: boolean } },
): string {
  return buildOAuthStateCookie({
    name: COOKIE_NAME,
    state,
    path: '/api/bing/oauth',
    secure: oauthRequestIsSecure(req),
  });
}

export function readBingOAuthCookie(rawCookie: unknown): string | null {
  if (typeof rawCookie !== 'string') return null;
  const prefix = `${COOKIE_NAME}=`;
  const part = rawCookie
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix));
  return part ? part.slice(prefix.length) || null : null;
}
