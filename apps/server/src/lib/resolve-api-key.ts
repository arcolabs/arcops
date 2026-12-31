// src/lib/resolve-api-key.ts
//
// S7 dual-read API-key resolver (P1 design §4). Replaces the ts_-only verifyToken
// check inside withAuthOrToken's token branch and the MCP endpoint. Both paths
// resolve to one AuthContext carrying orgId + scope + an optional single-site
// constraint, so downstream scope/tenant logic is path-agnostic.
//
//   ts_  -> verifyToken (reused as-is; api-tokens.ts is an acceptance surface and
//           is NOT modified) + legacy_token_org exactly-one-row binding
//           (fail-closed null otherwise; no member JOIN, no derivation - §1.2.3).
//   BA   -> auth.api.verifyApiKey (disabled/expired/exhausted/invalid all return
//           {valid:false,key:null}; it never throws for those) + apiKeyScopeToScope
//           (permissions JSON -> the read<write<send Scope ladder, highest tier,
//           send explicit).
//
// Version note vs §4 pseudocode: @better-auth/api-key 1.6.23 has no `revoked`/
// `refId`/`refType` fields. The real ApiKey shape uses `enabled` (disabled keys
// fail at verifyApiKey), `referenceId` (= org id under references:'organization'),
// and parsed `permissions`/`metadata`. The adapter maps those onto the §4
// AuthContext; semantics are unchanged. (Issue "wall" condition #1: minor impl
// drift, capabilities present - adjusted + noted, not a stop.)

import { verifyToken, type Scope } from '@/lib/api-tokens';
import { auth, resolveBaUserOrgMembership } from '@/lib/auth';
import { legacyTokenOrgId, TenantError, type OrgContext } from '@/lib/db/tenant';

export type ApiKeySource = 'ts-token' | 'ba-key';

export interface AuthContext {
  orgId: string;
  scope: Scope;
  source: ApiKeySource;
  siteConstraint: number | null;
  siteConstraints?: number[] | null;
  // ts_ carries the legacy identity (for req.user / audit); the BA-key path is
  // org-scoped only (no user), so these are null there.
  userId: number | null;
  email: string | null;
  viaToken: number | null;
  // §8.3.2 ③ audit attribution: the id of the key that authenticated the
  // request (BA apikey.id on the BA path; the ts_ token id on the legacy path).
  // Null only when resolveApiKey returns null (401). Consumed by logAudit to
  // stamp audit event attribution. Null on the browser/CF-Access path (no key).
  keyId: string | null;
  createdByUserId?: string | null;
}

// §4 dual-read. Returns null on any auth failure (caller -> 401).
export async function resolveApiKey(bearer: string): Promise<AuthContext | null> {
  if (bearer.startsWith('ts_')) {
    // Old path: verifyToken reused verbatim. org = explicit legacy_token_org
    // binding; zero/multiple rows are both fail-closed (§1.2.3).
    const t = await verifyToken(bearer);
    if (!t) return null;
    let orgId: string | null;
    try {
      orgId = await legacyTokenOrgId(t.userId);
    } catch (err) {
      // legacyTokenOrgId throws TenantError(503) on schema drift; on the token
      // path we fail closed (null -> 401) rather than surface a bare 500.
      if (err instanceof TenantError) return null;
      throw err;
    }
    if (!orgId) return null;
    return {
      orgId,
      scope: t.scope,
      source: 'ts-token',
      siteConstraint: null,
      siteConstraints: null,
      userId: t.userId,
      email: t.email,
      viaToken: t.id,
      keyId: String(t.id),
      createdByUserId: null,
    };
  }

  // New path: Better Auth api-key. verifyApiKey returns {valid:false,key:null}
  // for invalid/disabled/expired/exhausted keys (it never throws for those).
  const r = await auth.api.verifyApiKey({ body: { key: bearer } });
  const key = r?.valid ? r.key : null;
  if (!key) return null;
  if (!key.enabled) return null; // belt-and-suspenders (verifyApiKey already rejects disabled)
  const scope = apiKeyScopeToScope(key.permissions);
  const createdByUserId = parseCreatedByUserId(key.metadata);
  // Personal runtime keys belong to a specific workspace member: verify live membership so
  // removing a member revokes their runtime access even if the key row hasn't been disabled yet.
  // Legacy unattributed org keys (createdByUserId == null) keep working untouched.
  if (scope === 'agent_runtime' && createdByUserId) {
    const membership = await resolveBaUserOrgMembership(createdByUserId, key.referenceId);
    if (!membership) return null;
  }
  const siteConstraints = parseSiteIds(key.metadata);
  const siteConstraint =
    siteConstraints && siteConstraints.length === 1 ? siteConstraints[0] : null;
  return {
    orgId: key.referenceId,
    scope,
    source: 'ba-key',
    siteConstraint,
    siteConstraints,
    userId: null,
    email: null,
    viaToken: null,
    keyId: key.id,
    createdByUserId,
  };
}

