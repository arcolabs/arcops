import { createHash, createPrivateKey, randomBytes, randomUUID } from 'node:crypto';
import { sha256Hex } from '@/lib/hash';
import { SignJWT } from 'jose';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';

import {
  githubInstallSessions,
  githubSiteBindings,
  githubWebhookDeliveries,
  githubWorkspaceConnections,
  mikaTasks,
  siteGitSources,
  type GithubPermissionSnapshot,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import {
  githubPullRequestReadTokenRequest,
  githubReadTokenRequest,
  githubReleaseTokenRequest,
  githubWriteTokenRequest,
} from '@/lib/github-token-scope';

const GITHUB_API = 'https://api.github.com';
const GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 12_000;
const INSTALL_SESSION_TTL_MS = 10 * 60_000;

export class GithubIntegrationError extends Error {
  constructor(
    public readonly code:
      | 'github_app_not_configured'
      | 'github_install_state_invalid'
      | 'github_installation_not_authorized'
      | 'github_installation_claimed'
      | 'github_connection_not_found'
      | 'github_connection_inactive'
      | 'github_repository_not_found'
      | 'github_execution_binding_required'
      | 'github_permissions_missing'
      | 'github_provider_unavailable',
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'GithubIntegrationError';
  }
}

type GithubAppConfig = {
  appId: string;
  appSlug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  webhookSecret: string;
};

export type GithubInstallation = {
  id: number;
  account: { id: number; login: string; type: string } | null;
  repository_selection: 'all' | 'selected';
  permissions: Record<string, string>;
  events: string[];
  suspended_at: string | null;
};

type GithubRepository = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  archived: boolean;
  html_url: string;
  clone_url: string;
  default_branch: string;
  homepage: string | null;
  pushed_at: string | null;
};

export type GithubRepositoryView = {
  id: string;
  name: string;
  full_name: string;
  private: boolean;
  archived: boolean;
  html_url: string;
  clone_url: string;
  default_branch: string;
  homepage: string | null;
  pushed_at: string | null;
};

export function normalizePrivateKey(value: string): string {
  return value
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\+r\\+n/g, '\n')
    .replace(/\\+n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
}

export function githubAppConfig(): GithubAppConfig | null {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const appSlug = process.env.GITHUB_APP_SLUG?.trim();
  const clientId = process.env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim();
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.trim();
  const webhookSecret = process.env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  if (!appId || !appSlug || !clientId || !clientSecret || !privateKey || !webhookSecret)
    return null;
  return {
    appId,
    appSlug,
    clientId,
    clientSecret,
    privateKey: normalizePrivateKey(privateKey),
    webhookSecret,
  };
}

export function githubIntegrationEnabled(): boolean {
  return process.env.GITHUB_INTEGRATION_ENABLED !== '0';
}

export function githubAppAvailable(): boolean {
  return githubIntegrationEnabled() && githubAppConfig() !== null;
}

export function githubPublishEnabled(): boolean {
  return process.env.GITHUB_PUBLISH_ENABLED === '1' && githubAppAvailable();
}

export function githubReleaseEnabled(): boolean {
  return process.env.GITHUB_RELEASE_ENABLED === '1' && githubPublishEnabled();
}

function requireConfig(): GithubAppConfig {
  if (!githubIntegrationEnabled()) {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'GitHub integration is temporarily unavailable.',
    );
  }
  const config = githubAppConfig();
  if (!config) {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'GitHub App installation is not available in this Arcops environment.',
    );
  }
  return config;
}

function stateHash(state: string): string {
  return sha256Hex(state);
}

function providerError(status: number): GithubIntegrationError {
  const invalidGrant = status === 401 || status === 403 || status === 404;
  return new GithubIntegrationError(
    invalidGrant ? 'github_connection_inactive' : 'github_provider_unavailable',
    invalidGrant ? 409 : 502,
    invalidGrant
      ? 'GitHub no longer grants access to this installation.'
      : 'GitHub is temporarily unavailable. Try again shortly.',
  );
}

async function githubRequest<T>(
  url: string,
  input: { token?: string; method?: 'GET' | 'POST'; body?: Record<string, unknown> } = {},
): Promise<T> {
  const response = await fetch(url, {
    method: input.method ?? 'GET',
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': 'arcops-github-app',
      ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
      ...(input.body ? { 'content-type': 'application/json' } : {}),
    },
    body: input.body ? JSON.stringify(input.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => {
    throw new GithubIntegrationError(
      'github_provider_unavailable',
      502,
      'GitHub is temporarily unavailable. Try again shortly.',
    );
  });
  if (!response.ok) throw providerError(response.status);
  return response.json() as Promise<T>;
}

async function appJwt(): Promise<string> {
  const config = requireConfig();
  let key: ReturnType<typeof createPrivateKey>;
  try {
    // GitHub App downloads may be PKCS#1 or PKCS#8 PEM. Node's parser accepts
    // both while jose's importPKCS8 helper deliberately accepts only PKCS#8.
    key = createPrivateKey(config.privateKey);
  } catch {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'The GitHub App private key is invalid.',
    );
  }
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(config.appId)
    .setIssuedAt(now - 30)
    .setExpirationTime(now + 8 * 60)
    .sign(key);
}

