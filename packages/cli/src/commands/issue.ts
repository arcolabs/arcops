import { hostname } from 'node:os';
import { apiGet, apiPost } from '../api';
import { resolveAuth } from '../config';
import { parsePositiveSiteId, resolveSiteOrExit } from '../lib/site-resolve';
import {
  detectOutputFormat,
  error,
  info,
  printJson,
  printKV,
  printTable,
  success,
  warn,
  type OutputFormat,
} from '../output';

export const ISSUE_LIST_STATUSES = [
  'attention',
  'open',
  'in_progress',
  'verifying',
  'resolved',
  'dismissed',
  'active',
  'all',
] as const;

export const ISSUE_KINDS = [
  'revenue_anomaly',
  'gsc_drop',
  'url_probe',
  'fact_sheet_stale',
  'integration_health',
  'support_pattern',
  'authority_broken_backlink',
  'manual',
] as const;

export const ISSUE_SEVERITIES = ['critical', 'warning', 'info'] as const;

export const ISSUE_VERIFICATION_MODES = [
  'instant_probe',
  'metric_window_7d',
  'manual',
] as const;

export type IssueListStatus = (typeof ISSUE_LIST_STATUSES)[number];
export type IssueKind = (typeof ISSUE_KINDS)[number];
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];
export type IssueVerificationMode = (typeof ISSUE_VERIFICATION_MODES)[number];

export type OpsIssueVerificationResult = {
  passed: boolean | null;
  checked_at: string;
  pending_window?: boolean;
  verify_after?: string | null;
  detail: string;
  probe?: Record<string, unknown>;
};

export type IssuePlaybookDto = {
  summary?: string | null;
  steps?: string[];
  recommended_commands?: string[];
  verification_hint?: string | null;
};

export type OpsIssueDto = {
  id: number;
  issue_uid: string;
  site_id: number;
  site_name?: string | null;
  site_domain?: string | null;
  site_logo_url?: string | null;
  kind: string;
  severity: string;
  status: string;
  fingerprint?: string | null;
  title: string;
  summary: string;
  evidence_json?: unknown;
  verification_mode?: string | null;
  verification_result_json?: unknown;
  claimed_by_type?: string | null;
  claimed_by_label?: string | null;
  claimed_at?: string | null;
  pr_url?: string | null;
  resolution_note?: string | null;
  verifying_since?: string | null;
  verify_after?: string | null;
  snoozed_until?: string | null;
  first_seen_at?: string | null;
  last_seen_at?: string | null;
  resolved_at?: string | null;
  created_at?: string;
  updated_at?: string;
  handoff_prompt?: string | null;
  playbook?: IssuePlaybookDto | null;
};

export type IssueListCounts = {
  attention?: number;
  open?: number;
  in_progress?: number;
  verifying?: number;
  resolved?: number;
  dismissed?: number;
};

export type IssueListResponse = {
  issues: OpsIssueDto[];
  counts?: IssueListCounts;
};

type IssueSingleResponse = OpsIssueDto | { issue: OpsIssueDto };

function outputFormat(flag?: string): OutputFormat {
  return detectOutputFormat(flag === 'table' ? 'text' : flag);
}

function unwrapIssue(payload: IssueSingleResponse): OpsIssueDto {
  if (payload && typeof payload === 'object' && 'issue' in payload && payload.issue) {
    return payload.issue;
  }
  return payload as OpsIssueDto;
}

function requireIssueId(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    error('<issueId> is required');
    process.exit(2);
  }
  const valid =
    /^[1-9]\d*$/.test(trimmed) ||
    (/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(trimmed) && !/^\d+$/.test(trimmed));
  if (!valid) {
    error(`Invalid <issueId> "${raw}": expected a positive integer or issue UID`);
    process.exit(2);
  }
  return trimmed;
}

function validatePrUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    error('--pr must be a valid http:// or https:// URL');
    process.exit(2);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    error(`Invalid --pr URL "${raw}": must be a valid http:// or https:// URL`);
    process.exit(2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    error(`Invalid --pr URL "${raw}": protocol must be http: or https:`);
    process.exit(2);
  }
  return parsed.toString();
}