// permissions JSON ({ arcops: ['read','write','send'] } or ['agent_runtime']) -> Scope.
// 'agent_runtime' is fail-closed and never escalates to read/write/send.
// Highest tier present wins for read/write/send; unknown/empty permissions
// default to 'read' (lowest interactive tier, fail-safe).
export function apiKeyScopeToScope(
  permissions: Record<string, string[]> | null | undefined,
): Scope {
  const actions = permissions?.arcops;
  if (!actions) return 'read';
  if (actions.includes('agent_runtime')) return 'agent_runtime';
  if (actions.includes('send')) return 'send';
  if (actions.includes('write')) return 'write';
  return 'read';
}

// Build the OrgContext the tenant resolver reads off req.org.
export function authContextToOrg(ctx: AuthContext): OrgContext {
  const siteConstraints =
    ctx.siteConstraints !== undefined
      ? ctx.siteConstraints
      : ctx.siteConstraint != null
        ? [ctx.siteConstraint]
        : null;
  const siteConstraint =
    siteConstraints && siteConstraints.length === 1 ? siteConstraints[0] : ctx.siteConstraint;
  return {
    orgId: ctx.orgId,
    siteConstraint,
    siteConstraints,
    source: ctx.source,
  };
}

// BA-key metadata.siteId / metadata.siteIds constrains the key to one or more sites. null = org-scoped.
function parsePositiveSiteId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

function parseSiteIds(metadata: unknown): number[] | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const meta = metadata as { siteIds?: unknown; siteId?: unknown };
  if (Array.isArray(meta.siteIds)) {
    const normalized = Array.from(
      new Set(
        meta.siteIds
          .map((item) => parsePositiveSiteId(item))
          .filter((item): item is number => item != null),
      ),
    ).sort((a, b) => a - b);
    if (normalized.length > 0) return normalized;
  }
  const single = parsePositiveSiteId(meta.siteId);
  return single != null ? [single] : null;
}

function parseCreatedByUserId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as { createdByUserId?: unknown }).createdByUserId;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ── siteConstraint enforcement (auth layer; repository verbs untouched) ─────

// True if the constraint permits the requested site. A null constraint = org-
// scoped (all sites in org). A non-null constraint requires an exact match (or
// membership in the constrained array), and a site-constrained key may not reach
// a non-site-scoped resource (null site).
export function siteConstraintAllows(
  constraint: number | readonly number[] | null,
  requestedSiteId: number | null,
): boolean {
  if (constraint == null) return true;
  if (Array.isArray(constraint)) {
    if (constraint.length === 0) return true;
    return requestedSiteId != null && constraint.includes(requestedSiteId);
  }
  return requestedSiteId != null && constraint === requestedSiteId;
}

export class InvalidAuthPathnameError extends Error {
  readonly code = 'bad_request' as const;
  readonly httpStatus = 400 as const;

  constructor(message = 'Malformed request path.') {
    super(message);
    this.name = 'InvalidAuthPathnameError';
  }
}

function extractRawPathname(rawUrl: string): string {
  const queryIdx = rawUrl.indexOf('?');
  const hashIdx = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  const withoutQuery = rawUrl.slice(0, end);

  const schemeEnd = withoutQuery.indexOf('://');
  if (schemeEnd !== -1) {
    const pathStart = withoutQuery.indexOf('/', schemeEnd + 3);
    return pathStart === -1 ? '/' : withoutQuery.slice(pathStart);
  }
  if (!withoutQuery) return '/';
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
}

