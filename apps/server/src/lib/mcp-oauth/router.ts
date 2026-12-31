import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constantTimeEqual, generateClientSecret, generateOpaqueToken, sha256Hex } from './crypto';
import {
  isLoopbackHostname,
  isValidCodeChallenge,
  isValidCodeVerifier,
  redirectUriMatches,
  validateRedirectUriForRegistration,
  verifyPkceS256,
} from './pkce';
import {
  MCP_CONNECTOR_PATH,
  type McpOAuthClientRecord,
  type McpOAuthConsentContext,
  type McpOAuthResolution,
  type McpOAuthRouter,
  type McpOAuthRouterConfig,
  type VerifyMcpOAuthTokenDeps,
} from './types';
import {
  normalizeResourceUrl,
  parseScopeList,
  roleAllowsWrite,
  scopesRequireWorkspaceAdmin,
  verifyMcpOAuthAccessToken,
} from './verify';

const SUPPORTED_AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic']);
const PRM_PREFIX = '/.well-known/oauth-protected-resource';

export const CONSENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://127.0.0.1:* http://localhost:* http://[::1]:* cursor:; frame-ancestors 'none'";

function derivePublicClientId(params: {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  scope: string;
}): string {
  const canonical = JSON.stringify({
    v: 1,
    tokenEndpointAuthMethod: 'none',
    clientName: params.clientName,
    redirectUris: [...new Set(params.redirectUris)].sort(),
    grantTypes: [...new Set(params.grantTypes)].sort(),
    responseTypes: [...new Set(params.responseTypes)].sort(),
    scope: [...new Set(parseScopeList(params.scope))].sort().join(' '),
  });
  const bytes = Buffer.from(createHash('sha256').update(canonical).digest().subarray(0, 16));
  // Format as RFC 4122 UUID v5 (deterministic hash-based UUID)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeIssuerUrl(rawIssuer: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawIssuer);
  } catch {
    throw new Error(`Invalid OAuth issuerUrl: ${rawIssuer}`);
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))
  ) {
    throw new Error(`OAuth issuerUrl must use https or loopback http: ${rawIssuer}`);
  }
  return parsed.origin;
}

function withCorsHeaders(headers: HeadersInit, corsEnabled: boolean): Headers {
  const result = new Headers(headers);
  if (corsEnabled) {
    result.set('access-control-allow-origin', '*');
    result.set('access-control-allow-methods', 'GET, POST, HEAD, OPTIONS');
    result.set('access-control-allow-headers', 'Content-Type, Authorization');
  }
  return result;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsEnabled: boolean,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = withCorsHeaders(
    {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
    corsEnabled,
  );
  return new Response(JSON.stringify(body), { status, headers });
}

function oauthErrorJson(
  error: string,
  errorDescription: string,
  status: number,
  corsEnabled: boolean,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error, error_description: errorDescription }, status, corsEnabled, {
    'cache-control': 'no-store',
    pragma: 'no-cache',
    ...extraHeaders,
  });
}

function redirectError(
  redirectUri: string,
  error: string,
  description: string,
  state: string | null,
  iss?: string,
): Response {
  const target = new URL(redirectUri);
  target.searchParams.set('error', error);
  target.searchParams.set('error_description', description);
  if (state !== null) {
    target.searchParams.set('state', state);
  }
  if (iss) {
    target.searchParams.set('iss', iss);
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: target.toString(),
      'cache-control': 'no-store',
    },
  });
}

