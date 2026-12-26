import { sha256Hex } from './crypto';
import { MCP_CONNECTOR_PATH, type McpOAuthResolution, type VerifyMcpOAuthTokenDeps } from './types';

function escapeQuotedHeaderValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

export function normalizeResourceUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

export function buildWwwAuthenticateHeader(
  origin: string,
  opts?: {
    resourcePath?: string;
    error?: string;
    errorDescription?: string;
    scope?: string;
  },
): string {
  const baseOrigin = normalizeOrigin(origin);
  const rawPath = opts?.resourcePath ?? MCP_CONNECTOR_PATH;
  const normalizedPath =
    rawPath === '' || rawPath === '/'
      ? ''
      : rawPath.startsWith('/')
        ? rawPath.replace(/\/+$/, '')
        : `/${rawPath.replace(/\/+$/, '')}`;
  const resourceMetadataUrl = `${baseOrigin}/.well-known/oauth-protected-resource${normalizedPath}`;

  const parts: string[] = [`resource_metadata="${escapeQuotedHeaderValue(resourceMetadataUrl)}"`];
  if (opts?.error) {
    parts.push(`error="${escapeQuotedHeaderValue(opts.error)}"`);
  }
  if (opts?.errorDescription) {
    parts.push(`error_description="${escapeQuotedHeaderValue(opts.errorDescription)}"`);
  }
  if (opts?.scope) {
    parts.push(`scope="${escapeQuotedHeaderValue(opts.scope)}"`);
  }
  return `Bearer ${parts.join(', ')}`;
}

export function extractBearerToken(
  authHeaderOrRequest: string | Request | null | undefined,
): string | null {
  if (!authHeaderOrRequest) {
    return null;
  }
  const rawHeader =
    typeof authHeaderOrRequest === 'string'
      ? authHeaderOrRequest
      : authHeaderOrRequest.headers.get('authorization');
  if (!rawHeader) {
    return null;
  }
  const match = rawHeader.match(/^Bearer\s+([^\s]+)\s*$/i);
  const token = match?.[1];
  return token && token.length > 0 ? token : null;
}

export function parseScopeList(scopeString: string): string[] {
  return scopeString
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Role -> write/manage permission ceiling matching `scopeCeilingForRole` in `lib/auth.ts`. */
export function roleAllowsWrite(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

/** True when any requested/granted OAuth scope requires workspace owner/admin role. */
export function scopesRequireWorkspaceAdmin(scopes: readonly string[]): boolean {
  return scopes.includes('arcops:write') || scopes.includes('arcops:manage');
}

/** Map OAuth scopes onto Arcops's read/write scope ladder. Never escalates to `send`. */
export function scopesToArcopsScope(scopes: readonly string[]): 'read' | 'write' {
  if (scopes.includes('arcops:write')) return 'write';
  return 'read';
}

export async function verifyMcpOAuthAccessToken(
  authHeaderOrRequest: string | Request | null | undefined,
  deps: VerifyMcpOAuthTokenDeps,
): Promise<McpOAuthResolution> {
  const origin = normalizeOrigin(deps.origin);
  const resourcePath = deps.resourcePath ?? MCP_CONNECTOR_PATH;
  const expectedResource = normalizeResourceUrl(
    deps.expectedResource ?? `${origin}${resourcePath}`,
  );
  const enforceResource = deps.enforceResource ?? true;

  const rawToken = extractBearerToken(authHeaderOrRequest);
  if (!rawToken) {
    return {
      ok: false,
      status: 401,
      error: 'invalid_token',
      errorDescription: 'Missing Bearer access token',
      wwwAuthenticate: buildWwwAuthenticateHeader(origin, { resourcePath }),
    };
  }

  const now = deps.now ? deps.now() : new Date();
  const tokenHash = sha256Hex(rawToken);
  const record = await deps.repository.findActiveTokenByHash(tokenHash, now);
  if (!record) {
    return {
      ok: false,
      status: 401,
      error: 'invalid_token',
      errorDescription: 'Access token is invalid, expired, or revoked',
      wwwAuthenticate: buildWwwAuthenticateHeader(origin, {
        resourcePath,
        error: 'invalid_token',
        errorDescription: 'Access token is invalid, expired, or revoked',
      }),
    };
  }

  // RFC 8707: strict audience validation on resource endpoints.
  if (enforceResource) {
    const tokenResource = normalizeResourceUrl(record.resource);
    if (!tokenResource || tokenResource !== expectedResource) {
      return {
        ok: false,
        status: 401,
        error: 'invalid_token',
        errorDescription: 'Access token audience does not match this resource',
        wwwAuthenticate: buildWwwAuthenticateHeader(origin, {
          resourcePath,
          error: 'invalid_token',
          errorDescription: 'Access token audience does not match this resource',
        }),
      };
    }
  }

  let effectiveScopes = parseScopeList(record.scope);
  let resolvedRole: string | null = null;
  if (deps.resolveOrgRole) {
    const role = await deps.resolveOrgRole(record.userId, record.orgId);
    if (!role) {
      return {
        ok: false,
        status: 401,
        error: 'invalid_token',
        errorDescription: 'Workspace membership is no longer active',
        wwwAuthenticate: buildWwwAuthenticateHeader(origin, {
          resourcePath,
          error: 'invalid_token',
          errorDescription: 'Workspace membership is no longer active',
        }),
      };
    }
    resolvedRole = role;
    if (!roleAllowsWrite(role)) {
      effectiveScopes = effectiveScopes.filter(
        (s) => s !== 'arcops:write' && s !== 'arcops:manage',
      );
    }
  } else if (deps.verifyOrgMembership) {
    const memberOk = await deps.verifyOrgMembership(record.userId, record.orgId);
    if (!memberOk) {
      return {
        ok: false,
        status: 401,
        error: 'invalid_token',
        errorDescription: 'Workspace membership is no longer active',
        wwwAuthenticate: buildWwwAuthenticateHeader(origin, {
          resourcePath,
          error: 'invalid_token',
          errorDescription: 'Workspace membership is no longer active',
        }),
      };
    }
  }

  const requiredScopes = deps.requiredScopes ?? [];
  if (requiredScopes.length > 0) {
    const grantedSet = new Set(effectiveScopes);
    const missing = requiredScopes.filter((s) => !grantedSet.has(s));
    if (missing.length > 0) {
      const requiredStr = requiredScopes.join(' ');
      return {
        ok: false,
        status: 403,
        error: 'insufficient_scope',
        errorDescription: `Missing required scope: ${missing.join(' ')}`,
        wwwAuthenticate: buildWwwAuthenticateHeader(origin, {
          resourcePath,
          error: 'insufficient_scope',
          errorDescription: `Missing required scope: ${missing.join(' ')}`,
          scope: requiredStr,
        }),
      };
    }
  }

  const userMeta = deps.resolveUserMeta
    ? await deps.resolveUserMeta(record.userId)
    : { legacyUserId: null, email: null };

  return {
    ok: true,
    orgId: record.orgId,
    baUserId: record.userId,
    legacyUserId: userMeta.legacyUserId,
    email: userMeta.email,
    clientId: record.clientId,
    tokenId: record.id ?? record.tokenHash,
    orgRole: resolvedRole,
    scopes: effectiveScopes,
    scope: scopesToArcopsScope(effectiveScopes),
    resource: record.resource,
    expiresAt: record.expiresAt,
  };
}
