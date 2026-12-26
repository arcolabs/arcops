import crypto from 'node:crypto';

import { sha256Hex } from '@/lib/hash';
import { buildOAuthStateCookie, oauthRequestIsSecure } from '@/lib/oauth-state-cookie';

const WORKSPACE_STATE_RE = /^w:([a-f0-9]{48}):([A-Za-z0-9_-]+)(?::([1-9]\d*))?$/;

export function hashGscOAuthState(state: string): string {
  return sha256Hex(state);
}

export function createWorkspaceGscOAuthState(orgId: string, siteId?: number): string {
  const random = crypto.randomBytes(24).toString('hex');
  const encodedOrgId = Buffer.from(orgId, 'utf8').toString('base64url');
  return siteId == null ? `w:${random}:${encodedOrgId}` : `w:${random}:${encodedOrgId}:${siteId}`;
}

export function buildGscOAuthStateCookie(
  state: string | null,
  req: { url?: string; headers?: Record<string, unknown> },
): string {
  return buildOAuthStateCookie({
    name: 'gsc_state',
    state,
    path: '/',
    secure: oauthRequestIsSecure(req),
  });
}

export function parseWorkspaceGscOAuthState(
  rawState: unknown,
  cookieState: string | null,
): { orgId: string; siteId: number | null } | null {
  if (typeof rawState !== 'string' || rawState !== cookieState) return null;
  const match = rawState.match(WORKSPACE_STATE_RE);
  if (!match) return null;
  let orgId: string;
  try {
    orgId = Buffer.from(match[2], 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!orgId || orgId.length > 200 || orgId.includes('\u0000')) return null;
  const siteId = match[3] ? Number(match[3]) : null;
  if (siteId != null && (!Number.isSafeInteger(siteId) || siteId <= 0)) return null;
  return { orgId, siteId };
}
