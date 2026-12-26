import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { apiGet, apiPost, ApiError } from '../api';
import { resolveAuth } from '../config';
import { detectOutputFormat, error, info, printJson, warn } from '../output';
import { splitList } from '../dispatch';
import {
  ALL_DAEMON_JOB_KINDS,
  assertAllowedJobKind,
  buildBwrapArgs,
  buildDiagCommandEnv,
  buildDriverCommand,
  buildUntrustedDraftPrompt,
  buildValidatedDiagArgs,
  createBoundedAbortSignal,
  createDaemonSandboxDir,
  downloadAndStageJobAttachments,
  filterActiveFactSheet,
  findExecutableOnPath,
  parseDaemonDriverOutput,
  resolveSandboxExtraBinds,
  sanitizeDaemonEnv,
  sanitizeLogTail,
  type AllowedJobKind,
  type ClaimedJobAttachmentRef,
  type DaemonDriver,
  type DaemonSandboxMode,
} from '../lib/daemon-sandbox';
import {
  assertValidBoundDomain,
  buildCodingDriverCommand,
  buildUntrustedFixIssuePrompt,
  clampCodingMaxTurns,
  clampCodingTimeoutSeconds,
  createIsolatedIssueWorktree,
  DEFAULT_CODING_MAX_TURNS,
  DEFAULT_CODING_TIMEOUT_SECONDS,
  extractCodingSummary,
  extractDraftPrUrl,
  HARD_CAP_CODING_MAX_TURNS,
  HARD_CAP_CODING_TIMEOUT_SECONDS,
  parseAndValidateRepoBindings,
  sanitizeCodingEnv,
  verifyGitWorktreePath,
  verifyPrUrlMatchesOrigin,
  type FixIssuePayload,
  type IssuePlaybookDto,
} from '../lib/daemon-worktree';

export interface ClaimedJobEnvelope {
  job: {
    id: number;
    job_uid: string;
    site_id: number;
    thread_id: number | null;
    issue_id?: number | null;
    kind: string;
    dispatched_by_user_id?: string | null;
    lease_expires_at?: string | null;
  };
  lease_token: string;
  runtime_owner_user_id?: string | null;
  dispatched_by_user_id?: string | null;
  dispatched_by_email?: string | null;
  dispatched_by_name?: string | null;
  site: { id: number; name: string; domain: string };
  thread?: {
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
  } | null;
  messages?: Array<{
    id: number;
    direction: string;
    from_email: string | null;
    from_name?: string | null;
    sender_handle?: string | null;
    subject: string | null;
    body_text?: string | null;
    snippet?: string | null;
    received_at: string;
    attachments?: ClaimedJobAttachmentRef[];
  }>;
  context?: Record<string, unknown> | null;
  issue?: FixIssuePayload | null;
  playbook?: IssuePlaybookDto | null;
  fact_sheet: unknown;
  visibility_redlines?: string[];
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
  onOutput?: (chunk: string) => void;
}) => Promise<CommandExecResult>;

// Node 20+ compatible subprocess runner (never relies on Bun.spawn so the
// published Node CLI bundle runs identically under both Node and Bun).
export function defaultExecCommand(opts: {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
}): Promise<CommandExecResult> {
  return new Promise((resolve) => {
    const [bin, ...args] = opts.cmd;
    if (!bin) {
      resolve({ code: 1, stdout: '', stderr: 'Missing command executable.' });
      return;
    }

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (code: number, extraErr?: string) => {
      if (settled) return;
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      opts.signal?.removeEventListener('abort', onAbort);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = extraErr
        ? `${Buffer.concat(stderrChunks).toString('utf8')}${extraErr}`.trim()
        : Buffer.concat(stderrChunks).toString('utf8');
      resolve({ code, stdout, stderr });
    };

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore if already exited
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore if already exited
          }
        }, 2000);
        killTimer.unref?.();
      }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      opts.onOutput?.(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      opts.onOutput?.(chunk.toString('utf8'));
    });
    child.on('error', (err) => finish(127, err.message));
    child.on('close', (code) => finish(code ?? 1));
  });
}

export function defaultRuntimeUid(): string {
  const host = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const hash = createHash('sha256')
    .update(`${hostname()}:${process.env.USER ?? 'arcops'}`)
    .digest('hex')
    .slice(0, 8);
  return `daemon-${host || 'host'}-${hash}`;
}

const RUNTIME_UID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,127}$/;

export function validateRuntimeUid(raw: string): string {
  const trimmed = raw.trim();
  if (!RUNTIME_UID_RE.test(trimmed)) {
    throw new Error(
      `Invalid --runtime-uid "${raw}" (expected 2-128 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]{1,127}$).`,
    );
  }
  return trimmed;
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
  whichFn: (bin: string) => string | null = (bin) => findExecutableOnPath(bin),
): { driver: Exclude<DaemonDriver, 'auto'>; driverPath: string } {
  if (requested === 'claude' || requested === 'codex' || requested === 'opencode') {
    const resolved = whichFn(requested);
    if (!resolved) {
      throw new Error(`Requested driver \`${requested}\` was not found on PATH.`);
    }
    return { driver: requested, driverPath: resolved };
  }
  const claudePath = whichFn('claude');
  if (claudePath) return { driver: 'claude', driverPath: claudePath };
  const codexPath = whichFn('codex');
  if (codexPath) return { driver: 'codex', driverPath: codexPath };
  const opencodePath = whichFn('opencode');
  if (opencodePath) return { driver: 'opencode', driverPath: opencodePath };
  throw new Error('No supported local agent driver found on PATH (`claude`, `codex`, or `opencode`).');
}

