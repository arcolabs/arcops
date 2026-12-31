import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildWwwAuthenticateHeader,
  CONSENT_CSP,
  createInMemoryMcpOAuthRepository,
  createMcpOAuthRouter,
  decryptOidcSigningKey,
  encryptOidcSigningKey,
  generateRsaSigningKey,
  handleOpenAiAppsChallengeRequest,
  MCP_CONNECTOR_PATH,
  MCP_OAUTH_SCOPES,
  NATIVE_APP_REDIRECT_URIS,
  sha256Base64Url,
  signJwtRs256,
  validateOpenAiChallengeToken,
  validateRedirectUriForRegistration,
  verifyJwtRs256,
  verifyMcpOAuthAccessToken,
  verifyPkceS256,
  type McpOAuthRouter,
  type McpOAuthUserOrg,
} from './index';

const ISSUER = 'https://arcops.cc';
const RESOURCE = `${ISSUER}${MCP_CONNECTOR_PATH}`;
const CURSOR_CALLBACK = 'cursor://anysphere.cursor-mcp/oauth/callback';
const ANTIGRAVITY_CALLBACK = 'https://antigravity.google/oauth-callback';

function makeVerifier(seed = 'arcops_pkce_verifier_secret_value_0123456789_abcdef') {
  const verifier = seed;
  const challenge = sha256Base64Url(verifier);
  return { verifier, challenge };
}

function setupTestHarness(opts?: {
  authenticated?: boolean;
  orgs?: McpOAuthUserOrg[];
  activeMemberships?: Set<string>;
  nowMs?: number;
}) {
  const repo = createInMemoryMcpOAuthRepository();
  const rsaKey = generateRsaSigningKey();
  let currentNowMs = opts?.nowMs ?? Date.parse('2026-12-26T10:00:00Z');
  const authenticated = opts?.authenticated ?? true;
  const orgs: McpOAuthUserOrg[] = opts?.orgs ?? [
    { orgId: 'org-alpha', name: 'Alpha Studio', slug: 'alpha-studio', role: 'owner' },
    { orgId: 'org-beta', name: 'Beta Labs', slug: 'beta-labs', role: 'admin' },
  ];
  const activeMemberships =
    opts?.activeMemberships ?? new Set(orgs.map((o) => `user-1:${o.orgId}`));

  const router: McpOAuthRouter = createMcpOAuthRouter({
    repository: repo,
    issuerUrl: ISSUER,
    resourceUrl: RESOURCE,
    resourceName: 'Arcops',
    scopesSupported: MCP_OAUTH_SCOPES,
    defaultScope: MCP_OAUTH_SCOPES.join(' '),
    consentMode: 'prompt',
    authenticateUser: async () =>
      authenticated
        ? {
            userId: 'user-1',
            email: 'founder@example.com',
            name: 'Alex Founder',
            activeOrgId: orgs[0]?.orgId ?? null,
            authTime: new Date(currentNowMs - 60_000),
          }
        : null,
    listUserOrgs: async () => orgs,
    verifyOrgMembership: async (userId, orgId) => activeMemberships.has(`${userId}:${orgId}`),
    now: () => new Date(currentNowMs),
    authorizationResponseIss: true,
    resourceIndicators: [RESOURCE],
    alwaysGrantedScopes: ['arcops:read'],
    freshnessSecret: 'a-very-long-test-secret-with-at-least-32-characters',
    enforceSameOriginConsent: true,
    oidc: {
      signingAlg: 'RS256',
      getJwks: async () => ({ keys: [rsaKey.publicJwk] }),
      signIdToken: async (claims) => signJwtRs256(claims, rsaKey),
      getUserClaims: async (userId, scopes) => {
        if (userId !== 'user-1') return null;
        const claims: Record<string, unknown> = {};
        if (scopes.includes('email')) {
          claims.email = 'founder@example.com';
          claims.email_verified = true;
        }
        if (scopes.includes('profile')) {
          claims.name = 'Alex Founder';
        }
        return claims;
      },
    },
  });

  const advanceTimeMs = (ms: number) => {
    currentNowMs += ms;
  };

  async function registerClient(payload: Record<string, unknown>) {
    const res = await router.handleRequest(
      new Request(`${ISSUER}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown>, res };
  }

  async function approveAuthorize(params: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scope?: string;
    state?: string;
    resource?: string;
    nonce?: string;
    orgId?: string;
    origin?: string | null;
    decision?: string;
  }) {
    const body = new URLSearchParams({
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      response_type: 'code',
      code_challenge: params.codeChallenge,
      code_challenge_method: 'S256',
      decision: params.decision ?? 'approve',
      org_id: params.orgId ?? 'org-alpha',
    });
    if (params.scope !== undefined) body.set('scope', params.scope);
    if (params.state !== undefined) body.set('state', params.state);
    if (params.resource !== undefined) body.set('resource', params.resource);
    if (params.nonce !== undefined) body.set('nonce', params.nonce);

    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (params.origin !== null) {
      headers.origin = params.origin ?? ISSUER;
    }

    return router.handleRequest(
      new Request(`${ISSUER}/oauth/authorize`, {
        method: 'POST',
        headers,
        body: body.toString(),
      }),
    );
  }

  async function exchangeToken(
    bodyParams: Record<string, string>,
    extraHeaders?: Record<string, string>,
  ) {
    const res = await router.handleRequest(
      new Request(`${ISSUER}/oauth/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...extraHeaders,
        },
        body: new URLSearchParams(bodyParams).toString(),
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown>, res };
  }

  return {
    repo,
    rsaKey,
    router,
    activeMemberships,
    now: () => new Date(currentNowMs),
    advanceTimeMs,
    registerClient,
    approveAuthorize,
    exchangeToken,
  };
}

