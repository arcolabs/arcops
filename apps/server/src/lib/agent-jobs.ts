import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import {
  AGENT_JOB_KINDS,
  AGENT_RUNTIME_DRIVERS,
  agentJobs,
  agentRuntimes,
  discordCustomerLinks,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  member,
  opsIssues,
  siteAgentPolicies,
  siteContextNodes,
  siteProfiles,
  sites,
  telegramBots,
  user,
  type AgentJobKind,
  type AgentRuntimeDispatchPolicy,
  type AgentRuntimeDriver,
  type TelegramInboundAttachment,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { queryCustomerDossier } from '@/lib/customer-dossier';
import { ApiError } from '@/lib/api-error';
import { applyOpsIssueSubmission } from '@/lib/db/ops-issues';
import { decrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import { emitEvent, emitSiteEvent } from '@/lib/events/emit';
import {
  canDispatchFixIssueToRuntime,
  canUpdateRuntimeDispatchPolicy,
  normalizeAllowedDispatcherUserIds,
  normalizeDispatchPolicy,
  type RuntimePermissionDeniedCode,
} from '@/lib/agent-runtime-permissions';
import { publish } from '@/lib/inbox-bus';
import {
  buildVisibilityRedlines,
  getSiteFactSheet,
  isFactStale,
  isVerifiedWebWidgetIdentity,
  resolveSiteForbiddenTerms,
  type SiteFactSheet,
} from '@/lib/facts';
import { isProtectedInfrastructureSender } from '@/lib/inbox-email-shield';
import { isKnownSiteCustomerEmail, parseEmailHeader } from '@/lib/inbox-local-triage';
import { retireInboxThreadInTx } from '@/lib/inbox-thread-retire';
import {
  checkInboxOutboundSafety,
  htmlToSafetyScanText,
  type InboxChannel,
  type InboxOutboundSafetyResult,
  type InboxSafetyFlag,
  type InboxVisibility,
} from '@/lib/inbox-safety';
import { formatMikaDraftEnvelope } from '@/lib/mika-draft-body';
import {
  isRuntimeEligibleForSite,
  toOpsIssueDto,
  validatePrUrl,
  verifyOpsIssueNow,
  type OpsIssueDto,
  type OpsIssueVerificationResult,
} from '@/lib/ops-issues';
import { getAttachmentStream, safeFilename } from '@/lib/r2';
import { resolveTelegramBotTokenForThread, sniffRasterImageMime } from '@/lib/telegram/attachments';
import { downloadTelegramFile, TelegramApiError } from '@/lib/telegram/client';
import { resolveVerifiedTelegramCustomer } from '@/lib/telegram/customer-links';
import { resolveTelegramThreadSafetyContext } from '@/lib/telegram/safety-context';

export { sniffRasterImageMime };

export const AGENT_RUNTIME_STALE_MS = 120_000;
export const DEFAULT_AUTO_DRAFT_DEBOUNCE_MS = 15_000;
export const DEFAULT_AUTO_DRAFT_MAX_HOLD_MS = 60_000;
export const MAX_AGENT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LEASE_SECONDS = 300;
export const MIN_LEASE_SECONDS = 60;
export const MAX_LEASE_SECONDS = 900;
export const MAX_FIX_ISSUE_LEASE_WINDOW_MS = 4 * 60 * 60 * 1000;
export const MAX_LOG_TAIL_CHARS = 4096;
export const AGENT_DRAFT_MAX_CHARS = 4000;
export const MAX_AGENT_BODY_TEXT_CHARS = 50_000;
export const MAX_AGENT_BODY_HTML_CHARS = 100_000;
export const MAX_INVESTIGATION_SUMMARY_CHARS = 4000;

const RUNTIME_UID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
export const BOUND_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normalizeBoundDomains(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new AgentJobError(
      'invalid_bound_domains',
      422,
      'bound_domains must be an array of domain names.',
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new AgentJobError(
        'invalid_bound_domain',
        422,
        'Each bound_domains entry must be a domain string.',
      );
    }
    if (item.includes('/') || item.includes('\\') || item.includes('..') || /\s/.test(item)) {
      throw new AgentJobError(
        'invalid_bound_domain',
        422,
        `Bound domain must not contain paths, traversal, or spaces: "${item.slice(0, 64)}"`,
      );
    }
    const lower = item.toLowerCase();
    if (!BOUND_DOMAIN_RE.test(lower)) {
      throw new AgentJobError(
        'invalid_bound_domain',
        422,
        `Invalid bound domain format: "${item.slice(0, 64)}"`,
      );
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
    if (out.length >= 64) break;
  }
  return out;
}

export function normalizeAgentDriver(raw: unknown): AgentRuntimeDriver | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !AGENT_RUNTIME_DRIVERS.includes(raw as AgentRuntimeDriver)) {
    throw new AgentJobError(
      'invalid_driver',
      422,
      `driver must be one of ${AGENT_RUNTIME_DRIVERS.join(', ')}.`,
    );
  }
  return raw as AgentRuntimeDriver;
}

function isMessageAutoDraftSuppressed(channelMetaJson: unknown): boolean {
  const shield = (
    channelMetaJson as {
      email_shield?: { classification?: unknown; suppress_auto_draft?: unknown };
    } | null
  )?.email_shield;
  return (
    shield?.suppress_auto_draft === true ||
    (typeof shield?.classification === 'string' &&
      ['auto_reply', 'marketing', 'phishing', 'spam'].includes(shield.classification))
  );
}

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\barcops_[A-Za-z0-9_-]{8,}/g,
  /\bts_[A-Za-z0-9_-]{8,}/g,
  /\blease_[A-Za-z0-9]{16,}/g,
];

const EXTRA_LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /~\/\.(?:ssh|arcops|config|local)(?:\/[^\s"'`)]*)?/gi,
  /\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`)]*)?/g,
  /[A-Za-z]:\\Users\\[^\s"'`)]+/gi,
];

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"')\]]+/gi;

const LOG_REDACT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN[^\r\n]*PRIVATE KEY-----[\s\S]*?-----END[^\r\n]*PRIVATE KEY-----/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bwhsec_[A-Za-z0-9]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\barcops_[A-Za-z0-9_-]{8,}/g,
  /\blease_[A-Za-z0-9]{16,}/g,
  /\bts_[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^@\s]+@/gi,
];

export class AgentJobError extends ApiError {
  constructor(code: string, httpStatus: number, message: string, detail?: Record<string, unknown>) {
    super({ code, httpStatus, message, detail });
    this.name = 'AgentJobError';
  }
}

export interface AgentRuntimeView {
  id: number;
  runtime_uid: string;
  machine_name: string;
  capabilities: string[];
  bound_domains: string[];
  driver: AgentRuntimeDriver | null;
  site_ids: number[];
  owner_user_id: string | null;
  dispatch_policy: AgentRuntimeDispatchPolicy;
  allowed_dispatcher_user_ids: string[];
  status: 'online' | 'offline';
  is_online: boolean;
  last_heartbeat_at: string;
  created_at: string;
  updated_at: string;
}

export interface AgentJobView {
  id: number;
  job_uid: string;
  site_id: number;
  thread_id: number | null;
  issue_id: number | null;
  kind: AgentJobKind;
  status: 'queued' | 'claimed' | 'running' | 'completed' | 'failed' | 'canceled';
  dispatched_by_user_id: string | null;
  target_runtime_id: number | null;
  claimed_by_runtime_id: number | null;
  claimed_by_runtime_uid: string | null;
  lease_expires_at: string | null;
  result_draft_id: number | null;
  result_pr_url: string | null;
  result_summary: string | null;
  log_tail: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface ClaimedJobAttachmentRef {
  id: string;
  message_id: number;
  source: 'email' | 'telegram';
  kind: 'image' | 'file' | 'video' | 'audio' | 'voice' | 'sticker';
  filename: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  disposition: 'inline' | 'attachment' | null;
  is_image: boolean;
  downloadable: boolean;
  unavailable_reason: string | null;
  download_path: string | null;
}

export interface ClaimedDraftReplyJobPayload {
  job: AgentJobView;
  lease_token: string;
  site: {
    id: number;
    name: string;
    domain: string;
  };
  thread: {
    id: number;
    site_id: number;
    channel: InboxChannel;
    visibility: InboxVisibility;
    subject: string | null;
    status: string;
    tg_user_id: number | null;
    tg_username: string | null;
    tg_verified: boolean | null;
    discord_user_id?: string | null;
    discord_username?: string | null;
    discord_verified?: boolean | null;
    widget_verified?: boolean | null;
    external_user_id?: string | null;
    participant_emails: string[];
  };
  messages: Array<{
    id: number;
    direction: string;
    from_email: string | null;
    from_name: string | null;
    subject: string | null;
    body_text: string | null;
    received_at: string;
    attachments: ClaimedJobAttachmentRef[];
  }>;
  context: Awaited<ReturnType<typeof queryCustomerDossier>>;
  fact_sheet: SiteFactSheet;
  visibility_redlines: string[];
}

export interface ClaimedFixIssueJobPayload {
  job: AgentJobView;
  lease_token: string;
  runtime_owner_user_id: string | null;
  dispatched_by_user_id: string | null;
  dispatched_by_email: string | null;
  dispatched_by_name: string | null;
  site: {
    id: number;
    name: string;
    domain: string;
  };
  issue: OpsIssueDto;
  fact_sheet: SiteFactSheet;
}

export type ClaimedAgentJobPayload = ClaimedDraftReplyJobPayload | ClaimedFixIssueJobPayload;

function toIso(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}

function normalizeHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
    .replace(/\.+$/, '');
  return cleaned || null;
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const h = normalizeHost(hostname);
  const d = normalizeHost(domain);
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

function getEnvOutboundUrlAllowlist(): string[] {
  const raw = process.env.ARCOPS_AGENT_URL_ALLOWLIST?.trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => normalizeHost(entry))
    .filter((entry): entry is string => Boolean(entry));
}

export function sanitizeAgentLogTail(rawLog: unknown): string {
  if (typeof rawLog !== 'string') return '';
  let text = rawLog.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  for (const pattern of LOG_REDACT_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  if (text.length > MAX_LOG_TAIL_CHARS) {
    text = text.slice(-MAX_LOG_TAIL_CHARS);
  }
  return text;
}

export function constantTimeTokenMatch(
  expected: string | null | undefined,
  provided: unknown,
): boolean {
  if (!expected || typeof provided !== 'string' || !provided) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

export function checkAgentDraftSafety(input: {
  bodyText: string;
  bodyHtml?: string | null;
  channel?: InboxChannel;
  visibility?: InboxVisibility;
  siteDomain?: string | null;
  allowedSupportEmails?: readonly string[];
  allowedOutboundDomains?: readonly string[];
  tgUsername?: string | null;
  allowedTgHandles?: readonly string[] | null;
  forbiddenTerms?: readonly string[];
}): InboxOutboundSafetyResult {
  const base = checkInboxOutboundSafety({
    body: input.bodyText,
    channel: input.channel,
    visibility: input.visibility,
    siteDomain: input.siteDomain,
    allowedSupportEmails: input.allowedSupportEmails,
    tgUsername: input.tgUsername,
    allowedTgHandles: input.allowedTgHandles,
    forbiddenTerms: input.forbiddenTerms,
  });

  const details: InboxSafetyFlag[] = [...base.details];
  const seen = new Set(base.safetyFlags);
  const add = (flag: InboxSafetyFlag) => {
    if (seen.has(flag.code)) return;
    seen.add(flag.code);
    details.push(flag);
  };

  if (input.bodyHtml) {
    const strippedHtml = htmlToSafetyScanText(input.bodyHtml);
    if (strippedHtml) {
      const htmlSafety = checkInboxOutboundSafety({
        body: strippedHtml,
        channel: input.channel,
        visibility: input.visibility,
        siteDomain: input.siteDomain,
        allowedSupportEmails: input.allowedSupportEmails,
        tgUsername: input.tgUsername,
        allowedTgHandles: input.allowedTgHandles,
        forbiddenTerms: input.forbiddenTerms,
      });
      for (const flag of htmlSafety.details) {
        add(flag);
      }
    }
  }

  const combinedText = input.bodyHtml ? `${input.bodyText}\n${input.bodyHtml}` : input.bodyText;

  if (input.bodyText.length > AGENT_DRAFT_MAX_CHARS) {
    add({
      code: 'draft_length_exceeds_4000',
      scope: 'all',
      matchPreview: `${input.bodyText.length} chars`,
      message: `Agent draft exceeds ${AGENT_DRAFT_MAX_CHARS} characters.`,
    });
  }

  for (const pattern of EXTRA_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(combinedText);
    if (match) {
      add({
        code: 'secret_pattern',
        scope: 'all',
        matchPreview: '[REDACTED]',
        message: 'Contains credential, API key, bearer token, or lease secret.',
      });
      break;
    }
  }

  for (const pattern of EXTRA_LOCAL_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(combinedText);
    if (match) {
      add({
        code: 'local_file_path',
        scope: 'all',
        matchPreview: match[0].trim().slice(0, 32),
        message: 'Contains local workstation or server filesystem path.',
      });
      break;
    }
  }

  const allowDomains = [
    ...(input.siteDomain ? [input.siteDomain] : []),
    ...(input.allowedOutboundDomains ?? []),
    ...getEnvOutboundUrlAllowlist(),
  ]
    .map((d) => normalizeHost(d))
    .filter((d): d is string => Boolean(d));

  URL_EXTRACT_RE.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = URL_EXTRACT_RE.exec(combinedText)) !== null) {
    const rawUrl = urlMatch[0].replace(/[.,;!?)]+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    const hostname = parsed.hostname.toLowerCase();
    const isAllowed = allowDomains.some((domain) => hostMatchesDomain(hostname, domain));
    if (!isAllowed) {
      add({
        code: 'unallowlisted_external_url',
        scope: 'all',
        matchPreview: `${parsed.protocol}//${hostname}`.slice(0, 48),
        message: 'Contains an external URL outside the site or configured outbound allowlist.',
      });
      break;
    }
  }

  const safetyFlags = details.map((d) => d.code);
  return {
    ok: safetyFlags.length === 0,
    blocked: safetyFlags.length > 0,
    safetyFlags,
    details,
  };
}

function safeRuntimeBoundDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (v): v is string => typeof v === 'string' && BOUND_DOMAIN_RE.test(v.toLowerCase()),
  );
}

function normalizeRuntimeSiteIds(raw: unknown, fallbackSiteId?: number | null): number[] {
  const parsed = Array.isArray(raw)
    ? Array.from(
        new Set(
          raw.filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0),
        ),
      ).sort((a, b) => a - b)
    : [];
  if (parsed.length > 0) return parsed;
  if (
    typeof fallbackSiteId === 'number' &&
    Number.isSafeInteger(fallbackSiteId) &&
    fallbackSiteId > 0
  ) {
    return [fallbackSiteId];
  }
  return [];
}