async function exchangeUserCode(code: string): Promise<string> {
  const config = requireConfig();
  const response = await fetch(GITHUB_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'arcops-github-app',
    },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
  if (!response?.ok) throw providerError(response?.status ?? 502);
  const payload = (await response.json()) as { access_token?: unknown; error?: unknown };
  if (typeof payload.access_token !== 'string' || !payload.access_token) {
    throw new GithubIntegrationError(
      'github_installation_not_authorized',
      409,
      'GitHub did not authorize this installation for the current user.',
    );
  }
  return payload.access_token;
}

function normalizePermissions(value: Record<string, string>): GithubPermissionSnapshot {
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, 'read' | 'write'] => entry[1] === 'read' || entry[1] === 'write',
    ),
  );
}

function assertInstallationShape(installation: GithubInstallation): void {
  if (
    !installation.account ||
    !Number.isSafeInteger(installation.id) ||
    !Number.isSafeInteger(installation.account.id) ||
    !installation.account.login ||
    !['Organization', 'User'].includes(installation.account.type) ||
    !['all', 'selected'].includes(installation.repository_selection)
  ) {
    throw new GithubIntegrationError(
      'github_provider_unavailable',
      502,
      'GitHub returned an unsupported installation record.',
    );
  }
}

function assertContentsPermission(installation: GithubInstallation): void {
  if (!['read', 'write'].includes(installation.permissions.contents ?? '')) {
    throw new GithubIntegrationError(
      'github_permissions_missing',
      409,
      'The Arcops GitHub App needs repository contents read access.',
    );
  }
}

async function installationVisibleToUser(
  userToken: string,
  installationId: string,
): Promise<boolean> {
  for (let page = 1; page <= 10; page += 1) {
    const payload = await githubRequest<{ installations: GithubInstallation[] }>(
      `${GITHUB_API}/user/installations?per_page=100&page=${page}`,
      { token: userToken },
    );
    if (payload.installations.some((installation) => String(installation.id) === installationId))
      return true;
    if (payload.installations.length < 100) return false;
  }
  return false;
}

export async function authorizeGithubInstallation(input: {
  code: string;
  installationId: string;
}): Promise<GithubInstallation> {
  if (!/^\d{1,32}$/.test(input.installationId)) {
    throw new GithubIntegrationError(
      'github_installation_not_authorized',
      409,
      'GitHub did not return a valid installation.',
    );
  }
  // The setup URL's installation_id is attacker-controlled. A short-lived
  // user token proves that the human completing this flow can access the same
  // installation before Arcops trusts it.
  const userToken = await exchangeUserCode(input.code);
  if (!(await installationVisibleToUser(userToken, input.installationId))) {
    throw new GithubIntegrationError(
      'github_installation_not_authorized',
      403,
      'The current GitHub user cannot administer this installation.',
    );
  }
  const installation = await githubRequest<GithubInstallation>(
    `${GITHUB_API}/app/installations/${input.installationId}`,
    { token: await appJwt() },
  );
  assertInstallationShape(installation);
  assertContentsPermission(installation);
  if (installation.suspended_at) {
    throw new GithubIntegrationError(
      'github_connection_inactive',
      409,
      'This GitHub App installation is suspended.',
    );
  }
  return installation;
}

export async function createGithubInstallSession(input: {
  orgId: string;
  userId: string;
  siteId: number | null;
  // Devin-style target pre-selection: when we already know which GitHub
  // account the installation belongs to (e.g. reconnecting a broken
  // connection), GitHub skips its account picker for that target.
  targetAccountId?: string | null;
}): Promise<{ state: string; url: string }> {
  const config = requireConfig();
  const state = randomBytes(32).toString('base64url');
  await systemDb.insert(githubInstallSessions).values({
    stateHash: stateHash(state),
    orgId: input.orgId,
    userId: input.userId,
    siteId: input.siteId,
    expiresAt: new Date(Date.now() + INSTALL_SESSION_TTL_MS),
  });
  const target = input.targetAccountId?.trim();
  const targetQuery = target ? `&target_id=${encodeURIComponent(target)}` : '';
  return {
    state,
    url: `https://github.com/apps/${encodeURIComponent(config.appSlug)}/installations/new?state=${encodeURIComponent(state)}${targetQuery}`,
  };
}

