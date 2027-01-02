// src/config.ts
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, copyFileSync, cpSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { warn } from './output';

// Fail-closed usage/validation error (exits 2 via dispatch catch, never silently
// falls back to another credential slot).
export class CliUsageError extends Error {
  readonly exitCode: number;
  readonly code: string;
  constructor(message: string, code = 'invalid_usage', exitCode = 2) {
    super(message);
    this.name = 'CliUsageError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export const WORKSPACE_NAME_RE = /^[a-z0-9_-]+$/i;
export const REPO_CONFIG_FILENAME = '.arcops.json';

export type WorkspaceSource = 'flag' | 'env' | 'repo_config' | 'default';

export type RepoConfig = {
  workspace?: string;
  site?: string | number;
  path: string;
};

export type ResolvedWorkspace = {
  name: string | null;       // null = default credentials.json
  source: WorkspaceSource;
  credPath: string;
  configPath?: string;
};

// Config home is ~/.arcops. Previously ~/.quay (binary name before the arcops
// rename). On first run we migrate ~/.quay -> ~/.arcops (see migrateLegacy);
// the old dir is left in place as a rollback safety net for one version.

// Layout of the config home (and the legacy ~/.quay home) for a given home
// directory. Centralized so runtime paths and migration share one source of
// truth; tests pass a temp dir to migrateLegacy instead of touching the real
// home.
type ConfigPaths = {
  root: string;
  legacyRoot: string;
  credPath: string;
  cfgPath: string;
  templatesDir: string;
  legacyCredPath: string;
  legacyCfgPath: string;
  legacyTemplatesDir: string;
};
function pathsFor(home: string): ConfigPaths {
  const root = resolve(home, '.arcops');
  const legacyRoot = resolve(home, '.quay');
  return {
    root,
    legacyRoot,
    credPath: resolve(root, 'credentials.json'),
    cfgPath: resolve(root, 'config.json'),
    templatesDir: resolve(root, 'templates'),
    legacyCredPath: resolve(legacyRoot, 'credentials.json'),
    legacyCfgPath: resolve(legacyRoot, 'config.json'),
    legacyTemplatesDir: resolve(legacyRoot, 'templates'),
  };
}

// Resolve home dynamically from env first because Bun's os.homedir() ignores
// runtime process.env.HOME overrides (used by tests and isolated callers).
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim();
  return fromEnv ? resolve(fromEnv) : homedir();
}

// Runtime paths (initial home; use pathsFor(resolveHome()) in runtime functions).
const P = pathsFor(resolveHome());
export const ROOT = P.root;
export const TEMPLATES_DIR = P.templatesDir;

// Retired default API URLs, normalized to CLOUD_API wherever a saved config
// holds one verbatim (custom values like localhost are always preserved):
// legacy-alias.example.invalid (quay era) and ops.arco.video (brief arcops interim domain,
// unbound 2026-07-16 - requests to it dead-end).
const RETIRED_DEFAULT_APIS = ['https://legacy-alias.example.invalid', 'https://ops.arco.video'];
const LEGACY_DEFAULT_API = RETIRED_DEFAULT_APIS[0];
export const CLOUD_API = 'https://arcops.cc';
export const DEFAULT_API = CLOUD_API;
export const SELF_HOSTED_TOKEN_PREFIX = 'arcsh_';

export function isSelfHostedToken(token?: string | null): boolean {
  return typeof token === 'string' && token.trim().startsWith(SELF_HOSTED_TOKEN_PREFIX);
}

export function isCloudApiHost(apiUrl: string): boolean {
  const trimmed = apiUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return host === 'arcops.cc' || host.endsWith('.arcops.cc');
  } catch {
    return false;
  }
}

export function assertSafeTokenTarget(token: string | undefined, apiUrl: string): void {
  if (!apiUrl || !apiUrl.trim()) {
    throw new CliUsageError(
      'Target API URL required. Pass --api <url> (for self-hosted), set ARCOPS_API, pass --cloud (for https://arcops.cc), or run `arcops auth login`.',
      'missing_api_target',
      2,
    );
  }
  if (isSelfHostedToken(token) && isCloudApiHost(apiUrl)) {
    throw new CliUsageError(
      `Refusing to send self-hosted API key (${SELF_HOSTED_TOKEN_PREFIX}*) to Arcops Cloud (${apiUrl}). Pass --api <your-self-hosted-url> or set ARCOPS_API.`,
      'self_hosted_token_cloud_blocked',
      2,
    );
  }
}