function resolveEffectiveSiteConstraints(input: {
  siteConstraint?: number | null;
  siteConstraints?: readonly number[] | null;
}): number[] | null {
  if (Array.isArray(input.siteConstraints) && input.siteConstraints.length > 0) {
    const normalized = Array.from(
      new Set(
        input.siteConstraints.filter(
          (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
        ),
      ),
    ).sort((a, b) => a - b);
    if (normalized.length > 0) return normalized;
  }
  if (
    typeof input.siteConstraint === 'number' &&
    Number.isSafeInteger(input.siteConstraint) &&
    input.siteConstraint > 0
  ) {
    return [input.siteConstraint];
  }
  return null;
}

function sameSiteIdSet(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function serializeRuntimeRow(
  row: typeof agentRuntimes.$inferSelect,
  nowMs: number = Date.now(),
): AgentRuntimeView {
  const isOnline =
    row.status === 'online' && nowMs - row.lastHeartbeatAt.getTime() <= AGENT_RUNTIME_STALE_MS;
  return {
    id: row.id,
    runtime_uid: row.runtimeUid,
    machine_name: row.machineName,
    capabilities: Array.isArray(row.capabilitiesJson) ? row.capabilitiesJson : [],
    bound_domains: safeRuntimeBoundDomains(row.boundDomainsJson),
    driver: row.driver ?? null,
    site_ids: normalizeRuntimeSiteIds(row.siteIdsJson, row.siteId),
    owner_user_id: row.ownerUserId ?? null,
    dispatch_policy: normalizeDispatchPolicy(row.dispatchPolicy),
    allowed_dispatcher_user_ids: normalizeAllowedDispatcherUserIds(
      row.allowedDispatcherUserIdsJson,
    ),
    status: isOnline ? 'online' : 'offline',
    is_online: isOnline,
    last_heartbeat_at: row.lastHeartbeatAt.toISOString(),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function serializeJobRow(
  row: typeof agentJobs.$inferSelect,
  runtimeUid: string | null = null,
): AgentJobView {
  return {
    id: row.id,
    job_uid: row.jobUid,
    site_id: row.siteId,
    thread_id: row.threadId ?? null,
    issue_id: row.issueId ?? null,
    kind: (row.kind === 'fix_issue' ? 'fix_issue' : 'draft_reply') as AgentJobKind,
    status: row.status as AgentJobView['status'],
    dispatched_by_user_id: row.dispatchedByUserId ?? null,
    target_runtime_id: row.targetRuntimeId ?? null,
    claimed_by_runtime_id: row.claimedByRuntimeId ?? null,
    claimed_by_runtime_uid: runtimeUid,
    lease_expires_at: toIso(row.leaseExpiresAt),
    result_draft_id: row.resultDraftId ?? null,
    result_pr_url: row.resultPrUrl ?? null,
    result_summary: row.resultSummary ?? null,
    log_tail: row.logTail ?? null,
    error_message: row.errorMessage ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export async function heartbeatAgentRuntime(
  db: typeof systemDb,
  input: {
    orgId: string;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    apiKeyCreatedByUserId?: string | null;
    runtimeUid: string;
    machineName: string;
    capabilities?: string[];
    boundDomains?: string[];
    driver?: AgentRuntimeDriver | null;
    status?: 'online' | 'offline';
  },
): Promise<AgentRuntimeView> {
  const runtimeUid = input.runtimeUid.trim();
  const machineName = input.machineName.trim();
  if (!RUNTIME_UID_RE.test(runtimeUid)) {
    throw new AgentJobError(
      'invalid_runtime_uid',
      422,
      'runtime_uid must be 2-128 characters of letters, digits, ., _, :, or -.',
    );
  }
  if (!machineName || machineName.length > 128) {
    throw new AgentJobError('invalid_machine_name', 422, 'machine_name must be 1-128 characters.');
  }
  const capabilities = Array.from(
    new Set(
      (input.capabilities ?? [])
        .map((c) => (typeof c === 'string' ? c.trim() : ''))
        .filter((c) => c.length > 0 && c.length <= 64),
    ),
  ).slice(0, 32);
  const boundDomains = normalizeBoundDomains(input.boundDomains);
  const driver = normalizeAgentDriver(input.driver);
  const status = input.status === 'offline' ? 'offline' : 'online';
  const now = new Date();
  const incomingOwnerUserId =
    typeof input.apiKeyCreatedByUserId === 'string' && input.apiKeyCreatedByUserId.trim()
      ? input.apiKeyCreatedByUserId.trim()
      : null;

  const effectiveSiteConstraints = resolveEffectiveSiteConstraints(input);
  let allowedHosts: Set<string> | null = null;
  if (effectiveSiteConstraints != null) {
    const constrainedSites = await db
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(inArray(sites.id, effectiveSiteConstraints), eq(sites.orgId, input.orgId)));
    if (constrainedSites.length !== effectiveSiteConstraints.length) {
      throw new AgentJobError('site_not_found', 404, 'Site not found.');
    }
    const hostList = constrainedSites
      .map((s) => normalizeHost(s.domain))
      .filter((d): d is string => Boolean(d));
    if (hostList.length !== constrainedSites.length) {
      throw new AgentJobError(
        'site_constraint_violation',
        403,
        'Site-constrained agent_runtime credential cannot bind domains outside its authorized site(s).',
      );
    }
    allowedHosts = new Set(hostList);
    if (boundDomains.some((domain) => !allowedHosts!.has(normalizeHost(domain) ?? ''))) {
      throw new AgentJobError(
        'site_constraint_violation',
        403,
        'Site-constrained agent_runtime credential cannot bind domains outside its authorized site(s).',
      );
    }
  }

  const [existing] = await db
    .select()
    .from(agentRuntimes)
    .where(eq(agentRuntimes.runtimeUid, runtimeUid))
    .limit(1);

  if (existing) {
    if (existing.orgId !== input.orgId) {
      throw new AgentJobError(
        'runtime_uid_conflict',
        409,
        'runtime_uid is already registered to another organization.',
      );
    }
    assertRuntimeCredentialOwner(existing, incomingOwnerUserId);
    const existingOwnerUserId = normalizeCredentialUserId(existing.ownerUserId);
    const existingSiteIds = normalizeRuntimeSiteIds(existing.siteIdsJson, existing.siteId);

    let keepingLegacyRuntime = false;
    if (allowedHosts != null && effectiveSiteConstraints != null) {
      const existingDomains = safeRuntimeBoundDomains(existing.boundDomainsJson);
      if (existingDomains.some((domain) => !allowedHosts!.has(normalizeHost(domain) ?? ''))) {
        throw new AgentJobError(
          'site_constraint_violation',
          403,
          'Site-constrained agent_runtime credential cannot modify a runtime bound to another domain.',
        );
      }
      if (existingSiteIds.length > 0) {
        if (!sameSiteIdSet(existingSiteIds, effectiveSiteConstraints)) {
          throw new AgentJobError(
            'site_constraint_violation',
            403,
            'Site-constrained agent_runtime credential cannot modify a foreign-site runtime.',
          );
        }
      } else if (existing.ownershipScope === 'legacy' && effectiveSiteConstraints.length === 1) {
        const singleSiteId = effectiveSiteConstraints[0];
        const [foreignJob] = await db
          .select({ id: agentJobs.id })
          .from(agentJobs)
          .where(
            and(
              eq(agentJobs.orgId, input.orgId),
              ne(agentJobs.siteId, singleSiteId),
              or(
                eq(agentJobs.claimedByRuntimeId, existing.id),
                eq(agentJobs.targetRuntimeId, existing.id),
              ),
            ),
          )
          .limit(1);
        if (foreignJob) {
          throw new AgentJobError(
            'site_constraint_violation',
            403,
            'Site-constrained agent_runtime credential cannot update a legacy runtime bound to another site.',
          );
        }
        // Preserve legacy access path without silently mutating ownership; workspace admins explicitly rebind via /bind.
        keepingLegacyRuntime = true;
      } else {
        throw new AgentJobError(
          'site_constraint_violation',
          403,
          'Site-constrained agent_runtime credential cannot modify an org-wide or foreign-site runtime.',
        );
      }
      if (
        capabilities.includes('fix_issue') &&
        boundDomains.length === 0 &&
        !existingDomains.some((domain) => allowedHosts!.has(normalizeHost(domain) ?? ''))
      ) {
        throw new AgentJobError(
          'site_constraint_violation',
          403,
          'Site-constrained coding runtime must bind its authorized site domain.',
        );
      }
    }
    const ownerWhere = existingOwnerUserId
      ? eq(agentRuntimes.ownerUserId, existingOwnerUserId)
      : isNull(agentRuntimes.ownerUserId);
    const scopeWhere =
      effectiveSiteConstraints != null
        ? keepingLegacyRuntime
          ? and(
              eq(agentRuntimes.id, existing.id),
              eq(agentRuntimes.orgId, input.orgId),
              isNull(agentRuntimes.siteId),
              eq(agentRuntimes.ownershipScope, 'legacy'),
            )
          : effectiveSiteConstraints.length === 1 && existing.siteId != null
            ? and(
                eq(agentRuntimes.id, existing.id),
                eq(agentRuntimes.orgId, input.orgId),
                eq(agentRuntimes.siteId, effectiveSiteConstraints[0]),
              )
            : and(
                eq(agentRuntimes.id, existing.id),
                eq(agentRuntimes.orgId, input.orgId),
                eq(agentRuntimes.ownershipScope, 'site'),
              )
        : and(eq(agentRuntimes.id, existing.id), eq(agentRuntimes.orgId, input.orgId));
    const updateWhere = and(scopeWhere, ownerWhere);
    const [updated] = await db
      .update(agentRuntimes)
      .set({
        ...(existingSiteIds.length > 0 &&
        (!Array.isArray(existing.siteIdsJson) || existing.siteIdsJson.length === 0)
          ? { siteIdsJson: existingSiteIds }
          : {}),
        machineName,
        capabilitiesJson: capabilities,
        boundDomainsJson: boundDomains,
        driver,
        status,
        lastHeartbeatAt: now,
        updatedAt: now,
      })
      .where(updateWhere)
      .returning();
    if (!updated) {
      const [latest] = await db
        .select({ ownerUserId: agentRuntimes.ownerUserId })
        .from(agentRuntimes)
        .where(and(eq(agentRuntimes.id, existing.id), eq(agentRuntimes.orgId, input.orgId)))
        .limit(1);
      if (latest) {
        assertRuntimeCredentialOwner(latest, incomingOwnerUserId);
      }
      throw new AgentJobError(
        'site_constraint_violation',
        403,
        'Site-constrained agent_runtime credential cannot modify a runtime it does not own.',
      );
    }
    return serializeRuntimeRow(updated, now.getTime());
  }

  const createdSiteIds = effectiveSiteConstraints ?? [];
  const [created] = await db
    .insert(agentRuntimes)
    .values({
      orgId: input.orgId,
      siteId: createdSiteIds.length === 1 ? createdSiteIds[0] : null,
      siteIdsJson: createdSiteIds,
      ownershipScope: createdSiteIds.length > 0 ? 'site' : 'org',
      ownerUserId: incomingOwnerUserId,
      dispatchPolicy: 'private',
      allowedDispatcherUserIdsJson: [],
      runtimeUid,
      machineName,
      capabilitiesJson: capabilities,
      boundDomainsJson: boundDomains,
      driver,
      status,
      lastHeartbeatAt: now,
      updatedAt: now,
    })
    .returning();
  return serializeRuntimeRow(created!, now.getTime());
}

export interface WorkspaceAgentOverviewMember {
  userId: string;
  name: string | null;
  email: string;
  role: string;
}

export interface WorkspaceAgentOverviewRuntime {
  id: number;
  runtimeUid: string;
  machineName: string;
  status: 'online' | 'offline';
  online: boolean;
  capabilities: string[];
  boundDomains: string[];
  driver: AgentRuntimeDriver | null;
  siteIds: number[];
  ownerUserId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  dispatchPolicy: AgentRuntimeDispatchPolicy;
  allowedDispatcherUserIds: string[];
  canEditPolicy: boolean;
  canDowngradePolicy: boolean;
  canDispatch: boolean;
  lastHeartbeatAt: string;
  jobsLast24h: number;
  activeJobs: number;
}

export interface WorkspaceAgentOverviewProduct {
  siteId: number;
  name: string;
  domain: string;
  autoDraftEnabled: boolean;
  factsCount: number;
  policyCardsCount: number;
  factsStaleCount: number;
  factsLastSyncedAt: string | null;
}

export interface WorkspaceAgentOverviewJob {
  jobUid: string;
  siteId: number;
  siteName: string;
  siteDomain: string;
  threadId: number | null;
  threadSubject: string | null;
  threadChannel: string | null;
  issueId: number | null;
  issueTitle: string | null;
  kind: string;
  status: AgentJobView['status'];
  runtimeMachineName: string | null;
  resultDraftId: number | null;
  resultPrUrl: string | null;
  resultSummary: string | null;
  errorMessage: string | null;
  logTail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceAgentOverview {
  runtimes: WorkspaceAgentOverviewRuntime[];
  products: WorkspaceAgentOverviewProduct[];
  jobs: WorkspaceAgentOverviewJob[];
  members: WorkspaceAgentOverviewMember[];
}

function buildOverviewRuntimeItem(
  row: typeof agentRuntimes.$inferSelect,
  opts: {
    nowMs: number;
    stats?: { jobsLast24h: number; activeJobs: number };
    owner?: { name: string | null; email: string } | null;
    viewerUserId?: string | null;
    viewerRole?: string | null;
  },
): WorkspaceAgentOverviewRuntime {
  const lastHbDate =
    row.lastHeartbeatAt instanceof Date ? row.lastHeartbeatAt : new Date(row.lastHeartbeatAt);
  const online =
    row.status === 'online' && opts.nowMs - lastHbDate.getTime() <= AGENT_RUNTIME_STALE_MS;
  const dispatchPolicy = normalizeDispatchPolicy(row.dispatchPolicy);
  const allowedDispatcherUserIds = normalizeAllowedDispatcherUserIds(
    row.allowedDispatcherUserIdsJson,
  );
  const ownerUserId = row.ownerUserId ?? null;
  const viewerUserId = opts.viewerUserId?.trim() || null;
  const viewerRole = opts.viewerRole?.trim() || null;
  const canEditPolicy = Boolean(ownerUserId && viewerUserId && ownerUserId === viewerUserId);
  const canDowngradePolicy = Boolean(
    !canEditPolicy &&
    (viewerRole === 'owner' || viewerRole === 'admin') &&
    dispatchPolicy !== 'private',
  );
  const canDispatch = canDispatchFixIssueToRuntime(
    {
      ownerUserId,
      dispatchPolicy,
      allowedDispatcherUserIds,
    },
    { userId: viewerUserId, role: viewerRole },
  ).allowed;

  return {
    id: row.id,
    runtimeUid: row.runtimeUid,
    machineName: row.machineName,
    status: online ? 'online' : 'offline',
    online,
    capabilities: Array.isArray(row.capabilitiesJson) ? row.capabilitiesJson : [],
    boundDomains: safeRuntimeBoundDomains(row.boundDomainsJson),
    driver: row.driver ?? null,
    siteIds: normalizeRuntimeSiteIds(row.siteIdsJson, row.siteId),
    ownerUserId,
    ownerName: opts.owner?.name ?? null,
    ownerEmail: opts.owner?.email ?? null,
    dispatchPolicy,
    allowedDispatcherUserIds,
    canEditPolicy,
    canDowngradePolicy,
    canDispatch,
    lastHeartbeatAt: lastHbDate.toISOString(),
    jobsLast24h: opts.stats?.jobsLast24h ?? 0,
    activeJobs: opts.stats?.activeJobs ?? 0,
  };
}

export async function listWorkspaceAgentOverview(
  db: typeof systemDb,
  input: {
    orgId: string;
    limit?: number;
    viewerUserId?: string | null;
    viewerRole?: string | null;
  },
): Promise<WorkspaceAgentOverview> {
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const cutoff24h = new Date(nowMs - 24 * 60 * 60 * 1000);
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(50, Math.floor(input.limit)))
      : 20;

  const runtimeRows = await db
    .select()
    .from(agentRuntimes)
    .where(eq(agentRuntimes.orgId, input.orgId))
    .orderBy(desc(agentRuntimes.lastHeartbeatAt), desc(agentRuntimes.id));

  const runtimeStatsRows = runtimeRows.length
    ? await db
        .select({
          runtimeId: agentJobs.claimedByRuntimeId,
          jobsLast24h: sql<number>`count(*) filter (where ${gte(agentJobs.createdAt, cutoff24h)})::int`,
          activeJobs: sql<number>`count(*) filter (where ${agentJobs.status} in ('queued', 'claimed', 'running'))::int`,
        })
        .from(agentJobs)
        .where(and(eq(agentJobs.orgId, input.orgId), isNotNull(agentJobs.claimedByRuntimeId)))
        .groupBy(agentJobs.claimedByRuntimeId)
    : [];

  const runtimeStatsById = new Map<number, { jobsLast24h: number; activeJobs: number }>();
  for (const stat of runtimeStatsRows) {
    if (typeof stat.runtimeId === 'number') {
      runtimeStatsById.set(stat.runtimeId, {
        jobsLast24h: Number(stat.jobsLast24h) || 0,
        activeJobs: Number(stat.activeJobs) || 0,
      });
    }
  }

  const siteRows = await db
    .select({
      siteId: sites.id,
      name: sites.name,
      domain: sites.domain,
      enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson,
    })
    .from(sites)
    .leftJoin(siteAgentPolicies, eq(siteAgentPolicies.siteId, sites.id))
    .where(and(eq(sites.orgId, input.orgId), isNull(sites.archivedAt)))
    .orderBy(asc(sites.name), asc(sites.id));

  const siteIds = siteRows.map((s) => s.siteId);
  const factRows = siteIds.length
    ? await db
        .select({
          siteId: siteContextNodes.siteId,
          factKind: siteContextNodes.factKind,
          status: siteContextNodes.status,
          staleAfter: siteContextNodes.staleAfter,
          updatedAt: siteContextNodes.updatedAt,
        })
        .from(siteContextNodes)
        .where(
          and(
            inArray(siteContextNodes.siteId, siteIds),
            inArray(siteContextNodes.factKind, ['auto_derived', 'policy']),
            ne(siteContextNodes.status, 'archived'),
          ),
        )
    : [];

  const factAggBySiteId = new Map<
    number,
    {
      factsCount: number;
      policyCardsCount: number;
      factsStaleCount: number;
      factsLastSyncedAtMs: number | null;
    }
  >();
  for (const row of factRows) {
    let agg = factAggBySiteId.get(row.siteId);
    if (!agg) {
      agg = {
        factsCount: 0,
        policyCardsCount: 0,
        factsStaleCount: 0,
        factsLastSyncedAtMs: null,
      };
      factAggBySiteId.set(row.siteId, agg);
    }
    if (row.factKind === 'auto_derived') {
      agg.factsCount += 1;
    } else if (row.factKind === 'policy') {
      agg.policyCardsCount += 1;
    }
    const staleAfterDate =
      row.staleAfter instanceof Date
        ? row.staleAfter
        : row.staleAfter
          ? new Date(row.staleAfter)
          : null;
    if (isFactStale(staleAfterDate, now) || row.status === 'stale') {
      agg.factsStaleCount += 1;
    }
    if (row.updatedAt) {
      const updatedDate = row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt);
      const ms = updatedDate.getTime();
      if (
        Number.isFinite(ms) &&
        (agg.factsLastSyncedAtMs == null || ms > agg.factsLastSyncedAtMs)
      ) {
        agg.factsLastSyncedAtMs = ms;
      }
    }
  }

  const products: WorkspaceAgentOverviewProduct[] = siteRows.map((s) => {
    const agg = factAggBySiteId.get(s.siteId);
    return {
      siteId: s.siteId,
      name: s.name,
      domain: s.domain,
      autoDraftEnabled: isAutoDraftEnabledByPolicy(s.enabledWorkflowsJson),
      factsCount: agg?.factsCount ?? 0,
      policyCardsCount: agg?.policyCardsCount ?? 0,
      factsStaleCount: agg?.factsStaleCount ?? 0,
      factsLastSyncedAt:
        agg?.factsLastSyncedAtMs != null ? new Date(agg.factsLastSyncedAtMs).toISOString() : null,
    };
  });

  const jobRows = await db
    .select({
      jobUid: agentJobs.jobUid,
      siteId: agentJobs.siteId,
      siteName: sites.name,
      siteDomain: sites.domain,
      threadId: agentJobs.threadId,
      threadSubject: inboxThreads.subject,
      threadChannel: inboxThreads.channel,
      issueId: agentJobs.issueId,
      issueTitle: opsIssues.title,
      kind: agentJobs.kind,
      status: agentJobs.status,
      runtimeMachineName: agentRuntimes.machineName,
      resultDraftId: agentJobs.resultDraftId,
      resultPrUrl: agentJobs.resultPrUrl,
      resultSummary: agentJobs.resultSummary,
      errorMessage: agentJobs.errorMessage,
      logTail: agentJobs.logTail,
      createdAt: agentJobs.createdAt,
      updatedAt: agentJobs.updatedAt,
    })
    .from(agentJobs)
    .innerJoin(sites, and(eq(sites.id, agentJobs.siteId), eq(sites.orgId, input.orgId)))
    .leftJoin(
      inboxThreads,
      and(eq(inboxThreads.id, agentJobs.threadId), eq(inboxThreads.siteId, agentJobs.siteId)),
    )
    .leftJoin(
      opsIssues,
      and(eq(opsIssues.id, agentJobs.issueId), eq(opsIssues.siteId, agentJobs.siteId)),
    )
    .leftJoin(
      agentRuntimes,
      and(eq(agentRuntimes.id, agentJobs.claimedByRuntimeId), eq(agentRuntimes.orgId, input.orgId)),
    )
    .where(eq(agentJobs.orgId, input.orgId))
    .orderBy(desc(agentJobs.createdAt), desc(agentJobs.id))
    .limit(limit);

  const jobs: WorkspaceAgentOverviewJob[] = jobRows.map((row) => {
    const sanitized = row.logTail ? sanitizeAgentLogTail(row.logTail) : '';
    const sanitizedError = row.errorMessage ? sanitizeAgentLogTail(row.errorMessage) : '';
    const sanitizedSummary = row.resultSummary ? sanitizeAgentLogTail(row.resultSummary) : '';
    const createdAt = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
    const updatedAt = row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt);
    return {
      jobUid: row.jobUid,
      siteId: row.siteId,
      siteName: row.siteName,
      siteDomain: row.siteDomain,
      threadId: row.threadId ?? null,
      threadSubject: row.threadSubject ?? null,
      threadChannel: row.threadChannel ?? null,
      issueId: row.issueId ?? null,
      issueTitle: row.issueTitle ?? null,
      kind: row.kind,
      status: row.status as WorkspaceAgentOverviewJob['status'],
      runtimeMachineName: row.runtimeMachineName ?? null,
      resultDraftId: row.resultDraftId ?? null,
      resultPrUrl: row.resultPrUrl ?? null,
      resultSummary: sanitizedSummary.length > 0 ? sanitizedSummary : null,
      errorMessage: sanitizedError.length > 0 ? sanitizedError : null,
      logTail: sanitized.length > 0 ? sanitized : null,
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
    };
  });

  const memberRows = await db
    .select({
      userId: member.userId,
      role: member.role,
      name: user.name,
      email: user.email,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, input.orgId))
    .orderBy(asc(user.name), asc(user.email));

  const members: WorkspaceAgentOverviewMember[] = memberRows.map((m) => ({
    userId: m.userId,
    name: m.name ?? null,
    email: m.email,
    role: m.role,
  }));
  const userById = new Map<string, { name: string | null; email: string }>(
    memberRows.map((m) => [m.userId, { name: m.name ?? null, email: m.email }]),
  );

  const missingOwnerIds = Array.from(
    new Set(
      runtimeRows
        .map((r) => r.ownerUserId)
        .filter(
          (uid): uid is string => typeof uid === 'string' && uid.length > 0 && !userById.has(uid),
        ),
    ),
  );
  if (missingOwnerIds.length > 0) {
    const extraUsers = await db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(inArray(user.id, missingOwnerIds));
    for (const u of extraUsers) {
      userById.set(u.id, { name: u.name ?? null, email: u.email });
    }
  }

  const runtimes: WorkspaceAgentOverviewRuntime[] = runtimeRows.map((row) =>
    buildOverviewRuntimeItem(row, {
      nowMs,
      stats: runtimeStatsById.get(row.id),
      owner: row.ownerUserId ? (userById.get(row.ownerUserId) ?? null) : null,
      viewerUserId: input.viewerUserId,
      viewerRole:
        input.viewerRole ??
        (input.viewerUserId
          ? (memberRows.find((m) => m.userId === input.viewerUserId)?.role ?? null)
          : null),
    }),
  );

  return { runtimes, products, jobs, members };
}

export async function listAgentRuntimesForSite(
  db: typeof systemDb,
  input: {
    orgId: string;
    siteId: number;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
  },
): Promise<AgentRuntimeView[]> {
  const effectiveSiteConstraints = resolveEffectiveSiteConstraints(input);
  if (effectiveSiteConstraints != null && !effectiveSiteConstraints.includes(input.siteId)) {
    throw new AgentJobError(
      'site_constraint_violation',
      403,
      'API key is constrained to different site(s).',
    );
  }
  const [site] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) {
    throw new AgentJobError('site_not_found', 404, 'Site not found.');
  }
  const rows = await db
    .select()
    .from(agentRuntimes)
    .where(eq(agentRuntimes.orgId, input.orgId))
    .orderBy(desc(agentRuntimes.lastHeartbeatAt), desc(agentRuntimes.id));
  const nowMs = Date.now();
  return rows
    .filter((row) => {
      if (effectiveSiteConstraints != null) {
        const rowSiteIds = normalizeRuntimeSiteIds(row.siteIdsJson, row.siteId);
        return row.ownershipScope === 'site' && sameSiteIdSet(rowSiteIds, effectiveSiteConstraints);
      }
      return isRuntimeEligibleForSite(row, input.siteId);
    })
    .map((row) => serializeRuntimeRow(row, nowMs));
}

export async function bindAgentRuntimeScope(
  db: typeof systemDb,
  input: {
    orgId: string;
    siteId: number;
    runtimeUid: string;
    scope?: 'site' | 'org';
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    actorBaUserId?: string | null;
    isApiKey?: boolean;
  },
): Promise<AgentRuntimeView> {
  if (resolveEffectiveSiteConstraints(input) != null) {
    throw new AgentJobError(
      'site_constraint_violation',
      403,
      'Only workspace-level administrators or write tokens can bind agent runtimes.',
    );
  }
  if (!input.isApiKey) {
    const baUserId = input.actorBaUserId?.trim();
    if (!baUserId) {
      throw new AgentJobError(
        'org_admin_required',
        403,
        'Workspace owner or admin access is required to bind agent runtimes.',
      );
    }
    const [membership] = await db
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.organizationId, input.orgId), eq(member.userId, baUserId)))
      .limit(1);
    if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
      throw new AgentJobError(
        'org_admin_required',
        403,
        'Workspace owner or admin access is required to bind agent runtimes.',
      );
    }
  }
  const runtimeUid = input.runtimeUid.trim();
  if (!RUNTIME_UID_RE.test(runtimeUid)) {
    throw new AgentJobError('invalid_runtime_uid', 422, 'Invalid runtime_uid.');
  }
  const targetScope = input.scope === 'org' ? 'org' : 'site';
  const [site] = await db
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) {
    throw new AgentJobError('site_not_found', 404, 'Site not found.');
  }
  const [runtime] = await db
    .select()
    .from(agentRuntimes)
    .where(and(eq(agentRuntimes.runtimeUid, runtimeUid), eq(agentRuntimes.orgId, input.orgId)))
    .limit(1);
  if (!runtime) {
    throw new AgentJobError('runtime_not_found', 404, 'Agent runtime not found.');
  }
  if (targetScope === 'site') {
    const siteHost = normalizeHost(site.domain);
    const existingDomains = safeRuntimeBoundDomains(runtime.boundDomainsJson);
    if (existingDomains.some((domain) => normalizeHost(domain) !== siteHost)) {
      throw new AgentJobError(
        'site_constraint_violation',
        409,
        'Runtime is bound to a different domain and cannot be bound to this site.',
      );
    }
  }
  const now = new Date();
  const [updated] = await db
    .update(agentRuntimes)
    .set({
      siteId: targetScope === 'site' ? input.siteId : null,
      siteIdsJson: targetScope === 'site' ? [input.siteId] : [],
      ownershipScope: targetScope,
      updatedAt: now,
    })
    .where(and(eq(agentRuntimes.id, runtime.id), eq(agentRuntimes.orgId, input.orgId)))
    .returning();
  if (!updated) {
    throw new AgentJobError('runtime_not_found', 404, 'Agent runtime not found.');
  }
  return serializeRuntimeRow(updated, now.getTime());
}