describe('MCP OAuth 2.1 + OIDC discovery metadata', () => {
  it('serves RFC 9728 protected-resource metadata for root and connector path, 404 for unknown suffix', async () => {
    const { router } = setupTestHarness();

    const rootRes = await router.handleRequest(
      new Request(`${ISSUER}/.well-known/oauth-protected-resource`),
    );
    expect(rootRes.status).toBe(200);
    const rootJson = (await rootRes.json()) as Record<string, unknown>;
    expect(rootJson.resource).toBe(RESOURCE);
    expect(rootJson.authorization_servers).toEqual([ISSUER]);
    expect(rootJson.bearer_methods_supported).toEqual(['header']);
    expect(rootJson.resource_name).toBe('Arcops');
    expect(rootJson.scopes_supported).toEqual([...MCP_OAUTH_SCOPES]);

    const subRes = await router.handleRequest(
      new Request(`${ISSUER}/.well-known/oauth-protected-resource${MCP_CONNECTOR_PATH}`),
    );
    expect(subRes.status).toBe(200);
    const subJson = (await subRes.json()) as Record<string, unknown>;
    expect(subJson.resource).toBe(RESOURCE);

    const headRes = await router.handleRequest(
      new Request(`${ISSUER}/.well-known/oauth-protected-resource${MCP_CONNECTOR_PATH}`, {
        method: 'HEAD',
      }),
    );
    expect(headRes.status).toBe(200);

    const unknownRes = await router.handleRequest(
      new Request(`${ISSUER}/.well-known/oauth-protected-resource/api/other`),
    );
    expect(unknownRes.status).toBe(404);
  });

  it('serves RFC 8414 AS metadata and OIDC openid-configuration with DCR, S256, iss, JWKS, and UserInfo', async () => {
    const { router } = setupTestHarness();

    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
    ]) {
      const res = await router.handleRequest(new Request(`${ISSUER}${path}`));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.issuer).toBe(ISSUER);
      expect(body.authorization_endpoint).toBe(`${ISSUER}/oauth/authorize`);
      expect(body.token_endpoint).toBe(`${ISSUER}/oauth/token`);
      expect(body.registration_endpoint).toBe(`${ISSUER}/oauth/register`);
      expect(body.revocation_endpoint).toBe(`${ISSUER}/oauth/revoke`);
      expect(body.userinfo_endpoint).toBe(`${ISSUER}/oauth/userinfo`);
      expect(body.jwks_uri).toBe(`${ISSUER}/.well-known/jwks.json`);
      expect(body.code_challenge_methods_supported).toEqual(['S256']);
      expect(body.authorization_response_iss_parameter_supported).toBe(true);
      expect(body.id_token_signing_alg_values_supported).toEqual(['RS256']);
    }
  });
});