function validatePositiveNumber(raw: string, flagName: string, integerOnly = false): number {
  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (!trimmed || !Number.isFinite(n) || n <= 0 || (integerOnly && !Number.isInteger(n))) {
    error(
      integerOnly
        ? `${flagName} must be a positive integer`
        : `${flagName} must be a positive number`,
    );
    process.exit(2);
  }
  return n;
}

function requireNonEmptyFlag(raw: string | undefined, flagName: string): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === 'true') {
    error(`${flagName} is required`);
    process.exit(2);
  }
  return trimmed;
}

function optionalNonEmptyFlag(raw: string | undefined, flagName: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'true') {
    error(`${flagName} requires a non-empty value`);
    process.exit(2);
  }
  return trimmed;
}

async function resolveIssueSiteId(
  input: string,
  auth: { api: string; token: string },
): Promise<number> {
  const numeric = parsePositiveSiteId(input);
  if (numeric != null) return numeric;
  return (await resolveSiteOrExit(input, auth)).id;
}

function defaultClaimLabel(): string {
  const host = hostname().trim();
  return host ? `agent-cli@${host}` : 'agent-cli';
}

function formatJsonField(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function validateEnumFlag<T extends readonly string[]>(
  raw: string | undefined,
  flagName: string,
  allowed: T,
): T[number] | undefined {
  const value = optionalNonEmptyFlag(raw, flagName);
  if (value !== undefined && !allowed.includes(value)) {
    error(`Invalid ${flagName} "${value}". Allowed: ${allowed.join(', ')}`);
    process.exit(2);
  }
  return value as T[number] | undefined;
}

function validateSnoozeHours(raw: string): number {
  const n = validatePositiveNumber(raw, '--snooze', true);
  if (n < 1 || n > 720) {
    error('--snooze must be an integer between 1 and 720 hours');
    process.exit(2);
  }
  return n;
}

function printIssueKV(
  issue: OpsIssueDto,
  overrides?: {
    handoff_prompt?: string | null;
    verification_result?: OpsIssueVerificationResult | null;
  },
): void {
  const rows: [string, string][] = [
    ['id', String(issue.id)],
    ...(issue.issue_uid ? [['issue_uid', issue.issue_uid] as [string, string]] : []),
    ['site', issue.site_domain ? `${issue.site_domain} (#${issue.site_id})` : `#${issue.site_id}`],
    ['status', issue.status],
    ['severity', issue.severity],
    ['kind', issue.kind],
    ['title', issue.title],
    ['summary', issue.summary],
  ];
  if (issue.verification_mode) rows.push(['verification', issue.verification_mode]);
  if (issue.claimed_by_label || issue.claimed_by_type) {
    const who = [issue.claimed_by_label, issue.claimed_by_type].filter(Boolean).join(' · ');
    rows.push(['claimed_by', issue.claimed_at ? `${who} (${issue.claimed_at})` : who]);
  }
  if (issue.pr_url) rows.push(['pr_url', issue.pr_url]);
  if (issue.resolution_note) rows.push(['resolution_note', issue.resolution_note]);
  if (issue.snoozed_until) rows.push(['snoozed_until', issue.snoozed_until]);
  if (issue.first_seen_at) rows.push(['first_seen_at', issue.first_seen_at]);
  if (issue.last_seen_at) rows.push(['last_seen_at', issue.last_seen_at]);
  if (issue.resolved_at) rows.push(['resolved_at', issue.resolved_at]);

  const evidence = formatJsonField(issue.evidence_json);
  if (evidence && evidence !== '{}' && evidence !== 'null') rows.push(['evidence', evidence]);

  const verificationResult = formatJsonField(
    overrides?.verification_result ?? issue.verification_result_json,
  );
  if (verificationResult && verificationResult !== '{}' && verificationResult !== 'null') {
    rows.push(['verification_result', verificationResult]);
  }

  const handoffPrompt = overrides?.handoff_prompt ?? issue.handoff_prompt;
  if (handoffPrompt) rows.push(['handoff_prompt', handoffPrompt]);

  if (issue.playbook) {
    if (issue.playbook.summary) {
      rows.push(['playbook_summary', issue.playbook.summary]);
    }
    if (Array.isArray(issue.playbook.steps) && issue.playbook.steps.length > 0) {
      rows.push([
        'playbook_steps',
        issue.playbook.steps.map((step, idx) => `${idx + 1}. ${step}`).join('\n'),
      ]);
    }
    if (
      Array.isArray(issue.playbook.recommended_commands) &&
      issue.playbook.recommended_commands.length > 0
    ) {
      rows.push(['playbook_commands', issue.playbook.recommended_commands.join('\n')]);
    }
    if (issue.playbook.verification_hint) {
      rows.push(['verification_hint', issue.playbook.verification_hint]);
    }
  }
  printKV(rows);
}

export async function ls(args: {
  site?: string;
  status?: string;
  kind?: string;
  severity?: string;
  limit?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const status = validateEnumFlag(args.status, '--status', ISSUE_LIST_STATUSES);
  const limit =
    args.limit !== undefined ? validatePositiveNumber(args.limit, '--limit', true) : undefined;
  const kind = validateEnumFlag(args.kind, '--kind', ISSUE_KINDS);
  const severity = validateEnumFlag(args.severity, '--severity', ISSUE_SEVERITIES);

  const auth = resolveAuth(args);
  const siteId =
    args.site !== undefined
      ? await resolveIssueSiteId(requireNonEmptyFlag(args.site, '--site'), auth)
      : undefined;

  const result = await apiGet<IssueListResponse>('/api/workspace/issues', {
    api: auth.api,
    token: auth.token,
    query: {
      site_id: siteId,
      status,
      kind,
      severity,
      limit,
    },
  });

  if (outputFormat(args.output) === 'json') return printJson(result);

  if (result.counts) {
    info(
      `Ops issues (${result.issues.length} shown) — attention=${result.counts.attention ?? 0}, ` +
        `in_progress=${result.counts.in_progress ?? 0}, verifying=${result.counts.verifying ?? 0}, ` +
        `resolved=${result.counts.resolved ?? 0}`,
    );
  }
  printTable(
    result.issues.map((item) => ({
      id: item.id,
      severity: item.severity,
      status: item.status,
      site: item.site_domain ?? `#${item.site_id}`,
      kind: item.kind,
      title: item.title,
      claimed_by: item.claimed_by_label ?? '—',
    })),
    ['id', 'severity', 'status', 'site', 'kind', 'title', 'claimed_by'],
  );
}

export async function show(args: {
  issueId?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const issueId = requireIssueId(args.issueId);
  const auth = resolveAuth(args);
  const result = await apiGet<IssueSingleResponse & { handoff_prompt?: string }>(
    `/api/workspace/issues/${encodeURIComponent(issueId)}`,
    auth,
  );
  if (outputFormat(args.output) === 'json') return printJson(result);
  printIssueKV(unwrapIssue(result), { handoff_prompt: result.handoff_prompt });
}

export async function claim(args: {
  issueId?: string;
  label?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const issueId = requireIssueId(args.issueId);
  const claimedByLabel = optionalNonEmptyFlag(args.label, '--label') ?? defaultClaimLabel();
  const auth = resolveAuth(args);

  const result = await apiPost<IssueSingleResponse>(
    `/api/workspace/issues/${encodeURIComponent(issueId)}/claim`,
    {
      api: auth.api,
      token: auth.token,
      body: {
        claimed_by_type: 'agent_cli',
        claimed_by_label: claimedByLabel,
      },
    },
  );
  if (outputFormat(args.output) === 'json') return printJson(result);

  const issue = unwrapIssue(result);
  success(`Claimed issue #${issue.id} as ${issue.claimed_by_label ?? claimedByLabel}`);
  printIssueKV(issue);
}

export async function submit(args: {
  issueId?: string;
  pr?: string;
  note?: string;
  no_verify?: string;
  'no-verify'?: string;
  resolve?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const issueId = requireIssueId(args.issueId);
  const prUrl = args.pr !== undefined ? validatePrUrl(args.pr) : undefined;
  const resolutionNote = optionalNonEmptyFlag(args.note, '--note');
  const runVerify = args.no_verify !== 'true' && args['no-verify'] !== 'true';
  const markResolved = args.resolve === 'true';

  const body: Record<string, unknown> = {
    run_verify: runVerify,
    mark_resolved: markResolved,
  };
  if (prUrl !== undefined) body.pr_url = prUrl;
  if (resolutionNote !== undefined) body.resolution_note = resolutionNote;

  const auth = resolveAuth(args);
  const result = await apiPost<
    IssueSingleResponse & { verification_result?: OpsIssueVerificationResult | null }
  >(`/api/workspace/issues/${encodeURIComponent(issueId)}/submit`, {
    api: auth.api,
    token: auth.token,
    body,
  });
  if (outputFormat(args.output) === 'json') return printJson(result);

  const issue = unwrapIssue(result);
  success(`Submitted fix for issue #${issue.id} (status: ${issue.status})`);
  printIssueKV(issue, { verification_result: result.verification_result });
}

export async function verify(args: {
  issueId?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const issueId = requireIssueId(args.issueId);
  const auth = resolveAuth(args);
  const result = await apiPost<
    IssueSingleResponse & {
      passed?: boolean | null;
      verification_result?: OpsIssueVerificationResult | null;
    }
  >(`/api/workspace/issues/${encodeURIComponent(issueId)}/verify`, {
    api: auth.api,
    token: auth.token,
    body: {},
  });
  if (outputFormat(args.output) === 'json') return printJson(result);

  const issue = unwrapIssue(result);
  const passed = result.passed;
  if (passed === true) {
    success(`Verification passed for issue #${issue.id} (status: ${issue.status})`);
  } else if (passed === false) {
    warn(`Verification did not pass for issue #${issue.id} (status: ${issue.status})`);
  } else {
    info(`Verification pending for issue #${issue.id} (status: ${issue.status})`);
  }
  printIssueKV(issue, { verification_result: result.verification_result });
}

export async function dismiss(args: {
  issueId?: string;
  reason?: string;
  snooze?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const issueId = requireIssueId(args.issueId);
  const reason = optionalNonEmptyFlag(args.reason, '--reason');
  const snoozeHours = args.snooze !== undefined ? validateSnoozeHours(args.snooze) : undefined;

  const body: Record<string, unknown> = {};
  if (reason !== undefined) body.reason = reason;
  if (snoozeHours !== undefined) body.snooze_hours = snoozeHours;

  const auth = resolveAuth(args);
  const result = await apiPost<IssueSingleResponse>(
    `/api/workspace/issues/${encodeURIComponent(issueId)}/dismiss`,
    {
      api: auth.api,
      token: auth.token,
      body,
    },
  );
  if (outputFormat(args.output) === 'json') return printJson(result);

  const issue = unwrapIssue(result);
  success(
    snoozeHours !== undefined
      ? `Snoozed issue #${issue.id} for ${snoozeHours}h`
      : `Dismissed issue #${issue.id}`,
  );
  printIssueKV(issue);
}

export async function create(args: {
  site?: string;
  title?: string;
  summary?: string;
  kind?: string;
  severity?: string;
  fingerprint?: string;
  verification_mode?: string;
  'verification-mode'?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  if (!args.site?.trim()) {
    error('site argument required (numeric id or domain)');
    process.exit(2);
  }
  const title = requireNonEmptyFlag(args.title, '--title');
  const summary = requireNonEmptyFlag(args.summary, '--summary');
  const kind = validateEnumFlag(args.kind, '--kind', ISSUE_KINDS);
  const severity = validateEnumFlag(args.severity, '--severity', ISSUE_SEVERITIES);
  const fingerprint = optionalNonEmptyFlag(args.fingerprint, '--fingerprint');
  const verificationMode = validateEnumFlag(
    args.verification_mode ?? args['verification-mode'],
    '--verification-mode',
    ISSUE_VERIFICATION_MODES,
  );

  const auth = resolveAuth(args);
  const siteId = await resolveIssueSiteId(args.site.trim(), auth);

  const body: Record<string, unknown> = {
    site_id: siteId,
    title,
    summary,
  };
  if (kind !== undefined) body.kind = kind;
  if (severity !== undefined) body.severity = severity;
  if (fingerprint !== undefined) body.fingerprint = fingerprint;
  if (verificationMode !== undefined) body.verification_mode = verificationMode;

  const result = await apiPost<IssueSingleResponse>('/api/workspace/issues', {
    api: auth.api,
    token: auth.token,
    body,
  });
  if (outputFormat(args.output) === 'json') return printJson(result);

  const issue = unwrapIssue(result);
  success(`Created issue #${issue.id} (${issue.severity}/${issue.status})`);
  printIssueKV(issue);
}