export async function consumeGithubInstallSession(input: {
  state: string;
  orgId: string;
  userId: string;
}): Promise<{ siteId: number | null } | null> {
  const [session] = await systemDb
    .update(githubInstallSessions)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(githubInstallSessions.stateHash, stateHash(input.state)),
        eq(githubInstallSessions.orgId, input.orgId),
        eq(githubInstallSessions.userId, input.userId),
        isNull(githubInstallSessions.consumedAt),
        gt(githubInstallSessions.expiresAt, new Date()),
      ),
    )
    .returning({ siteId: githubInstallSessions.siteId });
  return session ?? null;
}

export async function saveGithubWorkspaceConnection(input: {
  orgId: string;
  userId: string;
  installation: GithubInstallation;
}) {
  const installation = input.installation;
  assertInstallationShape(installation);
  return systemDb.transaction(async (tx) => {
    const now = new Date();
    const values = {
      connectionUid: `ghc_${randomUUID().replaceAll('-', '')}`,
      orgId: input.orgId,
      installationId: String(installation.id),
      accountLogin: installation.account!.login,
      accountId: String(installation.account!.id),
      accountType: installation.account!.type,
      repositorySelection: installation.repository_selection,
      permissions: normalizePermissions(installation.permissions),
      events: installation.events,
      status: 'active',
      lastHealthCheckAt: now,
      lastHealthStatus: 'ok',
      lastHealthError: null,
      createdByUserId: input.userId,
      connectedAt: now,
      suspendedAt: null,
      disconnectedAt: null,
      updatedAt: now,
    } as const;
    const [inserted] = await tx
      .insert(githubWorkspaceConnections)
      .values(values)
      .onConflictDoNothing({ target: githubWorkspaceConnections.installationId })
      .returning();
    if (inserted) return inserted;

    const [existing] = await tx
      .select()
      .from(githubWorkspaceConnections)
      .where(eq(githubWorkspaceConnections.installationId, String(installation.id)))
      .limit(1);
    if (!existing || existing.orgId !== input.orgId) {
      throw new GithubIntegrationError(
        'github_installation_claimed',
        409,
        'This GitHub installation is already connected to another Workspace.',
      );
    }
    const [updated] = await tx
      .update(githubWorkspaceConnections)
      .set({
        accountLogin: values.accountLogin,
        accountId: values.accountId,
        accountType: values.accountType,
        repositorySelection: values.repositorySelection,
        permissions: values.permissions,
        events: values.events,
        status: 'active',
        lastHealthCheckAt: now,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        suspendedAt: null,
        disconnectedAt: null,
        connectedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(githubWorkspaceConnections.id, existing.id),
          eq(githubWorkspaceConnections.orgId, input.orgId),
        ),
      )
      .returning();
    if (!updated) {
      throw new GithubIntegrationError(
        'github_provider_unavailable',
        502,
        'Arcops could not persist the GitHub installation.',
      );
    }
    return updated;
  });
}

export async function listGithubWorkspaceConnections(orgId: string) {
  return systemDb
    .select()
    .from(githubWorkspaceConnections)
    .where(eq(githubWorkspaceConnections.orgId, orgId));
}

export async function getGithubConnection(orgId: string, connectionUid: string) {
  const [connection] = await systemDb
    .select()
    .from(githubWorkspaceConnections)
    .where(
      and(
        eq(githubWorkspaceConnections.orgId, orgId),
        eq(githubWorkspaceConnections.connectionUid, connectionUid),
      ),
    )
    .limit(1);
  return connection ?? null;
}

async function installationToken(installationId: string): Promise<string> {
  const payload = await githubRequest<{ token: string }>(
    `${GITHUB_API}/app/installations/${installationId}/access_tokens`,
    {
      token: await appJwt(),
      method: 'POST',
      // Down-scope every read token even if the installed App gains broader
      // permissions in the future.
      body: { permissions: { contents: 'read' } },
    },
  );
  if (!payload.token) throw providerError(502);
  return payload.token;
}

async function mintScopedInstallationToken(
  installationId: string,
  repositoryId: string,
  buildBody: (repoId: string) => Record<string, unknown>,
): Promise<string> {
  let body: Record<string, unknown>;
  try {
    body = buildBody(repositoryId);
  } catch {
    throw new GithubIntegrationError(
      'github_repository_not_found',
      404,
      'The bound GitHub repository is invalid.',
    );
  }
  const payload = await githubRequest<{ token: string }>(
    `${GITHUB_API}/app/installations/${installationId}/access_tokens`,
    {
      token: await appJwt(),
      method: 'POST',
      body,
    },
  );
  if (!payload.token) throw providerError(502);
  return payload.token;
}