export async function updateAgentRuntimeDispatchPolicy(
  db: typeof systemDb,
  input: {
    orgId: string;
    runtimeId: number;
    actorUserId: string;
    actorRole?: string | null;
    dispatchPolicy: AgentRuntimeDispatchPolicy;
    allowedDispatcherUserIds?: string[];
    preview?: boolean;
    now?: Date;
  },
): Promise<{
  preview: boolean;
  affected_jobs_count: number;
  affected_issue_ids: number[];
  runtime: WorkspaceAgentOverviewRuntime;
}> {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nextPolicy = normalizeDispatchPolicy(input.dispatchPolicy);

  const memberRows = await db
    .select({
      userId: member.userId,
      role: member.role,
      name: user.name,
      email: user.email,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, input.orgId));

  const memberRoleById = new Map(memberRows.map((m) => [m.userId, m.role]));
  const userById = new Map(
    memberRows.map((m) => [m.userId, { name: m.name ?? null, email: m.email }]),
  );
  const resolvedActorRole = input.actorRole ?? memberRoleById.get(input.actorUserId) ?? null;

  const nextAllowedUserIds =
    nextPolicy === 'specific_members'
      ? normalizeAllowedDispatcherUserIds(input.allowedDispatcherUserIds)
      : [];

  if (nextPolicy === 'specific_members') {
    const unknownIds = nextAllowedUserIds.filter((uid) => !memberRoleById.has(uid));
    if (unknownIds.length > 0) {
      throw new AgentJobError(
        'invalid_allowed_dispatchers',
        422,
        'Every allowed dispatcher must be an active member of this workspace.',
        { unknown_user_ids: unknownIds },
      );
    }
  }

  const [initialRuntime] = await db
    .select()
    .from(agentRuntimes)
    .where(and(eq(agentRuntimes.id, input.runtimeId), eq(agentRuntimes.orgId, input.orgId)))
    .limit(1);
  if (!initialRuntime) {
    throw new AgentJobError('runtime_not_found', 404, 'Agent runtime not found.');
  }

  const updateDecision = canUpdateRuntimeDispatchPolicy(
    { ownerUserId: initialRuntime.ownerUserId },
    { userId: input.actorUserId, role: resolvedActorRole },
    nextPolicy,
  );
  if (!updateDecision.allowed) {
    throw new AgentJobError(
      'runtime_policy_forbidden',
      403,
      updateDecision.reason ?? 'You do not have permission to update this runtime policy.',
    );
  }

  const filterDisallowedJobs = (
    runtimeOwnerUserId: string | null,
    jobs: Array<typeof agentJobs.$inferSelect>,
  ) =>
    jobs.filter((job) => {
      const dispatcherRole = job.dispatchedByUserId
        ? (memberRoleById.get(job.dispatchedByUserId) ?? null)
        : null;
      return !canDispatchFixIssueToRuntime(
        {
          ownerUserId: runtimeOwnerUserId,
          dispatchPolicy: nextPolicy,
          allowedDispatcherUserIds: nextAllowedUserIds,
        },
        { userId: job.dispatchedByUserId, role: dispatcherRole },
      ).allowed;
    });

  if (input.preview) {
    const activeJobs = await db
      .select()
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.kind, 'fix_issue'),
          inArray(agentJobs.status, ['queued', 'claimed', 'running']),
          or(
            eq(agentJobs.targetRuntimeId, initialRuntime.id),
            eq(agentJobs.claimedByRuntimeId, initialRuntime.id),
          ),
        ),
      );
    const disallowed = filterDisallowedJobs(initialRuntime.ownerUserId, activeJobs);
    const affectedIssueIds = Array.from(
      new Set(disallowed.map((j) => j.issueId).filter((id): id is number => id != null)),
    ).sort((a, b) => a - b);
    const ownerInfo = initialRuntime.ownerUserId
      ? (userById.get(initialRuntime.ownerUserId) ?? null)
      : null;
    const previewRuntimeRow = {
      ...initialRuntime,
      dispatchPolicy: nextPolicy,
      allowedDispatcherUserIdsJson: nextAllowedUserIds,
    };
    return {
      preview: true,
      affected_jobs_count: disallowed.length,
      affected_issue_ids: affectedIssueIds,
      runtime: buildOverviewRuntimeItem(previewRuntimeRow, {
        nowMs,
        owner: ownerInfo,
        viewerUserId: input.actorUserId,
        viewerRole: resolvedActorRole,
      }),
    };
  }

  const txResult = await db.transaction(async (tx) => {
    const [lockedRuntime] = await tx
      .select()
      .from(agentRuntimes)
      .where(and(eq(agentRuntimes.id, input.runtimeId), eq(agentRuntimes.orgId, input.orgId)))
      .for('update')
      .limit(1);
    if (!lockedRuntime) {
      throw new AgentJobError('runtime_not_found', 404, 'Agent runtime not found.');
    }

    const txDecision = canUpdateRuntimeDispatchPolicy(
      { ownerUserId: lockedRuntime.ownerUserId },
      { userId: input.actorUserId, role: resolvedActorRole },
      nextPolicy,
    );
    if (!txDecision.allowed) {
      throw new AgentJobError(
        'runtime_policy_forbidden',
        403,
        txDecision.reason ?? 'You do not have permission to update this runtime policy.',
      );
    }

    const [updatedRuntime] = await tx
      .update(agentRuntimes)
      .set({
        dispatchPolicy: nextPolicy,
        allowedDispatcherUserIdsJson: nextAllowedUserIds,
        updatedAt: now,
      })
      .where(and(eq(agentRuntimes.id, lockedRuntime.id), eq(agentRuntimes.orgId, input.orgId)))
      .returning();

    const activeJobs = await tx
      .select()
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.kind, 'fix_issue'),
          inArray(agentJobs.status, ['queued', 'claimed', 'running']),
          or(
            eq(agentJobs.targetRuntimeId, lockedRuntime.id),
            eq(agentJobs.claimedByRuntimeId, lockedRuntime.id),
          ),
        ),
      )
      .for('update');

    const disallowed = filterDisallowedJobs(lockedRuntime.ownerUserId, activeJobs);
    const revokedJobIds = disallowed.map((j) => j.id);
    const affectedIssueIds = Array.from(
      new Set(disallowed.map((j) => j.issueId).filter((id): id is number => id != null)),
    ).sort((a, b) => a - b);

    let canceledJobs: Array<typeof agentJobs.$inferSelect> = [];
    if (revokedJobIds.length > 0) {
      canceledJobs = await tx
        .update(agentJobs)
        .set({
          status: 'canceled',
          errorMessage: 'runtime_access_revoked',
          leaseToken: null,
          leaseExpiresAt: null,
          leaseMaxExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentJobs.orgId, input.orgId),
            inArray(agentJobs.id, revokedJobIds),
            inArray(agentJobs.status, ['queued', 'claimed', 'running']),
          ),
        )
        .returning();
    }

    const reopenedIssueSitePairs: Array<{ id: number; siteId: number }> = [];
    if (affectedIssueIds.length > 0) {
      const reopened = await tx
        .update(opsIssues)
        .set({
          status: 'open',
          claimedByType: null,
          claimedByLabel: null,
          claimedAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(opsIssues.orgId, input.orgId),
            inArray(opsIssues.id, affectedIssueIds),
            eq(opsIssues.status, 'in_progress'),
            eq(opsIssues.claimedByType, 'agent_runtime'),
          ),
        )
        .returning({ id: opsIssues.id, siteId: opsIssues.siteId });
      reopenedIssueSitePairs.push(...reopened);
    }

    return {
      updatedRuntime: updatedRuntime!,
      affectedJobsCount: canceledJobs.length,
      affectedIssueIds,
      reopenedIssueSitePairs,
    };
  });

  for (const item of txResult.reopenedIssueSitePairs) {
    void emitSiteEvent(item.siteId, 'ops_issue.runtime_access_revoked', {
      issue_id: item.id,
      runtime_id: txResult.updatedRuntime.id,
      runtime_uid: txResult.updatedRuntime.runtimeUid,
      dispatch_policy: nextPolicy,
    }).catch(() => {});
  }

  let ownerInfo = txResult.updatedRuntime.ownerUserId
    ? (userById.get(txResult.updatedRuntime.ownerUserId) ?? null)
    : null;
  if (!ownerInfo && txResult.updatedRuntime.ownerUserId) {
    const [u] = await db
      .select({ name: user.name, email: user.email })
      .from(user)
      .where(eq(user.id, txResult.updatedRuntime.ownerUserId))
      .limit(1);
    if (u) ownerInfo = { name: u.name ?? null, email: u.email };
  }

  return {
    preview: false,
    affected_jobs_count: txResult.affectedJobsCount,
    affected_issue_ids: txResult.affectedIssueIds,
    runtime: buildOverviewRuntimeItem(txResult.updatedRuntime, {
      nowMs,
      owner: ownerInfo,
      viewerUserId: input.actorUserId,
      viewerRole: resolvedActorRole,
    }),
  };
}

const SAFE_AGENT_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function normalizeImageMime(
  rawMime: string | null | undefined,
  filename?: string | null,
  fallbackKind?: string | null,
): string | null {
  let mime =
    typeof rawMime === 'string' ? rawMime.split(';')[0]?.trim().toLowerCase() || null : null;
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (mime && SAFE_AGENT_IMAGE_MIME_TYPES.has(mime)) return mime;

  if ((!mime || mime === 'application/octet-stream') && typeof filename === 'string') {
    const lower = filename.trim().toLowerCase();
    for (const [ext, inferred] of Object.entries(IMAGE_EXT_TO_MIME)) {
      if (lower.endsWith(ext)) return inferred;
    }
  }
  if (!mime && fallbackKind === 'photo') return 'image/jpeg';
  return mime;
}

function mapTelegramKind(
  rawKind: string | null | undefined,
  isImage: boolean,
): ClaimedJobAttachmentRef['kind'] {
  if (rawKind === 'photo' || isImage) return 'image';
  if (rawKind === 'video') return 'video';
  if (rawKind === 'audio') return 'audio';
  if (rawKind === 'voice') return 'voice';
  if (rawKind === 'sticker') return 'sticker';
  return 'file';
}

export function extractClaimedMessageAttachments(input: {
  jobUid: string;
  messageId: number;
  attachmentsJson: unknown;
  channelMetaJson: unknown;
}): ClaimedJobAttachmentRef[] {
  const refs: ClaimedJobAttachmentRef[] = [];
  const rawTgMeta =
    input.channelMetaJson && typeof input.channelMetaJson === 'object'
      ? (input.channelMetaJson as { tg_attachments?: unknown }).tg_attachments
      : null;
  const tgMeta = Array.isArray(rawTgMeta) ? rawTgMeta : [];
  const tgFileIds = new Set<string>();
  for (const raw of tgMeta) {
    if (!raw || typeof raw !== 'object') continue;
    const fid = (raw as { fileId?: unknown }).fileId;
    if (typeof fid === 'string' && fid.trim()) tgFileIds.add(fid.trim());
  }
  const coveredTgFileIds = new Set<string>();

  if (Array.isArray(input.attachmentsJson)) {
    for (let idx = 0; idx < input.attachmentsJson.length; idx++) {
      const raw = input.attachmentsJson[idx];
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      const tgFileId =
        typeof row.tg_file_id === 'string' && row.tg_file_id.trim() ? row.tg_file_id.trim() : null;
      const filename =
        typeof row.filename === 'string' && row.filename.trim() ? row.filename.trim() : null;
      const rawMime = typeof row.content_type === 'string' ? row.content_type : null;
      const mimeType = normalizeImageMime(rawMime, filename, null);
      const isImage = Boolean(mimeType && SAFE_AGENT_IMAGE_MIME_TYPES.has(mimeType));
      const sizeBytes =
        typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0
          ? row.size
          : null;
      const attachmentError =
        typeof row.attachment_error === 'string' && row.attachment_error.trim()
          ? row.attachment_error.trim()
          : null;
      const storageKey =
        typeof row.storage_key === 'string' && row.storage_key.trim()
          ? row.storage_key.trim()
          : null;
      const disposition =
        row.disposition === 'inline' || row.disposition === 'attachment' ? row.disposition : null;

      if (tgFileId) {
        if (storageKey) {
          coveredTgFileIds.add(tgFileId);
        } else if (tgFileIds.has(tgFileId)) {
          // Defer to the live tg_attachments entry when R2 hydration is missing.
          continue;
        }
      }

      let unavailableReason: string | null = null;
      if (attachmentError) unavailableReason = attachmentError;
      else if (!isImage) unavailableReason = 'unsupported_type';
      else if (!storageKey) unavailableReason = 'missing_storage_key';
      else if (sizeBytes !== null && sizeBytes > MAX_AGENT_ATTACHMENT_BYTES)
        unavailableReason = 'oversized';

      const id = `email-${input.messageId}-${idx}`;
      const downloadable = unavailableReason === null;
      refs.push({
        id,
        message_id: input.messageId,
        source: 'email',
        kind: isImage ? 'image' : 'file',
        filename,
        mime_type: mimeType,
        size_bytes: sizeBytes,
        disposition,
        is_image: isImage,
        downloadable,
        unavailable_reason: unavailableReason,
        download_path: downloadable ? `/api/agent/jobs/${input.jobUid}/attachments/${id}` : null,
      });
    }
  }

  for (let idx = 0; idx < tgMeta.length; idx++) {
    const raw = tgMeta[idx];
    if (!raw || typeof raw !== 'object') continue;
    const att = raw as Partial<TelegramInboundAttachment>;
    const fileId = typeof att.fileId === 'string' && att.fileId.trim() ? att.fileId.trim() : null;
    if (fileId && coveredTgFileIds.has(fileId)) {
      continue;
    }
    const filename =
      typeof att.fileName === 'string' && att.fileName.trim() ? att.fileName.trim() : null;
    const mimeType = normalizeImageMime(att.mimeType ?? null, filename, att.kind ?? null);
    const isImage = Boolean(
      (att.kind === 'photo' || att.kind === 'document' || att.kind === 'animation') &&
      mimeType &&
      SAFE_AGENT_IMAGE_MIME_TYPES.has(mimeType),
    );
    const sizeBytes =
      typeof att.fileSize === 'number' && Number.isFinite(att.fileSize) && att.fileSize >= 0
        ? att.fileSize
        : null;

    let unavailableReason: string | null = null;
    if (!isImage) unavailableReason = 'unsupported_type';
    else if (!fileId) unavailableReason = 'missing_file_id';
    else if (sizeBytes !== null && sizeBytes > MAX_AGENT_ATTACHMENT_BYTES)
      unavailableReason = 'oversized';

    const id = `tg-${input.messageId}-${idx}`;
    const downloadable = unavailableReason === null;
    refs.push({
      id,
      message_id: input.messageId,
      source: 'telegram',
      kind: mapTelegramKind(att.kind, isImage),
      filename,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      disposition: null,
      is_image: isImage,
      downloadable,
      unavailable_reason: unavailableReason,
      download_path: downloadable ? `/api/agent/jobs/${input.jobUid}/attachments/${id}` : null,
    });
  }

  return refs;
}

/**
 * Supersede prior unapproved `agent_daemon` drafts on the same thread while preserving
 * their rows and timestamps for auditability.
 */
