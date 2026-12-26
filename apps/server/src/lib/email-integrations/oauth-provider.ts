import type { EmailProviderName, OAuthTokenBundle } from './contracts';
import { EmailIntegrationError } from './contracts';
import { ProviderResponseTooLargeError, readBoundedJson } from './response';

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string | string[];
  error?: string;
  error_description?: string;
};

type OAuthConfig = {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  scope: string;
};

type OAuthRequestTarget = {
  url: string;
  authorization: string;
};

const TIMEOUT_MS = 20_000;
const MAX_OAUTH_SCOPES = 50;
const MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new EmailIntegrationError(
      'oauth_client_not_configured',
      `${name} is not configured.`,
      503,
    );
  }
  return value;
}

function validScopeToken(value: string): boolean {
  // OAuth 2.0 scope-token (RFC 6749 section 3.3): printable ASCII except
  // space, double quote, and backslash.
  return value.length > 0 && value.length <= 200 && /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(value);
}

function configuredScopes(name: string): string {
  const scopes = requiredEnv(name)
    .split(/[\s,]+/)
    .filter(Boolean);
  if (
    scopes.length === 0 ||
    scopes.length > MAX_OAUTH_SCOPES ||
    new Set(scopes).size !== scopes.length ||
    scopes.some((scope) => !validScopeToken(scope))
  ) {
    throw new EmailIntegrationError(
      'oauth_scope_configuration_invalid',
      `${name} contains an invalid OAuth scope set.`,
      503,
    );
  }
  return scopes.join(' ');
}

export function oauthConfig(provider: EmailProviderName): OAuthConfig {
  if (provider === 'resend') {
    return {
      clientId: requiredEnv('RESEND_OAUTH_CLIENT_ID'),
      clientSecret: requiredEnv('RESEND_OAUTH_CLIENT_SECRET'),
      authorizeUrl: 'https://api.resend.com/oauth/authorize',
      tokenUrl: 'https://api.resend.com/oauth/token',
      revokeUrl: 'https://api.resend.com/oauth/revoke',
      scope: 'full_access',
    };
  }
  return {
    clientId: requiredEnv('CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID'),
    clientSecret: requiredEnv('CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET'),
    authorizeUrl: 'https://dash.cloudflare.com/oauth2/auth',
    tokenUrl: 'https://dash.cloudflare.com/oauth2/token',
    revokeUrl: 'https://dash.cloudflare.com/oauth2/revoke',
    scope: configuredScopes('CLOUDFLARE_EMAIL_OAUTH_SCOPES'),
  };
}

function basicAuth(config: OAuthConfig): string {
  const encodeFormComponent = (value: string) => {
    const params = new URLSearchParams({ value });
    return params.toString().slice('value='.length);
  };
  const id = encodeFormComponent(config.clientId);
  const secret = encodeFormComponent(config.clientSecret);
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

function cloudflareRelayTarget(
  provider: EmailProviderName,
  route: 'token' | 'revoke',
): OAuthRequestTarget | null {
  if (provider !== 'cloudflare_email') return null;
  const rawUrl = process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_URL?.trim() ?? '';
  const secret = process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET?.trim() ?? '';
  if (!rawUrl && !secret) return null;
  if (!rawUrl || !secret) {
    throw new EmailIntegrationError(
      'oauth_relay_configuration_invalid',
      'Cloudflare OAuth relay configuration is incomplete.',
      503,
    );
  }
  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    throw new EmailIntegrationError(
      'oauth_relay_configuration_invalid',
      'Cloudflare OAuth relay URL is invalid.',
      503,
    );
  }
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.pathname !== '' && base.pathname !== '/')
  ) {
    throw new EmailIntegrationError(
      'oauth_relay_configuration_invalid',
      'Cloudflare OAuth relay URL must be an HTTPS origin.',
      503,
    );
  }
  return {
    url: new URL(`/oauth/${route}`, base.origin).toString(),
    authorization: `Bearer ${secret}`,
  };
}

function oauthRequestTarget(
  provider: EmailProviderName,
  route: 'token' | 'revoke',
  config: OAuthConfig,
): OAuthRequestTarget {
  return (
    cloudflareRelayTarget(provider, route) ?? {
      url: route === 'token' ? config.tokenUrl : config.revokeUrl,
      authorization: basicAuth(config),
    }
  );
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function tokenBundle(json: TokenResponse, fallbackScopes: string[]): OAuthTokenBundle {
  if (!boundedString(json.access_token, 16_384)) {
    throw new EmailIntegrationError(
      'oauth_token_invalid',
      'The provider returned no access token.',
      502,
    );
  }
  if (
    json.expires_in !== undefined &&
    (!Number.isSafeInteger(json.expires_in) || json.expires_in <= 0 || json.expires_in > 31_536_000)
  ) {
    throw new EmailIntegrationError(
      'oauth_token_invalid',
      'The provider returned an invalid token lifetime.',
      502,
    );
  }
  const expiresIn = json.expires_in;
  const scopes =
    json.scope === undefined
      ? fallbackScopes
      : Array.isArray(json.scope)
        ? json.scope.filter((scope): scope is string => boundedString(scope, 200))
        : typeof json.scope === 'string'
          ? json.scope.split(/[\s,]+/).filter(Boolean)
          : [];
  if (
    scopes.length === 0 ||
    scopes.length > MAX_OAUTH_SCOPES ||
    new Set(scopes).size !== scopes.length ||
    scopes.some((scope) => !validScopeToken(scope)) ||
    (Array.isArray(json.scope) && scopes.length !== json.scope.length) ||
    fallbackScopes.some((scope) => !scopes.includes(scope))
  ) {
    throw new EmailIntegrationError(
      'oauth_token_invalid',
      'The provider returned invalid OAuth scopes.',
      502,
    );
  }
  if (json.refresh_token !== undefined && !boundedString(json.refresh_token, 16_384)) {
    throw new EmailIntegrationError(
      'oauth_token_invalid',
      'The provider returned an invalid refresh token.',
      502,
    );
  }
  if (
    json.token_type !== undefined &&
    (!boundedString(json.token_type, 100) || json.token_type.toLowerCase() !== 'bearer')
  ) {
    throw new EmailIntegrationError(
      'oauth_token_invalid',
      'The provider returned an invalid token type.',
      502,
    );
  }
  return {
    accessToken: json.access_token,
    ...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
    tokenType: 'Bearer',
    scope: scopes,
    ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1_000).toISOString() } : {}),
  };
}

