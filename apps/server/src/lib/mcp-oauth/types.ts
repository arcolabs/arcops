export const MCP_CONNECTOR_PATH = '/api/mcp/connector';

export const MCP_OAUTH_SCOPES = [
  'arcops:read',
  'arcops:write',
  'arcops:manage',
  'openid',
  'email',
  'profile',
] as const;

export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

export interface McpOAuthClientRecord {
  id?: string;
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  scope: string;
  tokenEndpointAuthMethod: string;
  createdAt?: Date;
}

export interface McpOAuthCodeRecord {
  id?: string;
  codeHash: string;
  clientId: string;
  userId: string;
  orgId: string;
  redirectUri: string;
  scope: string;
  resource: string | null;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  nonce?: string | null;
  authTime?: Date | null;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt?: Date;
}

export interface McpOAuthTokenRecord {
  id?: string;
  tokenHash: string;
  refreshTokenHash: string | null;
  familyId: string;
  clientId: string;
  userId: string;
  orgId: string;
  scope: string;
  resource: string;
  expiresAt: Date;
  refreshExpiresAt: Date | null;
  revokedAt: Date | null;
  createdAt?: Date;
}

export interface RotateRefreshTokenParams {
  refreshTokenHash: string;
  clientId: string;
  now: Date;
  nextTokenHash: string;
  nextRefreshTokenHash: string;
  nextExpiresAt: Date;
  nextRefreshExpiresAt: Date;
  requestedScope?: string;
  requestedResource?: string | null;
}

export type RotateRefreshTokenResult =
  | { ok: true; token: McpOAuthTokenRecord }
  | { ok: false; reason: 'invalid_grant' | 'invalid_scope' | 'invalid_target' };

export interface McpOAuthRepository {
  createClient(client: McpOAuthClientRecord): Promise<McpOAuthClientRecord>;
  getClientById(clientId: string): Promise<McpOAuthClientRecord | null>;
  saveAuthorizationCode(code: McpOAuthCodeRecord): Promise<void>;
  getAuthorizationCode(codeHash: string, now: Date): Promise<McpOAuthCodeRecord | null>;
  redeemAuthorizationCode(
    codeHash: string,
    now: Date,
    token: McpOAuthTokenRecord,
  ): Promise<McpOAuthCodeRecord | null>;
  saveToken(token: McpOAuthTokenRecord): Promise<void>;
  findActiveTokenByHash(tokenHash: string, now: Date): Promise<McpOAuthTokenRecord | null>;
  rotateRefreshToken(params: RotateRefreshTokenParams): Promise<RotateRefreshTokenResult>;
  revokeTokenByHash(tokenOrRefreshHash: string, now: Date, clientId?: string): Promise<boolean>;
}

export interface McpOAuthUserOrg {
  orgId: string;
  name: string;
  slug: string;
  role: string;
}

export interface McpOAuthAuthenticatedUser {
  userId: string;
  email?: string;
  name?: string;
  activeOrgId?: string | null;
  authTime?: Date;
}

export interface McpOAuthRateLimiter {
  check(bucket: 'register' | 'token' | 'authorize', request: Request): Promise<boolean> | boolean;
}

export interface McpOAuthConsentContext {
  client: McpOAuthClientRecord;
  user: McpOAuthAuthenticatedUser;
  orgs: McpOAuthUserOrg[];
  selectedOrgId: string;
  scopes: string[];
  state: string | null;
  hiddenParams: Record<string, string>;
  actionUrl: string;
}

export interface McpOAuthOidcConfig {
  signingAlg: 'RS256';
  getJwks(): Promise<{ keys: Record<string, unknown>[] }>;
  signIdToken(claims: Record<string, unknown>): Promise<string>;
  getUserClaims(userId: string, scopes: string[]): Promise<Record<string, unknown> | null>;
  idTokenTtlSec?: number;
}

export interface McpOAuthRouterConfig {
  repository: McpOAuthRepository;
  issuerUrl: string;
  resourceUrl?: string;
  resourceName?: string;
  scopesSupported: readonly string[];
  defaultScope?: string;
  loginUrl?: string;
  consentMode?: 'auto' | 'prompt';
  authenticateUser: (request: Request) => Promise<McpOAuthAuthenticatedUser | null>;
  listUserOrgs: (userId: string) => Promise<McpOAuthUserOrg[]>;
  verifyOrgMembership: (userId: string, orgId: string) => Promise<boolean>;
  resolveOrgRole?: (userId: string, orgId: string) => Promise<string | null>;
  onUnauthenticated?: (
    request: Request,
    authorizeUrl: URL,
    opts?: { reauth?: boolean },
  ) => Promise<Response> | Response;
  onNoWorkspace?: (request: Request, authorizeUrl: URL) => Promise<Response> | Response;
  renderConsentPage?: (ctx: McpOAuthConsentContext) => Promise<Response> | Response;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  codeTtlSec?: number;
  now?: () => Date;
  rateLimiter?: McpOAuthRateLimiter;
  authorizationResponseIss?: boolean;
  resourceIndicators?: readonly string[];
  alwaysGrantedScopes?: readonly string[];
  freshnessSecret?: string;
  oidc?: McpOAuthOidcConfig;
  cors?: boolean;
  enforceSameOriginConsent?: boolean;
}

export type McpOAuthResolution =
  | {
      ok: true;
      orgId: string;
      baUserId: string;
      legacyUserId: number | null;
      email: string | null;
      clientId: string;
      tokenId: string;
      orgRole?: string | null;
      scopes: string[];
      scope: 'read' | 'write';
      resource: string;
      expiresAt: Date;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: 'invalid_token' | 'insufficient_scope';
      errorDescription: string;
      wwwAuthenticate: string;
    };

export interface VerifyMcpOAuthTokenDeps {
  repository: McpOAuthRepository;
  origin: string;
  resourcePath?: string;
  expectedResource?: string;
  requiredScopes?: readonly string[];
  enforceResource?: boolean;
  verifyOrgMembership?: (userId: string, orgId: string) => Promise<boolean>;
  resolveOrgRole?: (userId: string, orgId: string) => Promise<string | null>;
  resolveUserMeta?: (
    userId: string,
  ) => Promise<{ legacyUserId: number | null; email: string | null }>;
  now?: () => Date;
}

export interface McpOAuthRouter {
  handleRequest(request: Request): Promise<Response>;
  verifyAccessToken(
    authHeaderOrRequest: string | Request | null | undefined,
    options?: Partial<Omit<VerifyMcpOAuthTokenDeps, 'repository' | 'origin'>>,
  ): Promise<McpOAuthResolution>;
}