export async function supersedeUnapprovedAgentDraftsInTx(
  tx: DBOrTx,
  input: {
    siteId: number;
    threadId: number;
    excludeDraftId?: number;
    now?: Date;
  },
): Promise<number[]> {
  const now = input.now ?? new Date();
  const superseded = await tx
    .update(inboxDrafts)
    .set({
      approvalStatus: 'rejected',
      approvedByEmail: 'system:superseded',
      approvedAt: now,
    })
    .where(
      and(
        eq(inboxDrafts.siteId, input.siteId),
        eq(inboxDrafts.threadId, input.threadId),
        eq(inboxDrafts.source, 'agent_daemon'),
        isNull(inboxDrafts.sentAt),
        inArray(inboxDrafts.approvalStatus, ['draft', 'pending_approval']),
        input.excludeDraftId != null ? ne(inboxDrafts.id, input.excludeDraftId) : undefined,
      ),
    )
    .returning({ id: inboxDrafts.id });
  return superseded.map((row) => row.id);
}

function resolveAutoDraftDebounceMs(overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) {
    return Math.max(0, Math.floor(overrideMs));
  }
  const raw = process.env.AGENT_AUTO_DRAFT_DEBOUNCE_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return DEFAULT_AUTO_DRAFT_DEBOUNCE_MS;
}

function resolveAutoDraftMaxHoldMs(debounceMs: number, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) {
    return Math.max(debounceMs, Math.floor(overrideMs));
  }
  const raw = process.env.AGENT_AUTO_DRAFT_MAX_HOLD_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.max(debounceMs, Math.floor(parsed));
  }
  return Math.max(debounceMs, DEFAULT_AUTO_DRAFT_MAX_HOLD_MS);
}

export async function enqueueDraftReplyJob(
  db: typeof systemDb,
  input: {
    orgId: string;
    siteId: number;
    threadId: number;
    allowQueueWhileInFlight?: boolean;
    triggerMessageId?: number | null;
    isAutoTrigger?: boolean;
  },
): Promise<{ job: AgentJobView; reused: boolean }> {
  const [site] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) {
    throw new AgentJobError('site_not_found', 404, 'Site not found.');
  }

  const now = new Date();
  const dedupStatuses = input.allowQueueWhileInFlight
    ? (['queued'] as const)
    : (['queued', 'claimed', 'running'] as const);

  return db.transaction(async (tx) => {
    const [thread] = await tx
      .select({
        id: inboxThreads.id,
        status: inboxThreads.status,
        humanTakeoverUntil: inboxThreads.humanTakeoverUntil,
      })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
      .for('update')
      .limit(1);
    if (!thread) {
      throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
    }
    if (
      input.triggerMessageId != null &&
      (thread.status === 'spam' ||
        thread.status === 'closed' ||
        (thread.humanTakeoverUntil && thread.humanTakeoverUntil.getTime() > now.getTime()))
    ) {
      throw new AgentJobError(
        'thread_ineligible',
        409,
        'Thread is no longer eligible for automatic draft generation.',
      );
    }

    await tx
      .update(agentJobs)
      .set({
        status: 'failed',
        errorMessage: 'lease_expired',
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.siteId, input.siteId),
          eq(agentJobs.threadId, input.threadId),
          inArray(agentJobs.status, ['claimed', 'running']),
          lt(agentJobs.leaseExpiresAt, now),
        ),
      );

    const dedupWhere =
      input.triggerMessageId != null
        ? or(
            eq(agentJobs.status, 'queued'),
            and(
              inArray(agentJobs.status, ['claimed', 'running', 'completed']),
              or(
                gte(agentJobs.coveredMessageId, input.triggerMessageId),
                gte(agentJobs.triggerMessageId, input.triggerMessageId),
              ),
            ),
          )
        : inArray(agentJobs.status, [...dedupStatuses]);

    const [active] = await tx
      .select()
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.siteId, input.siteId),
          eq(agentJobs.threadId, input.threadId),
          eq(agentJobs.kind, 'draft_reply'),
          dedupWhere,
        ),
      )
      .orderBy(desc(agentJobs.id))
      .for('update')
      .limit(1);

    if (active) {
      if (active.status === 'queued') {
        if (
          !active.manualOverride &&
          input.triggerMessageId != null &&
          (active.triggerMessageId == null || input.triggerMessageId > active.triggerMessageId)
        ) {
          const [bumped] = await tx
            .update(agentJobs)
            .set({ triggerMessageId: input.triggerMessageId, updatedAt: now })
            .where(and(eq(agentJobs.id, active.id), eq(agentJobs.status, 'queued')))
            .returning();
          if (bumped) {
            return { job: serializeJobRow(bumped), reused: true };
          }
        } else if (
          input.triggerMessageId == null &&
          input.isAutoTrigger !== true &&
          active.triggerMessageId != null &&
          !active.manualOverride
        ) {
          const [promoted] = await tx
            .update(agentJobs)
            .set({ manualOverride: true, updatedAt: now })
            .where(and(eq(agentJobs.id, active.id), eq(agentJobs.status, 'queued')))
            .returning();
          if (promoted) {
            return { job: serializeJobRow(promoted), reused: true };
          }
        } else if (!active.manualOverride) {
          const [touched] = await tx
            .update(agentJobs)
            .set({ updatedAt: now })
            .where(and(eq(agentJobs.id, active.id), eq(agentJobs.status, 'queued')))
            .returning();
          if (touched) {
            return { job: serializeJobRow(touched), reused: true };
          }
        } else {
          return { job: serializeJobRow(active), reused: true };
        }
      } else {
        return { job: serializeJobRow(active), reused: true };
      }
    }

    const isManualTrigger = input.triggerMessageId == null && input.isAutoTrigger !== true;
    const [created] = await tx
      .insert(agentJobs)
      .values({
        jobUid: `job_${randomUUID().replaceAll('-', '')}`,
        orgId: input.orgId,
        siteId: input.siteId,
        kind: 'draft_reply',
        threadId: input.threadId,
        triggerMessageId: input.triggerMessageId ?? null,
        manualOverride: isManualTrigger,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return { job: serializeJobRow(created!), reused: false };
  });
}

export function isAutoDraftEnabledByPolicy(enabledWorkflowsJson: unknown): boolean {
  if (
    !enabledWorkflowsJson ||
    typeof enabledWorkflowsJson !== 'object' ||
    Array.isArray(enabledWorkflowsJson)
  ) {
    return false;
  }
  return (enabledWorkflowsJson as Record<string, unknown>).auto_draft_on_inbound === true;
}

export type AutoEnqueueDraftResult = {
  enqueued: boolean;
  reason:
    | 'enqueued'
    | 'reused'
    | 'disabled'
    | 'no_online_runtime'
    | 'thread_ineligible'
    | 'site_not_found';
  job?: AgentJobView;
};

export async function maybeAutoEnqueueDraftReplyJob(
  db: typeof systemDb,
  input: { siteId: number; threadId: number; triggerMessageId?: number | null },
): Promise<AutoEnqueueDraftResult> {
  const [site] = await db
    .select({ id: sites.id, orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, input.siteId))
    .limit(1);
  if (!site?.orgId) {
    return { enqueued: false, reason: 'site_not_found' };
  }

  const [policy] = await db
    .select({ enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson })
    .from(siteAgentPolicies)
    .where(eq(siteAgentPolicies.siteId, input.siteId))
    .limit(1);
  if (!isAutoDraftEnabledByPolicy(policy?.enabledWorkflowsJson)) {
    return { enqueued: false, reason: 'disabled' };
  }

  const [thread] = await db
    .select({
      id: inboxThreads.id,
      status: inboxThreads.status,
      humanTakeoverUntil: inboxThreads.humanTakeoverUntil,
    })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
    .limit(1);
  if (
    !thread ||
    thread.status === 'spam' ||
    thread.status === 'closed' ||
    (thread.humanTakeoverUntil && thread.humanTakeoverUntil.getTime() > Date.now())
  ) {
    return { enqueued: false, reason: 'thread_ineligible' };
  }

  const onlineCutoff = new Date(Date.now() - AGENT_RUNTIME_STALE_MS);
  const [onlineRuntime] = await db
    .select({ id: agentRuntimes.id })
    .from(agentRuntimes)
    .where(
      and(
        eq(agentRuntimes.orgId, site.orgId),
        eq(agentRuntimes.status, 'online'),
        gte(agentRuntimes.lastHeartbeatAt, onlineCutoff),
      ),
    )
    .limit(1);
  if (!onlineRuntime) {
    return { enqueued: false, reason: 'no_online_runtime' };
  }

  try {
    const queued = await enqueueDraftReplyJob(db, {
      orgId: site.orgId,
      siteId: input.siteId,
      threadId: input.threadId,
      allowQueueWhileInFlight: true,
      triggerMessageId: input.triggerMessageId ?? null,
      isAutoTrigger: true,
    });
    return {
      enqueued: true,
      reason: queued.reused ? 'reused' : 'enqueued',
      job: queued.job,
    };
  } catch (err) {
    if (err instanceof AgentJobError && err.code === 'thread_ineligible') {
      return { enqueued: false, reason: 'thread_ineligible' };
    }
    throw err;
  }
}

export async function listThreadDraftJobs(
  db: typeof systemDb,
  input: { orgId: string; siteId: number; threadId: number },
): Promise<AgentJobView[]> {
  const [site] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) {
    throw new AgentJobError('site_not_found', 404, 'Site not found.');
  }
  const [thread] = await db
    .select({ id: inboxThreads.id })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, input.threadId), eq(inboxThreads.siteId, input.siteId)))
    .limit(1);
  if (!thread) {
    throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
  }

  const rows = await db
    .select({
      job: agentJobs,
      runtimeUid: agentRuntimes.runtimeUid,
    })
    .from(agentJobs)
    .leftJoin(agentRuntimes, eq(agentRuntimes.id, agentJobs.claimedByRuntimeId))
    .where(
      and(
        eq(agentJobs.orgId, input.orgId),
        eq(agentJobs.siteId, input.siteId),
        eq(agentJobs.threadId, input.threadId),
      ),
    )
    .orderBy(desc(agentJobs.createdAt), desc(agentJobs.id))
    .limit(50);

  return rows.map((r) => serializeJobRow(r.job, r.runtimeUid ?? null));
}

function parseLeaseSnapshotMessageId(leaseToken: string): number | null {
  const match = leaseToken.match(/^lease_[0-9a-f]{48}m(\d+)$/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export interface IssueAgentJobDto {
  id: number;
  job_uid: string;
  kind: AgentJobKind;
  status: AgentJobView['status'];
  runtime_id: number | null;
  runtime_name: string | null;
  driver: AgentRuntimeDriver | null;
  log_tail: string | null;
  result_pr_url: string | null;
  result_summary: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface EligibleRuntimeDto {
  id: number;
  runtime_uid: string;
  machine_name: string;
  driver: AgentRuntimeDriver | null;
  bound_domains: string[];
  capabilities: string[];
  last_heartbeat_at: string;
  owner_user_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  dispatch_policy: AgentRuntimeDispatchPolicy;
}

export interface BlockedRuntimeDto {
  id: number;
  runtime_uid: string;
  machine_name: string;
  owner_user_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  dispatch_policy: AgentRuntimeDispatchPolicy;
  denied_code: RuntimePermissionDeniedCode;
  denied_reason: string;
}

function parseIssueLocatorSimple(raw: string | number): { id?: number; issueUid?: string } | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? { id: raw } : null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    return Number.isSafeInteger(id) && id > 0 ? { id } : null;
  }
  if (/^iss_[A-Za-z0-9-]+$/.test(trimmed)) {
    return { issueUid: trimmed };
  }
  return null;
}

function isRuntimeOnline(row: { status: string; lastHeartbeatAt: Date }, nowMs: number): boolean {
  return (
    row.status === 'online' &&
    nowMs -
      (row.lastHeartbeatAt instanceof Date
        ? row.lastHeartbeatAt.getTime()
        : new Date(row.lastHeartbeatAt).getTime()) <=
      AGENT_RUNTIME_STALE_MS
  );
}

function runtimeHasCapability(row: { capabilitiesJson: unknown }, capability: string): boolean {
  return Array.isArray(row.capabilitiesJson) && row.capabilitiesJson.includes(capability);
}

function runtimeBindsDomain(row: { boundDomainsJson: unknown }, domain: string): boolean {
  const target = domain.trim().toLowerCase();
  if (!target) return false;
  return safeRuntimeBoundDomains(row.boundDomainsJson).some((d) => d.toLowerCase() === target);
}

export async function dispatchFixIssueJob(
  db: typeof systemDb,
  input: {
    orgId: string;
    issueIdOrUid: string | number;
    dispatchedByUserId: string;
    runtimeId?: number | null;
    action?: 'dispatch' | 'cancel';
    now?: Date;
  },
): Promise<{ job: AgentJobView; issue: OpsIssueDto }> {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const locator = parseIssueLocatorSimple(input.issueIdOrUid);
  if (!locator) {
    throw new AgentJobError('ops_issue_not_found', 404, 'Ops issue not found.');
  }

  const [membership] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, input.orgId), eq(member.userId, input.dispatchedByUserId)))
    .limit(1);
  if (!membership || !['owner', 'admin', 'member'].includes(membership.role)) {
    throw new AgentJobError(
      'org_membership_required',
      403,
      'Active organization membership is required to dispatch jobs.',
    );
  }

  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({
        issue: opsIssues,
        siteName: sites.name,
        siteDomain: sites.domain,
        siteLogoUrl: siteProfiles.logoUrl,
      })
      .from(opsIssues)
      .innerJoin(sites, and(eq(sites.id, opsIssues.siteId), eq(sites.orgId, input.orgId)))
      .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
      .where(
        and(
          eq(opsIssues.orgId, input.orgId),
          locator.id != null
            ? eq(opsIssues.id, locator.id)
            : eq(opsIssues.issueUid, locator.issueUid!),
        ),
      )
      .for('update', { of: opsIssues })
      .limit(1);

    if (!found) {
      throw new AgentJobError('ops_issue_not_found', 404, 'Ops issue not found.');
    }

    const { issue, siteName, siteDomain, siteLogoUrl } = found;
    if (issue.status === 'resolved' || issue.status === 'dismissed') {
      throw new AgentJobError(
        'ops_issue_not_dispatchable',
        409,
        `Cannot dispatch issue in status "${issue.status}".`,
      );
    }

    await tx
      .update(agentJobs)
      .set({
        status: 'failed',
        errorMessage: 'lease_expired',
        leaseToken: null,
        leaseExpiresAt: null,
        leaseMaxExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.siteId, issue.siteId),
          eq(agentJobs.issueId, issue.id),
          eq(agentJobs.kind, 'fix_issue'),
          inArray(agentJobs.status, ['claimed', 'running']),
          lt(agentJobs.leaseExpiresAt, now),
        ),
      );

    const [activeJob] = await tx
      .select()
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.siteId, issue.siteId),
          eq(agentJobs.issueId, issue.id),
          eq(agentJobs.kind, 'fix_issue'),
          inArray(agentJobs.status, ['queued', 'claimed', 'running']),
        ),
      )
      .for('update')
      .limit(1);

    if (input.action === 'cancel') {
      if (!activeJob || activeJob.status !== 'queued') {
        throw new AgentJobError(
          'no_queued_issue_job',
          409,
          activeJob
            ? `Cannot cancel issue #${issue.id} job while in status "${activeJob.status}".`
            : `Issue #${issue.id} has no queued coding job to cancel.`,
        );
      }
      const [canceledJob] = await tx
        .update(agentJobs)
        .set({
          status: 'canceled',
          errorMessage: 'canceled_by_operator',
          updatedAt: now,
        })
        .where(and(eq(agentJobs.id, activeJob.id), eq(agentJobs.status, 'queued')))
        .returning();
      if (!canceledJob) {
        throw new AgentJobError(
          'issue_job_already_active',
          409,
          `Issue #${issue.id} job was already claimed or finalized.`,
        );
      }
      const [reopenedIssue] = await tx
        .update(opsIssues)
        .set({
          status: 'open',
          claimedByType: null,
          claimedByLabel: null,
          claimedAt: null,
          updatedAt: now,
        })
        .where(and(eq(opsIssues.id, issue.id), eq(opsIssues.orgId, input.orgId)))
        .returning();
      return {
        job: serializeJobRow(canceledJob, null),
        issue: toOpsIssueDto(reopenedIssue ?? issue, {
          name: siteName,
          domain: siteDomain,
          logoUrl: siteLogoUrl ?? null,
        }),
      };
    }

    const orgRuntimes = await tx
      .select()
      .from(agentRuntimes)
      .where(eq(agentRuntimes.orgId, input.orgId))
      .for('update')
      .orderBy(desc(agentRuntimes.lastHeartbeatAt), desc(agentRuntimes.id));

    const isEligibleFixRuntime = (r: typeof agentRuntimes.$inferSelect | undefined): boolean =>
      Boolean(
        r &&
        isRuntimeEligibleForSite(r, issue.siteId) &&
        isRuntimeOnline(r, nowMs) &&
        runtimeHasCapability(r, 'fix_issue') &&
        runtimeBindsDomain(r, siteDomain),
      );

    const checkRuntimeDispatchPermission = (r: typeof agentRuntimes.$inferSelect) =>
      canDispatchFixIssueToRuntime(
        {
          ownerUserId: r.ownerUserId,
          dispatchPolicy: r.dispatchPolicy,
          allowedDispatcherUserIds: r.allowedDispatcherUserIdsJson,
        },
        { userId: input.dispatchedByUserId, role: membership.role },
      );

    if (activeJob) {
      if (activeJob.status !== 'queued') {
        throw new AgentJobError(
          'issue_job_already_active',
          409,
          `Issue #${issue.id} already has an active coding job (${activeJob.status}).`,
        );
      }
      const currentTarget =
        activeJob.targetRuntimeId != null
          ? orgRuntimes.find((r) => r.id === activeJob.targetRuntimeId)
          : undefined;
      const targetStillHealthy =
        isEligibleFixRuntime(currentTarget) &&
        Boolean(currentTarget && checkRuntimeDispatchPermission(currentTarget).allowed);
      const requestingSameOrDefault =
        input.runtimeId == null || input.runtimeId === activeJob.targetRuntimeId;
      if (targetStillHealthy && requestingSameOrDefault) {
        throw new AgentJobError(
          'issue_job_already_active',
          409,
          `Issue #${issue.id} already has an active coding job (${activeJob.status}).`,
        );
      }
    }

    let selectedRuntime: typeof agentRuntimes.$inferSelect | undefined;
    if (input.runtimeId != null) {
      selectedRuntime = orgRuntimes.find((r) => r.id === input.runtimeId);
      if (!selectedRuntime) {
        throw new AgentJobError('runtime_not_found', 404, 'Target agent runtime not found.');
      }
      if (!isRuntimeEligibleForSite(selectedRuntime, issue.siteId)) {
        throw new AgentJobError(
          'runtime_not_eligible',
          409,
          `Runtime "${selectedRuntime.machineName}" is bound to another site.`,
        );
      }
      if (!isRuntimeOnline(selectedRuntime, nowMs)) {
        throw new AgentJobError(
          'runtime_not_eligible',
          409,
          `Runtime "${selectedRuntime.machineName}" is offline.`,
        );
      }
      if (!runtimeHasCapability(selectedRuntime, 'fix_issue')) {
        throw new AgentJobError(
          'runtime_not_eligible',
          409,
          `Runtime "${selectedRuntime.machineName}" does not have fix_issue capability enabled.`,
        );
      }
      if (!runtimeBindsDomain(selectedRuntime, siteDomain)) {
        throw new AgentJobError(
          'runtime_not_eligible',
          409,
          `Runtime "${selectedRuntime.machineName}" does not bind domain "${siteDomain}".`,
        );
      }
      const perm = checkRuntimeDispatchPermission(selectedRuntime);
      if (!perm.allowed) {
        throw new AgentJobError(perm.code, 403, perm.reason);
      }
    } else {
      const technicallyEligible = orgRuntimes.filter((r) => isEligibleFixRuntime(r));
      if (technicallyEligible.length === 0) {
        throw new AgentJobError(
          'no_eligible_runtime',
          409,
          `No online coding runtime binds "${siteDomain}" with fix_issue capability.`,
        );
      }
      selectedRuntime = technicallyEligible.find((r) => checkRuntimeDispatchPermission(r).allowed);
      if (!selectedRuntime) {
        const firstBlocked = checkRuntimeDispatchPermission(technicallyEligible[0]!);
        if (!firstBlocked.allowed) {
          throw new AgentJobError(firstBlocked.code, 403, firstBlocked.reason);
        }
        throw new AgentJobError(
          'runtime_private',
          403,
          'No online coding runtime allows your account to dispatch.',
        );
      }
    }

    const [createdOrUpdatedJob] = activeJob
      ? await tx
          .update(agentJobs)
          .set({
            targetRuntimeId: selectedRuntime.id,
            dispatchedByUserId: input.dispatchedByUserId,
            updatedAt: now,
          })
          .where(and(eq(agentJobs.id, activeJob.id), eq(agentJobs.status, 'queued')))
          .returning()
      : await tx
          .insert(agentJobs)
          .values({
            jobUid: `job_${randomUUID().replaceAll('-', '')}`,
            orgId: input.orgId,
            siteId: issue.siteId,
            kind: 'fix_issue',
            threadId: null,
            issueId: issue.id,
            dispatchedByUserId: input.dispatchedByUserId,
            targetRuntimeId: selectedRuntime.id,
            status: 'queued',
            manualOverride: true,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

    if (!createdOrUpdatedJob) {
      throw new AgentJobError(
        'issue_job_already_active',
        409,
        `Issue #${issue.id} job was already claimed.`,
      );
    }

    const [updatedIssue] = await tx
      .update(opsIssues)
      .set({
        status: 'in_progress',
        claimedByType: 'agent_runtime',
        claimedByLabel: selectedRuntime.machineName,
        claimedAt: now,
        snoozedUntil: null,
        updatedAt: now,
      })
      .where(and(eq(opsIssues.id, issue.id), eq(opsIssues.orgId, input.orgId)))
      .returning();

    return {
      job: serializeJobRow(createdOrUpdatedJob, selectedRuntime.runtimeUid),
      issue: toOpsIssueDto(updatedIssue ?? issue, {
        name: siteName,
        domain: siteDomain,
        logoUrl: siteLogoUrl ?? null,
      }),
    };
  });
}