async function postForm(
  provider: EmailProviderName,
  config: OAuthConfig,
  params: URLSearchParams,
): Promise<TokenResponse> {
  const target = oauthRequestTarget(provider, 'token', config);
  let response: Response;
  let parsed: unknown;
  try {
    response = await fetch(target.url, {
      method: 'POST',
      headers: {
        Authorization: target.authorization,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'arcops/1.0',
      },
      body: params.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    parsed = await readBoundedJson(response, MAX_OAUTH_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof EmailIntegrationError) throw error;
    if (error instanceof ProviderResponseTooLargeError) {
      throw new EmailIntegrationError(
        'oauth_provider_unavailable',
        'OAuth provider returned an oversized response.',
        503,
      );
    }
    throw new EmailIntegrationError(
      'oauth_provider_unavailable',
      'OAuth provider is temporarily unavailable.',
      503,
    );
  }
  const json: TokenResponse =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TokenResponse) : {};
  if (!response.ok) {
    const reauthorizationRequired =
      json.error === 'invalid_grant' || json.error === 'invalid_token';
    throw new EmailIntegrationError(
      reauthorizationRequired ? 'oauth_reauthorization_required' : 'oauth_provider_unavailable',
      boundedString(json.error_description, 1_000)
        ? json.error_description
        : boundedString(json.error, 200)
          ? json.error
          : `OAuth provider returned HTTP ${response.status}.`,
      reauthorizationRequired ? 409 : 503,
    );
  }
  return json;
}

export function buildEmailOAuthAuthorizeUrl(input: {
  provider: EmailProviderName;
  state: string;
  redirectUri: string;
  codeChallenge: string;
}): string {
  const config = oauthConfig(input.provider);
  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: input.redirectUri,
    scope: config.scope,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${config.authorizeUrl}?${params.toString()}`;
}

export async function exchangeEmailOAuthCode(input: {
  provider: EmailProviderName;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<OAuthTokenBundle> {
  const config = oauthConfig(input.provider);
  const json = await postForm(
    input.provider,
    config,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
  );
  const bundle = tokenBundle(json, config.scope.split(' '));
  if (bundle.expiresAt && !bundle.refreshToken) {
    throw new EmailIntegrationError(
      'oauth_token_invalid',
      'The provider returned an expiring grant without a refresh token.',
      502,
    );
  }
  return bundle;
}

export async function refreshEmailOAuthToken(
  provider: EmailProviderName,
  refreshToken: string,
  grantedScopes: string[],
): Promise<OAuthTokenBundle> {
  const config = oauthConfig(provider);
  const json = await postForm(
    provider,
    config,
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }),
  );
  try {
    return tokenBundle(json, grantedScopes);
  } catch (error) {
    if (error instanceof EmailIntegrationError && error.code === 'oauth_token_invalid') {
      throw new EmailIntegrationError(
        'oauth_provider_unavailable',
        'OAuth provider returned an invalid refresh response.',
        503,
      );
    }
    throw error;
  }
}

export async function revokeEmailOAuthToken(
  provider: EmailProviderName,
  token: string,
  tokenTypeHint: 'refresh_token' | 'access_token' = 'refresh_token',
): Promise<'revoked' | 'already_revoked'> {
  const config = oauthConfig(provider);
  const target = oauthRequestTarget(provider, 'revoke', config);
  const params = new URLSearchParams({ token, token_type_hint: tokenTypeHint });
  let response: Response;
  try {
    response = await fetch(target.url, {
      method: 'POST',
      headers: {
        Authorization: target.authorization,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'arcops/1.0',
      },
      body: params.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new EmailIntegrationError(
      'oauth_revoke_failed',
      'OAuth provider is temporarily unavailable while revoking access.',
      503,
    );
  }
  if (!response.ok) {
    let body: unknown = null;
    try {
      body = await readBoundedJson(response, MAX_OAUTH_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof ProviderResponseTooLargeError) {
        throw new EmailIntegrationError(
          'oauth_revoke_failed',
          'OAuth provider returned an oversized revoke response.',
          503,
        );
      }
    }
    const errorCode =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as { error?: unknown }).error
        : null;
    // RFC 7009 permits a provider to report an unknown token as 400, but only
    // a provider-defined invalid-token code is terminal. `invalid_client`,
    // malformed requests, and undocumented 400s remain retryable so Arcops
    // never discards a still-live provider grant on an ambiguous response.
    if (
      response.status === 400 &&
      (errorCode === 'invalid_token' ||
        errorCode === 'token_not_found' ||
        errorCode === 'unknown_token')
    ) {
      return 'already_revoked';
    }
    throw new EmailIntegrationError(
      'oauth_revoke_failed',
      `OAuth provider returned HTTP ${response.status} while revoking access.`,
      502,
    );
  }
  return 'revoked';
}