export function renderArcopsConsentPage(ctx: McpOAuthConsentContext): Response {
  const hidden = Object.entries(ctx.hiddenParams)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
    .join('\n');

  let redirectLabel = '';
  try {
    const parsed = new URL(ctx.hiddenParams.redirect_uri ?? '');
    redirectLabel = parsed.protocol === 'cursor:' ? 'cursor://' : parsed.host;
  } catch {
    redirectLabel = '';
  }

  const singleOrg = ctx.orgs.length === 1 ? ctx.orgs[0] : null;
  const workspaceSection = singleOrg
    ? `<input type="hidden" name="org_id" value="${escapeHtml(singleOrg.orgId)}" />
       <p class="workspace">Workspace: <strong>${escapeHtml(singleOrg.name)}</strong></p>`
    : `<div class="field">
         <label for="org_id">Workspace</label>
         <select id="org_id" name="org_id" required>
           ${ctx.orgs
             .map(
               (org) =>
                 `<option value="${escapeHtml(org.orgId)}"${org.orgId === ctx.selectedOrgId ? ' selected' : ''}>${escapeHtml(org.name)} (${escapeHtml(org.slug)})</option>`,
             )
             .join('\n')}
         </select>
       </div>`;

  const permissions: string[] = [];
  if (ctx.scopes.includes('arcops:read')) {
    permissions.push(
      'Read product traffic, search and AI Search (GEO) health, growth attribution, verified revenue summaries, integration health, ops issues, tracking snippets, and support threads',
    );
  }
  if (ctx.scopes.includes('arcops:write')) {
    permissions.push(
      'Create, edit, or discard pending support reply drafts (never approves or sends outbound messages), save safety-checked social post drafts (never publishes), log operational issues, and add product memory rules',
    );
  }
  if (ctx.scopes.includes('arcops:manage')) {
    permissions.push(
      'Register new products and list or create read-only report share links (workspace owner or admin only)',
    );
  }
  if (ctx.scopes.includes('email') || ctx.scopes.includes('profile')) {
    permissions.push('See your Arcops account email address and display name');
  }
  if (permissions.length === 0) {
    permissions.push('Verify your Arcops account identity');
  }

  const permissionItems = permissions.map((item) => `<li>${escapeHtml(item)}</li>`).join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>Connect to Arcops</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f8f8f7; color: #161614; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 16px; }
  main { width: min(440px, 100%); background: #ffffff; border: 1px solid #e5e5e0; border-radius: 12px; padding: 28px; }
  h1 { font-size: 20px; line-height: 1.3; margin: 0 0 6px; font-weight: 600; }
  p { margin: 0 0 14px; color: #4c4c47; }
  .meta { font-size: 13px; color: #6c6c66; }
  .workspace { font-size: 14px; color: #161614; background: #f4f4f1; border: 1px solid #e5e5e0; border-radius: 8px; padding: 10px 12px; }
  .field { margin: 0 0 16px; }
  label { display: block; font-size: 13px; font-weight: 500; color: #161614; margin-bottom: 6px; }
  select { width: 100%; height: 40px; border-radius: 8px; border: 1px solid #d4d4ce; background: #fff; color: #161614; padding: 0 10px; font: inherit; }
  ul { margin: 0 0 20px; padding-left: 18px; color: #161614; }
  li { margin-bottom: 6px; }
  .note { font-size: 12px; color: #6c6c66; margin-bottom: 18px; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; height: 40px; border-radius: 8px; border: 1px solid #d4d4ce; background: #ffffff; color: #161614; font: inherit; cursor: pointer; }
  button[value="approve"] { background: #161614; border-color: #161614; color: #ffffff; font-weight: 600; }
</style>
</head>
<body>
<main>
  <h1>Connect ${escapeHtml(ctx.client.clientName)} to Arcops</h1>
  <p class="meta">Signed in as ${escapeHtml(ctx.user.email ?? 'your Arcops account')}${redirectLabel ? ` &middot; returns to ${escapeHtml(redirectLabel)}` : ''}</p>
  <p>This client is requesting permission to:</p>
  <ul>${permissionItems}</ul>
  <p class="note">External AI clients cannot send customer emails or messages directly. Drafts always wait for human approval.</p>
  <form method="POST" action="${escapeHtml(ctx.actionUrl)}">
    ${hidden}
    ${workspaceSection}
    <div class="actions">
      <button type="submit" name="decision" value="deny">Cancel</button>
      <button type="submit" name="decision" value="approve">Allow</button>
    </div>
  </form>
</main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'content-security-policy': CONSENT_CSP,
      // Keep same-origin (not no-referrer) so the consent POST sends Origin=<issuer>
      // and passes our same-origin CSRF check.
      'referrer-policy': 'same-origin',
    },
  });
}

function parseBasicAuthHeader(headerValue: string | null): {
  clientId: string;
  clientSecret: string;
} | null {
  if (!headerValue) {
    return null;
  }
  const match = headerValue.match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  const encoded = match?.[1];
  if (!encoded) {
    return null;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colonIdx = decoded.indexOf(':');
  if (colonIdx <= 0) {
    return null;
  }
  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, colonIdx)),
      clientSecret: decodeURIComponent(decoded.slice(colonIdx + 1)),
    };
  } catch {
    return null;
  }
}

async function parseFormOrJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  const raw = await request.text();
  if (contentType.includes('application/json')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (
    contentType.includes('application/x-www-form-urlencoded') ||
    (!raw.trimStart().startsWith('{') && raw.includes('='))
  ) {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      const prior = out[k];
      out[k] = prior === undefined ? v : Array.isArray(prior) ? [...prior, v] : [prior, v];
    }
    return out;
  }
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createMcpOAuthRouter(config: McpOAuthRouterConfig): McpOAuthRouter {
  const issuer = normalizeIssuerUrl(config.issuerUrl);
  const corsEnabled = config.cors ?? true;
  const scopesSupported = [...config.scopesSupported];
  const supportedScopeSet = new Set(scopesSupported);
  const defaultScope = config.defaultScope ?? scopesSupported.join(' ');
  const accessTokenTtlSec = config.accessTokenTtlSec ?? 3600;
  const refreshTokenTtlSec = config.refreshTokenTtlSec ?? 2592000;
  const codeTtlSec = config.codeTtlSec ?? 300;
  const consentMode = config.consentMode ?? 'prompt';
  const loginUrl = config.loginUrl ?? `${issuer}/login`;
  const defaultResourceUrl = normalizeResourceUrl(
    config.resourceUrl ?? `${issuer}${MCP_CONNECTOR_PATH}`,
  );
  const resourcePath =
    new URL(defaultResourceUrl).pathname.replace(/\/+$/, '') || MCP_CONNECTOR_PATH;

  const getNow = (): Date => (config.now ? config.now() : new Date());
  const issResponse = config.authorizationResponseIss ?? true;
  const redirectErr = (uri: string, error: string, description: string, state: string | null) =>
    redirectError(uri, error, description, state, issResponse ? issuer : undefined);

  const alwaysGranted = new Set(config.alwaysGrantedScopes ?? ['arcops:read']);
  const openScopes = new Set([
    ...alwaysGranted,
    ...(config.oidc ? ['openid', 'email', 'profile'] : []),
  ]);
  const withAlwaysGranted = (scope: string) =>
    [...new Set([...parseScopeList(scope), ...alwaysGranted])].join(' ');

  const configuredResources = config.resourceIndicators ?? [defaultResourceUrl];
  const resourceIndicators = new Set(configuredResources.map(normalizeResourceUrl));
  const isAcceptedResource = (value: string | null | undefined) =>
    !value || resourceIndicators.size === 0 || resourceIndicators.has(normalizeResourceUrl(value));

  const resourceList = (value: unknown): string[] | null => {
    if (value === undefined) return [];
    if (typeof value === 'string') return [value];
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      return value as string[];
    }
    return null;
  };

  const checkResources = (
    values: string[] | null,
  ): { ok: true; resource: string | null } | { ok: false; reason: string } => {
    if (values === null || values.some((v) => v.trim().length === 0)) {
      return { ok: false, reason: 'resource must be a non-empty string' };
    }
    const distinct = [...new Set(values.map(normalizeResourceUrl))];
    if (distinct.length > 1) {
      return { ok: false, reason: 'Only one resource may be requested' };
    }
    const resource = distinct[0] ?? null;
    return isAcceptedResource(resource)
      ? { ok: true, resource }
      : { ok: false, reason: 'Unknown resource' };
  };

  const oidc = config.oidc;
  const AUTH_AFTER_TTL_MS = 15 * 60 * 1000;
  const authAfterMac = (ms: string, clientId: string, redirectUri: string) =>
    config.freshnessSecret
      ? createHmac('sha256', config.freshnessSecret)
          .update(`auth_after|${ms}|${clientId}|${redirectUri}`)
          .digest('base64url')
      : null;
  const mintAuthAfter = (ms: number, clientId: string, redirectUri: string) => {
    const mac = authAfterMac(String(ms), clientId, redirectUri);
    return mac ? `${ms}.${mac}` : null;
  };
  const readAuthAfter = (
    raw: string | null,
    clientId: string,
    redirectUri: string,
    nowMs: number,
  ): number | null => {
    const match = raw?.match(/^(\d{1,15})\.([A-Za-z0-9_-]{43})$/);
    if (!match) return null;
    const expected = authAfterMac(match[1]!, clientId, redirectUri);
    if (!expected) return null;
    const a = Buffer.from(match[2]!);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const ms = Number(match[1]);
    return ms <= nowMs && nowMs - ms <= AUTH_AFTER_TTL_MS ? ms : null;
  };

  async function checkRateLimit(
    bucket: 'register' | 'token' | 'authorize',
    request: Request,
  ): Promise<Response | null> {
    if (!config.rateLimiter) return null;
    const allowed = await config.rateLimiter.check(bucket, request);
    if (!allowed) {
      return oauthErrorJson('temporarily_unavailable', 'Rate limit exceeded', 429, corsEnabled);
    }
    return null;
  }

  function handleProtectedResourceMetadata(pathname: string, method: string): Response {
    const suffix = pathname.slice(PRM_PREFIX.length).replace(/\/+$/, '');
    if (suffix !== '' && suffix !== resourcePath) {
      return jsonResponse({ error: 'not_found' }, 404, corsEnabled);
    }
    const headers = withCorsHeaders(
      {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
      corsEnabled,
    );
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    return new Response(
      JSON.stringify({
        resource: defaultResourceUrl,
        authorization_servers: [issuer],
        scopes_supported: scopesSupported,
        bearer_methods_supported: ['header'],
        ...(config.resourceName ? { resource_name: config.resourceName } : {}),
      }),
      { status: 200, headers },
    );
  }

  function handleAuthorizationServerMetadata(method: string): Response {
    const headers = withCorsHeaders(
      {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
      corsEnabled,
    );
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    return new Response(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'none',
          'client_secret_post',
          'client_secret_basic',
        ],
        scopes_supported: scopesSupported,
        ...(issResponse ? { authorization_response_iss_parameter_supported: true } : {}),
        ...(oidc
          ? {
              userinfo_endpoint: `${issuer}/oauth/userinfo`,
              jwks_uri: `${issuer}/.well-known/jwks.json`,
              subject_types_supported: ['public'],
              id_token_signing_alg_values_supported: [oidc.signingAlg],
              claims_supported: [
                'iss',
                'sub',
                'aud',
                'exp',
                'iat',
                'auth_time',
                'nonce',
                'email',
                'email_verified',
                'name',
              ],
            }
          : {}),
      }),
      { status: 200, headers },
    );
  }

  async function buildIdToken(
    userId: string,
    clientId: string,
    scope: string,
    nonce: string | null,
    now: Date,
    authTime: Date | null,
  ): Promise<string> {
    if (!oidc) throw new Error('OIDC is not configured');
    const scopes = parseScopeList(scope);
    const iat = Math.floor(now.getTime() / 1000);
    const userClaims = (await oidc.getUserClaims(userId, scopes)) ?? {};
    const { sub: _ignored, ...extra } = userClaims;
    return oidc.signIdToken({
      ...extra,
      iss: issuer,
      sub: userId,
      aud: clientId,
      iat,
      auth_time: authTime ? Math.floor(authTime.getTime() / 1000) : iat,
      exp: iat + (oidc.idTokenTtlSec ?? 3600),
      ...(nonce ? { nonce } : {}),
    });
  }

  async function handleUserinfo(request: Request): Promise<Response> {
    if (!oidc) return jsonResponse({ error: 'not_found' }, 404, corsEnabled);
    const verified = await verifyMcpOAuthAccessToken(request, {
      repository: config.repository,
      origin: issuer,
      resourcePath,
      requiredScopes: ['openid'],
      enforceResource: false,
      verifyOrgMembership: config.verifyOrgMembership,
      now: config.now,
    });
    if (!verified.ok) {
      return jsonResponse(
        { error: verified.error, error_description: verified.errorDescription },
        verified.status,
        corsEnabled,
        { 'www-authenticate': verified.wwwAuthenticate, 'cache-control': 'no-store' },
      );
    }
    const claims = (await oidc.getUserClaims(verified.baUserId, verified.scopes)) ?? {};
    return jsonResponse({ ...claims, sub: verified.baUserId }, 200, corsEnabled, {
      'cache-control': 'no-store',
    });
  }

  async function handleJwks(): Promise<Response> {
    if (!oidc) return jsonResponse({ error: 'not_found' }, 404, corsEnabled);
    return jsonResponse(await oidc.getJwks(), 200, corsEnabled, {
      'cache-control': 'public, max-age=300',
    });
  }

  async function handleRegister(request: Request): Promise<Response> {
    const limited = await checkRateLimit('register', request);
    if (limited) return limited;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return oauthErrorJson(
        'invalid_client_metadata',
        'Request body must be valid JSON',
        400,
        corsEnabled,
      );
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthErrorJson(
        'invalid_client_metadata',
        'Client metadata must be a JSON object',
        400,
        corsEnabled,
      );
    }
    const input = body as Record<string, unknown>;

    const rawRedirects = input.redirect_uris;
    if (!Array.isArray(rawRedirects) || rawRedirects.length === 0) {
      return oauthErrorJson(
        'invalid_redirect_uri',
        'redirect_uris must be a non-empty array',
        400,
        corsEnabled,
      );
    }
    const redirectUris: string[] = [];
    for (const rawUri of rawRedirects) {
      if (typeof rawUri !== 'string') {
        return oauthErrorJson(
          'invalid_redirect_uri',
          'Each redirect URI must be a string',
          400,
          corsEnabled,
        );
      }
      const checked = validateRedirectUriForRegistration(rawUri);
      if (!checked.valid) {
        return oauthErrorJson('invalid_redirect_uri', checked.reason, 400, corsEnabled);
      }
      redirectUris.push(rawUri);
    }

    const authMethod =
      typeof input.token_endpoint_auth_method === 'string' &&
      input.token_endpoint_auth_method.trim().length > 0
        ? input.token_endpoint_auth_method.trim()
        : 'none';
    if (!SUPPORTED_AUTH_METHODS.has(authMethod)) {
      return oauthErrorJson(
        'invalid_client_metadata',
        `Unsupported token_endpoint_auth_method: ${authMethod}`,
        400,
        corsEnabled,
      );
    }

    const grantTypes =
      Array.isArray(input.grant_types) && input.grant_types.length > 0
        ? input.grant_types.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
        : ['authorization_code', 'refresh_token'];
    if (grantTypes.length === 0) {
      return oauthErrorJson(
        'invalid_client_metadata',
        'grant_types cannot be empty',
        400,
        corsEnabled,
      );
    }

    const responseTypes =
      Array.isArray(input.response_types) && input.response_types.length > 0
        ? input.response_types.filter(
            (r): r is string => typeof r === 'string' && r.trim().length > 0,
          )
        : ['code'];
    if (!responseTypes.includes('code')) {
      return oauthErrorJson(
        'invalid_client_metadata',
        'response_types must include code',
        400,
        corsEnabled,
      );
    }

    const clientName =
      typeof input.client_name === 'string' && input.client_name.trim().length > 0
        ? input.client_name.trim().slice(0, 160)
        : 'MCP Client';

    const requestedScope =
      typeof input.scope === 'string' && input.scope.trim().length > 0
        ? input.scope.trim()
        : defaultScope;
    const scopeTokens = parseScopeList(requestedScope);
    for (const s of scopeTokens) {
      if (supportedScopeSet.size > 0 && !supportedScopeSet.has(s)) {
        return oauthErrorJson(
          'invalid_client_metadata',
          `Unsupported scope: ${s}`,
          400,
          corsEnabled,
        );
      }
    }

    const joinedScope = scopeTokens.join(' ');
    const isPublicClient = authMethod === 'none';
    const clientId = isPublicClient
      ? derivePublicClientId({
          clientName,
          redirectUris,
          grantTypes,
          responseTypes,
          scope: joinedScope,
        })
      : randomUUID();
    const rawSecret = isPublicClient ? null : generateClientSecret(32);
    const clientSecretHash = rawSecret ? sha256Hex(rawSecret) : null;
    const now = getNow();

    let saved: McpOAuthClientRecord | null = isPublicClient
      ? await config.repository.getClientById(clientId)
      : null;
    if (!saved) {
      saved = await config.repository.createClient({
        clientId,
        clientSecretHash,
        clientName,
        redirectUris,
        grantTypes,
        responseTypes,
        scope: joinedScope,
        tokenEndpointAuthMethod: authMethod,
        createdAt: now,
      });
    }

    return jsonResponse(
      {
        client_id: saved.clientId,
        ...(rawSecret ? { client_secret: rawSecret } : {}),
        client_id_issued_at: Math.floor((saved.createdAt ?? now).getTime() / 1000),
        ...(rawSecret ? { client_secret_expires_at: 0 } : {}),
        client_name: saved.clientName,
        redirect_uris: saved.redirectUris,
        grant_types: saved.grantTypes,
        response_types: saved.responseTypes,
        scope: saved.scope,
        token_endpoint_auth_method: saved.tokenEndpointAuthMethod,
      },
      201,
      corsEnabled,
      {
        'cache-control': 'no-store',
        pragma: 'no-cache',
      },
    );
  }

  async function handleAuthorize(request: Request, url: URL): Promise<Response> {
    const limited = await checkRateLimit('authorize', request);
    if (limited) return limited;

    if (request.method === 'POST' && config.enforceSameOriginConsent !== false) {
      const origin = request.headers.get('origin');
      if (!origin || origin !== issuer) {
        return oauthErrorJson(
          'invalid_request',
          'Cross-origin consent is not allowed',
          403,
          corsEnabled,
        );
      }
    }

    let params: URLSearchParams;
    let postDecision: string | null = null;
    let postOrgId: string | null = null;
    let resourceValues: string[] | null = [...url.searchParams.getAll('resource')];

    if (request.method === 'POST') {
      const parsedBody = await parseFormOrJsonBody(request);
      if (!parsedBody) {
        return oauthErrorJson(
          'invalid_request',
          'Invalid authorization request body',
          400,
          corsEnabled,
        );
      }
      params = new URLSearchParams(url.searchParams);
      for (const [k, v] of Object.entries(parsedBody)) {
        if (typeof v === 'string') {
          params.set(k, v);
        }
      }
      const bodyResources = resourceList(parsedBody.resource);
      resourceValues = bodyResources === null ? null : [...resourceValues, ...bodyResources];
      postDecision = typeof parsedBody.decision === 'string' ? parsedBody.decision : null;
      postOrgId =
        typeof parsedBody.org_id === 'string' && parsedBody.org_id.trim().length > 0
          ? parsedBody.org_id.trim()
          : null;
    } else {
      params = url.searchParams;
    }

    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const state = params.get('state');

    // Phase 1: pre-redirect validation (never redirect to untrusted redirect_uri)
    if (!clientId) {
      return oauthErrorJson('invalid_request', 'Missing client_id', 400, corsEnabled);
    }
    const client = await config.repository.getClientById(clientId);
    if (!client) {
      return oauthErrorJson('invalid_client', 'Unknown client_id', 400, corsEnabled);
    }
    if (!redirectUri || !redirectUriMatches(redirectUri, client.redirectUris)) {
      return oauthErrorJson(
        'invalid_redirect_uri',
        'Invalid or unregistered redirect_uri',
        400,
        corsEnabled,
      );
    }

    // Phase 2: post-redirect validation (all errors carry RFC 9207 `iss`)
    const responseType = params.get('response_type');
    if (responseType !== 'code') {
      return redirectErr(
        redirectUri,
        'unsupported_response_type',
        'response_type must be code',
        state,
      );
    }

    const codeChallengeMethod = params.get('code_challenge_method');
    const codeChallenge = params.get('code_challenge') ?? '';
    if (codeChallengeMethod !== 'S256') {
      return redirectErr(
        redirectUri,
        'invalid_request',
        'PKCE code_challenge_method=S256 is required',
        state,
      );
    }
    if (!isValidCodeChallenge(codeChallenge)) {
      return redirectErr(redirectUri, 'invalid_request', 'Invalid PKCE code_challenge', state);
    }

    const requestedScopeRaw = params.get('scope');
    const clientAllowedScopes = new Set(parseScopeList(client.scope));
    const effectiveScopeStr =
      requestedScopeRaw && requestedScopeRaw.trim().length > 0
        ? requestedScopeRaw.trim()
        : client.scope || defaultScope;
    const requestedScopes = [...new Set([...parseScopeList(effectiveScopeStr), ...alwaysGranted])];
    for (const s of requestedScopes) {
      if (openScopes.has(s) && (supportedScopeSet.size === 0 || supportedScopeSet.has(s))) {
        continue;
      }
      const allowedByServer = supportedScopeSet.size === 0 || supportedScopeSet.has(s);
      const allowedByClient = clientAllowedScopes.size === 0 || clientAllowedScopes.has(s);
      if (!allowedByServer || !allowedByClient) {
        return redirectErr(redirectUri, 'invalid_scope', `Scope is not permitted: ${s}`, state);
      }
    }

    const resourceCheck = checkResources(resourceValues);
    if (!resourceCheck.ok) {
      return redirectErr(redirectUri, 'invalid_target', resourceCheck.reason, state);
    }
    const resourceParam = resourceCheck.resource;

    const promptValues = parseScopeList(params.get('prompt') ?? '');
    if (promptValues.includes('none') && promptValues.includes('login')) {
      return redirectErr(
        redirectUri,
        'invalid_request',
        'prompt cannot combine none and login',
        state,
      );
    }
    const maxAgeRaw = params.get('max_age');
    const maxAgeSec = maxAgeRaw === null ? null : Number(maxAgeRaw);
    if (maxAgeSec !== null && (!Number.isInteger(maxAgeSec) || maxAgeSec < 0)) {
      return redirectErr(
        redirectUri,
        'invalid_request',
        'max_age must be a non-negative integer',
        state,
      );
    }
    const nonceParam = params.get('nonce');
    if (nonceParam !== null && nonceParam.length > 512) {
      return redirectErr(redirectUri, 'invalid_request', 'nonce is too long', state);
    }

    const authenticated = await config.authenticateUser(request);
    const nowMs = getNow().getTime();
    const authAfterRaw = params.get('auth_after');
    const authAfter = readAuthAfter(authAfterRaw, clientId, redirectUri, nowMs);
    const authMs = authenticated?.authTime?.getTime();
    const requiresPromptLogin = promptValues.includes('login');
    const satisfiesMaxAge =
      maxAgeSec === null ||
      (authMs !== undefined &&
        (nowMs - authMs <= maxAgeSec * 1000 || (authAfter !== null && authMs >= authAfter)));
    const satisfiesPromptLogin =
      !requiresPromptLogin || (authMs !== undefined && authAfter !== null && authMs >= authAfter);
    const fresh = satisfiesMaxAge && satisfiesPromptLogin;
    const user = authenticated !== null && fresh ? authenticated : null;

    if (!user && promptValues.includes('none')) {
      return redirectErr(redirectUri, 'login_required', 'The user is not signed in', state);
    }
    if (!user) {
      const resumeUrl = new URL(url);
      const needsReauthStamp = maxAgeSec !== null || requiresPromptLogin;
      const stamp = needsReauthStamp ? mintAuthAfter(nowMs, clientId, redirectUri) : null;
      if (stamp) resumeUrl.searchParams.set('auth_after', stamp);
      else resumeUrl.searchParams.delete('auth_after');
      const reauth = authenticated !== null;
      if (config.onUnauthenticated) {
        return await config.onUnauthenticated(request, resumeUrl, { reauth });
      }
      const loginTarget = new URL(loginUrl, issuer);
      loginTarget.searchParams.set('returnTo', `${resumeUrl.pathname}${resumeUrl.search}`);
      if (reauth) loginTarget.searchParams.set('reauth', '1');
      return new Response(null, {
        status: 302,
        headers: {
          location: loginTarget.toString(),
          'cache-control': 'no-store',
        },
      });
    }

    const orgs = await config.listUserOrgs(user.userId);
    if (orgs.length === 0) {
      if (config.onNoWorkspace) {
        return await config.onNoWorkspace(request, url);
      }
      return oauthErrorJson(
        'access_denied',
        'Create or join an Arcops workspace before connecting an AI client',
        403,
        corsEnabled,
      );
    }

    const wantsAdminScope = scopesRequireWorkspaceAdmin(requestedScopes);
    const eligibleOrgs = wantsAdminScope ? orgs.filter((o) => roleAllowsWrite(o.role)) : orgs;
    if (eligibleOrgs.length === 0) {
      return redirectErr(
        redirectUri,
        'access_denied',
        'Workspace owner or admin role is required for write or management scopes',
        state,
      );
    }

    const defaultSelectedOrgId =
      (user.activeOrgId && eligibleOrgs.some((o) => o.orgId === user.activeOrgId)
        ? user.activeOrgId
        : eligibleOrgs[0]?.orgId) ?? '';

    if (consentMode === 'prompt') {
      if (request.method === 'GET' && promptValues.includes('none')) {
        return redirectErr(
          redirectUri,
          'consent_required',
          'The user must approve this client',
          state,
        );
      }
      if (request.method === 'GET') {
        const hiddenParams: Record<string, string> = {
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          scope: requestedScopes.join(' '),
        };
        if (state !== null) hiddenParams.state = state;
        if (nonceParam !== null) hiddenParams.nonce = nonceParam;
        if (resourceParam !== null) hiddenParams.resource = resourceParam;
        if (maxAgeRaw !== null) hiddenParams.max_age = maxAgeRaw;
        if (authAfter !== null && authAfterRaw !== null) hiddenParams.auth_after = authAfterRaw;

        const actionUrl = `${issuer}/oauth/authorize`;
        const render = config.renderConsentPage ?? renderArcopsConsentPage;
        return await render({
          client,
          user,
          orgs: eligibleOrgs,
          selectedOrgId: defaultSelectedOrgId,
          scopes: requestedScopes,
          state,
          hiddenParams,
          actionUrl,
        });
      }

      if (postDecision === 'deny') {
        return redirectErr(redirectUri, 'access_denied', 'User denied authorization', state);
      }
      if (postDecision !== 'approve') {
        return oauthErrorJson('invalid_request', 'Missing consent decision', 400, corsEnabled);
      }
    }

    const chosenOrgId =
      postOrgId ?? (eligibleOrgs.length === 1 ? eligibleOrgs[0]!.orgId : defaultSelectedOrgId);
    if (!chosenOrgId) {
      return oauthErrorJson('invalid_request', 'Missing workspace selection', 400, corsEnabled);
    }

    // Always re-verify membership & role ceiling server-side on POST/mint.
    if (config.resolveOrgRole) {
      const liveRole = await config.resolveOrgRole(user.userId, chosenOrgId);
      if (!liveRole) {
        return oauthErrorJson(
          'access_denied',
          'You are not a member of the selected workspace',
          403,
          corsEnabled,
        );
      }
      if (wantsAdminScope && !roleAllowsWrite(liveRole)) {
        return oauthErrorJson(
          'access_denied',
          'Workspace owner or admin role is required for write or management scopes',
          403,
          corsEnabled,
        );
      }
    } else {
      const isMember = await config.verifyOrgMembership(user.userId, chosenOrgId);
      if (!isMember) {
        return oauthErrorJson(
          'access_denied',
          'You are not a member of the selected workspace',
          403,
          corsEnabled,
        );
      }
      const listedOrg = orgs.find((o) => o.orgId === chosenOrgId);
      if (wantsAdminScope && listedOrg && !roleAllowsWrite(listedOrg.role)) {
        return oauthErrorJson(
          'access_denied',
          'Workspace owner or admin role is required for write or management scopes',
          403,
          corsEnabled,
        );
      }
    }

    const now = getNow();
    const rawCode = generateOpaqueToken(32);
    await config.repository.saveAuthorizationCode({
      codeHash: sha256Hex(rawCode),
      clientId: client.clientId,
      userId: user.userId,
      orgId: chosenOrgId,
      redirectUri,
      scope: requestedScopes.join(' '),
      resource: resourceParam,
      codeChallenge,
      codeChallengeMethod: 'S256',
      nonce: nonceParam,
      authTime: user.authTime ?? null,
      expiresAt: new Date(now.getTime() + codeTtlSec * 1000),
      consumedAt: null,
      createdAt: now,
    });

    const callbackUrl = new URL(redirectUri);
    callbackUrl.searchParams.set('code', rawCode);
    if (issResponse) {
      callbackUrl.searchParams.set('iss', issuer);
    }
    if (state !== null) {
      callbackUrl.searchParams.set('state', state);
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: callbackUrl.toString(),
        'cache-control': 'no-store',
      },
    });
  }

  async function authenticateTokenClient(
    request: Request,
    body: Record<string, unknown>,
  ): Promise<{ client: McpOAuthClientRecord } | { error: Response }> {
    const basic = parseBasicAuthHeader(request.headers.get('authorization'));
    const bodyClientId = typeof body.client_id === 'string' ? body.client_id : '';
    const bodyClientSecret = typeof body.client_secret === 'string' ? body.client_secret : '';

    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      return {
        error: oauthErrorJson(
          'invalid_client',
          'Mismatched client_id between Authorization header and body',
          401,
          corsEnabled,
        ),
      };
    }

    const clientId = basic?.clientId ?? bodyClientId;
    const clientSecret = basic?.clientSecret ?? bodyClientSecret;
    if (!clientId) {
      return {
        error: oauthErrorJson('invalid_client', 'Missing client_id', 401, corsEnabled),
      };
    }

    const client = await config.repository.getClientById(clientId);
    if (!client) {
      return {
        error: oauthErrorJson('invalid_client', 'Unknown client_id', 401, corsEnabled),
      };
    }

    if (client.tokenEndpointAuthMethod !== 'none') {
      if (client.tokenEndpointAuthMethod === 'client_secret_basic' && !basic) {
        return {
          error: oauthErrorJson(
            'invalid_client',
            'Client requires HTTP Basic authentication',
            401,
            corsEnabled,
            { 'www-authenticate': 'Basic realm="oauth"' },
          ),
        };
      }
      if (!clientSecret || !client.clientSecretHash) {
        return {
          error: oauthErrorJson('invalid_client', 'Missing client_secret', 401, corsEnabled),
        };
      }
      if (!constantTimeEqual(sha256Hex(clientSecret), client.clientSecretHash)) {
        return {
          error: oauthErrorJson('invalid_client', 'Invalid client credentials', 401, corsEnabled),
        };
      }
    }

    return { client };
  }

  async function handleToken(request: Request): Promise<Response> {
    const limited = await checkRateLimit('token', request);
    if (limited) return limited;

    const body = await parseFormOrJsonBody(request);
    if (!body) {
      return oauthErrorJson('invalid_request', 'Invalid token request body', 400, corsEnabled);
    }

    const clientAuth = await authenticateTokenClient(request, body);
    if ('error' in clientAuth) {
      return clientAuth.error;
    }
    const { client } = clientAuth;
    const grantType = typeof body.grant_type === 'string' ? body.grant_type : '';
    const now = getNow();

    const tokenResource = checkResources(resourceList(body.resource));
    if (!tokenResource.ok) {
      return oauthErrorJson('invalid_target', tokenResource.reason, 400, corsEnabled);
    }

    if (grantType === 'authorization_code') {
      if (!client.grantTypes.includes('authorization_code')) {
        return oauthErrorJson(
          'unauthorized_client',
          'Client is not authorized for authorization_code grant',
          400,
          corsEnabled,
        );
      }
      const code = typeof body.code === 'string' ? body.code : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';

      if (!code || !codeVerifier || !redirectUri) {
        return oauthErrorJson(
          'invalid_request',
          'code, code_verifier, and redirect_uri are required',
          400,
          corsEnabled,
        );
      }
      if (!isValidCodeVerifier(codeVerifier)) {
        return oauthErrorJson(
          'invalid_grant',
          'Invalid PKCE code_verifier format',
          400,
          corsEnabled,
        );
      }

      const codeHash = sha256Hex(code);
      const codeRecord = await config.repository.getAuthorizationCode(codeHash, now);
      if (!codeRecord) {
        return oauthErrorJson(
          'invalid_grant',
          'Authorization code is invalid, expired, or already used',
          400,
          corsEnabled,
        );
      }
      if (codeRecord.clientId !== client.clientId) {
        return oauthErrorJson(
          'invalid_grant',
          'Authorization code client mismatch',
          400,
          corsEnabled,
        );
      }
      if (codeRecord.redirectUri !== redirectUri) {
        return oauthErrorJson('invalid_grant', 'redirect_uri mismatch', 400, corsEnabled);
      }
      if (!verifyPkceS256(codeVerifier, codeRecord.codeChallenge)) {
        return oauthErrorJson('invalid_grant', 'PKCE verification failed', 400, corsEnabled);
      }

      // RFC 8707: if code was bound to a specific resource, token exchange must not switch it.
      if (
        codeRecord.resource &&
        tokenResource.resource &&
        normalizeResourceUrl(codeRecord.resource) !== normalizeResourceUrl(tokenResource.resource)
      ) {
        return oauthErrorJson(
          'invalid_target',
          'Requested resource does not match authorization code',
          400,
          corsEnabled,
        );
      }

      if (config.resolveOrgRole) {
        const liveRole = await config.resolveOrgRole(codeRecord.userId, codeRecord.orgId);
        if (!liveRole) {
          return oauthErrorJson(
            'invalid_grant',
            'Workspace membership is no longer active',
            400,
            corsEnabled,
          );
        }
        if (
          scopesRequireWorkspaceAdmin(parseScopeList(codeRecord.scope)) &&
          !roleAllowsWrite(liveRole)
        ) {
          return oauthErrorJson(
            'invalid_grant',
            'Workspace role no longer permits granted write or management scopes',
            400,
            corsEnabled,
          );
        }
      } else {
        const memberOk = await config.verifyOrgMembership(codeRecord.userId, codeRecord.orgId);
        if (!memberOk) {
          return oauthErrorJson(
            'invalid_grant',
            'Workspace membership is no longer active',
            400,
            corsEnabled,
          );
        }
      }

      let idToken: string | undefined;
      if (oidc && parseScopeList(codeRecord.scope).includes('openid')) {
        idToken = await buildIdToken(
          codeRecord.userId,
          client.clientId,
          codeRecord.scope,
          codeRecord.nonce ?? null,
          now,
          codeRecord.authTime ?? null,
        );
      }

      const boundResource = normalizeResourceUrl(
        tokenResource.resource ?? codeRecord.resource ?? defaultResourceUrl,
      );
      const allowRefresh = client.grantTypes.includes('refresh_token');
      const accessToken = generateOpaqueToken(32);
      const refreshToken = allowRefresh ? generateOpaqueToken(32) : null;
      const redeemed = await config.repository.redeemAuthorizationCode(codeHash, now, {
        tokenHash: sha256Hex(accessToken),
        refreshTokenHash: refreshToken ? sha256Hex(refreshToken) : null,
        familyId: randomUUID(),
        clientId: client.clientId,
        userId: codeRecord.userId,
        orgId: codeRecord.orgId,
        scope: codeRecord.scope,
        resource: boundResource,
        expiresAt: new Date(now.getTime() + accessTokenTtlSec * 1000),
        refreshExpiresAt: refreshToken ? new Date(now.getTime() + refreshTokenTtlSec * 1000) : null,
        revokedAt: null,
        createdAt: now,
      });
      if (!redeemed) {
        return oauthErrorJson(
          'invalid_grant',
          'Authorization code is invalid, expired, or already used',
          400,
          corsEnabled,
        );
      }

      return jsonResponse(
        {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: accessTokenTtlSec,
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          scope: codeRecord.scope,
          ...(idToken ? { id_token: idToken } : {}),
        },
        200,
        corsEnabled,
        { 'cache-control': 'no-store', pragma: 'no-cache' },
      );
    }

    if (grantType === 'refresh_token') {
      if (!client.grantTypes.includes('refresh_token')) {
        return oauthErrorJson(
          'unauthorized_client',
          'Client is not authorized for refresh_token grant',
          400,
          corsEnabled,
        );
      }
      const rawRefresh = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      if (!rawRefresh) {
        return oauthErrorJson('invalid_request', 'Missing refresh_token', 400, corsEnabled);
      }

      const requestedScopeRaw = typeof body.scope === 'string' ? body.scope.trim() : '';
      const accessToken = generateOpaqueToken(32);
      const nextRefreshToken = generateOpaqueToken(32);

      const rotated = await config.repository.rotateRefreshToken({
        refreshTokenHash: sha256Hex(rawRefresh),
        clientId: client.clientId,
        now,
        nextTokenHash: sha256Hex(accessToken),
        nextRefreshTokenHash: sha256Hex(nextRefreshToken),
        nextExpiresAt: new Date(now.getTime() + accessTokenTtlSec * 1000),
        nextRefreshExpiresAt: new Date(now.getTime() + refreshTokenTtlSec * 1000),
        requestedScope: requestedScopeRaw ? withAlwaysGranted(requestedScopeRaw) : undefined,
        requestedResource: tokenResource.resource,
      });

      if (!rotated.ok) {
        if (rotated.reason === 'invalid_scope') {
          return oauthErrorJson(
            'invalid_scope',
            'Requested scope exceeds original grant',
            400,
            corsEnabled,
          );
        }
        if (rotated.reason === 'invalid_target') {
          return oauthErrorJson(
            'invalid_target',
            'Requested resource does not match refresh token',
            400,
            corsEnabled,
          );
        }
        return oauthErrorJson(
          'invalid_grant',
          'Refresh token is invalid, expired, or already rotated',
          400,
          corsEnabled,
        );
      }

      let refreshPermitted = true;
      let refreshDenyMessage = 'Workspace membership is no longer active';
      if (config.resolveOrgRole) {
        const liveRole = await config.resolveOrgRole(rotated.token.userId, rotated.token.orgId);
        if (!liveRole) {
          refreshPermitted = false;
        } else if (
          scopesRequireWorkspaceAdmin(parseScopeList(rotated.token.scope)) &&
          !roleAllowsWrite(liveRole)
        ) {
          refreshPermitted = false;
          refreshDenyMessage =
            'Workspace role no longer permits granted write or management scopes';
        }
      } else {
        const memberOk = await config.verifyOrgMembership(
          rotated.token.userId,
          rotated.token.orgId,
        );
        if (!memberOk) refreshPermitted = false;
      }
      if (!refreshPermitted) {
        await config.repository.revokeTokenByHash(
          rotated.token.tokenHash,
          now,
          rotated.token.clientId,
        );
        return oauthErrorJson('invalid_grant', refreshDenyMessage, 400, corsEnabled);
      }

      return jsonResponse(
        {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: accessTokenTtlSec,
          refresh_token: nextRefreshToken,
          scope: rotated.token.scope,
        },
        200,
        corsEnabled,
        { 'cache-control': 'no-store', pragma: 'no-cache' },
      );
    }

    return oauthErrorJson(
      'unsupported_grant_type',
      `Unsupported grant_type: ${grantType}`,
      400,
      corsEnabled,
    );
  }

  async function handleRevoke(request: Request): Promise<Response> {
    const body = await parseFormOrJsonBody(request);
    if (!body) {
      return oauthErrorJson('invalid_request', 'Invalid revocation request body', 400, corsEnabled);
    }
    const clientAuth = await authenticateTokenClient(request, body);
    if ('error' in clientAuth) {
      return clientAuth.error;
    }
    const token = typeof body.token === 'string' ? body.token : '';
    if (!token) {
      return oauthErrorJson('invalid_request', 'Missing token parameter', 400, corsEnabled);
    }
    await config.repository.revokeTokenByHash(
      sha256Hex(token),
      getNow(),
      clientAuth.client.clientId,
    );
    return new Response(null, {
      status: 200,
      headers: withCorsHeaders({ 'cache-control': 'no-store' }, corsEnabled),
    });
  }

  return {
    async handleRequest(request: Request): Promise<Response> {
      if (request.method === 'OPTIONS' && corsEnabled) {
        return new Response(null, {
          status: 204,
          headers: withCorsHeaders({}, true),
        });
      }

      const url = new URL(request.url);
      const pathname = url.pathname;

      if (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (pathname === PRM_PREFIX || pathname.startsWith(`${PRM_PREFIX}/`))
      ) {
        return handleProtectedResourceMetadata(pathname, request.method);
      }

      if (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (pathname === '/.well-known/oauth-authorization-server' ||
          (oidc !== undefined && pathname === '/.well-known/openid-configuration'))
      ) {
        return handleAuthorizationServerMetadata(request.method);
      }

      if (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (pathname === '/.well-known/jwks.json' || pathname === '/oauth/jwks')
      ) {
        return handleJwks();
      }

      if (
        (request.method === 'GET' || request.method === 'POST') &&
        pathname === '/oauth/userinfo'
      ) {
        return handleUserinfo(request);
      }

      if (request.method === 'POST' && pathname === '/oauth/register') {
        return handleRegister(request);
      }

      if (
        (request.method === 'GET' || request.method === 'POST') &&
        pathname === '/oauth/authorize'
      ) {
        return handleAuthorize(request, url);
      }

      if (request.method === 'POST' && pathname === '/oauth/token') {
        return handleToken(request);
      }

      if (request.method === 'POST' && pathname === '/oauth/revoke') {
        return handleRevoke(request);
      }

      return jsonResponse({ error: 'not_found' }, 404, corsEnabled);
    },

    verifyAccessToken(
      authHeaderOrRequest: string | Request | null | undefined,
      options?: Partial<Omit<VerifyMcpOAuthTokenDeps, 'repository' | 'origin'>>,
    ): Promise<McpOAuthResolution> {
      return verifyMcpOAuthAccessToken(authHeaderOrRequest, {
        repository: config.repository,
        origin: issuer,
        resourcePath: options?.resourcePath ?? resourcePath,
        expectedResource: options?.expectedResource ?? defaultResourceUrl,
        requiredScopes: options?.requiredScopes,
        enforceResource: options?.enforceResource ?? true,
        verifyOrgMembership: options?.verifyOrgMembership ?? config.verifyOrgMembership,
        resolveOrgRole: options?.resolveOrgRole ?? config.resolveOrgRole,
        resolveUserMeta: options?.resolveUserMeta,
        now: options?.now ?? config.now,
      });
    },
  };
}