export async function getOpsIssueAgentContext(
  db: typeof systemDb,
  input: {
    orgId: string;
    issueId: number;
    siteId: number;
    siteDomain: string;
    viewerUserId?: string | null;
    viewerRole?: string | null;
    nowMs?: number;
  },
): Promise<{
  active_job: IssueAgentJobDto | null;
  recent_jobs: IssueAgentJobDto[];
  eligible_runtimes: EligibleRuntimeDto[];
  blocked_runtimes: BlockedRuntimeDto[];
}> {
  const nowMs = input.nowMs ?? Date.now();
  const viewerUserId = input.viewerUserId?.trim() || null;
  const [jobRows, orgRuntimes, viewerMembership] = await Promise.all([
    db
      .select()
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.orgId, input.orgId),
          eq(agentJobs.siteId, input.siteId),
          eq(agentJobs.issueId, input.issueId),
        ),
      )
      .orderBy(desc(agentJobs.createdAt), desc(agentJobs.id))
      .limit(10),
    db
      .select()
      .from(agentRuntimes)
      .where(eq(agentRuntimes.orgId, input.orgId))
      .orderBy(desc(agentRuntimes.lastHeartbeatAt), desc(agentRuntimes.id)),
    viewerUserId && input.viewerRole === undefined
      ? db
          .select({ role: member.role })
          .from(member)
          .where(and(eq(member.organizationId, input.orgId), eq(member.userId, viewerUserId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);
  const resolvedViewerRole =
    input.viewerRole !== undefined ? input.viewerRole : (viewerMembership?.role ?? null);

  const ownerIds = Array.from(
    new Set(
      orgRuntimes
        .map((r) => r.ownerUserId)
        .filter((uid): uid is string => typeof uid === 'string' && uid.length > 0),
    ),
  );
  const ownerRows = ownerIds.length
    ? await db
        .select({ id: user.id, name: user.name, email: user.email })
        .from(user)
        .where(inArray(user.id, ownerIds))
    : [];
  const ownerById = new Map(ownerRows.map((u) => [u.id, { name: u.name ?? null, email: u.email }]));

  const runtimeById = new Map(orgRuntimes.map((r) => [r.id, r]));
  const recentJobs: IssueAgentJobDto[] = jobRows.map((row) => {
    const runtimeId = row.claimedByRuntimeId ?? row.targetRuntimeId ?? null;
    const rt = runtimeId != null ? runtimeById.get(runtimeId) : undefined;
    const sanitizedLog = row.logTail ? sanitizeAgentLogTail(row.logTail) : '';
    const sanitizedErr = row.errorMessage ? sanitizeAgentLogTail(row.errorMessage) : '';
    const sanitizedSummary = row.resultSummary ? sanitizeAgentLogTail(row.resultSummary) : '';
    return {
      id: row.id,
      job_uid: row.jobUid,
      kind: (row.kind === 'fix_issue' ? 'fix_issue' : 'draft_reply') as AgentJobKind,
      status: row.status as AgentJobView['status'],
      runtime_id: runtimeId,
      runtime_name: rt?.machineName ?? null,
      driver: rt?.driver ?? null,
      log_tail: sanitizedLog.length > 0 ? sanitizedLog : null,
      result_pr_url: row.resultPrUrl ?? null,
      result_summary: sanitizedSummary.length > 0 ? sanitizedSummary : null,
      error_message: sanitizedErr.length > 0 ? sanitizedErr : null,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  });

  const activeJob =
    recentJobs.find(
      (j) => j.status === 'queued' || j.status === 'claimed' || j.status === 'running',
    ) ?? null;

  const technicallyEligible = orgRuntimes.filter(
    (r) =>
      isRuntimeEligibleForSite(r, input.siteId) &&
      isRuntimeOnline(r, nowMs) &&
      runtimeHasCapability(r, 'fix_issue') &&
      runtimeBindsDomain(r, input.siteDomain),
  );

  const eligibleRuntimes: EligibleRuntimeDto[] = [];
  const blockedRuntimes: BlockedRuntimeDto[] = [];
  for (const r of technicallyEligible) {
    const owner = r.ownerUserId ? (ownerById.get(r.ownerUserId) ?? null) : null;
    const dispatchPolicy = normalizeDispatchPolicy(r.dispatchPolicy);
    const decision = canDispatchFixIssueToRuntime(
      {
        ownerUserId: r.ownerUserId,
        dispatchPolicy,
        allowedDispatcherUserIds: r.allowedDispatcherUserIdsJson,
      },
      { userId: viewerUserId, role: resolvedViewerRole },
    );
    if (decision.allowed) {
      eligibleRuntimes.push({
        id: r.id,
        runtime_uid: r.runtimeUid,
        machine_name: r.machineName,
        driver: r.driver ?? null,
        bound_domains: safeRuntimeBoundDomains(r.boundDomainsJson),
        capabilities: Array.isArray(r.capabilitiesJson) ? r.capabilitiesJson : [],
        last_heartbeat_at: r.lastHeartbeatAt.toISOString(),
        owner_user_id: r.ownerUserId ?? null,
        owner_name: owner?.name ?? null,
        owner_email: owner?.email ?? null,
        dispatch_policy: dispatchPolicy,
      });
    } else {
      blockedRuntimes.push({
        id: r.id,
        runtime_uid: r.runtimeUid,
        machine_name: r.machineName,
        owner_user_id: r.ownerUserId ?? null,
        owner_name: owner?.name ?? null,
        owner_email: owner?.email ?? null,
        dispatch_policy: dispatchPolicy,
        denied_code: decision.code,
        denied_reason: decision.reason,
      });
    }
  }

  return {
    active_job: activeJob,
    recent_jobs: recentJobs,
    eligible_runtimes: eligibleRuntimes,
    blocked_runtimes: blockedRuntimes,
  };
}

function normalizeCredentialUserId(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function assertRuntimeCredentialOwner(
  runtime: { ownerUserId: string | null | undefined },
  apiKeyCreatedByUserId: string | null | undefined,
): void {
  const existingOwner = normalizeCredentialUserId(runtime.ownerUserId);
  if (!existingOwner) return;
  const callerUserId = normalizeCredentialUserId(apiKeyCreatedByUserId);
  if (!callerUserId || callerUserId !== existingOwner) {
    throw new AgentJobError(
      'runtime_owner_mismatch',
      403,
      'This runtime belongs to another workspace member.',
    );
  }
}

export async function claimNextAgentJob(
  db: typeof systemDb,
  input: {
    orgId: string;
    runtimeUid: string;
    leaseSeconds?: number;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    apiKeyCreatedByUserId?: string | null;
    kinds?: AgentJobKind[];
    debounceMs?: number;
    maxHoldMs?: number;
  },
): Promise<ClaimedAgentJobPayload | null> {
  const runtimeUid = input.runtimeUid.trim();
  if (!RUNTIME_UID_RE.test(runtimeUid)) {
    throw new AgentJobError('invalid_runtime_uid', 422, 'Invalid runtime_uid.');
  }

  const leaseSeconds = Math.max(
    MIN_LEASE_SECONDS,
    Math.min(MAX_LEASE_SECONDS, Math.floor(input.leaseSeconds ?? DEFAULT_LEASE_SECONDS)),
  );
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000);
  const leaseBaseToken = `lease_${randomBytes(24).toString('hex')}`;

  const [runtime] = await db
    .select()
    .from(agentRuntimes)
    .where(and(eq(agentRuntimes.runtimeUid, runtimeUid), eq(agentRuntimes.orgId, input.orgId)))
    .limit(1);
  if (!runtime) {
    throw new AgentJobError(
      'runtime_not_found',
      404,
      'Runtime must be registered via heartbeat before claiming jobs.',
    );
  }
  assertRuntimeCredentialOwner(runtime, input.apiKeyCreatedByUserId);

  const effectiveSiteConstraints = resolveEffectiveSiteConstraints(input);
  const runtimeSiteIds = normalizeRuntimeSiteIds(runtime.siteIdsJson, runtime.siteId);

  if (effectiveSiteConstraints != null) {
    if (runtimeSiteIds.length > 0) {
      if (!sameSiteIdSet(runtimeSiteIds, effectiveSiteConstraints)) {
        throw new AgentJobError(
          'site_constraint_violation',
          403,
          'Site-constrained agent_runtime credential cannot claim jobs as a foreign-site runtime.',
        );
      }
    } else if (runtime.ownershipScope === 'legacy' && effectiveSiteConstraints.length === 1) {
      const singleSiteId = effectiveSiteConstraints[0];
      const [constrainedSite] = await db
        .select({ domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, singleSiteId), eq(sites.orgId, input.orgId)))
        .limit(1);
      if (!constrainedSite) {
        throw new AgentJobError('site_not_found', 404, 'Site not found.');
      }
      const constrainedDomain = normalizeHost(constrainedSite.domain);
      const existingDomains = safeRuntimeBoundDomains(runtime.boundDomainsJson);
      if (
        !constrainedDomain ||
        existingDomains.some((domain) => normalizeHost(domain) !== constrainedDomain)
      ) {
        throw new AgentJobError(
          'site_constraint_violation',
          403,
          'Site-constrained agent_runtime credential cannot claim a runtime bound to another domain.',
        );
      }
      const [foreignJob] = await db
        .select({ id: agentJobs.id })
        .from(agentJobs)
        .where(
          and(
            eq(agentJobs.orgId, input.orgId),
            ne(agentJobs.siteId, singleSiteId),
            or(
              eq(agentJobs.claimedByRuntimeId, runtime.id),
              eq(agentJobs.targetRuntimeId, runtime.id),
            ),
          ),
        )
        .limit(1);
      if (foreignJob) {
        throw new AgentJobError(
          'site_constraint_violation',
          403,
          'Site-constrained agent_runtime credential cannot claim a legacy runtime bound to another site.',
        );
      }
    } else {
      throw new AgentJobError(
        'site_constraint_violation',
        403,
        'Site-constrained agent_runtime credential cannot claim jobs as an org-wide runtime.',
      );
    }
  }

  const runtimeOwnerWhere = normalizeCredentialUserId(runtime.ownerUserId)
    ? eq(agentRuntimes.ownerUserId, normalizeCredentialUserId(runtime.ownerUserId)!)
    : isNull(agentRuntimes.ownerUserId);
  const [heartbeatUpdated] = await db
    .update(agentRuntimes)
    .set({ status: 'online', lastHeartbeatAt: now, updatedAt: now })
    .where(
      and(
        eq(agentRuntimes.id, runtime.id),
        eq(agentRuntimes.orgId, input.orgId),
        runtimeOwnerWhere,
      ),
    )
    .returning({ id: agentRuntimes.id });
  if (!heartbeatUpdated) {
    throw new AgentJobError(
      'runtime_owner_mismatch',
      403,
      'This runtime belongs to another workspace member.',
    );
  }

  const effectiveSiteFilterIds =
    runtimeSiteIds.length > 0
      ? runtimeSiteIds
      : effectiveSiteConstraints != null
        ? effectiveSiteConstraints
        : null;

  await db
    .update(agentJobs)
    .set({
      status: 'failed',
      errorMessage: 'lease_expired',
      leaseToken: null,
      leaseExpiresAt: null,
      leaseMaxExpiresAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(agentJobs.orgId, input.orgId),
        effectiveSiteFilterIds != null
          ? inArray(agentJobs.siteId, effectiveSiteFilterIds)
          : undefined,
        inArray(agentJobs.status, ['claimed', 'running']),
        lt(agentJobs.leaseExpiresAt, now),
      ),
    );

  const requestedKinds: AgentJobKind[] = Array.from(
    new Set(
      (input.kinds && input.kinds.length > 0
        ? input.kinds
        : (['draft_reply'] as AgentJobKind[])
      ).filter((k): k is AgentJobKind => AGENT_JOB_KINDS.includes(k)),
    ),
  );
  const runtimeOwnerUserId =
    typeof runtime.ownerUserId === 'string' && runtime.ownerUserId.trim().length > 0
      ? runtime.ownerUserId.trim()
      : null;
  const runtimeBoundDomains = safeRuntimeBoundDomains(runtime.boundDomainsJson).map((d) =>
    d.toLowerCase(),
  );
  if (!runtimeOwnerUserId && requestedKinds.length === 1 && requestedKinds[0] === 'fix_issue') {
    throw new AgentJobError(
      'runtime_owner_required',
      403,
      'Runtime has no owner. Re-register with a personal agent_runtime key and a new --runtime-uid before claiming fix_issue jobs.',
    );
  }
  const canClaimFixIssue =
    Boolean(runtimeOwnerUserId) &&
    requestedKinds.includes('fix_issue') &&
    runtimeHasCapability(runtime, 'fix_issue') &&
    runtimeBoundDomains.length > 0;
  const effectiveKinds: AgentJobKind[] = requestedKinds.filter(
    (k) => k === 'draft_reply' || (k === 'fix_issue' && canClaimFixIssue),
  );
  if (effectiveKinds.length === 0) {
    return null;
  }

  const allowDraftReply = effectiveKinds.includes('draft_reply');
  const allowFixIssue = effectiveKinds.includes('fix_issue');
  const nowIso = now.toISOString();
  const debounceMs = resolveAutoDraftDebounceMs(input.debounceMs);
  const maxHoldMs = resolveAutoDraftMaxHoldMs(debounceMs, input.maxHoldMs);
  const claimed = await db.transaction(async (tx) => {
    const kindClauses: ReturnType<typeof sql>[] = [];
    if (allowDraftReply) {
      kindClauses.push(sql`(
        j.kind = 'draft_reply'
        AND t.id IS NOT NULL
        AND (
          j.trigger_message_id IS NULL
          OR j.manual_override = true
          OR (
            t.status NOT IN ('closed', 'spam')
            AND (t.human_takeover_until IS NULL OR t.human_takeover_until <= ${nowIso}::timestamptz)
          )
        )
        AND (
          j.manual_override = true
          OR j.trigger_message_id IS NULL
          ${
            debounceMs > 0
              ? sql`OR LEAST(
                  j.updated_at + (${debounceMs} * interval '1 millisecond'),
                  j.created_at + (${maxHoldMs} * interval '1 millisecond')
                ) <= ${nowIso}::timestamptz`
              : sql`OR true`
          }
        )
        AND NOT EXISTS (
          SELECT 1
          FROM agent_jobs AS active_job
          WHERE active_job.org_id = j.org_id
            AND active_job.site_id = j.site_id
            AND active_job.thread_id = j.thread_id
            AND active_job.kind = 'draft_reply'
            AND active_job.status IN ('claimed', 'running')
            AND (active_job.lease_expires_at IS NULL OR active_job.lease_expires_at >= ${nowIso}::timestamptz)
        )
      )`);
    }
    if (allowFixIssue) {
      const boundDomainSqlList = sql.join(
        runtimeBoundDomains.map((d) => sql`${d}`),
        sql`, `,
      );
      const dispatchPolicy = normalizeDispatchPolicy(runtime.dispatchPolicy);
      const allowedDispatchers = Array.from(
        new Set([
          runtimeOwnerUserId!,
          ...normalizeAllowedDispatcherUserIds(runtime.allowedDispatcherUserIdsJson),
        ]),
      );
      const policyDispatchSql =
        dispatchPolicy === 'private'
          ? sql`AND j.dispatched_by_user_id = ${runtimeOwnerUserId!}`
          : dispatchPolicy === 'specific_members'
            ? sql`AND j.dispatched_by_user_id IN (${sql.join(
                allowedDispatchers.map((uid) => sql`${uid}`),
                sql`, `,
              )}) AND EXISTS (
                SELECT 1
                FROM member AS dm
                WHERE dm.organization_id = j.org_id
                  AND dm.user_id = j.dispatched_by_user_id
                  AND dm.role IN ('owner', 'admin', 'member')
              )`
            : sql`AND EXISTS (
                SELECT 1
                FROM member AS dm
                WHERE dm.organization_id = j.org_id
                  AND dm.user_id = j.dispatched_by_user_id
                  AND dm.role IN ('owner', 'admin', 'member')
              )`;
      kindClauses.push(sql`(
        j.kind = 'fix_issue'
        AND oi.id IS NOT NULL
        AND oi.status IN ('open', 'in_progress', 'verifying')
        AND (j.target_runtime_id IS NULL OR j.target_runtime_id = ${runtime.id})
        AND LOWER(s.domain) IN (${boundDomainSqlList})
        ${policyDispatchSql}
        AND NOT EXISTS (
          SELECT 1
          FROM agent_jobs AS active_issue_job
          WHERE active_issue_job.org_id = j.org_id
            AND active_issue_job.site_id = j.site_id
            AND active_issue_job.issue_id = j.issue_id
            AND active_issue_job.kind = 'fix_issue'
            AND active_issue_job.status IN ('claimed', 'running')
            AND (active_issue_job.lease_expires_at IS NULL OR active_issue_job.lease_expires_at >= ${nowIso}::timestamptz)
        )
      )`);
    }

    const siteFilterSql =
      effectiveSiteFilterIds != null
        ? sql`AND j.site_id IN (${sql.join(
            effectiveSiteFilterIds.map((id) => sql`${id}`),
            sql`, `,
          )})`
        : sql``;

    const candidateRes = await tx.execute(sql`
      SELECT j.id, j.kind, j.site_id, j.thread_id, j.issue_id, j.trigger_message_id, j.manual_override
      FROM agent_jobs AS j
      INNER JOIN sites AS s
        ON s.id = j.site_id AND s.org_id = j.org_id
      LEFT JOIN inbox_threads AS t
        ON t.id = j.thread_id AND t.site_id = j.site_id
      LEFT JOIN ops_issues AS oi
        ON oi.id = j.issue_id AND oi.site_id = j.site_id AND oi.org_id = j.org_id
      WHERE j.org_id = ${input.orgId}
        AND j.status = 'queued'
        ${siteFilterSql}
        AND (${sql.join(kindClauses, sql` OR `)})
      ORDER BY j.created_at ASC, j.id ASC
      LIMIT 1
      FOR UPDATE OF j SKIP LOCKED
    `);
    const rows = Array.isArray(candidateRes)
      ? candidateRes
      : ((
          candidateRes as {
            rows?: Array<{
              id?: number;
              kind?: string;
              site_id?: number;
              thread_id?: number | null;
              issue_id?: number | null;
              trigger_message_id?: number | null;
              manual_override?: boolean | null;
            }>;
          }
        ).rows ?? []);
    const candidateRow = rows[0] as
      | {
          id?: number;
          kind?: string;
          site_id?: number;
          thread_id?: number | null;
          issue_id?: number | null;
          trigger_message_id?: number | null;
          manual_override?: boolean | null;
        }
      | undefined;
    const candidateId = Number(candidateRow?.id ?? 0);
    const candidateSiteId = Number(candidateRow?.site_id ?? 0);
    if (!Number.isSafeInteger(candidateId) || candidateId <= 0) return null;

    if (candidateRow?.kind === 'fix_issue') {
      const leaseMaxExpiresAt = new Date(now.getTime() + MAX_FIX_ISSUE_LEASE_WINDOW_MS);
      const [updated] = await tx
        .update(agentJobs)
        .set({
          status: 'claimed',
          claimedByRuntimeId: runtime.id,
          leaseToken: leaseBaseToken,
          leaseExpiresAt,
          leaseMaxExpiresAt,
          updatedAt: now,
        })
        .where(and(eq(agentJobs.id, candidateId), eq(agentJobs.status, 'queued')))
        .returning();
      return updated ?? null;
    }

    const candidateThreadId = Number(candidateRow?.thread_id ?? 0);
    if (!Number.isSafeInteger(candidateThreadId) || candidateThreadId <= 0) return null;

    const candidateManualOverride = candidateRow?.manual_override === true;
    const rawTriggerId = candidateRow?.trigger_message_id;
    const candidateTriggerMessageId =
      rawTriggerId != null && Number.isSafeInteger(Number(rawTriggerId)) && Number(rawTriggerId) > 0
        ? Number(rawTriggerId)
        : null;

    let snapshotMessageId = 0;
    if (candidateTriggerMessageId != null && !candidateManualOverride) {
      const [triggerMsg] = await tx
        .select({
          id: inboxMessages.id,
          direction: inboxMessages.direction,
          channelMetaJson: inboxMessages.channelMetaJson,
        })
        .from(inboxMessages)
        .where(
          and(
            eq(inboxMessages.id, candidateTriggerMessageId),
            eq(inboxMessages.threadId, candidateThreadId),
            eq(inboxMessages.siteId, candidateSiteId),
          ),
        )
        .limit(1);
      if (
        !triggerMsg ||
        triggerMsg.direction !== 'inbound' ||
        isMessageAutoDraftSuppressed(triggerMsg.channelMetaJson)
      ) {
        await tx
          .update(agentJobs)
          .set({
            status: 'canceled',
            errorMessage: 'trigger_message_ineligible',
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(and(eq(agentJobs.id, candidateId), eq(agentJobs.status, 'queued')));
        return null;
      }
      snapshotMessageId = triggerMsg.id;
    } else {
      const [latestMsg] = await tx
        .select({ id: inboxMessages.id })
        .from(inboxMessages)
        .where(
          and(
            eq(inboxMessages.threadId, candidateThreadId),
            eq(inboxMessages.siteId, candidateSiteId),
          ),
        )
        .orderBy(desc(inboxMessages.id))
        .limit(1);
      snapshotMessageId = latestMsg?.id ?? 0;
    }
    const leaseToken = `${leaseBaseToken}m${snapshotMessageId}`;
    const coveredMessageId = snapshotMessageId > 0 ? snapshotMessageId : null;

    const [updated] = await tx
      .update(agentJobs)
      .set({
        status: 'claimed',
        claimedByRuntimeId: runtime.id,
        leaseToken,
        leaseExpiresAt,
        coveredMessageId,
        updatedAt: now,
      })
      .where(and(eq(agentJobs.id, candidateId), eq(agentJobs.status, 'queued')))
      .returning();
    return updated ?? null;
  });

  if (!claimed) return null;
  const leaseToken = claimed.leaseToken ?? leaseBaseToken;

  const [site] = await db
    .select({
      id: sites.id,
      name: sites.name,
      domain: sites.domain,
      logoUrl: siteProfiles.logoUrl,
    })
    .from(sites)
    .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
    .where(and(eq(sites.id, claimed.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);

  if (claimed.kind === 'fix_issue') {
    if (!site || claimed.issueId == null) {
      throw new AgentJobError(
        'ops_issue_not_found',
        404,
        'Claimed job target issue no longer exists.',
      );
    }
    const [issueRow] = await db
      .select()
      .from(opsIssues)
      .where(
        and(
          eq(opsIssues.id, claimed.issueId),
          eq(opsIssues.siteId, claimed.siteId),
          eq(opsIssues.orgId, input.orgId),
        ),
      )
      .limit(1);
    if (!issueRow) {
      throw new AgentJobError(
        'ops_issue_not_found',
        404,
        'Claimed job target issue no longer exists.',
      );
    }
    const [factSheet, dispatcherRow] = await Promise.all([
      getSiteFactSheet(db, site.id),
      claimed.dispatchedByUserId
        ? db
            .select({ email: user.email, name: user.name })
            .from(user)
            .where(eq(user.id, claimed.dispatchedByUserId))
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
    ]);
    return {
      job: serializeJobRow(claimed, runtime.runtimeUid),
      lease_token: leaseToken,
      runtime_owner_user_id: runtime.ownerUserId ?? null,
      dispatched_by_user_id: claimed.dispatchedByUserId ?? null,
      dispatched_by_email: dispatcherRow?.email ?? null,
      dispatched_by_name: dispatcherRow?.name ?? null,
      site: {
        id: site.id,
        name: site.name,
        domain: site.domain,
      },
      issue: toOpsIssueDto(issueRow, {
        name: site.name,
        domain: site.domain,
        logoUrl: site.logoUrl ?? null,
      }),
      fact_sheet: factSheet,
    };
  }

  if (!site || claimed.threadId == null) {
    throw new AgentJobError('thread_not_found', 404, 'Claimed job target thread no longer exists.');
  }
  const [thread] = await db
    .select()
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, claimed.threadId), eq(inboxThreads.siteId, claimed.siteId)))
    .limit(1);
  if (!thread) {
    throw new AgentJobError('thread_not_found', 404, 'Claimed job target thread no longer exists.');
  }

  const snapshotCap = claimed.coveredMessageId ?? parseLeaseSnapshotMessageId(leaseToken);
  const rawMessages = await db
    .select({
      id: inboxMessages.id,
      direction: inboxMessages.direction,
      fromEmail: inboxMessages.fromEmail,
      fromName: inboxMessages.fromName,
      subject: inboxMessages.subject,
      bodyText: inboxMessages.bodyText,
      receivedAt: inboxMessages.receivedAt,
      attachmentsJson: inboxMessages.attachmentsJson,
      channelMetaJson: inboxMessages.channelMetaJson,
    })
    .from(inboxMessages)
    .where(
      snapshotCap !== null
        ? and(
            eq(inboxMessages.threadId, thread.id),
            eq(inboxMessages.siteId, site.id),
            lte(inboxMessages.id, snapshotCap),
          )
        : and(eq(inboxMessages.threadId, thread.id), eq(inboxMessages.siteId, site.id)),
    )
    .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
    .limit(25);
  const messages = [...rawMessages].reverse();

  const channel: InboxChannel =
    thread.channel === 'telegram'
      ? 'telegram'
      : thread.channel === 'discord'
        ? 'discord'
        : thread.channel === 'web_widget'
          ? 'web_widget'
          : 'email';
  const visibility: InboxVisibility =
    thread.visibility === 'public_group' ? 'public_group' : 'private';
  const participants = Array.isArray(thread.participantEmailsJson)
    ? thread.participantEmailsJson.filter((p): p is string => typeof p === 'string')
    : [];

  let tgVerified: boolean | null = null;
  let discordVerified: boolean | null = null;
  let widgetVerified: boolean | null = null;
  let verifiedWidgetEmail: string | null = null;
  let activeDiscordUserId: string | null = null;
  let activeDiscordUsername: string | null = null;
  let verifiedDiscordLink: {
    id: number;
    productUserId: number | null;
    email: string | null;
  } | null = null;
  if (channel === 'telegram') {
    if (thread.tgUserId != null) {
      const link = await resolveVerifiedTelegramCustomer(db, site.id, thread.tgUserId);
      tgVerified = Boolean(link);
    } else {
      tgVerified = false;
    }
  } else if (channel === 'discord') {
    // Always resolve speaker identity from the latest snapshot-capped inbound
    // message (`channel_meta_json.dc_user_id`), NEVER from `thread.externalSenderId`
    // (which preserves the original thread starter in multi-user Discord threads).
    const latestInbound = [...messages].reverse().find((m) => m.direction === 'inbound');
    const meta =
      latestInbound?.channelMetaJson &&
      typeof latestInbound.channelMetaJson === 'object' &&
      !Array.isArray(latestInbound.channelMetaJson)
        ? (latestInbound.channelMetaJson as Record<string, unknown>)
        : null;
    activeDiscordUserId =
      typeof meta?.dc_user_id === 'string' && meta.dc_user_id.trim()
        ? meta.dc_user_id.trim()
        : null;
    activeDiscordUsername =
      typeof meta?.dc_username === 'string' && meta.dc_username.trim()
        ? meta.dc_username.trim()
        : null;

    if (activeDiscordUserId) {
      const [dcLink] = await db
        .select({
          id: discordCustomerLinks.id,
          productUserId: discordCustomerLinks.productUserId,
          email: discordCustomerLinks.email,
        })
        .from(discordCustomerLinks)
        .where(
          and(
            eq(discordCustomerLinks.siteId, site.id),
            eq(discordCustomerLinks.discordUserId, activeDiscordUserId),
            eq(discordCustomerLinks.verified, true),
          ),
        )
        .limit(1);
      if (dcLink) {
        verifiedDiscordLink = dcLink;
        discordVerified = true;
      } else {
        discordVerified = false;
      }
    } else {
      discordVerified = false;
    }
  } else if (channel === 'web_widget') {
    widgetVerified = isVerifiedWebWidgetIdentity({
      externalUserId: thread.externalUserId,
      channelContextJson: thread.channelContextJson,
    });
    if (widgetVerified) {
      const wwCtx =
        thread.channelContextJson &&
        typeof thread.channelContextJson === 'object' &&
        !Array.isArray(thread.channelContextJson)
          ? (thread.channelContextJson as Record<string, unknown>)
          : null;
      const rawEmail =
        typeof wwCtx?.user_email === 'string' && wwCtx.user_email.trim()
          ? wwCtx.user_email.trim().toLowerCase()
          : null;
      verifiedWidgetEmail = rawEmail ?? participants[0] ?? null;
    }
  }

  const factSheet = await getSiteFactSheet(db, site.id);
  const context =
    channel === 'discord'
      ? discordVerified === true && verifiedDiscordLink
        ? await queryCustomerDossier(db, {
            siteId: site.id,
            senderEmail: verifiedDiscordLink.email ?? null,
            tgUserId: null,
            productUserId: verifiedDiscordLink.productUserId ?? null,
            currentThreadId: thread.id,
          })
        : null
      : channel === 'web_widget'
        ? widgetVerified === true
          ? await queryCustomerDossier(db, {
              siteId: site.id,
              senderEmail: verifiedWidgetEmail,
              tgUserId: null,
              productUserId: thread.linkedProductUserId ?? null,
              currentThreadId: thread.id,
            })
          : null
        : await queryCustomerDossier(db, {
            siteId: site.id,
            senderEmail: participants[0] ?? null,
            tgUserId: thread.tgUserId ?? null,
            productUserId: thread.linkedProductUserId ?? null,
            currentThreadId: thread.id,
          });

  return {
    job: serializeJobRow(claimed, runtime.runtimeUid),
    lease_token: leaseToken,
    site,
    thread: {
      id: thread.id,
      site_id: thread.siteId,
      channel,
      visibility,
      subject: thread.subject ?? null,
      status: thread.status,
      tg_user_id: thread.tgUserId ?? null,
      tg_username: thread.tgUsername ?? null,
      tg_verified: tgVerified,
      ...(channel === 'discord'
        ? {
            discord_user_id: activeDiscordUserId,
            discord_username: activeDiscordUsername,
            discord_verified: discordVerified,
          }
        : {}),
      ...(channel === 'web_widget'
        ? {
            widget_verified: widgetVerified,
            external_user_id: thread.externalUserId ?? null,
          }
        : {}),
      participant_emails: participants,
    },
    messages: messages.map((m) => ({
      id: m.id,
      direction: m.direction,
      from_email: m.fromEmail ?? null,
      from_name: m.fromName ?? null,
      subject: m.subject ?? null,
      body_text: m.bodyText ?? null,
      received_at: m.receivedAt.toISOString(),
      attachments: extractClaimedMessageAttachments({
        jobUid: claimed.jobUid,
        messageId: m.id,
        attachmentsJson: m.attachmentsJson,
        channelMetaJson: m.channelMetaJson,
      }),
    })),
    context,
    fact_sheet: factSheet,
    visibility_redlines: buildVisibilityRedlines({
      channel,
      visibility,
      tgVerified,
      ...(channel === 'discord' ? { discordVerified } : {}),
      ...(channel === 'web_widget' ? { widgetVerified } : {}),
    }),
  };
}

async function resolveOwnedActiveJobLease(
  db: typeof systemDb,
  input: {
    orgId: string;
    jobUid: string;
    runtimeUid: string;
    leaseToken: string;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    apiKeyCreatedByUserId?: string | null;
  },
): Promise<{ job: typeof agentJobs.$inferSelect; runtime: typeof agentRuntimes.$inferSelect }> {
  const [runtime] = await db
    .select()
    .from(agentRuntimes)
    .where(
      and(
        eq(agentRuntimes.runtimeUid, input.runtimeUid.trim()),
        eq(agentRuntimes.orgId, input.orgId),
      ),
    )
    .limit(1);
  if (!runtime) {
    throw new AgentJobError('runtime_not_found', 404, 'Agent runtime not found.');
  }
  assertRuntimeCredentialOwner(runtime, input.apiKeyCreatedByUserId);

  const [job] = await db
    .select()
    .from(agentJobs)
    .where(and(eq(agentJobs.jobUid, input.jobUid), eq(agentJobs.orgId, input.orgId)))
    .limit(1);
  if (!job) {
    throw new AgentJobError('job_not_found', 404, 'Agent job not found.');
  }
  const effectiveSiteConstraints = resolveEffectiveSiteConstraints(input);
  if (effectiveSiteConstraints != null && !effectiveSiteConstraints.includes(job.siteId)) {
    throw new AgentJobError(
      'site_constraint_violation',
      403,
      'API key is constrained to different site(s).',
      {
        constraint: input.siteConstraint,
        constraints: effectiveSiteConstraints,
        jobSiteId: job.siteId,
      },
    );
  }

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'canceled') {
    throw new AgentJobError('job_already_finalized', 409, 'Agent job has already been finalized.');
  }
  if (
    job.claimedByRuntimeId !== runtime.id ||
    !constantTimeTokenMatch(job.leaseToken, input.leaseToken)
  ) {
    throw new AgentJobError('invalid_job_lease', 403, 'Lease token or runtime does not match job.');
  }
  if (!job.leaseExpiresAt || job.leaseExpiresAt.getTime() < Date.now()) {
    throw new AgentJobError('job_lease_expired', 409, 'Agent job lease has expired.');
  }

  return { job, runtime };
}

export async function reportAgentJobLog(
  db: typeof systemDb,
  input: {
    orgId: string;
    jobUid: string;
    runtimeUid: string;
    leaseToken: string;
    logTail: string;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    apiKeyCreatedByUserId?: string | null;
    extendLeaseSeconds?: number;
  },
): Promise<AgentJobView> {
  const { job, runtime } = await resolveOwnedActiveJobLease(db, input);
  const now = new Date();
  const sanitizedLog = sanitizeAgentLogTail(input.logTail);

  let nextLeaseExpiresAt = job.leaseExpiresAt;
  if (job.kind === 'fix_issue') {
    const renewSeconds = Math.max(
      MIN_LEASE_SECONDS,
      Math.min(MAX_LEASE_SECONDS, Math.floor(input.extendLeaseSeconds ?? MAX_LEASE_SECONDS)),
    );
    const existingExpiresMs = job.leaseExpiresAt?.getTime() ?? now.getTime();
    const maxWindowExpiresMs =
      job.leaseMaxExpiresAt?.getTime() ?? now.getTime() + MAX_FIX_ISSUE_LEASE_WINDOW_MS;
    const targetExpiresMs = Math.max(
      existingExpiresMs,
      Math.min(maxWindowExpiresMs, now.getTime() + renewSeconds * 1000),
    );
    nextLeaseExpiresAt = new Date(targetExpiresMs);
  }

  const [updated] = await db
    .update(agentJobs)
    .set({
      status: 'running',
      logTail: sanitizedLog,
      ...(job.kind === 'fix_issue' && nextLeaseExpiresAt
        ? { leaseExpiresAt: nextLeaseExpiresAt }
        : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(agentJobs.id, job.id),
        inArray(agentJobs.status, ['claimed', 'running']),
        eq(agentJobs.leaseToken, input.leaseToken),
        gte(agentJobs.leaseExpiresAt, now),
      ),
    )
    .returning();

  if (!updated) {
    throw new AgentJobError('job_already_finalized', 409, 'Agent job lease is no longer active.');
  }
  const runtimeOwnerWhere = normalizeCredentialUserId(runtime.ownerUserId)
    ? eq(agentRuntimes.ownerUserId, normalizeCredentialUserId(runtime.ownerUserId)!)
    : isNull(agentRuntimes.ownerUserId);
  const [heartbeatUpdated] = await db
    .update(agentRuntimes)
    .set({ status: 'online', lastHeartbeatAt: now, updatedAt: now })
    .where(
      and(
        eq(agentRuntimes.id, runtime.id),
        eq(agentRuntimes.orgId, input.orgId),
        runtimeOwnerWhere,
      ),
    )
    .returning({ id: agentRuntimes.id });
  if (!heartbeatUpdated) {
    throw new AgentJobError(
      'runtime_owner_mismatch',
      403,
      'This runtime belongs to another workspace member.',
    );
  }

  return serializeJobRow(updated, runtime.runtimeUid);
}

export async function completeAgentJob(
  db: typeof systemDb,
  input: {
    orgId: string;
    jobUid: string;
    runtimeUid: string;
    leaseToken: string;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    apiKeyCreatedByUserId?: string | null;
    status?: 'completed' | 'failed';
    verdict?: 'draft' | 'classify_noise' | 'noop';
    classification?: 'marketing' | 'spam' | 'phishing';
    classificationReason?: string | null;
    lastSeenMessageId?: number | null;
    bodyText?: string | null;
    bodyHtml?: string | null;
    investigationSummary?: string | null;
    prUrl?: string | null;
    summary?: string | null;
    logTail?: string | null;
    errorMessage?: string | null;
  },
  deps: {
    emitEventFn?: typeof emitEvent;
  } = {},
): Promise<{
  job: AgentJobView;
  draft: {
    id: number;
    site_id: number;
    thread_id: number;
    approval_status: string;
    source: string;
    safety_flags: string[];
  } | null;
  superseded_draft_ids?: number[];
  safety: InboxOutboundSafetyResult | null;
  issue?: OpsIssueDto | null;
  verdict?: 'draft' | 'classify_noise' | 'noop';
  classification?: 'marketing' | 'spam' | 'phishing' | null;
  classification_reason?: string | null;
  noop_reason?: string | null;
}> {
  const { job, runtime } = await resolveOwnedActiveJobLease(db, input);
  const now = new Date();
  const sanitizedLog =
    input.logTail !== undefined ? sanitizeAgentLogTail(input.logTail) : job.logTail;

  if (job.kind === 'fix_issue') {
    if (input.status === 'failed') {
      const errorMsg =
        sanitizeAgentLogTail(input.errorMessage ?? 'agent_job_failed')
          .trim()
          .slice(0, 500) || 'agent_job_failed';
      const [updated] = await db
        .update(agentJobs)
        .set({
          status: 'failed',
          errorMessage: errorMsg,
          logTail: sanitizedLog ?? null,
          leaseToken: null,
          leaseExpiresAt: null,
          leaseMaxExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentJobs.id, job.id),
            inArray(agentJobs.status, ['claimed', 'running']),
            eq(agentJobs.leaseToken, input.leaseToken),
          ),
        )
        .returning();
      if (!updated) {
        throw new AgentJobError(
          'job_already_finalized',
          409,
          'Agent job lease is no longer active.',
        );
      }
      return {
        job: serializeJobRow(updated, runtime.runtimeUid),
        draft: null,
        safety: null,
        issue: null,
      };
    }

    let validatedPrUrl: string | null = null;
    if (input.prUrl !== undefined && input.prUrl !== null && input.prUrl.trim() !== '') {
      const checked = validatePrUrl(input.prUrl);
      if (!checked.ok) {
        throw new AgentJobError('invalid_pr_url', 422, checked.error);
      }
      validatedPrUrl = checked.value;
    }

    const rawSummary = input.summary ?? input.investigationSummary ?? null;
    const redactedSummary =
      typeof rawSummary === 'string' && rawSummary.trim()
        ? sanitizeAgentLogTail(rawSummary).trim().slice(0, MAX_INVESTIGATION_SUMMARY_CHARS) || null
        : null;

    let foundIssueRow:
      | {
          issue: typeof opsIssues.$inferSelect;
          siteName: string;
          siteDomain: string;
          siteLogoUrl: string | null;
        }
      | undefined;
    let precomputedVerification: OpsIssueVerificationResult | null = null;
    if (job.issueId != null) {
      const [foundIssue] = await db
        .select({
          issue: opsIssues,
          siteName: sites.name,
          siteDomain: sites.domain,
          siteLogoUrl: siteProfiles.logoUrl,
        })
        .from(opsIssues)
        .innerJoin(sites, and(eq(sites.id, opsIssues.siteId), eq(sites.orgId, input.orgId)))
        .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
        .where(and(eq(opsIssues.id, job.issueId), eq(opsIssues.orgId, input.orgId)))
        .limit(1);
      foundIssueRow = foundIssue;
      if (
        foundIssueRow &&
        foundIssueRow.issue.status !== 'dismissed' &&
        foundIssueRow.issue.verificationMode === 'instant_probe'
      ) {
        precomputedVerification = await verifyOpsIssueNow(foundIssueRow.issue, {
          db,
          siteDomain: foundIssueRow.siteDomain,
          now,
        });
      }
    }

    const { completedJob, updatedIssueDto } = await db.transaction(async (tx) => {
      // Lock ops_issues before agent_jobs to match dispatchFixIssueJob lock ordering.
      let lockedIssue:
        | {
            issue: typeof opsIssues.$inferSelect;
            siteName: string;
            siteDomain: string;
            siteLogoUrl: string | null;
          }
        | undefined;
      if (job.issueId != null) {
        [lockedIssue] = await tx
          .select({
            issue: opsIssues,
            siteName: sites.name,
            siteDomain: sites.domain,
            siteLogoUrl: siteProfiles.logoUrl,
          })
          .from(opsIssues)
          .innerJoin(sites, and(eq(sites.id, opsIssues.siteId), eq(sites.orgId, input.orgId)))
          .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
          .where(and(eq(opsIssues.id, job.issueId), eq(opsIssues.orgId, input.orgId)))
          .for('update', { of: opsIssues })
          .limit(1);
      }

      const [completed] = await tx
        .update(agentJobs)
        .set({
          status: 'completed',
          resultPrUrl: validatedPrUrl,
          resultSummary: redactedSummary,
          logTail: sanitizedLog ?? null,
          leaseToken: null,
          leaseExpiresAt: null,
          leaseMaxExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentJobs.id, job.id),
            inArray(agentJobs.status, ['claimed', 'running']),
            eq(agentJobs.leaseToken, input.leaseToken),
          ),
        )
        .returning();

      if (!completed) {
        throw new AgentJobError(
          'job_already_finalized',
          409,
          'Agent job lease is no longer active.',
        );
      }

      let nextIssueDto: OpsIssueDto | null = null;
      if (lockedIssue) {
        if (lockedIssue.issue.status === 'resolved' || lockedIssue.issue.status === 'dismissed') {
          nextIssueDto = toOpsIssueDto(lockedIssue.issue, {
            name: lockedIssue.siteName,
            domain: lockedIssue.siteDomain,
            logoUrl: lockedIssue.siteLogoUrl ?? null,
          });
        } else {
          const subResult = await applyOpsIssueSubmission(
            tx,
            input.orgId,
            lockedIssue.issue,
            {
              name: lockedIssue.siteName,
              domain: lockedIssue.siteDomain,
              logoUrl: lockedIssue.siteLogoUrl ?? null,
            },
            {
              prUrl: validatedPrUrl ?? undefined,
              resolutionNote: redactedSummary ?? undefined,
              runVerify: precomputedVerification == null,
              precomputedVerification,
              claimedByType: 'agent_runtime',
              claimedByLabel: runtime.machineName,
              now,
            },
          );
          nextIssueDto = subResult.issue;
        }
      }

      return { completedJob: completed, updatedIssueDto: nextIssueDto };
    });

    return {
      job: serializeJobRow(completedJob, runtime.runtimeUid),
      draft: null,
      safety: null,
      issue: updatedIssueDto,
    };
  }

  if (job.threadId == null) {
    throw new AgentJobError('invalid_job_target', 409, 'draft_reply job is missing thread_id.');
  }
  const jobThreadId: number = job.threadId;

  if (input.status === 'failed') {
    const errorMsg =
      (input.errorMessage ?? 'agent_job_failed').trim().slice(0, 500) || 'agent_job_failed';
    const [updated] = await db
      .update(agentJobs)
      .set({
        status: 'failed',
        errorMessage: errorMsg,
        logTail: sanitizedLog ?? null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentJobs.id, job.id),
          inArray(agentJobs.status, ['claimed', 'running']),
          eq(agentJobs.leaseToken, input.leaseToken),
        ),
      )
      .returning();
    if (!updated) {
      throw new AgentJobError('job_already_finalized', 409, 'Agent job lease is no longer active.');
    }
    return {
      job: serializeJobRow(updated, runtime.runtimeUid),
      draft: null,
      safety: null,
    };
  }

  if (input.verdict === 'classify_noise') {
    if (!input.classification) {
      throw new AgentJobError(
        'classification_required',
        422,
        'classification is required when verdict is classify_noise.',
      );
    }
    const classification = input.classification;
    const classificationReason =
      typeof input.classificationReason === 'string' && input.classificationReason.trim()
        ? input.classificationReason.trim().slice(0, 240)
        : null;

    const [site] = await db
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(eq(sites.id, job.siteId), eq(sites.orgId, input.orgId)))
      .limit(1);
    if (!site) {
      throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
    }

    const boundSnapshotMessageId = parseLeaseSnapshotMessageId(input.leaseToken);
    const nextStatus = classification === 'marketing' ? 'closed' : 'spam';
    const siteHost = normalizeHost(site.domain);

    const txResult = await db.transaction(async (tx) => {
      const [thread] = await tx
        .select({
          id: inboxThreads.id,
          channel: inboxThreads.channel,
          status: inboxThreads.status,
          classificationReason: inboxThreads.classificationReason,
          humanTakeoverUntil: inboxThreads.humanTakeoverUntil,
          participantEmailsJson: inboxThreads.participantEmailsJson,
        })
        .from(inboxThreads)
        .where(and(eq(inboxThreads.id, jobThreadId), eq(inboxThreads.siteId, job.siteId)))
        .for('update')
        .limit(1);
      if (!thread) {
        throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
      }
      if (thread.channel !== 'email') {
        throw new AgentJobError(
          'noise_classification_not_allowed',
          422,
          'Only email threads may be classified as noise by an agent job.',
        );
      }

      const threadMessages = await tx
        .select({
          id: inboxMessages.id,
          direction: inboxMessages.direction,
          fromEmail: inboxMessages.fromEmail,
          channelMetaJson: inboxMessages.channelMetaJson,
        })
        .from(inboxMessages)
        .where(and(eq(inboxMessages.threadId, thread.id), eq(inboxMessages.siteId, job.siteId)))
        .orderBy(desc(inboxMessages.id));

      const latestMessageId = threadMessages[0]?.id ?? 0;
      if (boundSnapshotMessageId === null && input.lastSeenMessageId == null) {
        throw new AgentJobError(
          'thread_snapshot_version_required',
          409,
          'Job lease lacks a thread snapshot version; reclaim the job before classifying noise.',
        );
      }
      const staleReason =
        boundSnapshotMessageId !== null && latestMessageId !== boundSnapshotMessageId
          ? 'Thread received new messages since the agent job was claimed.'
          : input.lastSeenMessageId != null && latestMessageId !== input.lastSeenMessageId
            ? 'Thread received new messages since last_seen_message_id.'
            : null;
      if (staleReason) {
        await tx
          .update(agentJobs)
          .set({
            status: 'failed',
            errorMessage: 'thread_updated_since_claim',
            logTail: sanitizedLog ?? null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(agentJobs.id, job.id),
              inArray(agentJobs.status, ['claimed', 'running']),
              eq(agentJobs.leaseToken, input.leaseToken),
            ),
          );

        const snapshotCutoffId = boundSnapshotMessageId ?? input.lastSeenMessageId ?? 0;
        const threadEligible =
          thread.status !== 'spam' &&
          thread.status !== 'closed' &&
          !(thread.humanTakeoverUntil && thread.humanTakeoverUntil.getTime() > now.getTime());
        const eligibleFollowUp = threadEligible
          ? threadMessages.find(
              (m) =>
                m.id > snapshotCutoffId &&
                m.direction === 'inbound' &&
                !isMessageAutoDraftSuppressed(m.channelMetaJson),
            )
          : undefined;
        return {
          kind: 'stale_snapshot' as const,
          message: staleReason,
          requeueTriggerMessageId: eligibleFollowUp?.id ?? null,
        };
      }

      if (
        thread.status === 'spam' ||
        thread.status === 'closed' ||
        thread.classificationReason === 'reopened_by_operator' ||
        (thread.humanTakeoverUntil && thread.humanTakeoverUntil.getTime() > now.getTime())
      ) {
        await tx
          .update(agentJobs)
          .set({
            status: 'canceled',
            errorMessage: 'thread_resolved_by_human',
            logTail: sanitizedLog ?? null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(agentJobs.id, job.id),
              inArray(agentJobs.status, ['claimed', 'running']),
              eq(agentJobs.leaseToken, input.leaseToken),
            ),
          );
        return { kind: 'resolved_by_human' as const };
      }

      if (threadMessages.some((m) => m.direction === 'outbound')) {
        throw new AgentJobError(
          'noise_classification_not_allowed',
          422,
          'Threads with outbound replies cannot be classified as noise.',
        );
      }

      const participants = Array.isArray(thread.participantEmailsJson)
        ? thread.participantEmailsJson.filter((p): p is string => typeof p === 'string')
        : [];
      const externalEmails = new Set<string>();
      for (const msg of threadMessages) {
        if (msg.direction === 'inbound' && msg.fromEmail) {
          const email = parseEmailHeader(msg.fromEmail).email.trim().toLowerCase();
          if (email && email.includes('@')) externalEmails.add(email);
        }
      }
      for (const participant of participants) {
        const email = parseEmailHeader(participant).email.trim().toLowerCase();
        if (!email || !email.includes('@')) continue;
        const host = email.slice(email.lastIndexOf('@') + 1);
        if (
          (siteHost && hostMatchesDomain(host, siteHost)) ||
          hostMatchesDomain(host, 'arcops.cc')
        ) {
          continue;
        }
        externalEmails.add(email);
      }

      const externalList = [...externalEmails];
      if (externalList.some((email) => isProtectedInfrastructureSender(email, site.domain))) {
        throw new AgentJobError(
          'noise_classification_not_allowed',
          422,
          'Protected infrastructure or site-domain senders cannot be classified as noise.',
        );
      }
      if (await isKnownSiteCustomerEmail(tx, job.siteId, externalList)) {
        throw new AgentJobError(
          'noise_classification_not_allowed',
          422,
          'Known customer threads cannot be classified as noise.',
        );
      }

      await retireInboxThreadInTx(tx, {
        siteId: job.siteId,
        threadId: jobThreadId,
        status: nextStatus,
        now,
        classification,
        classificationReason,
        lockThread: false,
      });

      const [completedJob] = await tx
        .update(agentJobs)
        .set({
          status: 'completed',
          resultDraftId: null,
          leaseToken: null,
          leaseExpiresAt: null,
          logTail: sanitizedLog ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentJobs.id, job.id),
            inArray(agentJobs.status, ['claimed', 'running']),
            eq(agentJobs.leaseToken, input.leaseToken),
          ),
        )
        .returning();

      if (!completedJob) {
        throw new AgentJobError(
          'job_already_finalized',
          409,
          'Agent job lease is no longer active.',
        );
      }
      return { kind: 'completed' as const, completedJob };
    });

    if (txResult.kind === 'resolved_by_human') {
      throw new AgentJobError(
        'thread_resolved_by_human',
        409,
        'Thread was already resolved or taken over by a human operator.',
      );
    }
    if (txResult.kind === 'stale_snapshot') {
      if (txResult.requeueTriggerMessageId != null) {
        await maybeAutoEnqueueDraftReplyJob(db, {
          siteId: job.siteId,
          threadId: jobThreadId,
          triggerMessageId: txResult.requeueTriggerMessageId,
        }).catch(() => {});
      }
      throw new AgentJobError('thread_updated_since_claim', 409, txResult.message);
    }
    const updatedJob = txResult.completedJob;

    let unreadCount = 0;
    try {
      const unreadRows = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(inboxThreads)
        .where(
          and(
            eq(inboxThreads.siteId, job.siteId),
            eq(inboxThreads.unreadForOps, true),
            ne(inboxThreads.status, 'closed'),
            ne(inboxThreads.status, 'spam'),
          ),
        );
      unreadCount = Number(unreadRows?.[0]?.n ?? 0) || 0;
    } catch {
      unreadCount = 0;
    }
    publish(job.siteId, {
      type: 'thread_updated',
      siteId: job.siteId,
      threadId: jobThreadId,
      unreadCount,
    });

    return {
      job: serializeJobRow(updatedJob, runtime.runtimeUid),
      draft: null,
      safety: null,
      verdict: 'classify_noise',
      classification,
      classification_reason: classificationReason,
    };
  }

  if (input.verdict === 'noop') {
    const rawNoopReason =
      (typeof input.classificationReason === 'string' && input.classificationReason.trim()) ||
      (typeof input.investigationSummary === 'string' && input.investigationSummary.trim()) ||
      (typeof input.summary === 'string' && input.summary.trim()) ||
      'no_reply_needed';
    const noopReason =
      sanitizeAgentLogTail(rawNoopReason).trim().slice(0, 240) || 'no_reply_needed';
    const rawNoopSummary =
      input.investigationSummary ?? input.summary ?? input.classificationReason ?? null;
    const redactedNoopSummary =
      typeof rawNoopSummary === 'string' && rawNoopSummary.trim()
        ? sanitizeAgentLogTail(rawNoopSummary).trim().slice(0, MAX_INVESTIGATION_SUMMARY_CHARS) ||
          null
        : null;

    const [site] = await db
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(and(eq(sites.id, job.siteId), eq(sites.orgId, input.orgId)))
      .limit(1);
    if (!site) {
      throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
    }

    const boundSnapshotMessageId = parseLeaseSnapshotMessageId(input.leaseToken);

    const txResult = await db.transaction(async (tx) => {
      const [thread] = await tx
        .select({
          id: inboxThreads.id,
          status: inboxThreads.status,
          classificationReason: inboxThreads.classificationReason,
          humanTakeoverUntil: inboxThreads.humanTakeoverUntil,
        })
        .from(inboxThreads)
        .where(and(eq(inboxThreads.id, jobThreadId), eq(inboxThreads.siteId, job.siteId)))
        .for('update')
        .limit(1);
      if (!thread) {
        throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
      }

      const threadMessages = await tx
        .select({
          id: inboxMessages.id,
          direction: inboxMessages.direction,
          channelMetaJson: inboxMessages.channelMetaJson,
        })
        .from(inboxMessages)
        .where(and(eq(inboxMessages.threadId, thread.id), eq(inboxMessages.siteId, job.siteId)))
        .orderBy(desc(inboxMessages.id));

      const latestMessageId = threadMessages[0]?.id ?? 0;
      if (boundSnapshotMessageId === null && input.lastSeenMessageId == null) {
        throw new AgentJobError(
          'thread_snapshot_version_required',
          409,
          'Job lease lacks a thread snapshot version; reclaim the job before completing as noop.',
        );
      }
      const staleReason =
        boundSnapshotMessageId !== null && latestMessageId !== boundSnapshotMessageId
          ? 'Thread received new messages since the agent job was claimed.'
          : input.lastSeenMessageId != null && latestMessageId !== input.lastSeenMessageId
            ? 'Thread received new messages since last_seen_message_id.'
            : null;
      if (staleReason) {
        await tx
          .update(agentJobs)
          .set({
            status: 'failed',
            errorMessage: 'thread_updated_since_claim',
            logTail: sanitizedLog ?? null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(agentJobs.id, job.id),
              inArray(agentJobs.status, ['claimed', 'running']),
              eq(agentJobs.leaseToken, input.leaseToken),
            ),
          );

        const snapshotCutoffId = boundSnapshotMessageId ?? input.lastSeenMessageId ?? 0;
        const threadEligible =
          thread.status !== 'spam' &&
          thread.status !== 'closed' &&
          !(thread.humanTakeoverUntil && thread.humanTakeoverUntil.getTime() > now.getTime());
        const eligibleFollowUp = threadEligible
          ? threadMessages.find(
              (m) =>
                m.id > snapshotCutoffId &&
                m.direction === 'inbound' &&
                !isMessageAutoDraftSuppressed(m.channelMetaJson),
            )
          : undefined;
        return {
          kind: 'stale_snapshot' as const,
          message: staleReason,
          requeueTriggerMessageId: eligibleFollowUp?.id ?? null,
        };
      }

      if (
        thread.status === 'spam' ||
        thread.status === 'closed' ||
        thread.classificationReason === 'reopened_by_operator' ||
        (thread.humanTakeoverUntil && thread.humanTakeoverUntil.getTime() > now.getTime())
      ) {
        await tx
          .update(agentJobs)
          .set({
            status: 'canceled',
            errorMessage: 'thread_resolved_by_human',
            logTail: sanitizedLog ?? null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(agentJobs.id, job.id),
              inArray(agentJobs.status, ['claimed', 'running']),
              eq(agentJobs.leaseToken, input.leaseToken),
            ),
          );
        return { kind: 'resolved_by_human' as const };
      }

      const supersededDraftIds = await supersedeUnapprovedAgentDraftsInTx(tx, {
        siteId: job.siteId,
        threadId: jobThreadId,
        now,
      });

      await tx
        .update(inboxThreads)
        .set({ unreadForOps: false })
        .where(and(eq(inboxThreads.id, jobThreadId), eq(inboxThreads.siteId, job.siteId)));

      const [completedJob] = await tx
        .update(agentJobs)
        .set({
          status: 'completed',
          resultDraftId: null,
          resultSummary: redactedNoopSummary,
          leaseToken: null,
          leaseExpiresAt: null,
          logTail: sanitizedLog ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentJobs.id, job.id),
            inArray(agentJobs.status, ['claimed', 'running']),
            eq(agentJobs.leaseToken, input.leaseToken),
          ),
        )
        .returning();

      if (!completedJob) {
        throw new AgentJobError(
          'job_already_finalized',
          409,
          'Agent job lease is no longer active.',
        );
      }
      return { kind: 'completed' as const, completedJob, supersededDraftIds };
    });

    if (txResult.kind === 'resolved_by_human') {
      throw new AgentJobError(
        'thread_resolved_by_human',
        409,
        'Thread was already resolved or taken over by a human operator.',
      );
    }
    if (txResult.kind === 'stale_snapshot') {
      if (txResult.requeueTriggerMessageId != null) {
        await maybeAutoEnqueueDraftReplyJob(db, {
          siteId: job.siteId,
          threadId: jobThreadId,
          triggerMessageId: txResult.requeueTriggerMessageId,
        }).catch(() => {});
      }
      throw new AgentJobError('thread_updated_since_claim', 409, txResult.message);
    }

    let unreadCount = 0;
    try {
      const unreadRows = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(inboxThreads)
        .where(
          and(
            eq(inboxThreads.siteId, job.siteId),
            eq(inboxThreads.unreadForOps, true),
            ne(inboxThreads.status, 'closed'),
            ne(inboxThreads.status, 'spam'),
          ),
        );
      unreadCount = Number(unreadRows?.[0]?.n ?? 0) || 0;
    } catch {
      unreadCount = 0;
    }
    publish(job.siteId, {
      type: 'thread_updated',
      siteId: job.siteId,
      threadId: jobThreadId,
      unreadCount,
    });

    return {
      job: serializeJobRow(txResult.completedJob, runtime.runtimeUid),
      draft: null,
      safety: null,
      superseded_draft_ids: txResult.supersededDraftIds,
      verdict: 'noop',
      noop_reason: noopReason,
    };
  }

  const bodyText = typeof input.bodyText === 'string' ? input.bodyText.trim() : '';
  if (!bodyText) {
    throw new AgentJobError(
      'body_text_required',
      422,
      'body_text is required to complete a draft job.',
    );
  }
  if (bodyText.length > MAX_AGENT_BODY_TEXT_CHARS) {
    throw new AgentJobError(
      'body_text_too_large',
      422,
      `body_text exceeds ${MAX_AGENT_BODY_TEXT_CHARS} characters.`,
    );
  }
  const bodyHtml =
    typeof input.bodyHtml === 'string' && input.bodyHtml.trim() ? input.bodyHtml.trim() : null;
  if (bodyHtml && bodyHtml.length > MAX_AGENT_BODY_HTML_CHARS) {
    throw new AgentJobError(
      'body_html_too_large',
      422,
      `body_html exceeds ${MAX_AGENT_BODY_HTML_CHARS} characters.`,
    );
  }
  const summary =
    typeof input.investigationSummary === 'string' && input.investigationSummary.trim()
      ? input.investigationSummary.trim().slice(0, MAX_INVESTIGATION_SUMMARY_CHARS)
      : null;

  const [site] = await db
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, job.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  const [thread] = await db
    .select({
      id: inboxThreads.id,
      channel: inboxThreads.channel,
      visibility: inboxThreads.visibility,
      subject: inboxThreads.subject,
      participantEmailsJson: inboxThreads.participantEmailsJson,
      tgBotId: inboxThreads.tgBotId,
      tgUserId: inboxThreads.tgUserId,
      tgUsername: inboxThreads.tgUsername,
    })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, jobThreadId), eq(inboxThreads.siteId, job.siteId)))
    .limit(1);
  if (!site || !thread) {
    throw new AgentJobError('thread_not_found', 404, 'Inbox thread not found.');
  }

  const tgSafetyCtx =
    thread.channel === 'telegram'
      ? await resolveTelegramThreadSafetyContext(db, {
          siteId: job.siteId,
          threadId: job.threadId,
          tgBotId: thread.tgBotId ?? null,
          tgUsername: thread.tgUsername ?? null,
        })
      : null;

  const siteForbiddenTerms = await resolveSiteForbiddenTerms(
    db,
    job.siteId,
    tgSafetyCtx?.forbiddenTerms,
  );

  const safety = checkAgentDraftSafety({
    bodyText,
    bodyHtml,
    channel: (thread.channel as InboxChannel) ?? 'email',
    visibility: (thread.visibility as InboxVisibility) ?? 'private',
    siteDomain: site.domain,
    tgUsername: thread.tgUsername,
    allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
    forbiddenTerms: siteForbiddenTerms,
  });

  const storedBodyText = summary ? formatMikaDraftEnvelope(summary, bodyText) : bodyText;

  const result = await db.transaction(async (tx) => {
    // Acquire inbox_threads lock unconditionally before mutating inbox_drafts so
    // every concurrent draft-mutating transaction uses the canonical
    // inbox_threads -> inbox_drafts lock order.
    const [lockedThread] = await tx
      .select({
        status: inboxThreads.status,
        humanTakeoverUntil: inboxThreads.humanTakeoverUntil,
      })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, jobThreadId), eq(inboxThreads.siteId, job.siteId)))
      .for('update')
      .limit(1);
    if (job.triggerMessageId != null && !job.manualOverride) {
      const [triggerMsg] = await tx
        .select({
          id: inboxMessages.id,
          direction: inboxMessages.direction,
          channelMetaJson: inboxMessages.channelMetaJson,
        })
        .from(inboxMessages)
        .where(
          and(
            eq(inboxMessages.id, job.triggerMessageId),
            eq(inboxMessages.threadId, jobThreadId),
            eq(inboxMessages.siteId, job.siteId),
          ),
        )
        .limit(1);
      const triggerEligible = Boolean(
        lockedThread &&
        lockedThread.status !== 'spam' &&
        lockedThread.status !== 'closed' &&
        !(
          lockedThread.humanTakeoverUntil &&
          lockedThread.humanTakeoverUntil.getTime() > now.getTime()
        ) &&
        triggerMsg &&
        triggerMsg.direction === 'inbound' &&
        !isMessageAutoDraftSuppressed(triggerMsg.channelMetaJson),
      );
      if (!triggerEligible) {
        await tx
          .update(agentJobs)
          .set({
            status: 'canceled',
            errorMessage: 'trigger_message_ineligible',
            leaseToken: null,
            leaseExpiresAt: null,
            logTail: sanitizedLog ?? null,
            updatedAt: now,
          })
          .where(
            and(
              eq(agentJobs.id, job.id),
              inArray(agentJobs.status, ['claimed', 'running']),
              eq(agentJobs.leaseToken, input.leaseToken),
            ),
          );
        return { kind: 'canceled_ineligible' as const };
      }
    }

    const supersededDraftIds = await supersedeUnapprovedAgentDraftsInTx(tx, {
      siteId: job.siteId,
      threadId: jobThreadId,
      now,
    });

    const [insertedDraft] = await tx
      .insert(inboxDrafts)
      .values({
        siteId: job.siteId,
        threadId: jobThreadId,
        authorUserId: null,
        bodyText: storedBodyText,
        bodyHtml,
        approvalStatus: 'pending_approval',
        source: 'agent_daemon',
        safetyFlagsJson: safety.safetyFlags,
      })
      .returning({
        id: inboxDrafts.id,
        siteId: inboxDrafts.siteId,
        threadId: inboxDrafts.threadId,
        approvalStatus: inboxDrafts.approvalStatus,
        source: inboxDrafts.source,
        safetyFlagsJson: inboxDrafts.safetyFlagsJson,
      });

    const [updatedJob] = await tx
      .update(agentJobs)
      .set({
        status: 'completed',
        resultDraftId: insertedDraft!.id,
        leaseToken: null,
        leaseExpiresAt: null,
        logTail: sanitizedLog ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentJobs.id, job.id),
          inArray(agentJobs.status, ['claimed', 'running']),
          eq(agentJobs.leaseToken, input.leaseToken),
        ),
      )
      .returning();

    if (!updatedJob) {
      throw new AgentJobError('job_already_finalized', 409, 'Agent job lease is no longer active.');
    }

    return {
      kind: 'completed' as const,
      insertedDraft: insertedDraft!,
      updatedJob,
      supersededDraftIds,
    };
  });

  if (result.kind === 'canceled_ineligible') {
    throw new AgentJobError(
      'trigger_message_ineligible',
      409,
      'Auto-draft trigger message or thread is no longer eligible.',
    );
  }

  const emitFn = deps.emitEventFn ?? emitEvent;
  const participants = Array.isArray(thread.participantEmailsJson)
    ? thread.participantEmailsJson.filter(
        (v): v is string => typeof v === 'string' && v.trim() !== '',
      )
    : [];
  const channel = (thread.channel as InboxChannel) ?? 'email';
  const visibility = (thread.visibility as InboxVisibility) ?? 'private';
  const senderHandle =
    channel === 'telegram'
      ? thread.tgUsername
        ? `@${thread.tgUsername.replace(/^@+/, '')}`
        : thread.tgUserId != null
          ? `tg:${thread.tgUserId}`
          : 'Telegram user'
      : '';
  const fromEmail = channel === 'telegram' ? '' : (participants[0] ?? '');

  const draftPreview =
    safety.safetyFlags.length > 0
      ? '[Preview withheld due to safety flags — review in Arcops]'
      : bodyText.slice(0, 800);

  try {
    await emitFn({
      orgId: input.orgId,
      siteId: job.siteId,
      type: 'inbox.draft.ready',
      data: {
        threadId: jobThreadId,
        draftId: result.insertedDraft.id,
        jobUid: result.updatedJob.jobUid,
        channel,
        visibility,
        fromEmail,
        senderHandle,
        subject: thread.subject ?? '',
        draftPreview,
        safetyFlags: safety.safetyFlags,
      },
    });
  } catch (err) {
    console.error(
      `[agent-jobs] emit inbox.draft.ready failed site=${job.siteId} thread=${job.threadId}: ${(err as Error).message}`,
    );
  }

  return {
    job: serializeJobRow(result.updatedJob, runtime.runtimeUid),
    draft: {
      id: result.insertedDraft.id,
      site_id: result.insertedDraft.siteId,
      thread_id: result.insertedDraft.threadId,
      approval_status: result.insertedDraft.approvalStatus,
      source: result.insertedDraft.source,
      safety_flags: Array.isArray(result.insertedDraft.safetyFlagsJson)
        ? result.insertedDraft.safetyFlagsJson
        : safety.safetyFlags,
    },
    superseded_draft_ids: result.supersededDraftIds,
    safety,
  };
}

