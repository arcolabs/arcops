// src/commands/auth.ts
import {
  CliUsageError,
  assertSafeTokenTarget,
  saveCredentials,
  clearCredentials,
  loadCredentials,
  resolveAuth,
  resolveExplicitApi,
  resolveWorkspace,
} from '../config';
import { apiGet } from '../api';
import { info, success, error, printJson, detectOutputFormat } from '../output';

type SitesStatusResponse = {
  sites: { id: number; domain: string; org_id?: string; orgId?: string }[];
  org?: string | { id?: string; slug?: string; name?: string };
  organization?: string | { id?: string; slug?: string; name?: string };
  org_id?: string;
};

function extractOrgLabel(sites: SitesStatusResponse, auth: { org?: string }): string | undefined {
  const fromResp = sites.org ?? sites.organization;
  if (typeof fromResp === 'string' && fromResp.trim()) return fromResp.trim();
  if (fromResp && typeof fromResp === 'object') {
    const label = fromResp.slug ?? fromResp.name ?? fromResp.id;
    if (typeof label === 'string' && label.trim()) return label.trim();
  }
  if (typeof sites.org_id === 'string' && sites.org_id.trim()) return sites.org_id.trim();
  const firstSiteOrg = sites.sites?.[0]?.org_id ?? sites.sites?.[0]?.orgId;
  if (typeof firstSiteOrg === 'string' && firstSiteOrg.trim()) return firstSiteOrg.trim();
  if (auth.org && auth.org.trim()) return auth.org.trim();
  return undefined;
}

export async function login(args: {
  token?: string;
  api?: string;
  cloud?: boolean | string;
  workspace?: string;
}) {
  if (!args.token) {
    throw new CliUsageError(
      '--token <api-key> required (browser OAuth flow not implemented in v1)',
      'missing_token',
      2,
    );
  }
  const ws = resolveWorkspace({ workspace: args.workspace }, { allowMissing: true, ignoreRepoConfig: true });
  const api = resolveExplicitApi({ api: args.api, cloud: args.cloud });
  if (!api) {
    throw new CliUsageError(
      'Target API URL required. Pass --api <url> (for self-hosted), set ARCOPS_API, or pass --cloud (for https://arcops.cc).',
      'missing_api_target',
      2,
    );
  }
  assertSafeTokenTarget(args.token, api);
  // Sanity-check the key by hitting /api/sites. Let ApiError propagate so
  // dispatch renders the agent-first JSON envelope under `--output json`
  // (contract item 2) instead of a plaintext `✖` line - the cold-start auth
  // failure path must stay machine-parseable.
  await apiGet('/api/sites', { api, token: args.token });
  saveCredentials(
    {
      token: args.token,
      api,
      ...(ws.name ? { workspace: ws.name } : {}),
    },
    ws,
  );
  success(ws.name ? `Logged in to ${api} (workspace: ${ws.name})` : `Logged in to ${api}`);
}

export async function status(args: {
  token?: string;
  api?: string;
  cloud?: boolean | string;
  workspace?: string;
  output?: string;
}) {
  const explicitApi = resolveExplicitApi({ api: args.api, cloud: args.cloud });
  const hasExplicitTokenAndApi = Boolean(args.token && explicitApi);
  const ws = hasExplicitTokenAndApi && args.workspace === undefined
    ? { name: null as string | null, source: 'flag' as const, credPath: '', configPath: undefined }
    : resolveWorkspace(args);
  const auth = resolveAuth(args);
  const fmt = detectOutputFormat(args.output);
  const wsLabel = ws.name ?? 'default';

  if (!auth.token) {
    if (fmt === 'json') {
      printJson({
        authenticated: false,
        api: auth.api || null,
        workspace: wsLabel,
        workspace_source: ws.source,
        ...(ws.configPath ? { repo_config_path: ws.configPath } : {}),
      });
    } else {
      error(
        `Not logged in (workspace: ${wsLabel}, source: ${ws.source}). Run: arcops auth login --token <api-key> --api <url> (or --cloud)`,
      );
    }
    process.exit(1);
  }

  // Let ApiError propagate so dispatch renders the agent-first JSON envelope
  // under `--output json` (contract item 2).
  const sites = await apiGet<SitesStatusResponse>('/api/sites', auth);
  const org = extractOrgLabel(sites, auth);
  if (fmt === 'json') {
    printJson({
      authenticated: true,
      api: auth.api,
      workspace: wsLabel,
      workspace_source: ws.source,
      ...(ws.configPath ? { repo_config_path: ws.configPath } : {}),
      ...(org ? { org } : {}),
      site_count: sites.sites.length,
    });
  } else {
    success(`Authenticated to ${auth.api}`);
    info(`workspace: ${wsLabel} (${ws.source})`);
    if (ws.configPath) info(`repo_config: ${ws.configPath}`);
    if (org) info(`org: ${org}`);
    info(`${sites.sites.length} sites visible`);
  }
}

export async function logout(args: { workspace?: string } = {}) {
  const ws = resolveWorkspace({ workspace: args.workspace }, { allowMissing: true, ignoreRepoConfig: true });
  const before = loadCredentials(ws);
  clearCredentials(ws);
  const suffix = ws.name ? ` (workspace: ${ws.name})` : '';
  if (before.token) success(`Logged out${suffix}.`);
  else info(`Already logged out${suffix}.`);
}