export async function createGithubWriteToken(input: {
  installationId: string;
  repositoryId: string;
  permissions: GithubPermissionSnapshot;
}): Promise<string> {
  if (!githubPublishEnabled()) {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'GitHub publishing is temporarily unavailable.',
    );
  }
  if (input.permissions.contents !== 'write' || input.permissions.pull_requests !== 'write') {
    throw new GithubIntegrationError(
      'github_permissions_missing',
      409,
      'Reconnect GitHub and approve Contents and Pull requests write access before publishing.',
    );
  }
  return mintScopedInstallationToken(input.installationId, input.repositoryId, (repoId) =>
    githubWriteTokenRequest(repoId),
  );
}

export async function createGithubReleaseToken(input: {
  installationId: string;
  repositoryId: string;
  permissions: GithubPermissionSnapshot;
}): Promise<string> {
  if (!githubReleaseEnabled()) {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'GitHub release is temporarily unavailable.',
    );
  }
  if (input.permissions.contents !== 'write' || input.permissions.pull_requests !== 'write') {
    throw new GithubIntegrationError(
      'github_permissions_missing',
      409,
      'Reconnect GitHub and approve Contents and Pull requests write access before publishing.',
    );
  }
  if (!['read', 'write'].includes(input.permissions.checks ?? '')) {
    throw new GithubIntegrationError(
      'github_permissions_missing',
      409,
      'Reconnect GitHub and approve Checks read access before auto-merging pull requests, or leave the PR open for the normal gated merge path.',
    );
  }
  return mintScopedInstallationToken(input.installationId, input.repositoryId, (repoId) =>
    githubReleaseTokenRequest(repoId, input.permissions),
  );
}

export async function createGithubReadToken(input: {
  installationId: string;
  repositoryId: string;
  permissions: GithubPermissionSnapshot;
}): Promise<string> {
  if (!githubAppAvailable()) {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'GitHub repository access is temporarily unavailable.',
    );
  }
  if (!['read', 'write'].includes(input.permissions.contents ?? '')) {
    throw new GithubIntegrationError(
      'github_permissions_missing',
      409,
      'Reconnect GitHub and approve Contents access before execution.',
    );
  }
  return mintScopedInstallationToken(input.installationId, input.repositoryId, (repoId) =>
    githubReadTokenRequest(repoId),
  );
}

export async function createGithubPullRequestReadToken(input: {
  installationId: string;
  repositoryId: string;
  permissions: GithubPermissionSnapshot;
}): Promise<string> {
  if (!githubAppAvailable()) {
    throw new GithubIntegrationError(
      'github_app_not_configured',
      503,
      'GitHub repository access is temporarily unavailable.',
    );
  }
  if (
    !['read', 'write'].includes(input.permissions.contents ?? '') ||
    !['read', 'write'].includes(input.permissions.pull_requests ?? '')
  ) {
    throw new GithubIntegrationError(
      'github_permissions_missing',
      409,
      'Reconnect GitHub and approve Contents and Pull requests access before checking release status.',
    );
  }
  return mintScopedInstallationToken(input.installationId, input.repositoryId, (repoId) =>
    githubPullRequestReadTokenRequest(repoId),
  );
}

function repositoryView(repository: GithubRepository): GithubRepositoryView {
  return {
    id: String(repository.id),
    name: repository.name,
    full_name: repository.full_name,
    private: repository.private,
    archived: repository.archived,
    html_url: repository.html_url,
    clone_url: repository.clone_url,
    default_branch: repository.default_branch,
    homepage: repository.homepage ?? null,
    pushed_at: repository.pushed_at ?? null,
  };
}

export type RepositorySetupSignals = {
  repositoryFullName: string;
  defaultBranch: string;
  treePaths: string[];
  packageJson: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  } | null;
};

// L2a setup detection IO: read the bound repository's tree and root
// package.json so the setup flow can propose mappings and verification
// commands as confirmations instead of form fields.
async function probeRepositorySignals(input: {
  installationId: string;
  fullName: string;
  defaultBranch: string;
}): Promise<RepositorySetupSignals> {
  const token = await installationToken(input.installationId);
  const fullName = input.fullName;

  const tree = await githubRequest<{
    tree: Array<{ path: string; type: string }>;
    truncated: boolean;
  }>(
    `${GITHUB_API}/repos/${fullName}/git/trees/${encodeURIComponent(input.defaultBranch)}?recursive=1`,
    { token },
  );
  const treePaths = tree.tree
    .filter((entry) => entry.type === 'blob')
    .map((entry) => entry.path)
    .slice(0, 100_000);

  let packageJson: RepositorySetupSignals['packageJson'] = null;
  if (treePaths.includes('package.json')) {
    try {
      const file = await githubRequest<{ content: string }>(
        `${GITHUB_API}/repos/${fullName}/contents/package.json?ref=${encodeURIComponent(input.defaultBranch)}`,
        { token },
      );
      packageJson = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    } catch {
      packageJson = null;
    }
  }

  return {
    repositoryFullName: fullName,
    defaultBranch: input.defaultBranch,
    treePaths,
    packageJson,
  };
}

