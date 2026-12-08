import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { apiGet, apiPost, ApiError } from '../api';
import { resolveAuth } from '../config';
import { detectOutputFormat, error, info, printJson, warn } from '../output';
import {
  assertAllowedJobKind,
  buildDriverCommand,
  buildUntrustedDraftPrompt,
  buildValidatedDiagArgs,
  createDaemonSandboxDir,
  sanitizeDaemonEnv,
  sanitizeLogTail,
  type DaemonDriver,
  type DaemonSandboxMode,
} from '../lib/daemon-sandbox';

export interface ClaimedJobEnvelope {
  job: {
    id: number;
    job_uid: string;
    site_id: number;
    thread_id: number;
    kind: string;
  };
  lease_token: string;
  site: { id: number; name: string; domain: string };
  thread: {
    id: number;
    site_id: number;
    channel: string;
    visibility: string;
    subject: string | null;
    status: string;
    tg_user_id: number | null;
    tg_username: string | null;
    tg_verified: boolean | null;
    participant_emails: string[];
  };
  messages: Array<{
    id: number;
    direction: string;
    from_email: string | null;
    from_name?: string | null;
    sender_handle?: string | null;
    subject: string | null;
    body_text?: string | null;
    snippet?: string | null;
    received_at: string;
  }>;
  context: Record<string, unknown> | null;
  fact_sheet: unknown;
  visibility_redlines: string[];
}

