// src/lib/ba-session.ts
//
// Shared Better Auth browser-session resolver.
//
// `withAuth` and the browser branch of `withAuthOrToken` use this module after
// the CF Access cutover. `withBaSession` remains the narrower wrapper for API
// key issuance/management, whose routes perform their own target-org role and
// scope checks.
//
// Flow (dispatch brief, S7 §4 context):
//   getSession -> baUserId -> member-table check (user ∈ target org, role
//   sufficient for the requested scope). Scope grant ceiling = the requester's
//   role; `send` is never granted implicitly. The org/role/scope gate itself
//   lives in the route (it depends on the target org in the request body); this
//   wrapper only proves the caller has a BA session and pins the BA identity.

import { auth, baUserMapToLegacy, resolveBaUserOrgMembership } from './auth';
import { jsonError } from './api-error';
import type { OrgContext } from './db/tenant';

// BA-session user pinned on req.user. `baUserId` is the canonical Better Auth
// UUID; `userId` is a best-effort M3 bridge for legacy handlers until M9.
export interface BaSessionUser {
  baUserId: string;
  sessionId: string;
  sessionCreatedAt: Date;
  email: string;
  name: string | null;
  // Compatibility with legacy handlers during M3-M9. Existing users retain
  // their mapped integer id; new BA-only users remain null.
  userId: number | null;
  viaToken: null;
  viaSession: true;
  activeOrganizationId: string | null;
}

// Resolve the BA session from a Next-shim request. Returns null when there is
// no session (caller -> 401). The shim stores req.headers as a lowercased
// Record (HeadersBag, values string | string[]); Better Auth reads cookies via
// the standard Headers API, so rebuild a Web Headers here.
export function requestHeaders(req: any): Headers {
  const headers = new Headers();
  const bag = req?.headers ?? {};
  for (const [k, v] of Object.entries(bag)) {
    if (v == null) continue;
    if (Array.isArray(v)) {
      for (const vv of v) headers.append(k, String(vv));
    } else {
      headers.set(k, String(v));
    }
  }
  return headers;
}

export async function resolveBaSession(req: any): Promise<BaSessionUser | null> {
  const headers = requestHeaders(req);
  const session = await auth.api.getSession({
    headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session?.user?.id) return null;
  const legacyUserId = await baUserMapToLegacy(session.user.id);
  return {
    baUserId: session.user.id,
    sessionId: session.session.id,
    sessionCreatedAt: new Date(session.session.createdAt),
    email: session.user.email,
    name: session.user.name ?? null,
    userId: legacyUserId,
    viaToken: null,
    viaSession: true,
    activeOrganizationId: session.session.activeOrganizationId ?? null,
  };
}

export async function resolveBaSessionOrg(user: BaSessionUser): Promise<OrgContext | null> {
  const membership = await resolveBaUserOrgMembership(user.baUserId, user.activeOrganizationId);
  if (!membership) return null;
  return {
    orgId: membership.orgId,
    siteConstraint: null,
    source: 'session',
  };
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isSameOriginRequest(req: any): boolean {
  const origin = req?.headers?.origin;
  if (!origin) return true;
  const host = req?.headers?.['x-forwarded-host'] || req?.headers?.host;
  if (!host) return false;
  try {
    return new URL(String(origin)).host === String(host).split(',')[0].trim();
  } catch {
    return false;
  }
}

// Wrap a handler with BA-session auth. 401 if no session. Sets req.user to the
// BA session user; the handler resolves org/role/scope from the member table.
export function withBaSession(handler: (req: any, res: any) => any) {
  return async (req: any, res: any) => {
    if (MUTATING_METHODS.has(req.method) && !isSameOriginRequest(req)) {
      return jsonError(res, {
        code: 'cross_origin_blocked',
        message: 'Cross-origin request blocked.',
        httpStatus: 403,
      });
    }
    const user = await resolveBaSession(req);
    if (!user) {
      return jsonError(res, {
        code: 'unauthorized',
        message: 'No Better Auth session.',
        httpStatus: 401,
      });
    }
    req.user = user;
    return handler(req, res);
  };
}