// Pre-binding probe: the merged confirmation card needs setup detection before
// any binding exists, addressed by workspace connection + repository id.
export async function readRepositorySignalsForConnection(input: {
  orgId: string;
  connectionUid: string;
  repositoryId: string;
}): Promise<RepositorySetupSignals> {
  const repositories = await listGithubRepositories({
    orgId: input.orgId,
    connectionUid: input.connectionUid,
  });
  const repository = repositories.find((candidate) => candidate.id === input.repositoryId);
  if (!repository || repository.archived) {
    throw new GithubIntegrationError(
      'github_repository_not_found',
      404,
      'The selected repository is not available to this GitHub installation.',
    );
  }
  const connection = await getGithubConnection(input.orgId, input.connectionUid);
  if (!connection) {
    throw new GithubIntegrationError(
      'github_connection_not_found',
      404,
      'GitHub connection not found.',
    );
  }
  return probeRepositorySignals({
    installationId: connection.installationId,
    fullName: repository.full_name,
    defaultBranch: repository.default_branch,
  });
}
export async function readRepositorySetupSignals(input: {
  orgId: string;
  siteId: number;
}): Promise<RepositorySetupSignals> {
  const state = await getGithubSiteState(input.orgId, input.siteId);
  if (!state || state.bindingStatus !== 'active' || state.installationStatus !== 'active') {
    throw new GithubIntegrationError(
      'github_execution_binding_required',
      409,
      'Connect this Product to its exact GitHub repository first.',
    );
  }
  const [connection] = await systemDb
    .select({
      installationId: githubWorkspaceConnections.installationId,
      status: githubWorkspaceConnections.status,
    })
    .from(githubWorkspaceConnections)
    .where(
      and(
        eq(githubWorkspaceConnections.orgId, input.orgId),
        eq(githubWorkspaceConnections.connectionUid, state.connectionUid),
      ),
    )
    .limit(1);
  if (!connection || connection.status !== 'active') {
    throw new GithubIntegrationError(
      'github_connection_inactive',
      409,
      'Reconnect this GitHub installation first.',
    );
  }
  return probeRepositorySignals({
    installationId: connection.installationId,
    fullName: state.repositoryFullName,
    defaultBranch: state.defaultBranch,
  });
}

export async function listGithubRepositories(input: {
  orgId: string;
  connectionUid: string;
}): Promise<GithubRepositoryView[]> {
  const connection = await getGithubConnection(input.orgId, input.connectionUid);
  if (!connection) {
    throw new GithubIntegrationError(
      'github_connection_not_found',
      404,
      'GitHub connection not found.',
    );
  }
  if (connection.status !== 'active') {
    throw new GithubIntegrationError(
      'github_connection_inactive',
      409,
      'Reconnect this GitHub installation first.',
    );
  }
  const token = await installationToken(connection.installationId);
  const repositories: GithubRepositoryView[] = [];
  try {
    for (let page = 1; page <= 10; page += 1) {
      const payload = await githubRequest<{ repositories: GithubRepository[] }>(
        `${GITHUB_API}/installation/repositories?per_page=100&page=${page}`,
        { token },
      );
      repositories.push(...payload.repositories.map(repositoryView));
      if (payload.repositories.length < 100) break;
    }
    await systemDb
      .update(githubWorkspaceConnections)
      .set({
        lastHealthCheckAt: new Date(),
        lastHealthStatus: 'ok',
        lastHealthError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(githubWorkspaceConnections.id, connection.id),
          eq(githubWorkspaceConnections.orgId, input.orgId),
        ),
      );
    return repositories.sort((a, b) => a.full_name.localeCompare(b.full_name));
  } catch (error) {
    await systemDb
      .update(githubWorkspaceConnections)
      .set({
        lastHealthCheckAt: new Date(),
        lastHealthStatus: 'fail',
        lastHealthError:
          error instanceof GithubIntegrationError ? error.code : 'github_provider_unavailable',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(githubWorkspaceConnections.id, connection.id),
          eq(githubWorkspaceConnections.orgId, input.orgId),
        ),
      );
    throw error;
  }
}

