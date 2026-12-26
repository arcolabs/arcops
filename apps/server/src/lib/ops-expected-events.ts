// src/lib/ops-expected-events.ts
//
// Arcops v2 expected events ("该发生的事没发生"): silence-failure alarms for the
// live v2 customer-operations pipeline.
//
// Five read-only deterministic checks:
//   agent_runtime_offline   an org with active runtime(s) has queued draft jobs
//                           waiting > 2 min while no runtime heartbeated in 10 min
//   agent_job_stuck         a draft job queued > 15 min (not already covered by
//                           agent_runtime_offline) or claimed/running > 10 min
//                           past lease expiry
//   telegram_bot_error      an unarchived site's bot is in 'error' or an active
//                           bot holds a non-empty last_error
//   inbox_delivery_failed   outbound inbox deliveries failed/unknown/provider-bounced
//                           in last 24 h or queued/sending past thresholds
//   feature_grant_expiring  open workspace feature grants lapsed (P0) or
//                           expiring within 14 days (P1)
//
// Each check is one read-only SQL query plus a pure classifier over the
// returned rows (unit-tested in ops-expected-events.test.ts; SQL pinned by
// ops-expected-events.pg.test.ts). Cron runs every 15 min in src/server/cron.ts
// under OPS_EXPECTED_EVENTS_ENABLED=1 and alerts through sendOpsAlert
// (ops-alerts.ts), which deduplicates per code+site(+scopeKey) for 6 h.

import { sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  featureKillSwitchOn,
  isFeatureKey,
  productionFeatureDefaultEnabled,
  selfHostedFeatureDefaultEnabled,
} from '@/lib/features/contracts';
import { sendOpsAlert, type OpsAlertInput } from '@/lib/ops-alerts';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const AGENT_RUNTIME_OFFLINE_MS = 10 * MINUTE_MS;
export const AGENT_RUNTIME_QUEUED_GRACE_MS = 2 * MINUTE_MS;

export const AGENT_JOB_QUEUED_STUCK_MS = 15 * MINUTE_MS;
export const AGENT_JOB_LEASE_STUCK_MS = 10 * MINUTE_MS;

export const INBOX_DELIVERY_QUEUED_STUCK_MS = 10 * MINUTE_MS;
export const INBOX_DELIVERY_ACCEPTED_STUCK_MS = 15 * MINUTE_MS;
export const INBOX_DELIVERY_LEASE_STUCK_MS = 5 * MINUTE_MS;
export const INBOX_DELIVERY_FAILED_WINDOW_MS = DAY_MS;

export const FEATURE_GRANT_WARN_DAYS = 14;
export const FEATURE_GRANT_WARN_MS = FEATURE_GRANT_WARN_DAYS * DAY_MS;

export type ExpectedEventHit = Omit<OpsAlertInput, 'siteId' | 'detail'> & {
  siteId: number | null;
  detail: Record<string, unknown>;
};

type Executor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] })?.rows ?? [])) as T[];
}