describe('DCR & redirect URI allowlist', () => {
  it('allows Antigravity https, loopback http, and exact cursor:// native callback', async () => {
    const { registerClient } = setupTestHarness();

    expect(NATIVE_APP_REDIRECT_URIS.has(CURSOR_CALLBACK)).toBe(true);

    const antigravity = await registerClient({
      client_name: 'Google Antigravity',
      redirect_uris: [ANTIGRAVITY_CALLBACK],
      token_endpoint_auth_method: 'none',
    });
    expect(antigravity.status).toBe(201);
    expect(typeof antigravity.json.client_id).toBe('string');
    expect(antigravity.json.redirect_uris).toEqual([ANTIGRAVITY_CALLBACK]);

    const cursor = await registerClient({
      client_name: 'Cursor',
      redirect_uris: [CURSOR_CALLBACK, 'http://127.0.0.1:4555/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(cursor.status).toBe(201);
    expect(cursor.json.redirect_uris).toEqual([CURSOR_CALLBACK, 'http://127.0.0.1:4555/callback']);
  });

  it('rejects non-allowlisted custom schemes, non-loopback http, fragments, and send scope', async () => {
    const { registerClient } = setupTestHarness();

    expect(validateRedirectUriForRegistration('cursor://evil.app/callback').valid).toBe(false);
    expect(validateRedirectUriForRegistration('http://example.com/callback').valid).toBe(false);
    expect(validateRedirectUriForRegistration('https://example.com/cb#frag').valid).toBe(false);
    expect(validateRedirectUriForRegistration('javascript:alert(1)').valid).toBe(false);

    const badCursor = await registerClient({
      client_name: 'Bad Cursor',
      redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/other'],
    });
    expect(badCursor.status).toBe(400);
    expect(badCursor.json.error).toBe('invalid_redirect_uri');

    const badScope = await registerClient({
      client_name: 'Overprivileged',
      redirect_uris: [ANTIGRAVITY_CALLBACK],
      scope: 'arcops:read send',
    });
    expect(badScope.status).toBe(400);
    expect(badScope.json.error).toBe('invalid_client_metadata');
  });
});

describe('PKCE S256, RFC 9207 iss, Consent CSP, and Cursor flow', () => {
  it('enforces PKCE S256 strictly and includes RFC 9207 iss on error and success redirects', async () => {
    const { router, registerClient, approveAuthorize, exchangeToken } = setupTestHarness();
    const { json: client } = await registerClient({
      client_name: 'Test Client',
      redirect_uris: [ANTIGRAVITY_CALLBACK],
    });
    const clientId = String(client.client_id);

    // Missing code_challenge_method -> redirect error with iss
    const missingMethod = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(ANTIGRAVITY_CALLBACK)}&response_type=code&state=st1`,
      ),
    );
    expect(missingMethod.status).toBe(302);
    const missingLoc = new URL(missingMethod.headers.get('location')!);
    expect(missingLoc.searchParams.get('error')).toBe('invalid_request');
    expect(missingLoc.searchParams.get('iss')).toBe(ISSUER);
    expect(missingLoc.searchParams.get('state')).toBe('st1');

    // Reject plain PKCE
    const { verifier, challenge } = makeVerifier();
    const plainRes = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(ANTIGRAVITY_CALLBACK)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=plain&state=st2`,
      ),
    );
    expect(plainRes.status).toBe(302);
    const plainLoc = new URL(plainRes.headers.get('location')!);
    expect(plainLoc.searchParams.get('error')).toBe('invalid_request');
    expect(plainLoc.searchParams.get('iss')).toBe(ISSUER);

    // Valid approval -> code + iss
    const approveRes = await approveAuthorize({
      clientId,
      redirectUri: ANTIGRAVITY_CALLBACK,
      codeChallenge: challenge,
      state: 'st3',
      resource: RESOURCE,
    });
    expect(approveRes.status).toBe(302);
    const okLoc = new URL(approveRes.headers.get('location')!);
    expect(okLoc.searchParams.get('iss')).toBe(ISSUER);
    expect(okLoc.searchParams.get('state')).toBe('st3');
    const code = okLoc.searchParams.get('code')!;
    expect(code.length).toBeGreaterThan(20);

    // Wrong code_verifier fails without consuming code
    const wrongPkce = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: 'wrong_verifier_value_that_is_at_least_43_characters_long_12345',
      resource: RESOURCE,
    });
    expect(wrongPkce.status).toBe(400);
    expect(wrongPkce.json.error).toBe('invalid_grant');
    expect(verifyPkceS256(verifier, challenge)).toBe(true);

    // Valid code_verifier succeeds
    const goodToken = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    expect(goodToken.status).toBe(200);
    expect(typeof goodToken.json.access_token).toBe('string');
    expect(typeof goodToken.json.refresh_token).toBe('string');

    // Replaying consumed code fails
    const replayCode = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    expect(replayCode.status).toBe(400);
    expect(replayCode.json.error).toBe('invalid_grant');
  });

  it('serves consent page with cursor: CSP form-action, workspace selector, and blocks cross-origin or unauthorized org POST', async () => {
    const { router, registerClient, approveAuthorize } = setupTestHarness();
    const { json: client } = await registerClient({
      client_name: 'Cursor',
      redirect_uris: [CURSOR_CALLBACK],
    });
    const clientId = String(client.client_id);
    const { challenge } = makeVerifier();

    const getConsent = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(CURSOR_CALLBACK)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=cur1`,
      ),
    );
    expect(getConsent.status).toBe(200);
    expect(getConsent.headers.get('content-security-policy')).toBe(CONSENT_CSP);
    expect(getConsent.headers.get('content-security-policy')).toContain('cursor:');
    expect(getConsent.headers.get('content-security-policy')).toContain('https:');
    expect(getConsent.headers.get('x-frame-options')).toBe('DENY');
    expect(getConsent.headers.get('referrer-policy')).toBe('same-origin');
    expect(getConsent.headers.get('cache-control')).toBe('no-store');
    const html = await getConsent.text();
    expect(html).toContain('Alpha Studio');
    expect(html).toContain('Beta Labs');
    expect(html).toContain('name="org_id"');
    expect(html).not.toContain('—');

    // Cross-origin POST blocked
    const crossOrigin = await approveAuthorize({
      clientId,
      redirectUri: CURSOR_CALLBACK,
      codeChallenge: challenge,
      origin: 'https://evil.example',
    });
    expect(crossOrigin.status).toBe(403);

    // Unauthorized workspace org_id blocked
    const foreignOrg = await approveAuthorize({
      clientId,
      redirectUri: CURSOR_CALLBACK,
      codeChallenge: challenge,
      orgId: 'org-not-a-member',
    });
    expect(foreignOrg.status).toBe(403);

    // Valid Cursor approval redirects to cursor:// with iss
    const approved = await approveAuthorize({
      clientId,
      redirectUri: CURSOR_CALLBACK,
      codeChallenge: challenge,
      state: 'cur1',
      orgId: 'org-beta',
    });
    expect(approved.status).toBe(302);
    const loc = approved.headers.get('location')!;
    expect(loc.startsWith(`${CURSOR_CALLBACK}?`)).toBe(true);
    const parsedLoc = new URL(loc);
    expect(parsedLoc.searchParams.get('iss')).toBe(ISSUER);
    expect(parsedLoc.searchParams.get('state')).toBe('cur1');
  });
});

describe('RFC 8707 resource audience enforcement', () => {
  it('rejects unknown resource indicators and mismatched token audiences', async () => {
    const { repo, router, now, registerClient, approveAuthorize, exchangeToken } =
      setupTestHarness();
    const { json: client } = await registerClient({
      client_name: 'Audience Test',
      redirect_uris: [ANTIGRAVITY_CALLBACK],
    });
    const clientId = String(client.client_id);
    const { verifier, challenge } = makeVerifier();

    // Unknown resource on authorize -> invalid_target redirect
    const badAuth = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(ANTIGRAVITY_CALLBACK)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent('https://other-service.example/mcp')}`,
      ),
    );
    expect(badAuth.status).toBe(302);
    expect(new URL(badAuth.headers.get('location')!).searchParams.get('error')).toBe(
      'invalid_target',
    );

    // Valid authorize, unknown resource on token -> 400 invalid_target
    const approveRes = await approveAuthorize({
      clientId,
      redirectUri: ANTIGRAVITY_CALLBACK,
      codeChallenge: challenge,
      resource: RESOURCE,
    });
    const code = new URL(approveRes.headers.get('location')!).searchParams.get('code')!;
    const badTokenRes = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: verifier,
      resource: 'https://other-service.example/mcp',
    });
    expect(badTokenRes.status).toBe(400);
    expect(badTokenRes.json.error).toBe('invalid_target');

    // Valid token exchange succeeds for RESOURCE
    const goodTokenRes = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    expect(goodTokenRes.status).toBe(200);
    const accessToken = String(goodTokenRes.json.access_token);

    // Token verified against matching audience passes
    const okVerify = await verifyMcpOAuthAccessToken(`Bearer ${accessToken}`, {
      repository: repo,
      origin: ISSUER,
      expectedResource: RESOURCE,
      requiredScopes: ['arcops:read'],
      now,
    });
    expect(okVerify.ok).toBe(true);
    if (okVerify.ok) {
      expect(okVerify.orgId).toBe('org-alpha');
      expect(okVerify.scope).toBe('write');
    }

    // Same token presented to a DIFFERENT resource audience is rejected!
    const mismatchVerify = await verifyMcpOAuthAccessToken(`Bearer ${accessToken}`, {
      repository: repo,
      origin: ISSUER,
      expectedResource: `${ISSUER}/api/other-resource`,
      requiredScopes: ['arcops:read'],
      now,
    });
    expect(mismatchVerify.ok).toBe(false);
    if (!mismatchVerify.ok) {
      expect(mismatchVerify.status).toBe(401);
      expect(mismatchVerify.error).toBe('invalid_token');
      expect(mismatchVerify.wwwAuthenticate).toContain(
        `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource${MCP_CONNECTOR_PATH}"`,
      );
    }
  });
});