export async function resolveSandboxConfig(opts: {
  mode: DaemonSandboxMode;
  driverPath: string;
  whichFn?: (bin: string) => string | null;
  execFn?: CommandExecFn;
}): Promise<{ useBwrap: boolean; extraRoBinds: string[] }> {
  const whichFn = opts.whichFn ?? ((bin) => findExecutableOnPath(bin));
  if (opts.mode === 'none') {
    return { useBwrap: false, extraRoBinds: [] };
  }

  const bwrapPath = whichFn('bwrap');
  if (!bwrapPath) {
    if (opts.mode === 'bwrap') {
      throw new Error('--sandbox bwrap requested, but `bwrap` was not found on PATH.');
    }
    return { useBwrap: false, extraRoBinds: [] };
  }

  const nodePath = whichFn('node');
  const extraRoBinds = resolveSandboxExtraBinds([
    opts.driverPath,
    ...(nodePath ? [nodePath] : []),
  ]);

  // Verify the selected driver can actually execute inside bwrap before claiming jobs.
  if (opts.execFn) {
    const sandbox = createDaemonSandboxDir({ factSheet: {}, threadContext: {} });
    try {
      const probeCmd = buildBwrapArgs({
        sandboxDir: sandbox.sandboxDir,
        command: [opts.driverPath, '--version'],
        extraRoBinds,
      });
      probeCmd[0] = bwrapPath;
      const probe = await opts.execFn({
        cmd: probeCmd,
        cwd: sandbox.sandboxDir,
        env: sanitizeDaemonEnv(process.env),
      });
      if (probe.code !== 0) {
        if (opts.mode === 'bwrap') {
          throw new Error(
            `--sandbox bwrap cannot execute ${opts.driverPath} inside sandbox (exit ${probe.code}): ${probe.stderr.trim() || probe.stdout.trim()}`,
          );
        }
        warn(
          `bwrap sandbox probe failed for ${opts.driverPath} (exit ${probe.code}); falling back to host read-only driver sandbox.`,
        );
        return { useBwrap: false, extraRoBinds: [] };
      }
    } finally {
      sandbox.cleanup();
    }
  }

  return { useBwrap: true, extraRoBinds };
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
  coding?: boolean;
  codingOnly?: boolean;
  allowSharedDispatch?: boolean;
  repos?: Record<string, string>;
  repoFlags?: string[];
  reposFile?: string;
  maxTurns?: number;
  codingTimeoutSeconds?: number;
  runtimeUid?: string;
  machineName?: string;
  signal?: AbortSignal;
}

export interface DaemonLoopDeps {
  execFn?: CommandExecFn;
  whichFn?: (bin: string) => string | null;
  skipSandboxProbe?: boolean;
  transientRetryBaseMs?: number;
  transientRetryMaxMs?: number;
  maxConsecutiveTransientErrors?: number;
  jitterFn?: () => number;
  attachmentTimeoutMs?: number;
  attachmentFetchFn?: typeof fetch;
  logFlushIntervalMs?: number;
}

export function isTransientDaemonError(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.kind === 'network' || err.kind === 'timeout') return true;
    if (err.status === 408 || err.status === 429) return true;
    if (err.status >= 500 && err.status < 600) return true;
    return false;
  }
  return false;
}

function isFatalAuthApiError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

export function computeDaemonBackoffMs(
  attempt: number,
  opts: { baseMs?: number; maxMs?: number; jitterFn?: () => number } = {},
): number {
  const baseMs = Math.max(1, opts.baseMs ?? 1000);
  const maxMs = Math.max(baseMs, opts.maxMs ?? 60_000);
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitterFn = opts.jitterFn ?? Math.random;
  const r = Math.min(1, Math.max(0, jitterFn()));
  return Math.max(1, Math.round(exp * (0.5 + 0.5 * r)));
}

async function withDaemonTransientRetry<T>(
  label: string,
  fn: () => Promise<T>,
  opts: {
    maxRetries: number;
    baseMs: number;
    maxMs: number;
    jitterFn?: () => number;
    signal?: AbortSignal;
  },
): Promise<T> {
  let transientCount = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientDaemonError(err) || opts.signal?.aborted) {
        throw err;
      }
      transientCount += 1;
      if (transientCount > opts.maxRetries) {
        throw err;
      }
      const backoffMs = computeDaemonBackoffMs(transientCount, {
        baseMs: opts.baseMs,
        maxMs: opts.maxMs,
        jitterFn: opts.jitterFn,
      });
      warn(
        `Transient error in ${label} (${(err as Error).message}); retrying in ${backoffMs}ms (${transientCount}/${opts.maxRetries}).`,
      );
      await sleepAbortable(backoffMs, opts.signal);
      if (opts.signal?.aborted) {
        throw err;
      }
    }
  }
}