function isTruthyCloudFlag(value?: boolean | string): boolean {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm !== '' && norm !== 'false' && norm !== '0';
}

export function resolveExplicitApi(
  flags: { api?: string; cloud?: boolean | string },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const rawApi = flags.api?.trim() || undefined;
  const wantCloud = isTruthyCloudFlag(flags.cloud);
  if (rawApi && wantCloud) {
    throw new CliUsageError(
      'Cannot combine --api and --cloud. Use --cloud for https://arcops.cc or --api <url> for a custom server.',
      'conflicting_api_flags',
      2,
    );
  }
  if (rawApi) return rawApi;
  if (wantCloud) return CLOUD_API;
  return resolveApiEnv(env)?.trim() || undefined;
}

export type Credentials = {
  token: string;
  api: string;
  workspace?: string;
  org?: string;
  note?: string;
};
export type Config = { defaultSite?: string };

let warnedThisRun = false;

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (e) {
    if (!warnedThisRun) {
      warnedThisRun = true;
      warn(`Config at ${path} unreadable (${(e as Error).message}); falling back.`);
    }
    return fallback;
  }
}

function writeJson(path: string, data: unknown, mode?: number) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
  if (mode !== undefined) chmodSync(path, mode);
}

// Ensure the config home exists and is mode 0700 (credentials live here).
// mkdir's mode is masked by umask and is a no-op if the dir already exists,
// so chmod explicitly to guarantee tight perms regardless of who created it.
function ensureRoot(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
}

// Migrate ~/.quay -> ~/.arcops. Each artifact (credentials, config, templates)
// migrates independently, so a template-only or config-only legacy install
// still migrates even when credentials are absent. Idempotent per artifact:
// each copies only when the new path is absent and the legacy path exists, so
// this is safe to call on every config access and a re-run never clobbers a
// user's edited copy. The legacy dir is intentionally not deleted (rollback
// safety net for one version).
export function migrateLegacy(home: string = resolveHome()): void {
  const p = pathsFor(home);
  if (!existsSync(p.legacyRoot)) return; // no legacy install at all
  ensureRoot(p.root);
  let touched = false;

  // Credentials: rewrite the saved api URL when it is exactly the retired
  // quay-era default (https://legacy-alias.example.invalid -> DEFAULT_API) so migrated
  // installs point at the live server. Custom api values (e.g. localhost) are
  // preserved. (Post-migration retired defaults are additionally normalized
  // in-memory by loadCredentials.)
  if (!existsSync(p.credPath) && existsSync(p.legacyCredPath)) {
    const legacy = readJson<Partial<Credentials>>(p.legacyCredPath, {});
    const api = legacy.api === LEGACY_DEFAULT_API ? DEFAULT_API : legacy.api;
    try {
      writeJson(p.credPath, { ...legacy, ...(api !== undefined ? { api } : {}) }, 0o600);
      touched = true;
    } catch (e) {
      warn(`Could not migrate credentials (${(e as Error).message}).`);
    }
  }

  // Config: plain copy (independent of credentials).
  if (!existsSync(p.cfgPath) && existsSync(p.legacyCfgPath)) {
    try {
      copyFileSync(p.legacyCfgPath, p.cfgPath);
      chmodSync(p.cfgPath, 0o600);
      touched = true;
    } catch (e) {
      warn(`Could not migrate config (${(e as Error).message}).`);
    }
  }

  // Templates: recursive copy (independent of credentials).
  if (!existsSync(p.templatesDir) && existsSync(p.legacyTemplatesDir)) {
    try {
      cpSync(p.legacyTemplatesDir, p.templatesDir, { recursive: true });
      touched = true;
    } catch (e) {
      warn(`Could not migrate templates (${(e as Error).message}).`);
    }
  }

  if (touched) {
    warn(`Migrated ${p.legacyRoot} -> ${p.root}. The old ~/.quay dir is left in place as a backup.`);
  }
}

export function isValidWorkspaceName(name: string): boolean {
  return WORKSPACE_NAME_RE.test(name);
}

export function credentialsPathForWorkspace(
  name: string | null | undefined,
  home: string = resolveHome(),
): string {
  const root = pathsFor(home).root;
  if (!name) return resolve(root, 'credentials.json');
  if (!isValidWorkspaceName(name)) {
    throw new CliUsageError(
      `Invalid workspace name "${name}". Use only letters, digits, underscores, and hyphens (/^[a-z0-9_-]+$/i).`,
      'invalid_workspace',
      2,
    );
  }
  return resolve(root, `credentials.${name}.json`);
}