describe('Refresh token rotation & replay family revocation', () => {
  it('rotates refresh tokens and revokes entire family on replay without touching other grants', async () => {
    const { router, registerClient, approveAuthorize, exchangeToken } = setupTestHarness();
    const { json: client } = await registerClient({
      client_name: 'Rotation Client',
      redirect_uris: [ANTIGRAVITY_CALLBACK],
    });
    const clientId = String(client.client_id);

    // Grant A
    const pkceA = makeVerifier('verifier_grant_A_abcdefghijklmnopqrstuvwxyz_0123456789');
    const authA = await approveAuthorize({
      clientId,
      redirectUri: ANTIGRAVITY_CALLBACK,
      codeChallenge: pkceA.challenge,
      scope: 'arcops:read arcops:write',
    });
    const codeA = new URL(authA.headers.get('location')!).searchParams.get('code')!;
    const tokA1 = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: codeA,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: pkceA.verifier,
    });
    expect(tokA1.status).toBe(200);
    const refreshA1 = String(tokA1.json.refresh_token);

    // Independent Grant B
    const pkceB = makeVerifier('verifier_grant_B_abcdefghijklmnopqrstuvwxyz_0123456789');
    const authB = await approveAuthorize({
      clientId,
      redirectUri: ANTIGRAVITY_CALLBACK,
      codeChallenge: pkceB.challenge,
      scope: 'arcops:read',
    });
    const codeB = new URL(authB.headers.get('location')!).searchParams.get('code')!;
    const tokB1 = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: codeB,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: pkceB.verifier,
    });
    expect(tokB1.status).toBe(200);
    const accessB1 = String(tokB1.json.access_token);

    // Normal rotation A1 -> A2 (downscoping to arcops:read)
    const tokA2 = await exchangeToken({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshA1,
      scope: 'arcops:read',
    });
    expect(tokA2.status).toBe(200);
    const accessA2 = String(tokA2.json.access_token);
    const refreshA2 = String(tokA2.json.refresh_token);
    expect(tokA2.json.scope).toBe('arcops:read');

    // Upscoping A2 back to arcops:write fails with invalid_scope
    const upscope = await exchangeToken({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshA2,
      scope: 'arcops:read arcops:write',
    });
    expect(upscope.status).toBe(400);
    expect(upscope.json.error).toBe('invalid_scope');

    // Verify A2 is currently active
    const checkA2Before = await router.verifyAccessToken(`Bearer ${accessA2}`);
    expect(checkA2Before.ok).toBe(true);

    // Replay old refreshA1 -> triggers family-wide revocation!
    const replay = await exchangeToken({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshA1,
    });
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe('invalid_grant');

    // Successor accessA2 and refreshA2 are now revoked!
    const checkA2After = await router.verifyAccessToken(`Bearer ${accessA2}`);
    expect(checkA2After.ok).toBe(false);
    const tryRefreshA2 = await exchangeToken({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshA2,
    });
    expect(tryRefreshA2.status).toBe(400);
    expect(tryRefreshA2.json.error).toBe('invalid_grant');

    // Independent Grant B remains valid!
    const checkB = await router.verifyAccessToken(`Bearer ${accessB1}`);
    expect(checkB.ok).toBe(true);
  });
});