export interface DaemonRunSummary {
  runtime_uid: string;
  verified_agent_runtime_scope: boolean;
  driver: Exclude<DaemonDriver, 'auto'>;
  use_bwrap: boolean;
  coding: boolean;
  allow_shared_dispatch: boolean;
  bound_domains: string[];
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

async function processDraftReplyJob(opts: {
  claimed: ClaimedJobEnvelope;
  api: string;
  token: string;
  runtimeUid: string;
  driver: Exclude<DaemonDriver, 'auto'>;
  driverPath: string;
  extraRoBinds: string[];
  useBwrap: boolean;
  diagCmd?: string;
  execFn: CommandExecFn;
  attachmentTimeoutMs?: number;
  attachmentFetchFn?: typeof fetch;
  signal?: AbortSignal;
  postJobComplete: (jobUid: string, body: Record<string, unknown>) => Promise<unknown>;
}): Promise<'completed' | 'failed' | 'aborted'> {
  const { claimed, runtimeUid, driver, driverPath, extraRoBinds, useBwrap, execFn } = opts;
  if (!claimed.thread) {
    const msg = `draft_reply job ${claimed.job.job_uid} is missing thread payload.`;
    await opts.postJobComplete(claimed.job.job_uid, {
      runtime_uid: runtimeUid,
      lease_token: claimed.lease_token,
      status: 'failed',
      error_message: msg,
      log_tail: msg,
    });
    return 'failed';
  }
  const thread = claimed.thread;
  const messages = claimed.messages ?? [];
  const visibilityRedlines = claimed.visibility_redlines ?? [];

  const sandbox = createDaemonSandboxDir({
    factSheet: filterActiveFactSheet(claimed.fact_sheet),
    threadContext: {
      site: claimed.site,
      thread,
      context: claimed.context ?? null,
      visibility_redlines: visibilityRedlines,
    },
    diagContext: opts.diagCmd
      ? {
          site: claimed.site,
          thread,
          messages,
          context: claimed.context ?? null,
          visibility_redlines: visibilityRedlines,
        }
      : undefined,
  });

  const cleanEnv = sanitizeDaemonEnv(process.env);
  let combinedLog = '';

  try {
    let diagOutput: string | null = null;
    if (opts.diagCmd) {
      try {
        const ctxObj = (claimed.context ?? {}) as Record<string, unknown>;
        const diagArgs = buildValidatedDiagArgs({
          productUserId: ctxObj.productUserId ?? ctxObj.product_user_id,
          email: ctxObj.email ?? ctxObj.counterparty_email,
        });
        const diagEnv = buildDiagCommandEnv(cleanEnv, {
          contextFilePath: sandbox.diagContextPath ?? sandbox.threadContextPath,
          siteDomain: claimed.site.domain,
          channel: thread.channel,
          visibility: thread.visibility,
        });
        const diagRes = await execFn({
          cmd: [opts.diagCmd, ...diagArgs],
          cwd: sandbox.sandboxDir,
          env: diagEnv,
          signal: opts.signal,
        });
        diagOutput = sanitizeLogTail(`${diagRes.stdout}\n${diagRes.stderr}`.trim(), 4000);
        combinedLog += `[diag exit=${diagRes.code}]\n${diagOutput}\n`;
      } finally {
        // Remove untrusted message copy before launching the drafting model.
        sandbox.removeDiagContext();
      }
    }

    const stagedAttachments = await downloadAndStageJobAttachments({
      api: opts.api,
      token: opts.token,
      runtimeUid,
      leaseToken: claimed.lease_token,
      sandboxDir: sandbox.sandboxDir,
      messages,
      timeoutMs: opts.attachmentTimeoutMs,
      signal: opts.signal,
      fetchFn: opts.attachmentFetchFn,
    });
    if (opts.signal?.aborted) {
      return 'aborted';
    }
    if (stagedAttachments.downloaded.length > 0 || stagedAttachments.failed.length > 0) {
      const summaryMsg = `Attachments: downloaded=${stagedAttachments.downloaded.length}, skipped_or_failed=${stagedAttachments.failed.length}`;
      combinedLog += `${summaryMsg}\n`;
      for (const f of stagedAttachments.failed) {
        warn(`Attachment ${f.id} not staged (${f.reason}).`);
      }
    }

    const prompt = buildUntrustedDraftPrompt({
      siteDomain: claimed.site.domain,
      channel: thread.channel,
      visibility: thread.visibility,
      visibilityRedlines,
      subject: thread.subject,
      messages: messages.map((m) => ({
        id: m.id,
        direction: m.direction,
        sender: m.from_email ?? m.sender_handle ?? m.from_name ?? null,
        received_at: m.received_at,
        body_text: m.body_text ?? null,
        snippet: m.snippet ?? null,
        attachments: m.attachments,
      })),
      downloadedAttachments: stagedAttachments.downloaded,
      failedAttachments: stagedAttachments.failed,
      diagOutput,
    });

    const invocation = buildDriverCommand({
      driver,
      driverPath,
      extraRoBinds,
      sandboxDir: sandbox.sandboxDir,
      settingsPath: sandbox.settingsPath,
      prompt,
      useBwrap,
      attachmentsDir: stagedAttachments.attachmentsDir,
      attachmentPaths: stagedAttachments.downloaded.map((a) => a.local_path),
    });

    try {
      await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/logs`, {
        api: opts.api,
        token: opts.token,
        body: {
          runtime_uid: runtimeUid,
          lease_token: claimed.lease_token,
          log_tail: sanitizeLogTail(`Started ${driver} sandbox run for job ${claimed.job.job_uid}`),
        },
      });
    } catch (logErr) {
      if (!isTransientDaemonError(logErr)) throw logErr;
      warn(`Transient job log update error (${(logErr as Error).message}); continuing job.`);
    }

    const driverRes = await execFn({
      cmd: invocation.cmd,
      cwd: invocation.cwd,
      env: cleanEnv,
      signal: opts.signal,
    });
    combinedLog += sanitizeLogTail(driverRes.stderr || driverRes.stdout);

    if (driverRes.code !== 0 || !driverRes.stdout.trim()) {
      const errMsg = sanitizeLogTail(
        driverRes.stderr.trim() ||
          `Driver ${driver} exited with code ${driverRes.code} without draft output.`,
        480,
      );
      await opts.postJobComplete(claimed.job.job_uid, {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(combinedLog),
      });
      return 'failed';
    }

    const latestMessageId = messages.reduce<number | null>(
      (maxId, m) =>
        typeof m.id === 'number' && Number.isInteger(m.id) && m.id > 0 && (maxId === null || m.id > maxId)
          ? m.id
          : maxId,
      null,
    );

    const parsedResult = parseDaemonDriverOutput(driverRes.stdout, thread.channel);
    if (!parsedResult.ok) {
      const errMsg = sanitizeLogTail(
        `${parsedResult.errorCode}: ${parsedResult.errorMessage}`,
        480,
      );
      await opts.postJobComplete(claimed.job.job_uid, {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(`${combinedLog}\n${errMsg}`),
      });
      return 'failed';
    }

    const parsed = parsedResult.value;
    if (parsed.action === 'classify_noise') {
      try {
        await opts.postJobComplete(claimed.job.job_uid, {
          runtime_uid: runtimeUid,
          lease_token: claimed.lease_token,
          status: 'completed',
          verdict: 'classify_noise',
          classification: parsed.classification,
          classification_reason: parsed.reason,
          ...(latestMessageId !== null ? { last_seen_message_id: latestMessageId } : {}),
          log_tail: sanitizeLogTail(combinedLog),
        });
        return 'completed';
      } catch (verdictErr) {
        if (
          verdictErr instanceof ApiError &&
          (verdictErr.status === 422 || verdictErr.status === 400)
        ) {
          const errMsg = sanitizeLogTail(
            `Noise classification verdict (${parsed.classification}) rejected by server (HTTP ${verdictErr.status}): ${verdictErr.message}`,
            480,
          );
          await opts.postJobComplete(claimed.job.job_uid, {
            runtime_uid: runtimeUid,
            lease_token: claimed.lease_token,
            status: 'failed',
            error_message: errMsg,
            log_tail: sanitizeLogTail(`${combinedLog}\n${errMsg}`),
          });
          return 'failed';
        }
        throw verdictErr;
      }
    }

    if (parsed.action === 'noop') {
      try {
        await opts.postJobComplete(claimed.job.job_uid, {
          runtime_uid: runtimeUid,
          lease_token: claimed.lease_token,
          status: 'completed',
          verdict: 'noop',
          classification_reason: parsed.reason,
          investigation_summary: parsed.internalNotes ?? parsed.reason,
          ...(latestMessageId !== null ? { last_seen_message_id: latestMessageId } : {}),
          log_tail: sanitizeLogTail(combinedLog),
        });
        return 'completed';
      } catch (verdictErr) {
        if (
          verdictErr instanceof ApiError &&
          (verdictErr.status === 422 || verdictErr.status === 400)
        ) {
          const errMsg = sanitizeLogTail(
            `Noop verdict rejected by server (HTTP ${verdictErr.status}): ${verdictErr.message}`,
            480,
          );
          await opts.postJobComplete(claimed.job.job_uid, {
            runtime_uid: runtimeUid,
            lease_token: claimed.lease_token,
            status: 'failed',
            error_message: errMsg,
            log_tail: sanitizeLogTail(`${combinedLog}\n${errMsg}`),
          });
          return 'failed';
        }
        throw verdictErr;
      }
    }

    await opts.postJobComplete(claimed.job.job_uid, {
      runtime_uid: runtimeUid,
      lease_token: claimed.lease_token,
      status: 'completed',
      verdict: 'draft',
      body_text: parsed.bodyText,
      ...(parsed.internalNotes ? { investigation_summary: parsed.internalNotes } : {}),
      log_tail: sanitizeLogTail(combinedLog),
    });
    return 'completed';
  } catch (jobErr) {
    if (isFatalAuthApiError(jobErr)) {
      throw jobErr;
    }
    const errMsg = sanitizeLogTail((jobErr as Error).message || 'Local daemon execution error', 480);
    await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/complete`, {
      api: opts.api,
      token: opts.token,
      body: {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(`${combinedLog}\n${errMsg}`),
      },
    }).catch(() => {});
    return 'failed';
  } finally {
    sandbox.cleanup();
  }
}

async function processFixIssueJob(opts: {
  claimed: ClaimedJobEnvelope;
  api: string;
  token: string;
  runtimeUid: string;
  driver: Exclude<DaemonDriver, 'auto'>;
  driverPath: string;
  repoMap: Map<string, string>;
  allowSharedDispatch: boolean;
  maxTurns: number;
  codingTimeoutSeconds: number;
  claimLeaseSeconds: number;
  jobClaimedAtMs: number;
  logFlushIntervalMs: number;
  execFn: CommandExecFn;
  signal?: AbortSignal;
  postJobComplete: (jobUid: string, body: Record<string, unknown>) => Promise<unknown>;
}): Promise<'completed' | 'failed'> {
  const { claimed, runtimeUid, driver, driverPath, execFn } = opts;
  const runtimeOwnerUserId =
    typeof claimed.runtime_owner_user_id === 'string' && claimed.runtime_owner_user_id.trim()
      ? claimed.runtime_owner_user_id.trim()
      : null;
  const rawDispatchedBy =
    (typeof claimed.dispatched_by_user_id === 'string' && claimed.dispatched_by_user_id.trim()
      ? claimed.dispatched_by_user_id
      : null) ??
    (typeof claimed.job.dispatched_by_user_id === 'string' && claimed.job.dispatched_by_user_id.trim()
      ? claimed.job.dispatched_by_user_id
      : null);
  const dispatchedByUserId = rawDispatchedBy ? rawDispatchedBy.trim() : null;
  const isSharedDispatch =
    runtimeOwnerUserId !== null && dispatchedByUserId !== runtimeOwnerUserId;

  if (!runtimeOwnerUserId || (isSharedDispatch && !opts.allowSharedDispatch)) {
    const refusalDetail = !runtimeOwnerUserId
      ? `shared_dispatch_refused_locally: fix_issue job ${claimed.job.job_uid} refused because runtime_owner_user_id is missing.`
      : `shared_dispatch_refused_locally: fix_issue job ${claimed.job.job_uid} dispatched by "${dispatchedByUserId ?? 'unknown'}" does not match runtime owner "${runtimeOwnerUserId}" (pass --allow-shared-dispatch to allow teammate dispatches).`;
    warn(refusalDetail);
    await opts.postJobComplete(claimed.job.job_uid, {
      runtime_uid: runtimeUid,
      lease_token: claimed.lease_token,
      status: 'failed',
      error_message: 'shared_dispatch_refused_locally',
      log_tail: sanitizeLogTail(refusalDetail),
    });
    return 'failed';
  }

  const domain = claimed.site.domain.toLowerCase();
  const repoPath = opts.repoMap.get(domain);

  if (!repoPath || !claimed.issue) {
    const errMsg = sanitizeLogTail(
      !claimed.issue
        ? `fix_issue job ${claimed.job.job_uid} is missing issue payload.`
        : `No local repository bound for domain "${claimed.site.domain}".`,
      480,
    );
    await opts.postJobComplete(claimed.job.job_uid, {
      runtime_uid: runtimeUid,
      lease_token: claimed.lease_token,
      status: 'failed',
      error_message: errMsg,
      log_tail: errMsg,
    });
    return 'failed';
  }

  const codingEnv = sanitizeCodingEnv(process.env);
  let combinedLog = '';
  let worktree: Awaited<ReturnType<typeof createIsolatedIssueWorktree>> | null = null;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let boundedTimeout: ReturnType<typeof createBoundedAbortSignal> | null = null;

  const parsedExpiryMs = claimed.job.lease_expires_at ? Date.parse(claimed.job.lease_expires_at) : NaN;
  const leaseDeadlineMs =
    Number.isFinite(parsedExpiryMs) && parsedExpiryMs > opts.jobClaimedAtMs
      ? parsedExpiryMs
      : opts.jobClaimedAtMs + opts.claimLeaseSeconds * 1000;
  const remainingLeaseMs = Math.max(0, leaseDeadlineMs - Date.now());
  const completionReserveMs =
    remainingLeaseMs >= 60_000 ? 30_000 : Math.floor(remainingLeaseMs * 0.1);
  const leaseBoundedMs = Math.max(1, remainingLeaseMs - completionReserveMs);
  const requestedTimeoutMs = opts.codingTimeoutSeconds * 1000;
  const effectiveTimeoutMs = Math.max(1, Math.min(requestedTimeoutMs, leaseBoundedMs));
  const boundedByLease = leaseBoundedMs < requestedTimeoutMs;

  boundedTimeout = createBoundedAbortSignal(effectiveTimeoutMs, opts.signal);

  try {
    worktree = await createIsolatedIssueWorktree({
      repoPath,
      issueId: claimed.issue.id,
      jobUid: claimed.job.job_uid,
      execFn,
      env: codingEnv,
      signal: boundedTimeout.signal,
    });

    const prompt = buildUntrustedFixIssuePrompt({
      siteDomain: claimed.site.domain,
      branchName: worktree.branchName,
      issue: claimed.issue,
      playbook: claimed.playbook ?? claimed.issue.playbook ?? null,
      factSheet: claimed.fact_sheet,
      sharedDispatcher: isSharedDispatch
        ? {
            userId: dispatchedByUserId,
            name: claimed.dispatched_by_name ?? null,
            email: claimed.dispatched_by_email ?? null,
          }
        : null,
    });

    const cmd = buildCodingDriverCommand({
      driver,
      driverPath,
      prompt,
      maxTurns: opts.maxTurns,
    });

    const sendLogTail = async (tail: string) => {
      await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/logs`, {
        api: opts.api,
        token: opts.token,
        body: {
          runtime_uid: runtimeUid,
          lease_token: claimed.lease_token,
          log_tail: sanitizeLogTail(tail),
        },
      });
    };

    try {
      const startLine = `Started ${driver} coding worktree run for issue #${claimed.issue.id} on branch ${worktree.branchName}`;
      combinedLog += `${startLine}\n`;
      await sendLogTail(combinedLog);
    } catch (logErr) {
      if (!isTransientDaemonError(logErr)) throw logErr;
      warn(`Transient job log update error (${(logErr as Error).message}); continuing job.`);
    }

    let hasPendingLogUpdate = false;
    let flushing = false;
    flushTimer = setInterval(() => {
      if (flushing || !hasPendingLogUpdate) return;
      flushing = true;
      hasPendingLogUpdate = false;
      const snapshot = combinedLog;
      void sendLogTail(snapshot)
        .catch(() => {
          hasPendingLogUpdate = true;
        })
        .finally(() => {
          flushing = false;
        });
    }, Math.max(50, opts.logFlushIntervalMs));

    const driverRes = await execFn({
      cmd,
      cwd: worktree.worktreeDir,
      env: codingEnv,
      signal: boundedTimeout.signal,
      onOutput: (chunk) => {
        combinedLog += chunk;
        if (combinedLog.length > 64_000) {
          combinedLog = combinedLog.slice(combinedLog.length - 32_000);
        }
        hasPendingLogUpdate = true;
      },
    });

    if (driverRes.stdout && !combinedLog.includes(driverRes.stdout)) {
      combinedLog += `\n${driverRes.stdout}`;
    }
    if (driverRes.stderr && !combinedLog.includes(driverRes.stderr)) {
      combinedLog += `\n${driverRes.stderr}`;
    }

    if (boundedTimeout.didTimeout()) {
      const timeoutLabel = boundedByLease
        ? `lease budget (${Math.ceil(effectiveTimeoutMs / 1000)}s before claim lease expiry)`
        : `${opts.codingTimeoutSeconds}s`;
      const errMsg = sanitizeLogTail(
        `Coding driver ${driver} timed out after ${timeoutLabel}.`,
        480,
      );
      await opts.postJobComplete(claimed.job.job_uid, {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(`${combinedLog}\n${errMsg}`),
      });
      return 'failed';
    }

    if (driverRes.code !== 0) {
      const errMsg = sanitizeLogTail(
        driverRes.stderr.trim() ||
          driverRes.stdout.trim() ||
          `Coding driver ${driver} exited with code ${driverRes.code}.`,
        480,
      );
      await opts.postJobComplete(claimed.job.job_uid, {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(combinedLog),
      });
      return 'failed';
    }

    const prUrl = extractDraftPrUrl(driverRes.stdout) ?? extractDraftPrUrl(driverRes.stderr);
    if (!prUrl) {
      const explanation = extractCodingSummary(driverRes.stdout, 320);
      const errMsg = sanitizeLogTail(
        explanation
          ? `Coding driver finished without opening a Draft PR: ${explanation}`
          : 'Coding driver exited 0 without producing a valid Draft PR URL.',
        480,
      );
      await opts.postJobComplete(claimed.job.job_uid, {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(combinedLog),
      });
      return 'failed';
    }

    const originCheck = await verifyPrUrlMatchesOrigin({
      repoPath,
      prUrl,
      execFn,
      env: codingEnv,
    });
    if (!originCheck.ok) {
      const errMsg = sanitizeLogTail(originCheck.reason, 480);
      await opts.postJobComplete(claimed.job.job_uid, {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(combinedLog),
      });
      return 'failed';
    }

    const summary =
      extractCodingSummary(driverRes.stdout) || `Opened Draft PR ${prUrl}`;

    await opts.postJobComplete(claimed.job.job_uid, {
      runtime_uid: runtimeUid,
      lease_token: claimed.lease_token,
      status: 'completed',
      pr_url: prUrl,
      summary,
      log_tail: sanitizeLogTail(combinedLog),
    });
    return 'completed';
  } catch (jobErr) {
    if (isFatalAuthApiError(jobErr)) {
      throw jobErr;
    }
    const errMsg = sanitizeLogTail((jobErr as Error).message || 'Local coding worktree execution error', 480);
    await apiPost(`/api/agent/jobs/${encodeURIComponent(claimed.job.job_uid)}/complete`, {
      api: opts.api,
      token: opts.token,
      body: {
        runtime_uid: runtimeUid,
        lease_token: claimed.lease_token,
        status: 'failed',
        error_message: errMsg,
        log_tail: sanitizeLogTail(`${combinedLog}\n${errMsg}`),
      },
    }).catch(() => {});
    return 'failed';
  } finally {
    if (flushTimer) clearInterval(flushTimer);
    boundedTimeout?.cleanup();
    if (worktree) {
      await worktree.cleanup();
    }
  }
}

export async function runDaemonLoop(
  opts: DaemonLoopOptions,
  deps: DaemonLoopDeps = {},
): Promise<DaemonRunSummary> {
  const execFn = deps.execFn ?? defaultExecCommand;
  const whichFn = deps.whichFn ?? ((bin: string) => findExecutableOnPath(bin));
  const retryBaseMs = deps.transientRetryBaseMs ?? 1000;
  const retryMaxMs = deps.transientRetryMaxMs ?? 60_000;
  const maxConsecutiveTransientErrors =
    deps.maxConsecutiveTransientErrors ?? (opts.once ? 4 : 12);
  const jitterFn = deps.jitterFn ?? Math.random;
  const logFlushIntervalMs = deps.logFlushIntervalMs ?? 3000;

  const coding = Boolean(opts.coding);
  const codingOnly = Boolean(opts.codingOnly);
  const allowSharedDispatch = Boolean(opts.allowSharedDispatch);
  if (codingOnly && !coding) {
    throw new Error('Refused --coding-only without --coding (fix_issue requires explicit --coding opt-in).');
  }
  if (coding && opts.sandbox === 'bwrap') {
    throw new Error(
      'Refused --coding with --sandbox bwrap: coding worktree runs require host git/gh credentials and cannot execute inside the read-only bwrap sandbox. Pass --sandbox auto or --sandbox none.',
    );
  }
  if (coding && allowSharedDispatch) {
    warn(
      'Shared fix_issue dispatch enabled (--allow-shared-dispatch): teammate-dispatched jobs may execute on this host.',
    );
  }

  const maxTurns = clampCodingMaxTurns(opts.maxTurns);
  const codingTimeoutSeconds = clampCodingTimeoutSeconds(opts.codingTimeoutSeconds);
  if (coding && codingTimeoutSeconds > 900) {
    warn(
      `--coding-timeout ${codingTimeoutSeconds}s exceeds server max lease (900s); coding jobs will be bounded to finish before lease expiry.`,
    );
  }

  const enabledJobKinds: AllowedJobKind[] = !coding
    ? ['draft_reply']
    : codingOnly
      ? ['fix_issue']
      : [...ALL_DAEMON_JOB_KINDS];

  const repoMap = new Map<string, string>();
  if (coding) {
    const codingEnv = sanitizeCodingEnv(process.env);
    if (opts.repos) {
      for (const [rawDomain, rawPath] of Object.entries(opts.repos)) {
        const domain = assertValidBoundDomain(rawDomain);
        const absGitRoot = await verifyGitWorktreePath(rawPath, execFn, codingEnv);
        repoMap.set(domain, absGitRoot);
      }
    }
    const cliRepoMap = await parseAndValidateRepoBindings({
      repoFlags: opts.repoFlags,
      reposFile: opts.reposFile,
      execFn,
      env: codingEnv,
    });
    for (const [domain, absGitRoot] of cliRepoMap.entries()) {
      if (repoMap.has(domain) && repoMap.get(domain) !== absGitRoot) {
        throw new Error(`Duplicate conflicting repo binding for domain "${domain}".`);
      }
      repoMap.set(domain, absGitRoot);
    }
  }
  const boundDomains = Array.from(repoMap.keys()).sort();

  const scopeCheck = await withDaemonTransientRetry(
    'verify runtime token scope',
    () =>
      verifyRuntimeTokenScope({
        api: opts.api,
        token: opts.token,
        allowNonRuntimeKey: opts.allowNonRuntimeKey,
      }),
    {
      maxRetries: maxConsecutiveTransientErrors,
      baseMs: retryBaseMs,
      maxMs: retryMaxMs,
      jitterFn,
      signal: opts.signal,
    },
  );

  const { driver, driverPath } = resolveDriverSelection(opts.driver, whichFn);
  const { useBwrap, extraRoBinds } = codingOnly
    ? { useBwrap: false, extraRoBinds: [] as string[] }
    : await resolveSandboxConfig({
        mode: opts.sandbox,
        driverPath,
        whichFn,
        execFn: deps.skipSandboxProbe ? undefined : execFn,
      });

  const runtimeUid = opts.runtimeUid
    ? validateRuntimeUid(opts.runtimeUid)
    : defaultRuntimeUid();
  const machineName = opts.machineName ?? hostname();

  const sendHeartbeat = async (status: 'online' | 'offline') => {
    await apiPost('/api/agent/runtimes/heartbeat', {
      api: opts.api,
      token: opts.token,
      body: {
        runtime_uid: runtimeUid,
        machine_name: machineName,
        capabilities: [
          ...enabledJobKinds,
          `driver:${driver}`,
          ...(useBwrap ? ['sandbox:bwrap'] : []),
        ],
        bound_domains: boundDomains,
        driver,
        status,
      },
    });
  };

  await withDaemonTransientRetry('initial online heartbeat', () => sendHeartbeat('online'), {
    maxRetries: maxConsecutiveTransientErrors,
    baseMs: retryBaseMs,
    maxMs: retryMaxMs,
    jitterFn,
    signal: opts.signal,
  });

  let jobsProcessed = 0;
  let jobsCompleted = 0;
  let jobsFailed = 0;
  let consecutiveTransientErrors = 0;

  const postJobComplete = (jobUid: string, body: Record<string, unknown>) =>
    withDaemonTransientRetry(
      `complete job ${jobUid}`,
      () =>
        apiPost(`/api/agent/jobs/${encodeURIComponent(jobUid)}/complete`, {
          api: opts.api,
          token: opts.token,
          body,
        }),
      {
        maxRetries: Math.min(maxConsecutiveTransientErrors, 4),
        baseMs: retryBaseMs,
        maxMs: retryMaxMs,
        jitterFn,
        signal: opts.signal,
      },
    );

  const claimLeaseSeconds = coding
    ? Math.min(900, Math.max(300, codingTimeoutSeconds))
    : 300;

  try {
    while (!opts.signal?.aborted) {
      let claimRes: { claimed: ClaimedJobEnvelope | null };
      try {
        claimRes = await apiPost<{ claimed: ClaimedJobEnvelope | null }>(
          '/api/agent/jobs/claim',
          {
            api: opts.api,
            token: opts.token,
            body: {
              runtime_uid: runtimeUid,
              lease_seconds: claimLeaseSeconds,
              kinds: enabledJobKinds,
            },
          },
        );
        consecutiveTransientErrors = 0;
      } catch (claimErr) {
        if (!isTransientDaemonError(claimErr)) {
          throw claimErr;
        }
        consecutiveTransientErrors += 1;
        if (consecutiveTransientErrors > maxConsecutiveTransientErrors) {
          throw claimErr;
        }
        const backoffMs = computeDaemonBackoffMs(consecutiveTransientErrors, {
          baseMs: retryBaseMs,
          maxMs: retryMaxMs,
          jitterFn,
        });
        warn(
          `Transient error polling /api/agent/jobs/claim (${(claimErr as Error).message}); retrying in ${backoffMs}ms (${consecutiveTransientErrors}/${maxConsecutiveTransientErrors}).`,
        );
        await sleepAbortable(backoffMs, opts.signal);
        continue;
      }

      if (!claimRes.claimed) {
        if (opts.once) break;
        await sleepAbortable(opts.pollMs, opts.signal);
        if (!opts.signal?.aborted) {
          try {
            await sendHeartbeat('online');
          } catch (hbErr) {
            if (!isTransientDaemonError(hbErr)) {
              throw hbErr;
            }
            warn(`Transient heartbeat error (${(hbErr as Error).message}); continuing.`);
          }
        }
        continue;
      }

      const claimed = claimRes.claimed;
      const jobClaimedAtMs = Date.now();
      jobsProcessed += 1;

      let jobKind: AllowedJobKind;
      try {
        jobKind = assertAllowedJobKind(claimed.job.kind, enabledJobKinds);
      } catch (kindErr) {
        const msg = sanitizeLogTail((kindErr as Error).message, 500);
        await postJobComplete(claimed.job.job_uid, {
          runtime_uid: runtimeUid,
          lease_token: claimed.lease_token,
          status: 'failed',
          error_message: msg,
          log_tail: msg,
        });
        jobsFailed += 1;
        if (opts.once) break;
        continue;
      }

      const outcome =
        jobKind === 'fix_issue'
          ? await processFixIssueJob({
              claimed,
              api: opts.api,
              token: opts.token,
              runtimeUid,
              driver,
              driverPath,
              repoMap,
              allowSharedDispatch,
              maxTurns,
              codingTimeoutSeconds,
              claimLeaseSeconds,
              jobClaimedAtMs,
              logFlushIntervalMs,
              execFn,
              signal: opts.signal,
              postJobComplete,
            })
          : await processDraftReplyJob({
              claimed,
              api: opts.api,
              token: opts.token,
              runtimeUid,
              driver,
              driverPath,
              extraRoBinds,
              useBwrap,
              diagCmd: opts.diagCmd,
              execFn,
              attachmentTimeoutMs: deps.attachmentTimeoutMs,
              attachmentFetchFn: deps.attachmentFetchFn,
              signal: opts.signal,
              postJobComplete,
            });

      if (outcome === 'completed') {
        jobsCompleted += 1;
      } else if (outcome === 'failed') {
        jobsFailed += 1;
      } else if (outcome === 'aborted') {
        break;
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
    coding,
    allow_shared_dispatch: allowSharedDispatch,
    bound_domains: boundDomains,
    jobs_processed: jobsProcessed,
    jobs_completed: jobsCompleted,
    jobs_failed: jobsFailed,
  };
}

export function readDaemonTokenFile(filePath: string): { token: string; api?: string } {
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    throw new Error(`Token file ${filePath} is empty.`);
  }
  if (raw.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Token file ${filePath} contains invalid JSON.`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Token file ${filePath} must contain a JSON object with a non-empty token string.`);
    }
    const obj = parsed as Record<string, unknown>;
    const token = typeof obj.token === 'string' ? obj.token.trim() : '';
    if (!token || token.includes('\n') || token.includes('\r')) {
      throw new Error(`Token file ${filePath} must include a single-line non-empty token string.`);
    }
    const apiRaw = obj.api;
    if (apiRaw !== undefined && typeof apiRaw !== 'string') {
      throw new Error(`Token file ${filePath} has non-string api field.`);
    }
    const api = typeof apiRaw === 'string' && apiRaw.trim() ? apiRaw.trim() : undefined;
    return { token, ...(api ? { api } : {}) };
  }
  if (raw.includes('\n') || raw.includes('\r')) {
    throw new Error(`Token file ${filePath} must contain a single-line token.`);
  }
  return { token: raw };
}