export async function getGithubSiteState(orgId: string, siteId: number) {
  const [row] = await systemDb
    .select({
      siteId: githubSiteBindings.siteId,
      connectionUid: githubWorkspaceConnections.connectionUid,
      installationStatus: githubWorkspaceConnections.status,
      accountLogin: githubWorkspaceConnections.accountLogin,
      accountType: githubWorkspaceConnections.accountType,
      repositorySelection: githubWorkspaceConnections.repositorySelection,
      repositoryId: githubSiteBindings.repositoryId,
      repositoryFullName: githubSiteBindings.repositoryFullName,
      repositoryHtmlUrl: githubSiteBindings.repositoryHtmlUrl,
      defaultBranch: githubSiteBindings.defaultBranch,
      bindingStatus: githubSiteBindings.status,
      lastVerifiedAt: githubSiteBindings.lastVerifiedAt,
      lastError: githubSiteBindings.lastError,
      bindingVersion: githubSiteBindings.bindingVersion,
      linkedAt: githubSiteBindings.linkedAt,
      updatedAt: githubSiteBindings.updatedAt,
      sourceRepositoryUrl: siteGitSources.repositoryUrl,
      sourceRef: siteGitSources.defaultRef,
    })
    .from(githubSiteBindings)
    .innerJoin(
      githubWorkspaceConnections,
      and(
        eq(githubWorkspaceConnections.id, githubSiteBindings.connectionId),
        eq(githubWorkspaceConnections.orgId, githubSiteBindings.orgId),
      ),
    )
    .leftJoin(
      siteGitSources,
      and(
        eq(siteGitSources.siteId, githubSiteBindings.siteId),
        eq(siteGitSources.orgId, githubSiteBindings.orgId),
      ),
    )
    .where(and(eq(githubSiteBindings.orgId, orgId), eq(githubSiteBindings.siteId, siteId)))
    .limit(1);
  return row ?? null;
}

export type GithubSiteState = NonNullable<Awaited<ReturnType<typeof getGithubSiteState>>>;

// Wire shape shared by the binding GET/PUT and the atomic confirm-setup
// action so every surface reads the binding identically.
export function presentGithubSiteState(row: GithubSiteState | null) {
  if (!row) return null;
  const sourceMatches = row.sourceRepositoryUrl === `${row.repositoryHtmlUrl}.git`;
  return {
    site_id: row.siteId,
    connection_uid: row.connectionUid,
    installation_status: row.installationStatus,
    account: { login: row.accountLogin, type: row.accountType },
    repository_selection: row.repositorySelection,
    repository: {
      id: row.repositoryId,
      full_name: row.repositoryFullName,
      html_url: row.repositoryHtmlUrl,
      default_branch: row.defaultBranch,
    },
    binding_status: row.bindingStatus,
    binding_version: row.bindingVersion,
    source_matches_binding: sourceMatches,
    source_configured: Boolean(row.sourceRepositoryUrl),
    last_verified_at: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null,
    last_error: row.lastError,
    linked_at: row.linkedAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export async function bindGithubRepository(input: {
  orgId: string;
  siteId: number;
  connectionUid: string;
  repositoryId: string;
}) {
  const repositories = await listGithubRepositories({
    orgId: input.orgId,
    connectionUid: input.connectionUid,
  });
  const repository = repositories.find((candidate) => candidate.id === input.repositoryId);
  if (!repository || repository.archived) {
    throw new GithubIntegrationError(
      'github_repository_not_found',
      404,
      'The selected repository is not available to this GitHub installation.',
    );
  }
  const connection = await getGithubConnection(input.orgId, input.connectionUid);
  if (!connection) {
    throw new GithubIntegrationError(
      'github_connection_not_found',
      404,
      'GitHub connection not found.',
    );
  }
  const now = new Date();
  await systemDb
    .insert(githubSiteBindings)
    .values({
      siteId: input.siteId,
      orgId: input.orgId,
      connectionId: connection.id,
      repositoryId: repository.id,
      repositoryFullName: repository.full_name,
      repositoryHtmlUrl: repository.html_url,
      defaultBranch: repository.default_branch,
      status: 'active',
      lastVerifiedAt: now,
      lastError: null,
      linkedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: githubSiteBindings.siteId,
      set: {
        orgId: input.orgId,
        connectionId: connection.id,
        repositoryId: repository.id,
        repositoryFullName: repository.full_name,
        repositoryHtmlUrl: repository.html_url,
        defaultBranch: repository.default_branch,
        status: 'active',
        bindingVersion: sql`${githubSiteBindings.bindingVersion} + 1`,
        lastVerifiedAt: now,
        lastError: null,
        linkedAt: now,
        updatedAt: now,
      },
    });
  return getGithubSiteState(input.orgId, input.siteId);
}

export async function removeGithubSiteBinding(orgId: string, siteId: number): Promise<boolean> {
  const deleted = await systemDb
    .delete(githubSiteBindings)
    .where(and(eq(githubSiteBindings.orgId, orgId), eq(githubSiteBindings.siteId, siteId)))
    .returning({ siteId: githubSiteBindings.siteId });
  return deleted.length > 0;
}

export type GithubWebhookPayload = {
  action?: unknown;
  installation?: {
    id?: unknown;
    account?: { id?: unknown; login?: unknown; type?: unknown } | null;
    repository_selection?: unknown;
    permissions?: unknown;
    events?: unknown;
    suspended_at?: unknown;
  };
  pull_request?: {
    html_url?: unknown;
    merged?: unknown;
  } | null;
  repository?: {
    id?: unknown;
  } | null;
  repositories_added?: Array<{ id?: unknown }>;
  repositories_removed?: Array<{ id?: unknown }>;
};

function repositoryIds(value: Array<{ id?: unknown }> | undefined): string[] {
  return (value ?? [])
    .map((repository) => repository.id)
    .filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id))
    .map(String);
}