export type CommandExecResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type CommandExecFn = (opts: {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<CommandExecResult>;

async function defaultExecCommand(opts: {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
}): Promise<CommandExecResult> {
  const proc = Bun.spawn(opts.cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const onAbort = () => {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore if already exited
    }
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export function defaultRuntimeUid(): string {
  const host = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const hash = createHash('sha256').update(`${hostname()}:${process.env.USER ?? 'arcops'}`).digest('hex').slice(0, 8);
  return `daemon-${host || 'host'}-${hash}`;
}

export async function verifyRuntimeTokenScope(opts: {
  api: string;
  token: string;
  allowNonRuntimeKey: boolean;
}): Promise<{ verifiedAgentRuntimeScope: boolean }> {
  try {
    await apiGet('/api/sites', { api: opts.api, token: opts.token });
    // Reaching /api/sites means the token holds read/write/send scope rather than agent_runtime.
    if (!opts.allowNonRuntimeKey) {
      throw new Error(
        'Refused to start daemon with a non-agent_runtime API key. Create a least-privilege `agent_runtime` key in Workspace Settings -> API Keys, or pass --allow-non-runtime-key to override.',
      );
    }
    warn('Running daemon with a broader non-agent_runtime API key (--allow-non-runtime-key).');
    return { verifiedAgentRuntimeScope: false };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 403) {
        return { verifiedAgentRuntimeScope: true };
      }
      if (err.status === 401) {
        throw new Error(`Authentication failed (${err.message}). Check your ARCOPS_TOKEN.`);
      }
    }
    throw err;
  }
}

export function resolveDriverSelection(
  requested: DaemonDriver,
  whichFn: (bin: string) => string | null = (bin) => Bun.which(bin),
): Exclude<DaemonDriver, 'auto'> {
  if (requested === 'claude' || requested === 'codex') {
    return requested;
  }
  if (whichFn('claude')) return 'claude';
  if (whichFn('codex')) return 'codex';
  throw new Error('No supported local agent driver found on PATH (`claude` or `codex`).');
}

export function resolveSandboxUse(
  mode: DaemonSandboxMode,
  whichFn: (bin: string) => string | null = (bin) => Bun.which(bin),
): boolean {
  if (mode === 'none') return false;
  if (mode === 'bwrap') {
    if (!whichFn('bwrap')) {
      throw new Error('--sandbox bwrap requested, but `bwrap` was not found on PATH.');
    }
    return true;
  }
  return Boolean(whichFn('bwrap'));
}

export interface DaemonLoopOptions {
  api: string;
  token: string;
  once: boolean;
  driver: DaemonDriver;
  pollMs: number;
  diagCmd?: string;
  sandbox: DaemonSandboxMode;
  allowNonRuntimeKey: boolean;
  runtimeUid?: string;
  machineName?: string;
  signal?: AbortSignal;
}

export interface DaemonLoopDeps {
  execFn?: CommandExecFn;
  whichFn?: (bin: string) => string | null;
}

export interface DaemonRunSummary {
  runtime_uid: string;
  verified_agent_runtime_scope: boolean;
  driver: Exclude<DaemonDriver, 'auto'>;
  use_bwrap: boolean;
  jobs_processed: number;
  jobs_completed: number;
  jobs_failed: number;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runDaemonLoop(
  opts: DaemonLoopOptions,
  deps: DaemonLoopDeps = {},
): Promise<DaemonRunSummary> {
  const execFn = deps.execFn ?? defaultExecCommand;
  const whichFn = deps.whichFn ?? ((bin: string) => Bun.which(bin));

  const scopeCheck = await verifyRuntimeTokenScope({
    api: opts.api,
    token: opts.token,
    allowNonRuntimeKey: opts.allowNonRuntimeKey,
  });

  const driver = resolveDriverSelection(opts.driver, whichFn);
  const useBwrap = resolveSandboxUse(opts.sandbox, whichFn);
  const runtimeUid = opts.runtimeUid ?? defaultRuntimeUid();
  const machineName = opts.machineName ?? hostname();

  const sendHeartbeat = async (status: 'online' | 'offline') => {
    await apiPost('/api/agent/runtimes/heartbeat', {
      api: opts.api,
      token: opts.token,
      body: {
        runtime_uid: runtimeUid,
        machine_name: machineName,
        capabilities: ['draft_reply', `driver:${driver}`, ...(useBwrap ? ['sandbox:bwrap'] : [])],
        status,
      },
    });
  };

  await sendHeartbeat('online');

  let jobsProcessed = 0;
  let jobsCompleted = 0;
  let jobsFailed = 0;

  try {
    while (!opts.signal?.aborted) {
      const claimRes = await apiPost<{ claimed: ClaimedJobEnvelope | null }>('/api/agent/jobs/claim', {
        api: opts.api,
        token: opts.token,
        body: { runtime_uid: runtimeUid, lease_seconds: 300 },
      });

      if (!claimRes.claimed) {
        if (opts.once) break;
        await sleepAbortable(opts.pollMs, opts.signal);
        if (!opts.signal?.aborted) {
          await sendHeartbeat('online').catch(() => {});
        }
        continue;
      }

      const claimed = claimRes.claimed;
      jobsProcessed += 1;

      try {
        assertAllowedJobKind(claimed.job.kind);
      } catch (kindErr) {
        const msg = sanitizeLogTail((kindErr as Error).message, 500);
        await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/complete`, {
          api: opts.api,
          token: opts.token,
          body: {
            runtime_uid: runtimeUid,
            lease_token: claimed.lease_token,
            status: 'failed',
            error_message: msg,
            log_tail: msg,
          },
        });
        jobsFailed += 1;
        if (opts.once) break;
        continue;
      }

      const sandbox = createDaemonSandboxDir({
        factSheet: claimed.fact_sheet,
        threadContext: {
          site: claimed.site,
          thread: claimed.thread,
          context: claimed.context,
          visibility_redlines: claimed.visibility_redlines,
        },
      });

      const cleanEnv = sanitizeDaemonEnv(process.env);
      let combinedLog = '';

      try {
        let diagOutput: string | null = null;
        if (opts.diagCmd) {
          const ctxObj = (claimed.context ?? {}) as Record<string, unknown>;
          const diagArgs = buildValidatedDiagArgs({
            productUserId: ctxObj.productUserId ?? ctxObj.product_user_id,
            email: ctxObj.email ?? ctxObj.counterparty_email,
          });
          const diagRes = await execFn({
            cmd: [opts.diagCmd, ...diagArgs],
            cwd: sandbox.sandboxDir,
            env: cleanEnv,
            signal: opts.signal,
          });
          diagOutput = sanitizeLogTail(`${diagRes.stdout}\n${diagRes.stderr}`.trim(), 2000);
          combinedLog += `[diag exit=${diagRes.code}]\n${diagOutput}\n`;
        }

        const prompt = buildUntrustedDraftPrompt({
          siteDomain: claimed.site.domain,
          channel: claimed.thread.channel,
          visibility: claimed.thread.visibility,
          visibilityRedlines: claimed.visibility_redlines ?? [],
          subject: claimed.thread.subject,
          messages: claimed.messages.map((m) => ({
            direction: m.direction,
            sender: m.from_email ?? m.sender_handle ?? m.from_name ?? null,
            received_at: m.received_at,
            body_text: m.body_text ?? null,
            snippet: m.snippet ?? null,
          })),
          diagOutput,
        });

        const invocation = buildDriverCommand({
          driver,
          sandboxDir: sandbox.sandboxDir,
          settingsPath: sandbox.settingsPath,
          prompt,
          useBwrap,
        });

        await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/logs`, {
          api: opts.api,
          token: opts.token,
          body: {
            runtime_uid: runtimeUid,
            lease_token: claimed.lease_token,
            log_tail: sanitizeLogTail(`Started ${driver} sandbox run for job ${claimed.job.job_uid}`),
          },
        });

        const driverRes = await execFn({
          cmd: invocation.cmd,
          cwd: invocation.cwd,
          env: cleanEnv,
          signal: opts.signal,
        });
        combinedLog += sanitizeLogTail(driverRes.stderr || driverRes.stdout);

        if (driverRes.code !== 0 || !driverRes.stdout.trim()) {
          const errMsg = sanitizeLogTail(
            driverRes.stderr.trim() || `Driver ${driver} exited with code ${driverRes.code} without draft output.`,
            480,
          );
          await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/complete`, {
            api: opts.api,
            token: opts.token,
            body: {
              runtime_uid: runtimeUid,
              lease_token: claimed.lease_token,
              status: 'failed',
              error_message: errMsg,
              log_tail: sanitizeLogTail(combinedLog),
            },
          });
          jobsFailed += 1;
        } else {
          await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/complete`, {
            api: opts.api,
            token: opts.token,
            body: {
              runtime_uid: runtimeUid,
              lease_token: claimed.lease_token,
              status: 'completed',
              body_text: driverRes.stdout.trim(),
              log_tail: sanitizeLogTail(combinedLog),
            },
          });
          jobsCompleted += 1;
        }
      } finally {
        sandbox.cleanup();
      }

      if (opts.once) break;
    }
  } finally {
    await sendHeartbeat('offline').catch(() => {});
  }

  return {
    runtime_uid: runtimeUid,
    verified_agent_runtime_scope: scopeCheck.verifiedAgentRuntimeScope,
    driver,
    use_bwrap: useBwrap,
    jobs_processed: jobsProcessed,
    jobs_completed: jobsCompleted,
    jobs_failed: jobsFailed,
  };
}

export async function run(args: {
  once?: string;
  driver?: string;
  'poll-ms'?: string;
  'diag-cmd'?: string;
  sandbox?: string;
  'allow-non-runtime-key'?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const driver = (args.driver ?? 'auto') as DaemonDriver;
  if (!['auto', 'claude', 'codex'].includes(driver)) {
    error(`Invalid --driver "${args.driver}" (expected auto, claude, or codex).`);
    process.exit(2);
  }
  const sandbox = (args.sandbox ?? 'auto') as DaemonSandboxMode;
  if (!['auto', 'none', 'bwrap'].includes(sandbox)) {
    error(`Invalid --sandbox "${args.sandbox}" (expected auto, none, or bwrap).`);
    process.exit(2);
  }
  const pollMs = args['poll-ms'] ? Number(args['poll-ms']) : 5000;
  if (!Number.isFinite(pollMs) || pollMs < 200 || pollMs > 300_000) {
    error(`Invalid --poll-ms "${args['poll-ms']}" (expected 200..300000).`);
    process.exit(2);
  }

  const controller = new AbortController();
  const handleSignal = () => controller.abort();
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    const summary = await runDaemonLoop({
      api: auth.api,
      token: auth.token,
      once: args.once === 'true',
      driver,
      pollMs,
      diagCmd: args['diag-cmd']?.trim() || undefined,
      sandbox,
      allowNonRuntimeKey: args['allow-non-runtime-key'] === 'true',
      signal: controller.signal,
    });

    const fmt = detectOutputFormat(args.output);
    if (fmt === 'json') return printJson(summary);
    info(
      `Daemon stopped (${summary.runtime_uid}): processed=${summary.jobs_processed}, completed=${summary.jobs_completed}, failed=${summary.jobs_failed}`,
    );
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
  }
}