// Walk up from startDir to filesystem root looking for `.arcops.json`.
export function loadRepoConfig(startDir: string = process.cwd()): RepoConfig | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, REPO_CONFIG_FILENAME);
    if (existsSync(candidate)) {
      try {
        const raw = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new CliUsageError(
            `Invalid repo config at ${candidate}: expected a JSON object.`,
            'invalid_repo_config',
            2,
          );
        }
        const obj = raw as Record<string, unknown>;
        const out: RepoConfig = { path: candidate };
        if (obj.workspace !== undefined) {
          if (typeof obj.workspace !== 'string' || obj.workspace.trim() === '') {
            throw new CliUsageError(
              `Invalid "workspace" value in ${candidate}: expected non-empty string.`,
              'invalid_workspace',
              2,
            );
          }
          out.workspace = obj.workspace.trim();
        }
        if (obj.site !== undefined) {
          if (typeof obj.site === 'string' && obj.site.trim() !== '') {
            out.site = obj.site.trim();
          } else if (typeof obj.site === 'number' && Number.isSafeInteger(obj.site) && obj.site > 0) {
            out.site = obj.site;
          } else {
            throw new CliUsageError(
              `Invalid "site" value in ${candidate}: expected non-empty string or positive integer.`,
              'invalid_repo_config',
              2,
            );
          }
        }
        return out;
      } catch (e) {
        if (e instanceof CliUsageError) throw e;
        throw new CliUsageError(
          `Repo config at ${candidate} is unreadable or invalid JSON (${(e as Error).message}).`,
          'invalid_repo_config',
          2,
        );
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export type ResolveWorkspaceOptions = {
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  allowMissing?: boolean;
  ignoreRepoConfig?: boolean;
};

// Resolve credential slot with strict precedence:
//   --workspace flag > ARCOPS_WORKSPACE env > .arcops.json > default credentials.json
// Named slots fail closed (exit 2) when invalid or missing — never fall back to credentials.json.
export function resolveWorkspace(
  flags: { workspace?: string } = {},
  opts: ResolveWorkspaceOptions = {},
): ResolvedWorkspace {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const cwd = opts.cwd ?? process.cwd();

  let name: string | null = null;
  let source: WorkspaceSource = 'default';
  let configPath: string | undefined;

  if (flags.workspace !== undefined) {
    const raw = flags.workspace.trim();
    if (!raw || raw === 'true') {
      throw new CliUsageError(
        '--workspace requires a non-empty slot name (/^[a-z0-9_-]+$/i).',
        'invalid_workspace',
        2,
      );
    }
    name = raw;
    source = 'flag';
  } else if (env.ARCOPS_WORKSPACE !== undefined && env.ARCOPS_WORKSPACE !== '') {
    const raw = env.ARCOPS_WORKSPACE.trim();
    if (!raw) {
      throw new CliUsageError(
        'ARCOPS_WORKSPACE requires a non-empty slot name (/^[a-z0-9_-]+$/i).',
        'invalid_workspace',
        2,
      );
    }
    name = raw;
    source = 'env';
  } else if (!opts.ignoreRepoConfig) {
    const repoCfg = loadRepoConfig(cwd);
    if (repoCfg?.workspace) {
      name = repoCfg.workspace;
      source = 'repo_config';
      configPath = repoCfg.path;
    }
  }

  const credPath = credentialsPathForWorkspace(name, home);

  if (name && !opts.allowMissing && !existsSync(credPath)) {
    throw new CliUsageError(
      `Workspace credential slot "${name}" not found at ${credPath} (source: ${source}). ` +
        `Create it with \`arcops auth login --workspace ${name} --token <api-key> --api <url>\` (or \`--cloud\`).`,
      'workspace_not_found',
      2,
    );
  }

  return {
    name,
    source,
    credPath,
    ...(configPath ? { configPath } : {}),
  };
}

function readSlotCredentials(credPath: string, strict: boolean): Partial<Credentials> {
  if (!existsSync(credPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(credPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected JSON object');
    }
    const creds = parsed as Partial<Credentials>;
    if (creds.api && RETIRED_DEFAULT_APIS.includes(creds.api)) {
      creds.api = DEFAULT_API;
    }
    return creds;
  } catch (e) {
    if (strict) {
      throw new CliUsageError(
        `Workspace credentials at ${credPath} are unreadable (${(e as Error).message}).`,
        'invalid_workspace_credentials',
        2,
      );
    }
    if (!warnedThisRun) {
      warnedThisRun = true;
      warn(`Config at ${credPath} unreadable (${(e as Error).message}); falling back.`);
    }
    return {};
  }
}

export function loadCredentials(
  workspace?: ResolvedWorkspace,
  home: string = resolveHome(),
): Partial<Credentials> {
  if (!workspace || workspace.name === null) {
    migrateLegacy(home);
  }
  const credPath = workspace?.credPath ?? pathsFor(home).credPath;
  const strict = Boolean(workspace?.name);
  return readSlotCredentials(credPath, strict);
}

export function saveCredentials(
  c: Credentials,
  workspace?: ResolvedWorkspace,
  home: string = resolveHome(),
) {
  const credPath = workspace?.credPath ?? pathsFor(home).credPath;
  ensureRoot(dirname(credPath));
  writeJson(credPath, c, 0o600);
}

export function clearCredentials(
  workspace?: ResolvedWorkspace,
  home: string = resolveHome(),
) {
  const credPath = workspace?.credPath ?? pathsFor(home).credPath;
  if (existsSync(credPath)) writeJson(credPath, {}, 0o600);
}

export function loadConfig(): Config {
  const home = resolveHome();
  migrateLegacy(home);
  return readJson(pathsFor(home).cfgPath, {});
}
export function saveConfig(c: Config) {
  const p = pathsFor(resolveHome());
  ensureRoot(p.root);
  writeJson(p.cfgPath, c, 0o600);
}

// Resolve effective auth: explicit --token / --api / --cloud flags override file.
// Env: ARCOPS_API overrides API (QUAY_API read as a one-version compat shim,
// never accepted for tokens). ARCOPS_WORKSPACE selects a credential slot.
// Never silently default to https://arcops.cc when no target API is configured:
// fail closed locally (exit 2) before any network or DNS request so self-hosted
// keys can never leak to Arcops Cloud.
export function resolveAuth(
  flags: { token?: string; api?: string; cloud?: boolean | string; workspace?: string },
  opts: ResolveWorkspaceOptions = {},
): Credentials {
  const env = opts.env ?? process.env;
  const explicitApi = resolveExplicitApi(flags, env);
  const envToken = env.ARCOPS_TOKEN?.trim() || undefined;
  const hasExplicitTokenAndApi = Boolean(flags.token && explicitApi);
  // A fully explicit agent invocation (--token + --api/--cloud/ARCOPS_API)
  // without --workspace must not inspect or migrate interactive credential files.
  if (hasExplicitTokenAndApi && flags.workspace === undefined) {
    assertSafeTokenTarget(flags.token, explicitApi!);
    return { api: explicitApi!, token: flags.token! };
  }
  const ws = resolveWorkspace(flags, opts);
  // If --workspace was passed alongside --token + --api, still validate the
  // workspace slot name and fail closed if missing, without reading its token.
  const file = hasExplicitTokenAndApi ? {} : loadCredentials(ws, opts.home);
  const api = explicitApi ?? file.api?.trim() ?? '';
  const token = flags.token ?? file.token ?? '';
  const hasAdHocToken = Boolean(flags.token?.trim() || envToken);

  if (!api && (hasAdHocToken || token)) {
    throw new CliUsageError(
      'Target API URL required. Pass --api <url> (for self-hosted), set ARCOPS_API, pass --cloud (for https://arcops.cc), or run `arcops auth login`.',
      'missing_api_target',
      2,
    );
  }
  if (api) {
    if (token) assertSafeTokenTarget(token, api);
    if (envToken) assertSafeTokenTarget(envToken, api);
  }
  return {
    api,
    token,
    ...(file.workspace ? { workspace: file.workspace } : {}),
    ...(file.org ? { org: file.org } : {}),
    ...(file.note ? { note: file.note } : {}),
  };
}

// ARCOPS_API is the canonical override; QUAY_API is read as a one-version
// backward-compat shim for installs that still export the old name.
let apiEnvWarned = false;
export function resolveApiEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.ARCOPS_API) return env.ARCOPS_API;
  if (env.QUAY_API) {
    if (!apiEnvWarned) {
      apiEnvWarned = true;
      warn('QUAY_API is deprecated; use ARCOPS_API. Reading QUAY_API for now.');
    }
    return env.QUAY_API;
  }
  return undefined;
}