const AGENT_ATTACHMENT_ID_RE = /^(email|tg)-(\d+)-(\d+)$/;

async function readBoundedStream(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
      throw new AgentJobError(
        'attachment_too_large',
        413,
        `Attachment exceeds ${maxBytes} byte limit.`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function downloadAgentJobAttachment(
  db: typeof systemDb,
  input: {
    orgId: string;
    jobUid: string;
    attachmentId: string;
    runtimeUid: string;
    leaseToken: string;
    siteConstraint?: number | null;
    siteConstraints?: readonly number[] | null;
    apiKeyCreatedByUserId?: string | null;
  },
  deps: {
    getAttachmentStreamFn?: typeof getAttachmentStream;
    downloadTelegramFileFn?: typeof downloadTelegramFile;
  } = {},
): Promise<{
  bytes: Buffer;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  filename: string;
}> {
  const match = input.attachmentId.trim().match(AGENT_ATTACHMENT_ID_RE);
  if (!match) {
    throw new AgentJobError('invalid_attachment_id', 400, 'Invalid attachment id.');
  }
  const source = match[1] as 'email' | 'telegram';
  const messageId = Number(match[2]);
  const idx = Number(match[3]);
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(idx) || idx < 0) {
    throw new AgentJobError('invalid_attachment_id', 400, 'Invalid attachment id.');
  }

  const { job } = await resolveOwnedActiveJobLease(db, {
    orgId: input.orgId,
    jobUid: input.jobUid,
    runtimeUid: input.runtimeUid,
    leaseToken: input.leaseToken,
    siteConstraint: input.siteConstraint,
    siteConstraints: input.siteConstraints,
    apiKeyCreatedByUserId: input.apiKeyCreatedByUserId,
  });

  if (job.kind === 'fix_issue' || job.threadId == null) {
    throw new AgentJobError(
      'attachment_not_found',
      404,
      'Issue coding jobs do not expose inbox attachments.',
    );
  }
  const jobThreadId = job.threadId;

  const snapshotCap = job.coveredMessageId ?? parseLeaseSnapshotMessageId(input.leaseToken);
  if (snapshotCap !== null && messageId > snapshotCap) {
    throw new AgentJobError(
      'attachment_not_found',
      404,
      'Attachment message is outside the claimed job snapshot.',
    );
  }

  const [msg] = await db
    .select({
      id: inboxMessages.id,
      attachmentsJson: inboxMessages.attachmentsJson,
      channelMetaJson: inboxMessages.channelMetaJson,
    })
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.id, messageId),
        eq(inboxMessages.threadId, jobThreadId),
        eq(inboxMessages.siteId, job.siteId),
      ),
    )
    .limit(1);
  if (!msg) {
    throw new AgentJobError('attachment_not_found', 404, 'Inbox message not found for job.');
  }

  let bytes: Buffer;
  let filename: string;

  if (source === 'email') {
    const list = Array.isArray(msg.attachmentsJson) ? msg.attachmentsJson : [];
    const rawAtt = list[idx];
    if (!rawAtt || typeof rawAtt !== 'object') {
      throw new AgentJobError('attachment_not_found', 404, 'Attachment not found.');
    }
    const att = rawAtt as Record<string, unknown>;
    const rawName =
      typeof att.filename === 'string' && att.filename.trim() ? att.filename.trim() : null;
    const rawMime = typeof att.content_type === 'string' ? att.content_type : null;
    const mime = normalizeImageMime(rawMime, rawName, null);
    if (!mime || !SAFE_AGENT_IMAGE_MIME_TYPES.has(mime)) {
      throw new AgentJobError(
        'unsupported_media_type',
        415,
        'Only safe raster image attachments (PNG, JPEG, WEBP, GIF) are downloadable.',
      );
    }
    if (att.attachment_error === 'oversized') {
      throw new AgentJobError('attachment_too_large', 413, 'Attachment exceeds size limit.');
    }
    if (att.attachment_error || typeof att.storage_key !== 'string' || !att.storage_key.trim()) {
      throw new AgentJobError('attachment_unavailable', 404, 'Attachment content is unavailable.');
    }
    if (typeof att.size === 'number' && att.size > MAX_AGENT_ATTACHMENT_BYTES) {
      throw new AgentJobError(
        'attachment_too_large',
        413,
        `Attachment exceeds ${MAX_AGENT_ATTACHMENT_BYTES} byte limit.`,
      );
    }
    const streamFn = deps.getAttachmentStreamFn ?? getAttachmentStream;
    try {
      const stream = await streamFn(att.storage_key.trim());
      bytes = await readBoundedStream(stream, MAX_AGENT_ATTACHMENT_BYTES);
    } catch (err) {
      if (err instanceof AgentJobError) throw err;
      throw new AgentJobError(
        'upstream_fetch_failed',
        502,
        'Failed to read attachment from storage.',
      );
    }
    filename = safeFilename(rawName, `attachment-${messageId}-${idx}`);
  } else {
    const tgMeta =
      msg.channelMetaJson && typeof msg.channelMetaJson === 'object'
        ? (msg.channelMetaJson as { tg_attachments?: unknown }).tg_attachments
        : null;
    const list = Array.isArray(tgMeta) ? tgMeta : [];
    const rawAtt = list[idx];
    if (!rawAtt || typeof rawAtt !== 'object') {
      throw new AgentJobError('attachment_not_found', 404, 'Attachment not found.');
    }
    const att = rawAtt as Partial<TelegramInboundAttachment>;
    const rawName =
      typeof att.fileName === 'string' && att.fileName.trim() ? att.fileName.trim() : null;
    const mime = normalizeImageMime(att.mimeType ?? null, rawName, att.kind ?? null);
    const isImage = Boolean(
      (att.kind === 'photo' || att.kind === 'document' || att.kind === 'animation') &&
      mime &&
      SAFE_AGENT_IMAGE_MIME_TYPES.has(mime),
    );
    if (!isImage) {
      throw new AgentJobError(
        'unsupported_media_type',
        415,
        'Only safe raster image attachments (PNG, JPEG, WEBP, GIF) are downloadable.',
      );
    }
    if (typeof att.fileId !== 'string' || !att.fileId.trim()) {
      throw new AgentJobError('attachment_unavailable', 404, 'Telegram file_id is unavailable.');
    }
    if (typeof att.fileSize === 'number' && att.fileSize > MAX_AGENT_ATTACHMENT_BYTES) {
      throw new AgentJobError(
        'attachment_too_large',
        413,
        `Attachment exceeds ${MAX_AGENT_ATTACHMENT_BYTES} byte limit.`,
      );
    }

    const botToken = await resolveTelegramBotTokenForThread(db, {
      siteId: job.siteId,
      threadId: jobThreadId,
    });
    if (!botToken) {
      throw new AgentJobError(
        'attachment_unavailable',
        404,
        'Telegram bot token is unavailable for this thread.',
      );
    }

    const downloadFn = deps.downloadTelegramFileFn ?? downloadTelegramFile;
    try {
      const downloaded = await downloadFn(botToken, att.fileId.trim(), {
        maxBytes: MAX_AGENT_ATTACHMENT_BYTES,
      });
      bytes = downloaded.bytes;
      const extFromPath = downloaded.filePath.includes('.')
        ? downloaded.filePath.slice(downloaded.filePath.lastIndexOf('.'))
        : '.jpg';
      filename = safeFilename(rawName, `tg-${messageId}-${idx}${extFromPath}`);
    } catch (err) {
      if (err instanceof Error && err.message === 'attachment_too_large') {
        throw new AgentJobError(
          'attachment_too_large',
          413,
          `Attachment exceeds ${MAX_AGENT_ATTACHMENT_BYTES} byte limit.`,
        );
      }
      if (err instanceof TelegramApiError && err.httpStatus === 404) {
        throw new AgentJobError('attachment_unavailable', 404, 'Telegram attachment not found.');
      }
      throw new AgentJobError('upstream_fetch_failed', 502, 'Failed to fetch Telegram attachment.');
    }
  }

  const sniffed = sniffRasterImageMime(bytes);
  if (!sniffed) {
    throw new AgentJobError(
      'unsupported_media_type',
      415,
      'Attachment bytes did not match a safe raster image format (PNG, JPEG, WEBP, GIF).',
    );
  }
  return {
    bytes,
    contentType: sniffed,
    filename,
  };
}