function toMs(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function ageMs(from: string | Date | null | undefined, now: Date): number | null {
  const t = toMs(from);
  return t === null ? null : now.getTime() - t;
}

function toInt(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export function sanitizeTelegramError(raw: string | null | undefined): string {
  const trimmed = (raw ?? '')
    .trim()
    .replace(/\bbot\d+:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '[REDACTED_BOT_TOKEN]');
  if (!trimmed) return 'unknown';
  return trimmed.length > 180 ? `${trimmed.slice(0, 179)}…` : trimmed;
}

// ── 1. agent_runtime_offline ────────────────────────────────────────────────

export type AgentRuntimeOfflineCandidateRow = {
  org_id: string;
  org_slug: string;
  latest_heartbeat_at: string | Date | null;
  has_online_runtime: boolean;
  queued_jobs: number | string;
  oldest_queued_at: string | Date | null;
  sample_site_id: number | string;
};

function collectAgentRuntimeOfflineMatches(
  candidates: AgentRuntimeOfflineCandidateRow[],
  now: Date,
): { hits: ExpectedEventHit[]; offlineOrgIds: Set<string> } {
  const hits: ExpectedEventHit[] = [];
  const offlineOrgIds = new Set<string>();

  for (const r of candidates) {
    if (r.has_online_runtime) continue;
    const queuedJobs = toInt(r.queued_jobs);
    if (queuedJobs <= 0) continue;

    const oldestQueuedMs = ageMs(r.oldest_queued_at, now);
    if (oldestQueuedMs === null || oldestQueuedMs <= AGENT_RUNTIME_QUEUED_GRACE_MS) continue;

    const offlineMs = ageMs(r.latest_heartbeat_at, now);
    if (offlineMs !== null && offlineMs <= AGENT_RUNTIME_OFFLINE_MS) continue;

    offlineOrgIds.add(r.org_id);
    const offlineMinutes = offlineMs !== null ? Math.floor(offlineMs / MINUTE_MS) : null;
    const oldestQueuedMinutes = Math.floor(oldestQueuedMs / MINUTE_MS);

    hits.push({
      code: 'agent_runtime_offline',
      siteId: null,
      scopeKey: `org:${r.org_slug}`,
      severity: 'p1',
      title: `${r.org_slug}: local agent daemon offline with ${queuedJobs} queued job(s)`,
      detail: {
        org_slug: r.org_slug,
        queued_jobs: queuedJobs,
        offline_minutes: offlineMinutes,
        oldest_queued_minutes: oldestQueuedMinutes,
        sample_site_id: toInt(r.sample_site_id),
      },
    });
  }

  return { hits, offlineOrgIds };
}

export function classifyAgentRuntimeOffline(
  candidates: AgentRuntimeOfflineCandidateRow[],
  now: Date,
): ExpectedEventHit[] {
  return collectAgentRuntimeOfflineMatches(candidates, now).hits;
}

// ── 2. agent_job_stuck ──────────────────────────────────────────────────────

export type AgentJobStuckCandidateRow = {
  id: number;
  job_uid: string;
  org_id: string;
  site_id: number;
  site_domain: string;
  kind: string;
  thread_id: number;
  status: string;
  error_message?: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  lease_expires_at: string | Date | null;
};

export function classifyAgentJobStuck(
  candidates: AgentJobStuckCandidateRow[],
  now: Date,
  opts?: { skipQueuedOrgIds?: ReadonlySet<string> },
): ExpectedEventHit[] {
  const bySite = new Map<
    number,
    { row: AgentJobStuckCandidateRow; stuckMs: number; count: number }
  >();

  for (const r of candidates) {
    let stuckMs: number | null = null;
    let limitMs: number;

    if (r.status === 'queued') {
      if (opts?.skipQueuedOrgIds?.has(r.org_id)) continue;
      stuckMs = ageMs(r.created_at, now);
      limitMs = AGENT_JOB_QUEUED_STUCK_MS;
    } else if (r.status === 'claimed' || r.status === 'running') {
      if (r.lease_expires_at != null) {
        stuckMs = ageMs(r.lease_expires_at, now);
        limitMs = AGENT_JOB_LEASE_STUCK_MS;
      } else {
        stuckMs = ageMs(r.updated_at, now);
        limitMs = AGENT_JOB_QUEUED_STUCK_MS;
      }
    } else if (r.status === 'failed' && r.error_message === 'lease_expired') {
      const failAge = ageMs(r.updated_at, now);
      if (failAge === null || failAge > DAY_MS) continue;
      stuckMs = failAge;
      limitMs = AGENT_JOB_LEASE_STUCK_MS;
    } else {
      continue;
    }

    if (stuckMs === null || stuckMs <= limitMs) continue;

    const existing = bySite.get(r.site_id);
    if (!existing) {
      bySite.set(r.site_id, { row: r, stuckMs, count: 1 });
    } else {
      existing.count += 1;
      if (stuckMs > existing.stuckMs) {
        existing.row = r;
        existing.stuckMs = stuckMs;
      }
    }
  }

  const hits: ExpectedEventHit[] = [];
  for (const [siteId, entry] of bySite) {
    const oldest = entry.row;
    const stuckMinutes = Math.floor(entry.stuckMs / MINUTE_MS);
    hits.push({
      code: 'agent_job_stuck',
      siteId,
      severity: 'p1',
      title: `${oldest.site_domain}: ${entry.count} draft job(s) stuck (${oldest.status} ${stuckMinutes}m)`,
      detail: {
        domain: oldest.site_domain,
        stuck_count: entry.count,
        oldest_job_id: oldest.id,
        oldest_job_uid: oldest.job_uid,
        status: oldest.status,
        thread_id: oldest.thread_id,
        stuck_minutes: stuckMinutes,
      },
    });
  }
  return hits;
}

// ── 3. telegram_bot_error ───────────────────────────────────────────────────

export type TelegramBotErrorCandidateRow = {
  bot_id: number;
  site_id: number;
  site_domain: string;
  bot_username: string | null;
  ingest_mode: string;
  status: string;
  last_error: string | null;
  updated_at: string | Date;
};

export function classifyTelegramBotError(
  candidates: TelegramBotErrorCandidateRow[],
): ExpectedEventHit[] {
  const hits: ExpectedEventHit[] = [];

  for (const r of candidates) {
    const hasErrorText = (r.last_error ?? '').trim().length > 0;
    const unhealthy = r.status === 'error' || (r.status === 'active' && hasErrorText);
    if (!unhealthy) continue;

    const botLabel = r.bot_username ? `@${r.bot_username}` : `#${r.bot_id}`;
    hits.push({
      code: 'telegram_bot_error',
      siteId: r.site_id,
      scopeKey: `bot:${r.bot_id}`,
      severity: 'p1',
      title: `${r.site_domain}: Telegram bot ${botLabel} ${r.status === 'error' ? 'in error state' : 'failing'}`,
      detail: {
        domain: r.site_domain,
        bot_id: r.bot_id,
        bot_username: r.bot_username,
        ingest_mode: r.ingest_mode,
        status: r.status,
        last_error: sanitizeTelegramError(r.last_error),
      },
    });
  }

  return hits;
}

// ── 4. inbox_delivery_failed ────────────────────────────────────────────────

export type InboxDeliveryFailedCandidateRow = {
  id: number;
  delivery_uid: string;
  site_id: number;
  site_domain: string;
  thread_id: number;
  provider: string;
  status: string;
  attempt_count: number;
  available_at: string | Date;
  accepted_at: string | Date;
  lease_expires_at: string | Date | null;
  failed_at: string | Date | null;
  provider_event_status?: string | null;
  provider_event_at?: string | Date | null;
  updated_at: string | Date;
  last_error_code: string | null;
};

export function classifyInboxDeliveryFailed(
  candidates: InboxDeliveryFailedCandidateRow[],
  now: Date,
): ExpectedEventHit[] {
  const bySite = new Map<
    number,
    {
      domain: string;
      affectedCount: number;
      failedCount: number;
      unknownCount: number;
      stuckCount: number;
      oldest: InboxDeliveryFailedCandidateRow;
      oldestAcceptedMs: number;
    }
  >();

  for (const r of candidates) {
    let affected = false;
    let bucket: 'failed' | 'unknown' | 'stuck' | null = null;

    if (r.status === 'failed' || r.status === 'unknown') {
      const failedAge = ageMs(r.failed_at, now);
      if (failedAge !== null && failedAge <= INBOX_DELIVERY_FAILED_WINDOW_MS) {
        affected = true;
        bucket = r.status;
      }
    } else if (
      r.status === 'sent' &&
      (r.provider_event_status === 'bounced' ||
        r.provider_event_status === 'failed' ||
        r.provider_event_status === 'complained')
    ) {
      const evAge = ageMs(r.provider_event_at ?? r.updated_at, now);
      if (evAge !== null && evAge <= INBOX_DELIVERY_FAILED_WINDOW_MS) {
        affected = true;
        bucket = 'failed';
      }
    } else if (r.status === 'queued') {
      const availableAge = ageMs(r.available_at, now);
      const acceptedAge = ageMs(r.accepted_at, now);
      if (
        (availableAge !== null && availableAge > INBOX_DELIVERY_QUEUED_STUCK_MS) ||
        (acceptedAge !== null && acceptedAge > INBOX_DELIVERY_ACCEPTED_STUCK_MS)
      ) {
        affected = true;
        bucket = 'stuck';
      }
    } else if (r.status === 'sending') {
      const overdue =
        r.lease_expires_at != null
          ? (ageMs(r.lease_expires_at, now) ?? -1) > INBOX_DELIVERY_LEASE_STUCK_MS
          : (ageMs(r.updated_at, now) ?? -1) > INBOX_DELIVERY_ACCEPTED_STUCK_MS;
      if (overdue) {
        affected = true;
        bucket = 'stuck';
      }
    }

    if (!affected || !bucket) continue;

    const acceptedMs = toMs(r.accepted_at) ?? now.getTime();
    let entry = bySite.get(r.site_id);
    if (!entry) {
      entry = {
        domain: r.site_domain,
        affectedCount: 0,
        failedCount: 0,
        unknownCount: 0,
        stuckCount: 0,
        oldest: r,
        oldestAcceptedMs: acceptedMs,
      };
      bySite.set(r.site_id, entry);
    }

    entry.affectedCount += 1;
    if (bucket === 'failed') entry.failedCount += 1;
    else if (bucket === 'unknown') entry.unknownCount += 1;
    else entry.stuckCount += 1;

    if (acceptedMs < entry.oldestAcceptedMs) {
      entry.oldest = r;
      entry.oldestAcceptedMs = acceptedMs;
    }
  }

  const hits: ExpectedEventHit[] = [];
  for (const [siteId, entry] of bySite) {
    hits.push({
      code: 'inbox_delivery_failed',
      siteId,
      severity: 'p1',
      title: `${entry.domain}: ${entry.affectedCount} outbound inbox delivery issue(s)`,
      detail: {
        domain: entry.domain,
        affected_count: entry.affectedCount,
        failed_count: entry.failedCount,
        unknown_count: entry.unknownCount,
        stuck_count: entry.stuckCount,
        oldest_delivery_uid: entry.oldest.delivery_uid,
        provider: entry.oldest.provider,
        last_error_code: entry.oldest.last_error_code,
      },
    });
  }
  return hits;
}

// ── 5. feature_grant_expiring ───────────────────────────────────────────────

export type FeatureGrantExpiringCandidateRow = {
  grant_uid: string;
  org_id: string;
  org_slug: string;
  feature_key: string;
  expires_at: string | Date;
};

export function isFeatureGrantEnforced(featureKey: string): boolean {
  if (!isFeatureKey(featureKey)) return true;
  if (!featureKillSwitchOn(featureKey)) return false;
  if (selfHostedFeatureDefaultEnabled(featureKey)) return false;
  if (productionFeatureDefaultEnabled(featureKey)) return false;
  return true;
}

export function classifyFeatureGrantExpiring(
  candidates: FeatureGrantExpiringCandidateRow[],
  now: Date,
  opts?: { isGrantEnforced?: (featureKey: string) => boolean },
): ExpectedEventHit[] {
  const hits: ExpectedEventHit[] = [];
  const warnCutoffMs = now.getTime() + FEATURE_GRANT_WARN_MS;
  const checkEnforced = opts?.isGrantEnforced ?? isFeatureGrantEnforced;

  for (const r of candidates) {
    if (!checkEnforced(r.feature_key)) continue;
    const expiresMs = toMs(r.expires_at);
    if (expiresMs === null || expiresMs > warnCutoffMs) continue;

    const lapsed = expiresMs <= now.getTime();
    const state = lapsed ? 'lapsed' : 'expiring';
    const remainingMs = expiresMs - now.getTime();
    const daysRemaining = Math.floor(remainingMs / DAY_MS);
    const expiresIso = new Date(expiresMs).toISOString();

    hits.push({
      code: 'feature_grant_expiring',
      siteId: null,
      scopeKey: `grant:${r.org_slug}:${r.feature_key}:${state}`,
      severity: lapsed ? 'p0' : 'p1',
      title: lapsed
        ? `${r.org_slug}: feature grant ${r.feature_key} has lapsed`
        : `${r.org_slug}: feature grant ${r.feature_key} expires in ${Math.max(daysRemaining, 0)}d`,
      detail: {
        org_slug: r.org_slug,
        feature_key: r.feature_key,
        grant_uid: r.grant_uid,
        state,
        expires_at: expiresIso,
        days_remaining: daysRemaining,
      },
    });
  }

  return hits;
}

// ── Queries (read-only) ─────────────────────────────────────────────────────

async function queryAgentRuntimeOfflineCandidates(tx: Executor, now: Date) {
  const cutoffIso = new Date(now.getTime() - AGENT_RUNTIME_OFFLINE_MS).toISOString();
  return rows<AgentRuntimeOfflineCandidateRow>(
    await tx.execute(sql`
      SELECT
        o.id AS org_id,
        o.slug AS org_slug,
        MAX(r.last_heartbeat_at) AS latest_heartbeat_at,
        COALESCE(
          BOOL_OR(r.status = 'online' AND r.last_heartbeat_at > ${cutoffIso}::timestamptz),
          false
        ) AS has_online_runtime,
        COUNT(DISTINCT j.id)::int AS queued_jobs,
        MIN(j.created_at) AS oldest_queued_at,
        MIN(j.site_id)::int AS sample_site_id
      FROM organization o
      JOIN agent_runtimes r ON r.org_id = o.id
      JOIN agent_jobs j ON j.org_id = o.id AND j.status = 'queued'
      JOIN sites s ON s.id = j.site_id AND s.archived_at IS NULL
      GROUP BY o.id, o.slug
    `),
  );
}

async function queryAgentJobStuckCandidates(tx: Executor, now: Date) {
  const leaseCutoffIso = new Date(now.getTime() - DAY_MS).toISOString();
  return rows<AgentJobStuckCandidateRow>(
    await tx.execute(sql`
      SELECT
        j.id,
        j.job_uid,
        j.org_id,
        j.site_id,
        s.domain AS site_domain,
        j.kind,
        j.thread_id,
        j.status,
        j.error_message,
        j.created_at,
        j.updated_at,
        j.lease_expires_at
      FROM agent_jobs j
      JOIN sites s ON s.id = j.site_id AND s.archived_at IS NULL
      WHERE j.status IN ('queued', 'claimed', 'running')
         OR (
           j.status = 'failed'
           AND j.error_message = 'lease_expired'
           AND j.updated_at >= ${leaseCutoffIso}::timestamptz
           AND NOT EXISTS (
             SELECT 1 FROM agent_jobs j2
             WHERE j2.thread_id = j.thread_id
               AND j2.created_at > j.created_at
               AND j2.status IN ('queued', 'claimed', 'running', 'completed')
           )
         )
      ORDER BY j.created_at ASC
    `),
  );
}

async function queryTelegramBotErrorCandidates(tx: Executor) {
  return rows<TelegramBotErrorCandidateRow>(
    await tx.execute(sql`
      SELECT
        b.id AS bot_id,
        b.site_id,
        s.domain AS site_domain,
        b.bot_username,
        b.ingest_mode,
        b.status,
        b.last_error,
        b.updated_at
      FROM telegram_bots b
      JOIN sites s ON s.id = b.site_id AND s.archived_at IS NULL
      WHERE b.status = 'error'
         OR (b.status = 'active' AND b.last_error IS NOT NULL AND btrim(b.last_error) <> '')
      ORDER BY b.id ASC
    `),
  );
}

async function queryInboxDeliveryFailedCandidates(tx: Executor, now: Date) {
  const failedCutoffIso = new Date(now.getTime() - INBOX_DELIVERY_FAILED_WINDOW_MS).toISOString();
  return rows<InboxDeliveryFailedCandidateRow>(
    await tx.execute(sql`
      SELECT
        d.id,
        d.delivery_uid,
        d.site_id,
        s.domain AS site_domain,
        d.thread_id,
        d.provider,
        d.status,
        d.attempt_count,
        d.available_at,
        d.accepted_at,
        d.lease_expires_at,
        d.failed_at,
        d.provider_event_status,
        d.provider_event_at,
        d.updated_at,
        d.last_error_code
      FROM inbox_outbound_deliveries d
      JOIN sites s ON s.id = d.site_id AND s.archived_at IS NULL
      WHERE d.status IN ('queued', 'sending')
         OR (d.status IN ('failed', 'unknown') AND d.failed_at >= ${failedCutoffIso}::timestamptz)
         OR (
           d.status = 'sent'
           AND d.provider_event_status IN ('bounced', 'failed', 'complained')
           AND COALESCE(d.provider_event_at, d.updated_at) >= ${failedCutoffIso}::timestamptz
         )
      ORDER BY d.accepted_at ASC
    `),
  );
}

async function queryFeatureGrantExpiringCandidates(tx: Executor, now: Date) {
  const warnCutoffIso = new Date(now.getTime() + FEATURE_GRANT_WARN_MS).toISOString();
  return rows<FeatureGrantExpiringCandidateRow>(
    await tx.execute(sql`
      SELECT
        g.grant_uid,
        g.org_id,
        o.slug AS org_slug,
        g.feature_key,
        g.expires_at
      FROM workspace_feature_grants g
      JOIN organization o ON o.id = g.org_id
      WHERE g.revoked_at IS NULL
        AND g.expires_at <= ${warnCutoffIso}::timestamptz
      ORDER BY g.expires_at ASC
    `),
  );
}

// ── Runner (cron entry point) ───────────────────────────────────────────────

export async function runExpectedEventChecks(
  now: Date = new Date(),
): Promise<{ checked: number; alerted: number }> {
  const [runtimes, jobs, tgBots, deliveries, grants] = await Promise.all([
    queryAgentRuntimeOfflineCandidates(systemDb, now),
    queryAgentJobStuckCandidates(systemDb, now),
    queryTelegramBotErrorCandidates(systemDb),
    queryInboxDeliveryFailedCandidates(systemDb, now),
    queryFeatureGrantExpiringCandidates(systemDb, now),
  ]);

  const { hits: runtimeHits, offlineOrgIds } = collectAgentRuntimeOfflineMatches(runtimes, now);
  const hits: ExpectedEventHit[] = [
    ...runtimeHits,
    ...classifyAgentJobStuck(jobs, now, { skipQueuedOrgIds: offlineOrgIds }),
    ...classifyTelegramBotError(tgBots),
    ...classifyInboxDeliveryFailed(deliveries, now),
    ...classifyFeatureGrantExpiring(grants, now),
  ];

  // sendOpsAlert never throws and de-duplicates per code+site(+scopeKey), so
  // a re-alerting tick cannot spam the ops group.
  for (const hit of hits) await sendOpsAlert(hit);
  return { checked: 5, alerted: hits.length };
}
