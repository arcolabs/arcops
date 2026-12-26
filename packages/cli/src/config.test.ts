import { describe, expect, it } from 'bun:test';
import {
  CliUsageError,
  clearCredentials,
  credentialsPathForWorkspace,
  isValidWorkspaceName,
  loadCredentials,
  loadRepoConfig,
  migrateLegacy,
  resolveAuth,
  resolveWorkspace,
  saveCredentials,
} from './config';
import {
  existsSync, mkdirSync, writeFileSync, readFileSync, mkdtempSync, statSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each test gets an isolated HOME so migration never touches the real ~/.arcops.
function freshHome(): string {
  return mkdtempSync(join(tmpdir(), 'arcops-cfg-'));
}

describe('migrateLegacy', () => {
  it('migrates a template-only legacy install without credentials', () => {
    const home = freshHome();
    mkdirSync(join(home, '.quay', 'templates'), { recursive: true });
    writeFileSync(join(home, '.quay', 'templates', 'reply.md'), 'Hi {{customer_email}}');
    expect(existsSync(join(home, '.quay', 'credentials.json'))).toBe(false);

    migrateLegacy(home);

    expect(existsSync(join(home, '.arcops', 'templates', 'reply.md'))).toBe(true);
    expect(readFileSync(join(home, '.arcops', 'templates', 'reply.md'), 'utf8'))
      .toBe('Hi {{customer_email}}');
    // No credentials were present, so none are fabricated.
    expect(existsSync(join(home, '.arcops', 'credentials.json'))).toBe(false);
  });

  it('migrates a config-only legacy install without credentials', () => {
    const home = freshHome();
    mkdirSync(join(home, '.quay'), { recursive: true });
    writeFileSync(join(home, '.quay', 'config.json'), JSON.stringify({ defaultSite: 'sunor.cc' }));

    migrateLegacy(home);

    expect(existsSync(join(home, '.arcops', 'credentials.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, '.arcops', 'config.json'), 'utf8')).defaultSite)
      .toBe('sunor.cc');
  });

  it('rewrites the retired default api when migrating credentials', () => {
    const home = freshHome();
    mkdirSync(join(home, '.quay'), { recursive: true });
    writeFileSync(
      join(home, '.quay', 'credentials.json'),
      JSON.stringify({ token: 'ts_x', api: 'https://legacy-alias.example.invalid' }),
    );

    migrateLegacy(home);

    const migrated = JSON.parse(readFileSync(join(home, '.arcops', 'credentials.json'), 'utf8'));
    expect(migrated.token).toBe('ts_x');
    expect(migrated.api).toBe('https://arcops.cc');
  });

  it('preserves a custom api when migrating credentials', () => {
    const home = freshHome();
    mkdirSync(join(home, '.quay'), { recursive: true });
    writeFileSync(
      join(home, '.quay', 'credentials.json'),
      JSON.stringify({ token: 'ts_y', api: 'http://localhost:8787' }),
    );

    migrateLegacy(home);

    const migrated = JSON.parse(readFileSync(join(home, '.arcops', 'credentials.json'), 'utf8'));
    expect(migrated.api).toBe('http://localhost:8787');
  });

  it('is idempotent: a re-run never clobbers an edited copy', () => {
    const home = freshHome();
    mkdirSync(join(home, '.quay', 'templates'), { recursive: true });
    writeFileSync(join(home, '.quay', 'templates', 'reply.md'), 'original');

    migrateLegacy(home);
    writeFileSync(join(home, '.arcops', 'templates', 'reply.md'), 'edited');
    migrateLegacy(home);

    expect(readFileSync(join(home, '.arcops', 'templates', 'reply.md'), 'utf8')).toBe('edited');
  });

  it('is a no-op when no legacy dir exists', () => {
    const home = freshHome();
    migrateLegacy(home);
    expect(existsSync(join(home, '.arcops'))).toBe(false);
  });
});

describe('multi-workspace resolution & .arcops.json', () => {
  function writeSlot(home: string, name: string | null, data: Record<string, unknown>) {
    const dir = join(home, '.arcops');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = name ? `credentials.${name}.json` : 'credentials.json';
    writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    return join(dir, file);
  }

  it('validates workspace names strictly (/^[a-z0-9_-]+$/i)', () => {
    expect(isValidWorkspaceName('microsaas')).toBe(true);
    expect(isValidWorkspaceName('my_ws-01')).toBe(true);
    expect(isValidWorkspaceName('default')).toBe(true);
    expect(isValidWorkspaceName('')).toBe(false);
    expect(isValidWorkspaceName('../evil')).toBe(false);
    expect(isValidWorkspaceName('foo.bar')).toBe(false);
    expect(isValidWorkspaceName('foo bar')).toBe(false);
    expect(isValidWorkspaceName('foo/bar')).toBe(false);

    expect(() => credentialsPathForWorkspace('../evil', '/tmp/fake-home')).toThrow(CliUsageError);
    try {
      credentialsPathForWorkspace('bad.name', '/tmp/fake-home');
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(CliUsageError);
      expect((e as CliUsageError).exitCode).toBe(2);
      expect((e as CliUsageError).code).toBe('invalid_workspace');
    }
  });

  it('resolves valid named slot and never falls back to default credentials.json', () => {
    const home = freshHome();
    const cwd = freshHome();
    try {
      writeSlot(home, null, { token: 'tok_default', api: 'https://arcops.cc' });
      const microPath = writeSlot(home, 'microsaas', { token: 'tok_micro', api: 'https://arcops.cc' });

      const ws = resolveWorkspace({ workspace: 'microsaas' }, { home, cwd, env: {} });
      expect(ws.name).toBe('microsaas');
      expect(ws.source).toBe('flag');
      expect(ws.credPath).toBe(microPath);

      const auth = resolveAuth({ workspace: 'microsaas' }, { home, cwd, env: {} });
      expect(auth.token).toBe('tok_micro');

      // Missing slot must throw exitCode 2 even though credentials.json exists
      try {
        resolveAuth({ workspace: 'missing_slot' }, { home, cwd, env: {} });
        throw new Error('expected throw');
      } catch (e) {
        expect(e).toBeInstanceOf(CliUsageError);
        expect((e as CliUsageError).exitCode).toBe(2);
        expect((e as CliUsageError).code).toBe('workspace_not_found');
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('enforces precedence: flag > env > .arcops.json > default credentials.json', () => {
    const home = freshHome();
    const root = freshHome();
    const nested = join(root, 'apps', 'web');
    mkdirSync(nested, { recursive: true });
    try {
      writeSlot(home, null, { token: 'tok_default', api: 'https://arcops.cc' });
      writeSlot(home, 'from_repo', { token: 'tok_repo', api: 'https://arcops.cc' });
      writeSlot(home, 'from_env', { token: 'tok_env', api: 'https://arcops.cc' });
      writeSlot(home, 'from_flag', { token: 'tok_flag', api: 'https://arcops.cc' });

      const repoCfgPath = join(root, '.arcops.json');
      writeFileSync(repoCfgPath, JSON.stringify({ workspace: 'from_repo', site: 42 }));

      // .arcops.json discovered by walking up from nested dir
      const cfg = loadRepoConfig(nested);
      expect(cfg).toEqual({ workspace: 'from_repo', site: 42, path: repoCfgPath });

      // Default (no flag, no env, no repo config)
      const defHome = freshHome();
      const defWs = resolveWorkspace({}, { home, cwd: defHome, env: {} });
      expect(defWs.name).toBeNull();
      expect(defWs.source).toBe('default');
      rmSync(defHome, { recursive: true, force: true });

      // Repo config wins over default
      const repoWs = resolveWorkspace({}, { home, cwd: nested, env: {} });
      expect(repoWs.name).toBe('from_repo');
      expect(repoWs.source).toBe('repo_config');
      expect(repoWs.configPath).toBe(repoCfgPath);

      // Env wins over repo config
      const envWs = resolveWorkspace({}, { home, cwd: nested, env: { ARCOPS_WORKSPACE: 'from_env' } });
      expect(envWs.name).toBe('from_env');
      expect(envWs.source).toBe('env');

      // Flag wins over env & repo config
      const flagWs = resolveWorkspace(
        { workspace: 'from_flag' },
        { home, cwd: nested, env: { ARCOPS_WORKSPACE: 'from_env' } },
      );
      expect(flagWs.name).toBe('from_flag');
      expect(flagWs.source).toBe('flag');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes and clears named slot with mode 0600', () => {
    const home = freshHome();
    try {
      const ws = resolveWorkspace({ workspace: 'playjoy' }, { home, allowMissing: true, env: {} });
      saveCredentials({ token: 'tok_pj', api: 'https://arcops.cc', workspace: 'playjoy' }, ws, home);
      expect(statSync(ws.credPath).mode & 0o777).toBe(0o600);
      expect(loadCredentials(ws, home).token).toBe('tok_pj');

      clearCredentials(ws, home);
      expect(loadCredentials(ws, home).token).toBeUndefined();
      expect(statSync(ws.credPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupted named slot JSON', () => {
    const home = freshHome();
    try {
      const dir = join(home, '.arcops');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'credentials.broken.json'), '{not-json');
      try {
        resolveAuth({ workspace: 'broken' }, { home, cwd: home, env: {} });
        throw new Error('expected throw');
      } catch (e) {
        expect(e).toBeInstanceOf(CliUsageError);
        expect((e as CliUsageError).exitCode).toBe(2);
        expect((e as CliUsageError).code).toBe('invalid_workspace_credentials');
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails closed on malformed, non-object, or unreadable .arcops.json', () => {
    const home = freshHome();
    const cwd = freshHome();
    try {
      writeSlot(home, null, { token: 'tok_default', api: 'https://arcops.cc' });
      const cfgPath = join(cwd, '.arcops.json');

      for (const badContent of ['{not-json', '[]', 'null', '"str"', '123']) {
        writeFileSync(cfgPath, badContent);
        try {
          loadRepoConfig(cwd);
          throw new Error(`expected throw for ${badContent}`);
        } catch (e) {
          expect(e).toBeInstanceOf(CliUsageError);
          expect((e as CliUsageError).exitCode).toBe(2);
          expect((e as CliUsageError).code).toBe('invalid_repo_config');
        }
        try {
          resolveAuth({}, { home, cwd, env: {} });
          throw new Error(`expected resolveAuth throw for ${badContent}`);
        } catch (e) {
          expect(e).toBeInstanceOf(CliUsageError);
          expect((e as CliUsageError).exitCode).toBe(2);
          expect((e as CliUsageError).code).toBe('invalid_repo_config');
        }
      }

      // Replace .arcops.json with a directory to simulate an unreadable file reliably across UIDs (including root).
      rmSync(cfgPath, { force: true });
      mkdirSync(cfgPath);
      try {
        resolveAuth({}, { home, cwd, env: {} });
        throw new Error('expected throw for directory .arcops.json');
      } catch (e) {
        expect(e).toBeInstanceOf(CliUsageError);
        expect((e as CliUsageError).exitCode).toBe(2);
        expect((e as CliUsageError).code).toBe('invalid_repo_config');
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails closed on whitespace-only ARCOPS_WORKSPACE and --workspace', () => {
    const home = freshHome();
    const cwd = freshHome();
    try {
      writeSlot(home, null, { token: 'tok_default', api: 'https://arcops.cc' });

      for (const wsValue of ['   ', '\t', ' \n ']) {
        try {
          resolveAuth({}, { home, cwd, env: { ARCOPS_WORKSPACE: wsValue } });
          throw new Error(`expected throw for env ${JSON.stringify(wsValue)}`);
        } catch (e) {
          expect(e).toBeInstanceOf(CliUsageError);
          expect((e as CliUsageError).exitCode).toBe(2);
          expect((e as CliUsageError).code).toBe('invalid_workspace');
        }

        try {
          resolveAuth({ workspace: wsValue }, { home, cwd, env: {} });
          throw new Error(`expected throw for flag ${JSON.stringify(wsValue)}`);
        } catch (e) {
          expect(e).toBeInstanceOf(CliUsageError);
          expect((e as CliUsageError).exitCode).toBe(2);
          expect((e as CliUsageError).code).toBe('invalid_workspace');
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