export async function run(args: {
  once?: string;
  driver?: string;
  'poll-ms'?: string;
  'diag-cmd'?: string;
  sandbox?: string;
  'allow-non-runtime-key'?: string;
  'token-file'?: string;
  'runtime-uid'?: string;
  coding?: string;
  'coding-only'?: string;
  repo?: string;
  'repos-file'?: string;
  'max-turns'?: string;
  'coding-timeout'?: string;
  'allow-shared-dispatch'?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
}) {
  let authFlags: { token?: string; api?: string; workspace?: string } = {
    token: args.token,
    api: args.api,
    workspace: args.workspace,
  };
  const tokenFile = args['token-file']?.trim();
  if (tokenFile && !args.token) {
    try {
      const fileAuth = readDaemonTokenFile(tokenFile);
      authFlags = {
        token: fileAuth.token,
        api: args.api ?? fileAuth.api,
        workspace: args.workspace,
      };
    } catch (err) {
      error((err as Error).message || `Failed to read --token-file ${tokenFile}`);
      process.exit(2);
    }
  }
  const auth = resolveAuth(authFlags);
  const driver = (args.driver ?? 'auto') as DaemonDriver;
  if (!['auto', 'claude', 'codex', 'opencode'].includes(driver)) {
    error(`Invalid --driver "${args.driver}" (expected auto, claude, codex, or opencode).`);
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

  let runtimeUid: string | undefined;
  if (args['runtime-uid'] !== undefined) {
    if (args['runtime-uid'] === 'true' || args['runtime-uid'].trim() === '') {
      error('Missing value for --runtime-uid (e.g. --runtime-uid daemon-host-site).');
      process.exit(2);
    }
    try {
      runtimeUid = validateRuntimeUid(args['runtime-uid']);
    } catch (err) {
      error((err as Error).message);
      process.exit(2);
    }
  }

  const coding = args.coding === 'true';
  const codingOnly = args['coding-only'] === 'true';
  if (codingOnly && !coding) {
    error('--coding-only requires --coding.');
    process.exit(2);
  }
  if (coding && sandbox === 'bwrap') {
    error(
      'Refused --coding with --sandbox bwrap: coding worktree runs cannot execute inside the read-only bwrap sandbox. Pass --sandbox auto or --sandbox none.',
    );
    process.exit(2);
  }
  const repoFlags = splitList(args.repo);
  const reposFile = args['repos-file']?.trim() || undefined;
  if (coding && repoFlags.length === 0 && !reposFile) {
    error('--coding requires at least one --repo <domain>=<abs_path> or --repos-file <json_path>.');
    process.exit(2);
  }

  let maxTurns = DEFAULT_CODING_MAX_TURNS;
  if (args['max-turns'] !== undefined) {
    const rawTurns = Number(args['max-turns']);
    if (!Number.isInteger(rawTurns) || rawTurns < 1 || rawTurns > HARD_CAP_CODING_MAX_TURNS) {
      error(`Invalid --max-turns "${args['max-turns']}" (expected integer 1..${HARD_CAP_CODING_MAX_TURNS}).`);
      process.exit(2);
    }
    maxTurns = rawTurns;
  }

  let codingTimeoutSeconds = DEFAULT_CODING_TIMEOUT_SECONDS;
  if (args['coding-timeout'] !== undefined) {
    const rawTimeout = Number(args['coding-timeout']);
    if (
      !Number.isInteger(rawTimeout) ||
      rawTimeout < 1 ||
      rawTimeout > HARD_CAP_CODING_TIMEOUT_SECONDS
    ) {
      error(
        `Invalid --coding-timeout "${args['coding-timeout']}" (expected integer 1..${HARD_CAP_CODING_TIMEOUT_SECONDS}).`,
      );
      process.exit(2);
    }
    codingTimeoutSeconds = rawTimeout;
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
      runtimeUid,
      coding,
      codingOnly,
      allowSharedDispatch: args['allow-shared-dispatch'] === 'true',
      repoFlags,
      reposFile,
      maxTurns,
      codingTimeoutSeconds,
      signal: controller.signal,
    });

    const fmt = detectOutputFormat(args.output);
    if (fmt === 'json') {
      printJson(summary);
    } else {
      info(
        `Daemon stopped (${summary.runtime_uid}): processed=${summary.jobs_processed}, completed=${summary.jobs_completed}, failed=${summary.jobs_failed}`,
      );
    }
    if (args.once === 'true' && summary.jobs_failed > 0) {
      process.exit(1);
    }
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
  }
}
