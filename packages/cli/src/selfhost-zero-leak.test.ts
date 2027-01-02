import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { apiCall, apiGetBytes } from './api';
import { login } from './commands/auth';
import {
  CLOUD_API,
  CliUsageError,
  assertSafeTokenTarget,
  isCloudApiHost,
  isSelfHostedToken,
  resolveAuth,
  resolveExplicitApi,
} from './config';
import { dispatch, parseArgv } from './dispatch';

const MAIN = resolve(import.meta.dir, 'main.ts');
const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function runCli(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  delete cleanEnv.ARCOPS_API;
  delete cleanEnv.QUAY_API;
  delete cleanEnv.ARCOPS_TOKEN;
  delete cleanEnv.ARCOPS_WORKSPACE;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete cleanEnv[k];
    else cleanEnv[k] = v;
  }
  cleanEnv.ARCOPS_NO_UPDATE_CHECK = '1';
  cleanEnv.ARCOPS_TIMEOUT_MS = '5000';

  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: cleanEnv,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe('CLI zero-leak API targeting & self-hosted arcsh_ guard', () => {
  it('(a) auth login --token X without --api / ARCOPS_API / --cloud fails locally exit 2 with ZERO HTTP/DNS requests', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('fetch must never be called');
    }) as unknown as typeof fetch;

    const prevApi = process.env.ARCOPS_API;
    const prevQuay = process.env.QUAY_API;
    delete process.env.ARCOPS_API;
    delete process.env.QUAY_API;
    try {
      let caught: unknown;
      try {
        await login({ token: 'some_selfhosted_key' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CliUsageError);
      expect((caught as CliUsageError).exitCode).toBe(2);
      expect((caught as CliUsageError).code).toBe('missing_api_target');
      expect(fetchCalls).toBe(0);
    } finally {
      if (prevApi !== undefined) process.env.ARCOPS_API = prevApi;
      if (prevQuay !== undefined) process.env.QUAY_API = prevQuay;
    }

    // Subprocess end-to-end verification (JSON error envelope, exit 2).
    const home = freshDir('arcops-noleak-a-');
    try {
      const res = await runCli(
        ['auth', 'login', '--token', 'secret_key_no_api', '--output', 'json'],
        { HOME: home },
      );
      expect(res.code).toBe(2);
      expect(res.stdout).toBe('');
      const err = JSON.parse(res.stderr);
      expect(err.error.code).toBe('missing_api_target');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('(b) --cloud targets https://arcops.cc and rejects conflicting --api + --cloud', async () => {
    expect(resolveExplicitApi({ cloud: true }, {})).toBe(CLOUD_API);
    expect(resolveExplicitApi({ cloud: 'true' }, {})).toBe(CLOUD_API);
    expect(parseArgv(['--cloud', 'site', 'ls']).tokens).toEqual(['site', 'ls']);
    expect(parseArgv(['--cloud', 'site', 'ls']).flags.cloud).toBe('true');

    expect(() =>
      resolveExplicitApi({ api: 'https://ops.example.com', cloud: true }, {}),
    ).toThrow(CliUsageError);

    // Verify dispatch routes `auth login --token tok_cloud --cloud` to https://arcops.cc/api/sites
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({ sites: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const home = freshDir('arcops-cloud-b-');
    const prevHome = process.env.HOME;
    const prevApi = process.env.ARCOPS_API;
    delete process.env.ARCOPS_API;
    process.env.HOME = home;
    try {
      const code = await dispatch(['auth', 'login', '--token', 'tok_cloud_123', '--cloud']);
      expect(code).toBe(0);
      expect(seenUrls).toEqual(['https://arcops.cc/api/sites']);
      const savedCredPath = join(home, '.arcops', 'credentials.json');
      expect(existsSync(savedCredPath)).toBe(true);
      expect(JSON.parse(readFileSync(savedCredPath, 'utf8'))).toEqual({
        token: 'tok_cloud_123',
        api: 'https://arcops.cc',
      });
      // Verify conflict exits 2 without hitting network
      const conflictCode = await dispatch([
        'auth',
        'login',
        '--token',
        'tok_cloud_123',
        '--cloud',
        '--api',
        'https://ops.example.com',
      ]);
      expect(conflictCode).toBe(2);
      expect(seenUrls.length).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevApi === undefined) delete process.env.ARCOPS_API;
      else process.env.ARCOPS_API = prevApi;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('(c) ad-hoc --token or ARCOPS_TOKEN with no saved credentials api fails locally exit 2 with zero fetch', async () => {
    const home = freshDir('arcops-adhoc-c-');
    const cwd = freshDir('arcops-adhoc-cwd-');
    try {
      // Unit: ad-hoc --token without api
      let errToken: unknown;
      try {
        resolveAuth({ token: 'tok_adhoc' }, { home, cwd, env: {} });
      } catch (e) {
        errToken = e;
      }
      expect(errToken).toBeInstanceOf(CliUsageError);
      expect((errToken as CliUsageError).exitCode).toBe(2);
      expect((errToken as CliUsageError).code).toBe('missing_api_target');

      // Unit: ARCOPS_TOKEN without api
      let errEnv: unknown;
      try {
        resolveAuth({}, { home, cwd, env: { ARCOPS_TOKEN: 'tok_from_env' } });
      } catch (e) {
        errEnv = e;
      }
      expect(errEnv).toBeInstanceOf(CliUsageError);
      expect((errEnv as CliUsageError).exitCode).toBe(2);
      expect((errEnv as CliUsageError).code).toBe('missing_api_target');

      // Subprocess: ad-hoc --token on a command without saved credentials
      const resFlag = await runCli(['site', 'ls', '--token', 'tok_adhoc', '--output', 'json'], {
        HOME: home,
      });
      expect(resFlag.code).toBe(2);
      expect(JSON.parse(resFlag.stderr).error.code).toBe('missing_api_target');

      // Subprocess: ARCOPS_TOKEN env on a command without saved credentials
      const resEnv = await runCli(['site', 'ls', '--output', 'json'], {
        HOME: home,
        ARCOPS_TOKEN: 'tok_from_env',
      });
      expect(resEnv.code).toBe(2);
      expect(JSON.parse(resEnv.stderr).error.code).toBe('missing_api_target');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('(d) existing saved credentials.json with "api": "https://arcops.cc" continues working unchanged', async () => {
    const home = freshDir('arcops-saved-d-');
    const cwd = freshDir('arcops-saved-cwd-');
    try {
      const cfgDir = join(home, '.arcops');
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(cfgDir, 'credentials.json'),
        JSON.stringify({ token: 'tok_existing_cloud', api: 'https://arcops.cc' }, null, 2),
        { mode: 0o600 },
      );

      const auth = resolveAuth({}, { home, cwd, env: {} });
      expect(auth.api).toBe('https://arcops.cc');
      expect(auth.token).toBe('tok_existing_cloud');

      // Saved credentials with a custom self-hosted server also continue working unchanged.
      const savedData = JSON.parse(readFileSync(join(cfgDir, 'credentials.json'), 'utf8'));
      expect(savedData.api).toBe('https://arcops.cc');

      const seen: Array<{ url: string; authHeader: string | null }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({ url: String(input), authHeader: headers.get('authorization') });
        return new Response(JSON.stringify({ sites: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const data = await apiCall<{ sites: unknown[] }>('/api/sites', auth);
      expect(data.sites).toEqual([]);
      expect(seen).toEqual([
        { url: 'https://arcops.cc/api/sites', authHeader: 'Bearer tok_existing_cloud' },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('(e) hard-blocks any arcsh_* token locally before fetch when target host is arcops.cc or *.arcops.cc', async () => {
    expect(isSelfHostedToken('arcsh_abc123')).toBe(true);
    expect(isSelfHostedToken('ts_abc123')).toBe(false);

    // Cloud host detection edge cases
    for (const cloudUrl of [
      'https://arcops.cc',
      'http://arcops.cc',
      'https://ARCOPS.CC:443/api',
      'https://arcops.cc.',
      'https://api.arcops.cc',
      'https://sub.staging.arcops.cc',
      'https://sub.arcops.cc.',
    ]) {
      expect(isCloudApiHost(cloudUrl), `expected cloud host for ${cloudUrl}`).toBe(true);
      expect(() => assertSafeTokenTarget('arcsh_secret123', cloudUrl)).toThrow(CliUsageError);
    }

    // Non-cloud hosts must remain allowed for arcsh_* tokens
    for (const selfHostUrl of [
      'https://ops.example.com',
      'http://localhost:8080',
      'http://127.0.0.1:8080',
      'https://notarcops.cc',
      'https://arcops.cc.example.com',
    ]) {
      expect(isCloudApiHost(selfHostUrl), `expected non-cloud host for ${selfHostUrl}`).toBe(false);
      expect(() => assertSafeTokenTarget('arcsh_secret123', selfHostUrl)).not.toThrow();
    }

    // Zero fetch calls in apiCall and apiGetBytes
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('fetch must never be invoked for arcsh_ -> arcops.cc');
    }) as unknown as typeof fetch;

    for (const target of ['https://arcops.cc', 'https://api.arcops.cc']) {
      let callErr: unknown;
      try {
        await apiCall('/api/sites', { api: target, token: 'arcsh_selfhost_secret' });
      } catch (e) {
        callErr = e;
      }
      expect(callErr).toBeInstanceOf(CliUsageError);
      expect((callErr as CliUsageError).exitCode).toBe(2);
      expect((callErr as CliUsageError).code).toBe('self_hosted_token_cloud_blocked');

      let bytesErr: unknown;
      try {
        await apiGetBytes('/api/export', { api: target, token: 'arcsh_selfhost_secret' });
      } catch (e) {
        bytesErr = e;
      }
      expect(bytesErr).toBeInstanceOf(CliUsageError);
      expect((bytesErr as CliUsageError).exitCode).toBe(2);
      expect((bytesErr as CliUsageError).code).toBe('self_hosted_token_cloud_blocked');
    }
    expect(fetchCalls).toBe(0);

    // Subprocess end-to-end: `auth login --token arcsh_xxx --cloud` and `--api https://api.arcops.cc`
    const home = freshDir('arcops-arcsh-e-');
    try {
      const resCloud = await runCli(
        ['auth', 'login', '--token', 'arcsh_local_key', '--cloud', '--output', 'json'],
        { HOME: home },
      );
      expect(resCloud.code).toBe(2);
      expect(JSON.parse(resCloud.stderr).error.code).toBe('self_hosted_token_cloud_blocked');

      const resSub = await runCli(
        [
          'site',
          'ls',
          '--token',
          'arcsh_local_key',
          '--api',
          'https://eu.arcops.cc',
          '--output',
          'json',
        ],
        { HOME: home },
      );
      expect(resSub.code).toBe(2);
      expect(JSON.parse(resSub.stderr).error.code).toBe('self_hosted_token_cloud_blocked');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