export async function processGithubWebhook(input: {
  deliveryId: string;
  eventName: string;
  payload: GithubWebhookPayload;
}): Promise<{ duplicate: boolean; status: 'processed' | 'ignored' }> {
  const action =
    typeof input.payload.action === 'string' ? input.payload.action.slice(0, 100) : null;
  const installationId =
    typeof input.payload.installation?.id === 'number' &&
    Number.isSafeInteger(input.payload.installation.id)
      ? String(input.payload.installation.id)
      : null;
  const result = await systemDb.transaction(async (tx) => {
    const [reserved] = await tx
      .insert(githubWebhookDeliveries)
      .values({
        deliveryId: input.deliveryId,
        eventName: input.eventName,
        action,
        installationId,
        status: 'ignored',
      })
      .onConflictDoNothing({ target: githubWebhookDeliveries.deliveryId })
      .returning({ deliveryId: githubWebhookDeliveries.deliveryId });
    if (!reserved) return { duplicate: true, status: 'ignored' as const };

    let status: 'processed' | 'ignored' = 'ignored';
    const installation = input.payload.installation;
    if (installationId && input.eventName === 'installation') {
      if (action === 'deleted') {
        const updated = await tx
          .update(githubWorkspaceConnections)
          .set({ status: 'disconnected', disconnectedAt: new Date(), updatedAt: new Date() })
          .where(eq(githubWorkspaceConnections.installationId, installationId))
          .returning({ id: githubWorkspaceConnections.id });
        status = updated.length > 0 ? 'processed' : 'ignored';
      } else if (action === 'suspend') {
        const updated = await tx
          .update(githubWorkspaceConnections)
          .set({ status: 'suspended', suspendedAt: new Date(), updatedAt: new Date() })
          .where(eq(githubWorkspaceConnections.installationId, installationId))
          .returning({ id: githubWorkspaceConnections.id });
        status = updated.length > 0 ? 'processed' : 'ignored';
      } else if (
        action === 'created' ||
        action === 'unsuspend' ||
        action === 'new_permissions_accepted'
      ) {
        const permissions =
          installation?.permissions && typeof installation.permissions === 'object'
            ? normalizePermissions(installation.permissions as Record<string, string>)
            : undefined;
        const hasContentsPermission = permissions
          ? ['read', 'write'].includes(permissions.contents ?? '')
          : true;
        const updated = await tx
          .update(githubWorkspaceConnections)
          .set({
            status: hasContentsPermission ? 'active' : 'reconnect_required',
            suspendedAt: null,
            lastHealthStatus: hasContentsPermission ? 'ok' : 'fail',
            lastHealthError: hasContentsPermission ? null : 'github_permissions_missing',
            ...(permissions ? { permissions } : {}),
            updatedAt: new Date(),
          })
          .where(eq(githubWorkspaceConnections.installationId, installationId))
          .returning({ id: githubWorkspaceConnections.id });
        status = updated.length > 0 ? 'processed' : 'ignored';
      }
    } else if (installationId && input.eventName === 'installation_repositories') {
      const [connection] = await tx
        .select({ id: githubWorkspaceConnections.id })
        .from(githubWorkspaceConnections)
        .where(eq(githubWorkspaceConnections.installationId, installationId))
        .limit(1);
      if (connection) {
        const removed = repositoryIds(input.payload.repositories_removed);
        const added = repositoryIds(input.payload.repositories_added);
        const repositorySelection =
          installation?.repository_selection === 'all' ||
          installation?.repository_selection === 'selected'
            ? installation.repository_selection
            : undefined;
        if (removed.length > 0) {
          await tx
            .update(githubSiteBindings)
            .set({ status: 'error', lastError: 'repository_access_removed', updatedAt: new Date() })
            .where(
              and(
                eq(githubSiteBindings.connectionId, connection.id),
                inArray(githubSiteBindings.repositoryId, removed),
              ),
            );
        }
        if (added.length > 0) {
          await tx
            .update(githubSiteBindings)
            .set({
              status: 'active',
              lastError: null,
              lastVerifiedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(githubSiteBindings.connectionId, connection.id),
                inArray(githubSiteBindings.repositoryId, added),
              ),
            );
        }
        await tx
          .update(githubWorkspaceConnections)
          .set({
            ...(repositorySelection ? { repositorySelection } : {}),
            lastHealthCheckAt: new Date(),
            lastHealthStatus: 'ok',
            lastHealthError: null,
            updatedAt: new Date(),
          })
          .where(eq(githubWorkspaceConnections.id, connection.id));
        status = 'processed';
      }
    } else if (installationId && input.eventName === 'pull_request' && action === 'closed') {
      const prUrl =
        typeof input.payload.pull_request?.html_url === 'string'
          ? input.payload.pull_request.html_url.trim()
          : '';
      const repoId =
        typeof input.payload.repository?.id === 'number' &&
        Number.isSafeInteger(input.payload.repository.id)
          ? String(input.payload.repository.id)
          : null;
      const merged = input.payload.pull_request?.merged === true;
      if (prUrl && repoId) {
        const bindings = await tx
          .select({
            orgId: githubSiteBindings.orgId,
            siteId: githubSiteBindings.siteId,
          })
          .from(githubSiteBindings)
          .innerJoin(
            githubWorkspaceConnections,
            and(
              eq(githubWorkspaceConnections.id, githubSiteBindings.connectionId),
              eq(githubWorkspaceConnections.orgId, githubSiteBindings.orgId),
            ),
          )
          .where(
            and(
              eq(githubWorkspaceConnections.installationId, installationId),
              eq(githubSiteBindings.repositoryId, repoId),
            ),
          );
        if (bindings.length > 0) {
          const now = new Date();
          await tx.execute(sql`SAVEPOINT mika_task_pr_sync`);
          try {
            for (const binding of bindings) {
              if (merged) {
                await tx.execute(sql`
                  UPDATE mika_tasks
                  SET
                    status = 'done',
                    completed_at = COALESCE(completed_at, ${sql.param(now, mikaTasks.completedAt)}),
                    updated_at = ${sql.param(now, mikaTasks.updatedAt)}
                  WHERE org_id = ${binding.orgId}
                    AND site_id = ${binding.siteId}
                    AND lower(github_pr_url) = lower(${prUrl})
                    AND status <> 'done'
                `);
              } else {
                await tx.execute(sql`
                  UPDATE mika_tasks
                  SET
                    status = 'canceled',
                    updated_at = ${sql.param(now, mikaTasks.updatedAt)}
                  WHERE org_id = ${binding.orgId}
                    AND site_id = ${binding.siteId}
                    AND lower(github_pr_url) = lower(${prUrl})
                    AND status IN ('todo', 'in_progress', 'needs_review')
                `);
              }
            }
            await tx.execute(sql`RELEASE SAVEPOINT mika_task_pr_sync`);
          } catch (err) {
            await tx.execute(sql`ROLLBACK TO SAVEPOINT mika_task_pr_sync`);
            const pgCode = (err as { code?: string })?.code;
            if (pgCode !== '42P01') throw err;
          }
          status = 'processed';
        }
      }
    }

    await tx
      .update(githubWebhookDeliveries)
      .set({ status, processedAt: new Date() })
      .where(eq(githubWebhookDeliveries.deliveryId, input.deliveryId));
    return { duplicate: false, status };
  });
  return result;
}

export type SiteGithubReadAccess = {
  repositoryFullName: string;
  defaultBranch: string;
  readToken: string;
};

export async function mintSiteGithubReadAccess(
  orgId: string | null | undefined,
  siteId: number,
): Promise<SiteGithubReadAccess | null> {
  if (!orgId || !Number.isInteger(siteId) || siteId <= 0 || !githubAppAvailable()) {
    return null;
  }
  try {
    const state = await getGithubSiteState(orgId, siteId);
    if (!state || state.bindingStatus !== 'active' || state.installationStatus !== 'active') {
      return null;
    }
    const conn = await getGithubConnection(orgId, state.connectionUid);
    if (!conn || conn.status !== 'active') {
      return null;
    }
    const readToken = await createGithubReadToken({
      installationId: conn.installationId,
      repositoryId: state.repositoryId,
      permissions: conn.permissions,
    });
    const defaultBranch = (state.sourceRef || state.defaultBranch || 'main').trim() || 'main';
    return {
      repositoryFullName: state.repositoryFullName,
      defaultBranch,
      readToken,
    };
  } catch {
    return null;
  }
}