// Shared pathname normalizer for auth/tenant boundaries (withAuth,
// withAuthOrToken, share-link-auth). Decodes percent-encoding, collapses
// repeated slashes, and lowercases so case/encoding variants cannot slip past
// regex checks. Throws InvalidAuthPathnameError on malformed encoding, NUL
// bytes, encoded path separators, or `..` traversal (never silently returns null).
export function normalizeAuthPathname(rawUrl: string): string {
  const rawPathname = extractRawPathname(rawUrl);
  if (/\0|%00|%2f|%5c|\\/i.test(rawPathname)) {
    throw new InvalidAuthPathnameError('Malformed request path.');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    throw new InvalidAuthPathnameError('Malformed percent-encoding in request path.');
  }
  const collapsed = decoded.replace(/\/+/g, '/');
  if (collapsed.split('/').some((seg) => seg === '..')) {
    throw new InvalidAuthPathnameError('Path traversal segment is not allowed.');
  }
  return collapsed.toLowerCase();
}

export type RequestSiteTarget =
  | { kind: 'none' }
  | { kind: 'site'; siteId: number }
  | { kind: 'invalid_path'; message: string }
  | { kind: 'invalid_site_id'; message: string };

// Resolve the site target a request points at, failing closed on malformed
// paths and non-positive/non-integer site identifiers on site-scoped routes.
export function resolveRequestSiteTarget(req: any): RequestSiteTarget {
  const params = req?.params ?? {};
  const query = req?.query ?? {};
  let path: string;
  try {
    path = normalizeAuthPathname(String(req?.url ?? ''));
  } catch (err) {
    if (err instanceof InvalidAuthPathnameError) {
      return { kind: 'invalid_path', message: err.message };
    }
    throw err;
  }

  const siteMatch = /^\/api\/sites\/([^/]+)(?:\/|$)/.exec(path);
  if (siteMatch) {
    const siteId = toSiteId(params.id ?? query.id ?? siteMatch[1]);
    if (siteId == null) {
      return { kind: 'invalid_site_id', message: 'Site id must be a positive integer.' };
    }
    return { kind: 'site', siteId };
  }

  const analyticsMatch = /^\/api\/analytics\/([^/]+)(?:\/|$)/.exec(path);
  if (analyticsMatch) {
    const siteId = toSiteId(params.siteId ?? query.siteId ?? analyticsMatch[1]);
    if (siteId == null) {
      return { kind: 'invalid_site_id', message: 'Site id must be a positive integer.' };
    }
    return { kind: 'site', siteId };
  }

  // The portfolio collection is the only Integration Control Plane route that
  // accepts a site filter. Keep the contract canonical (site_id) and do not
  // infer a site from provider Doctor routes: those are workspace-scoped, so a
  // site-constrained key must be rejected rather than widened to a workspace
  // read when a query parameter is appended.
  if (/^\/api\/integrations\/?$/.test(path)) {
    if (query.site_id !== undefined && query.site_id !== '') {
      const siteId = toSiteId(query.site_id);
      if (siteId == null) {
        return { kind: 'invalid_site_id', message: 'Site id must be a positive integer.' };
      }
      return { kind: 'site', siteId };
    }
    return { kind: 'none' };
  }

  // Defense-in-depth: if a route carries a router-extracted `siteId` param
  // outside the explicit path patterns above, still enforce site scoping.
  if (params.siteId !== undefined && params.siteId !== '') {
    const siteId = toSiteId(params.siteId);
    if (siteId == null) {
      return { kind: 'invalid_site_id', message: 'Site id must be a positive integer.' };
    }
    return { kind: 'site', siteId };
  }

  return { kind: 'none' };
}

// Extract the site id a per-site request targets, or null if the request isn't
// site-scoped. Path-aware so the generic `id` param (directories/$id etc.) is
// not mistaken for a site id. Throws InvalidAuthPathnameError on malformed
// paths instead of silently returning null.
export function extractSiteIdFromRequest(req: any): number | null {
  const target = resolveRequestSiteTarget(req);
  if (target.kind === 'invalid_path') {
    throw new InvalidAuthPathnameError(target.message);
  }
  return target.kind === 'site' ? target.siteId : null;
}

function toSiteId(v: unknown): number | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}