describe('OIDC ID token, JWKS, UserInfo, and signing key wrapping', () => {
  it('mints verifiable RS256 ID tokens, serves JWKS, and enforces openid scope on /oauth/userinfo', async () => {
    const { router, registerClient, approveAuthorize, exchangeToken } = setupTestHarness();
    const { json: client } = await registerClient({
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
    });
    const clientId = String(client.client_id);
    const { verifier, challenge } = makeVerifier();

    const authRes = await approveAuthorize({
      clientId,
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      codeChallenge: challenge,
      scope: 'arcops:read openid email profile',
      nonce: 'nonce-123',
    });
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tok = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      code_verifier: verifier,
    });
    expect(tok.status).toBe(200);
    const idToken = String(tok.json.id_token);
    const accessToken = String(tok.json.access_token);

    // Fetch JWKS and verify RS256 ID token
    const jwksRes = await router.handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`));
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys.length).toBe(1);

    const claims = verifyJwtRs256(idToken, jwks.keys[0]!);
    expect(claims).not.toBeNull();
    expect(claims?.iss).toBe(ISSUER);
    expect(claims?.sub).toBe('user-1');
    expect(claims?.aud).toBe(clientId);
    expect(claims?.nonce).toBe('nonce-123');
    expect(claims?.email).toBe('founder@example.com');
    expect(claims?.email_verified).toBe(true);
    expect(claims?.name).toBe('Alex Founder');

    // UserInfo returns expected claims
    const userinfoRes = await router.handleRequest(
      new Request(`${ISSUER}/oauth/userinfo`, {
        headers: { authorization: `Bearer ${accessToken}` },
      }),
    );
    expect(userinfoRes.status).toBe(200);
    const userinfo = (await userinfoRes.json()) as Record<string, unknown>;
    expect(userinfo).toEqual({
      sub: 'user-1',
      email: 'founder@example.com',
      email_verified: true,
      name: 'Alex Founder',
    });

    // Token without openid scope gets 403 insufficient_scope on /oauth/userinfo
    const pkce2 = makeVerifier('verifier_no_openid_0123456789_abcdefghijklmnopqrstuvwxyz');
    const auth2 = await approveAuthorize({
      clientId,
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      codeChallenge: pkce2.challenge,
      scope: 'arcops:read',
    });
    const code2 = new URL(auth2.headers.get('location')!).searchParams.get('code')!;
    const tok2 = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: code2,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      code_verifier: pkce2.verifier,
    });
    expect(tok2.json.id_token).toBeUndefined();
    const deniedUserinfo = await router.handleRequest(
      new Request(`${ISSUER}/oauth/userinfo`, {
        headers: { authorization: `Bearer ${String(tok2.json.access_token)}` },
      }),
    );
    expect(deniedUserinfo.status).toBe(403);
    expect(deniedUserinfo.headers.get('www-authenticate')).toContain('insufficient_scope');
  });

  it('round-trips OIDC RSA private key encryption via HKDF', () => {
    const key = generateRsaSigningKey();
    const secret = 'super-secret-better-auth-key-at-least-32-chars';
    const sealed = encryptOidcSigningKey(key.privateKeyPem, secret);
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(decryptOidcSigningKey(sealed, secret)).toBe(key.privateKeyPem);
    expect(() =>
      decryptOidcSigningKey(sealed, 'different-secret-that-is-also-at-least-32-chars'),
    ).toThrow();
  });
});

describe('WWW-Authenticate, membership revocation, OpenAI challenge, and /docs/connector hygiene', () => {
  it('builds RFC 9728 WWW-Authenticate header and fails closed when workspace membership is revoked', async () => {
    const { router, activeMemberships, registerClient, approveAuthorize, exchangeToken } =
      setupTestHarness();
    expect(buildWwwAuthenticateHeader(ISSUER)).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource${MCP_CONNECTOR_PATH}"`,
    );

    const { json: client } = await registerClient({
      client_name: 'Member Check',
      redirect_uris: [ANTIGRAVITY_CALLBACK],
    });
    const clientId = String(client.client_id);
    const { verifier, challenge } = makeVerifier();
    const authRes = await approveAuthorize({
      clientId,
      redirectUri: ANTIGRAVITY_CALLBACK,
      codeChallenge: challenge,
      orgId: 'org-alpha',
    });
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tok = await exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: ANTIGRAVITY_CALLBACK,
      code_verifier: verifier,
    });
    const accessToken = String(tok.json.access_token);

    expect((await router.verifyAccessToken(`Bearer ${accessToken}`)).ok).toBe(true);

    // Revoke user's org membership
    activeMemberships.delete('user-1:org-alpha');
    const afterRemoval = await router.verifyAccessToken(`Bearer ${accessToken}`);
    expect(afterRemoval.ok).toBe(false);
    if (!afterRemoval.ok) {
      expect(afterRemoval.status).toBe(401);
    }
  });

  it('serves /.well-known/openai-apps-challenge from env or DB store and 404 when unset', async () => {
    expect(validateOpenAiChallengeToken('openai-verify-token-123456')).toBe(true);
    expect(validateOpenAiChallengeToken('short')).toBe(false);
    expect(validateOpenAiChallengeToken('has spaces inside token')).toBe(false);

    let dbToken: string | null = 'db-challenge-token-987654321';
    const store = { get: async () => dbToken };

    const fromEnv = await handleOpenAiAppsChallengeRequest({
      env: { OPENAI_APPS_CHALLENGE: 'env-challenge-token-123456' },
      store,
    });
    expect(fromEnv.status).toBe(200);
    expect(fromEnv.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(fromEnv.headers.get('cache-control')).toBe('no-store');
    expect(await fromEnv.text()).toBe('env-challenge-token-123456');

    const fromDb = await handleOpenAiAppsChallengeRequest({ env: {}, store });
    expect(fromDb.status).toBe(200);
    expect(await fromDb.text()).toBe('db-challenge-token-987654321');

    dbToken = null;
    const missing = await handleOpenAiAppsChallengeRequest({ env: {}, store });
    expect(missing.status).toBe(404);
  });

  it('keeps /docs/connector free of monetization copy and em-dashes while linking legal and support', () => {
    const docsPath = join(import.meta.dir, '../../routes/docs.connector.tsx');
    const source = readFileSync(docsPath, 'utf8');
    expect(source).not.toMatch(
      /\$\d|\bpricing\b|\bprice\b|\bcredit|\btrial\b|\bsubscription\b|\bupgrade\b|\bfree\b/i,
    );
    expect(source).not.toContain('—');
    expect(source).toContain('/privacy-policy');
    expect(source).toContain('/terms-of-service');
    expect(source).toContain('brand.contact.email');
    expect(source).toContain('id="support"');
  });

  it('supports RFC 8252 loopback ephemeral ports, confidential client auth, revocation, and login redirect', async () => {
    // Unauthenticated authorize -> 302 /login?returnTo=...
    const unauth = setupTestHarness({ authenticated: false });
    const regUnauth = await unauth.registerClient({
      client_name: 'Loopback App',
      redirect_uris: ['http://127.0.0.1:4000/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(regUnauth.status).toBe(201);
    const clientId = String(regUnauth.json.client_id);
    const clientSecret = String(regUnauth.json.client_secret);
    expect(clientSecret.length).toBeGreaterThan(20);

    const { verifier, challenge } = makeVerifier(
      'verifier_loopback_secret_0123456789_abcdefghijklmnop',
    );
    const ephemeralCb = 'http://127.0.0.1:54321/cb';
    const loginRedirect = await unauth.router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(ephemeralCb)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=lb1`,
      ),
    );
    expect(loginRedirect.status).toBe(302);
    expect(loginRedirect.headers.get('location')).toContain('/login?returnTo=');

    // Authenticated confidential client exchange & revocation
    const authed = setupTestHarness({ authenticated: true });
    const regConf = await authed.registerClient({
      client_name: 'Confidential App',
      redirect_uris: ['http://127.0.0.1:4000/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    const confId = String(regConf.json.client_id);
    const confSecret = String(regConf.json.client_secret);

    const approved = await authed.approveAuthorize({
      clientId: confId,
      redirectUri: ephemeralCb,
      codeChallenge: challenge,
      state: 'lb2',
    });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;

    // Missing Basic auth header rejected
    const noBasic = await authed.exchangeToken({
      grant_type: 'authorization_code',
      client_id: confId,
      client_secret: confSecret,
      code,
      redirect_uri: ephemeralCb,
      code_verifier: verifier,
    });
    expect(noBasic.status).toBe(401);

    const basicHeader = `Basic ${Buffer.from(`${encodeURIComponent(confId)}:${encodeURIComponent(confSecret)}`).toString('base64')}`;
    const okConf = await authed.exchangeToken(
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: ephemeralCb,
        code_verifier: verifier,
      },
      { authorization: basicHeader },
    );
    expect(okConf.status).toBe(200);
    const tok = String(okConf.json.access_token);
    expect((await authed.router.verifyAccessToken(`Bearer ${tok}`)).ok).toBe(true);

    // Revoke token via /oauth/revoke
    const revokeRes = await authed.router.handleRequest(
      new Request(`${ISSUER}/oauth/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: basicHeader,
        },
        body: new URLSearchParams({ token: tok }).toString(),
      }),
    );
    expect(revokeRes.status).toBe(200);
    expect((await authed.router.verifyAccessToken(`Bearer ${tok}`)).ok).toBe(false);
  });

  it('prompt=login forces reauth with reauth=1, rejects prompt=none+login, and omits refresh_token unless registered', async () => {
    const authed = setupTestHarness({ authenticated: true });
    const regNoRefresh = await authed.registerClient({
      client_name: 'Code Only Client',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      grant_types: ['authorization_code'],
      token_endpoint_auth_method: 'none',
    });
    expect(regNoRefresh.status).toBe(201);
    const clientId = String(regNoRefresh.json.client_id);
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
    const verifier = 'no-refresh-pkce-verifier-value-with-43-plus-characters';
    const challenge = sha256Base64Url(verifier);

    // prompt=none login is an invalid_request per OIDC Core
    const badPrompt = await authed.router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&prompt=${encodeURIComponent('none login')}&state=p1`,
      ),
    );
    expect(badPrompt.status).toBe(302);
    expect(new URL(badPrompt.headers.get('location')!).searchParams.get('error')).toBe(
      'invalid_request',
    );

    // prompt=login redirects an already-authenticated user to /login?reauth=1 with auth_after
    const reauthRedirect = await authed.router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&prompt=login&state=p2`,
      ),
    );
    expect(reauthRedirect.status).toBe(302);
    const reauthLoc = new URL(reauthRedirect.headers.get('location')!);
    expect(reauthLoc.pathname).toBe('/login');
    expect(reauthLoc.searchParams.get('reauth')).toBe('1');
    expect(reauthLoc.searchParams.get('returnTo')).toContain('auth_after=');

    // Authorization code exchange for a client without refresh_token grant omits refresh_token
    const approved = await authed.approveAuthorize({
      clientId,
      redirectUri,
      codeChallenge: challenge,
      state: 'nr1',
    });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await authed.exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    expect(tokRes.status).toBe(200);
    expect(typeof tokRes.json.access_token).toBe('string');
    expect(tokRes.json.refresh_token).toBeUndefined();
  });

  it('enforces workspace role ceiling (blocks member arcops:write and downgrades demoted admin)', async () => {
    let liveRole: string | null = 'member';
    const repo = createInMemoryMcpOAuthRepository();
    const router = createMcpOAuthRouter({
      repository: repo,
      issuerUrl: ISSUER,
      resourceUrl: RESOURCE,
      scopesSupported: MCP_OAUTH_SCOPES,
      defaultScope: 'arcops:read',
      consentMode: 'prompt',
      authenticateUser: async () => ({
        userId: 'usr-role',
        email: 'member@example.com',
        authTime: new Date('2026-12-25T00:00:00Z'),
      }),
      listUserOrgs: async () => [
        { orgId: 'org-role', name: 'Role Org', slug: 'role-org', role: liveRole ?? 'member' },
      ],
      verifyOrgMembership: async () => liveRole !== null,
      resolveOrgRole: async () => liveRole,
      resourceIndicators: [RESOURCE],
      alwaysGrantedScopes: ['arcops:read'],
    });

    const reg = await router.handleRequest(
      new Request(`${ISSUER}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Role Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: 'arcops:read arcops:write arcops:manage',
          token_endpoint_auth_method: 'none',
        }),
      }),
    );
    const regJson = (await reg.json()) as { client_id: string };
    const clientId = regJson.client_id;
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
    const verifier = 'role-ceiling-pkce-verifier-value-with-43-plus-chars';
    const challenge = sha256Base64Url(verifier);

    // 1. Plain member requesting arcops:write or arcops:manage is denied at /oauth/authorize
    const memberDenied = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=${encodeURIComponent('arcops:read arcops:write')}&state=r1`,
      ),
    );
    expect(memberDenied.status).toBe(302);
    expect(new URL(memberDenied.headers.get('location')!).searchParams.get('error')).toBe(
      'access_denied',
    );
    const memberManageDenied = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=${encodeURIComponent('arcops:read arcops:manage')}&state=r2`,
      ),
    );
    expect(memberManageDenied.status).toBe(302);
    expect(new URL(memberManageDenied.headers.get('location')!).searchParams.get('error')).toBe(
      'access_denied',
    );

    // 2. Admin sees explicit consent disclosure for arcops:manage, obtains token, then is demoted
    liveRole = 'admin';
    const consentPage = await router.handleRequest(
      new Request(
        `${ISSUER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=${encodeURIComponent('arcops:read arcops:write arcops:manage')}&state=r3`,
      ),
    );
    expect(consentPage.status).toBe(200);
    const consentHtml = await consentPage.text();
    expect(consentHtml).toContain(
      'Register new products and list or create read-only report share links',
    );
    expect(consentHtml).toContain('save safety-checked social post drafts');

    const approved = await router.handleRequest(
      new Request(`${ISSUER}/oauth/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ISSUER },
        body: new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'arcops:read arcops:write arcops:manage',
          resource: RESOURCE,
          org_id: 'org-role',
          decision: 'approve',
        }).toString(),
      }),
    );
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await router.handleRequest(
      new Request(`${ISSUER}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: RESOURCE,
        }).toString(),
      }),
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // Before demotion: write and manage scopes granted + orgRole='admin'
    const asAdmin = await router.verifyAccessToken(`Bearer ${tokJson.access_token}`, {
      requiredScopes: ['arcops:write', 'arcops:manage'],
    });
    expect(asAdmin.ok).toBe(true);
    if (asAdmin.ok) expect(asAdmin.orgRole).toBe('admin');

    // After demotion to member: both write and manage scopes are stripped on verify & refresh fails
    liveRole = 'member';
    const demotedWrite = await router.verifyAccessToken(`Bearer ${tokJson.access_token}`, {
      requiredScopes: ['arcops:write'],
    });
    expect(demotedWrite.ok).toBe(false);
    if (!demotedWrite.ok) expect(demotedWrite.status).toBe(403);

    const demotedManage = await router.verifyAccessToken(`Bearer ${tokJson.access_token}`, {
      requiredScopes: ['arcops:manage'],
    });
    expect(demotedManage.ok).toBe(false);
    if (!demotedManage.ok) expect(demotedManage.status).toBe(403);

    const demotedRead = await router.verifyAccessToken(`Bearer ${tokJson.access_token}`, {
      requiredScopes: ['arcops:read'],
    });
    expect(demotedRead.ok).toBe(true);
    if (demotedRead.ok) expect(demotedRead.scope).toBe('read');

    const demotedRefresh = await router.handleRequest(
      new Request(`${ISSUER}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: tokJson.refresh_token,
        }).toString(),
      }),
    );
    expect(demotedRefresh.status).toBe(400);
  });

  it('makes public (none) DCR idempotent while keeping confidential DCR distinct and enforcing client match on token exchange', async () => {
    const h = setupTestHarness();
    const redirectA = 'https://www.workbuddy.cn/console/as/p/connector/oauth/arcops/connect';
    const redirectB = 'https://claude.ai/api/mcp/auth_callback';

    // 1. Two identical public DCR calls (even with reordered redirect_uris and scope) return the exact same client_id
    const pub1 = await h.registerClient({
      client_name: 'CodeBuddy',
      redirect_uris: [redirectA, redirectB],
      grant_types: ['refresh_token', 'authorization_code'],
      response_types: ['code'],
      scope: 'openid arcops:read email',
      token_endpoint_auth_method: 'none',
    });
    const pub2 = await h.registerClient({
      client_name: 'CodeBuddy',
      redirect_uris: [redirectB, redirectA],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'email arcops:read openid',
      token_endpoint_auth_method: 'none',
    });
    expect(pub1.status).toBe(201);
    expect(pub2.status).toBe(201);
    expect(pub2.json.client_id).toBe(pub1.json.client_id);
    expect(pub2.json.client_id_issued_at).toBe(pub1.json.client_id_issued_at);

    // 2. Authorization code issued to pub1 exchanges cleanly using pub2's client_id
    const verifier = 'idempotent-dcr-pkce-verifier-with-43-plus-characters';
    const challenge = sha256Base64Url(verifier);
    const approved = await h.approveAuthorize({
      clientId: String(pub1.json.client_id),
      redirectUri: redirectA,
      codeChallenge: challenge,
      state: 'idem1',
    });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tokOk = await h.exchangeToken({
      grant_type: 'authorization_code',
      client_id: String(pub2.json.client_id),
      code,
      redirect_uri: redirectA,
      code_verifier: verifier,
    });
    expect(tokOk.status).toBe(200);
    expect(typeof tokOk.json.access_token).toBe('string');

    // 3. Different redirect_uri, scope, or client_name produces a distinct client_id
    const diffName = await h.registerClient({
      client_name: 'OtherBuddy',
      redirect_uris: [redirectA, redirectB],
      scope: 'openid arcops:read email',
      token_endpoint_auth_method: 'none',
    });
    const diffRedirect = await h.registerClient({
      client_name: 'CodeBuddy',
      redirect_uris: [redirectA],
      scope: 'openid arcops:read email',
      token_endpoint_auth_method: 'none',
    });
    const diffScope = await h.registerClient({
      client_name: 'CodeBuddy',
      redirect_uris: [redirectA, redirectB],
      scope: 'openid arcops:read',
      token_endpoint_auth_method: 'none',
    });
    expect(diffName.json.client_id).not.toBe(pub1.json.client_id);
    expect(diffRedirect.json.client_id).not.toBe(pub1.json.client_id);
    expect(diffScope.json.client_id).not.toBe(pub1.json.client_id);

    // 4. Cross-client code redemption still returns 400 invalid_grant
    const approvedCross = await h.approveAuthorize({
      clientId: String(pub1.json.client_id),
      redirectUri: redirectA,
      codeChallenge: challenge,
      state: 'idem2',
    });
    const codeCross = new URL(approvedCross.headers.get('location')!).searchParams.get('code')!;
    const mismatch = await h.exchangeToken({
      grant_type: 'authorization_code',
      client_id: String(diffName.json.client_id),
      code: codeCross,
      redirect_uri: redirectA,
      code_verifier: verifier,
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error).toBe('invalid_grant');
    expect(mismatch.json.error_description).toBe('Authorization code client mismatch');

    // 5. Confidential DCR always returns distinct client_id and client_secret
    const conf1 = await h.registerClient({
      client_name: 'Confidential Client',
      redirect_uris: [redirectB],
      token_endpoint_auth_method: 'client_secret_post',
    });
    const conf2 = await h.registerClient({
      client_name: 'Confidential Client',
      redirect_uris: [redirectB],
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect(conf1.status).toBe(201);
    expect(conf2.status).toBe(201);
    expect(conf2.json.client_id).not.toBe(conf1.json.client_id);
    expect(conf2.json.client_secret).not.toBe(conf1.json.client_secret);
  });
});
