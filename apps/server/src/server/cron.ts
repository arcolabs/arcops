import { cronOwner } from './cron-owner';
import { definePlugin } from 'nitro';

import { isInboxDecisionConfigured } from '../lib/inbox-decision';
import { isExpectedMissingRelation } from './cron-errors';
import { operationalHealth, type OperationalStatusCode } from './operational-health';

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

// Single source of truth for every job's tick. operationalHealth registers
// these expectations and the scheduler below consumes the same values, so a
// health readout can never drift from the real cadence.
const JOB_INTERVALS = {
  reconcile: HOUR,
  backfill: 30 * MINUTE,
  cleanup: 24 * HOUR,
  'orphan-sweep': 24 * HOUR,
  'gsc-sync': HOUR,
  'gsc-anomalies': 24 * HOUR,
  'gsc-index-health': 24 * HOUR,
  'snooze-wake': MINUTE,
  'inbox-deliveries': 5_000,
  'inbox-decisions': 5_000,
  'telegram-poll': 10_000,
  'telegram-flush': 5_000,
  'telegram-mod-notice-sweep': 15_000,
  'discord-gateway': 15_000,
  'discord-flush': 5_000,
  'discord-mod-notice-sweep': 15_000,
  'bing-submissions': 10_000,
  'agent-actions': 30 * MINUTE,
  'event-deliveries': 10_000,
  'revenue-anomaly': HOUR,
  'circuit-breaker': 24 * HOUR,
  'platform-billing-reconcile': 24 * HOUR,
  'crypto-rotation': 5 * MINUTE,
  'ops-expected-events': 15 * MINUTE,
  'ops-issues-sweep': 30 * MINUTE,
  'authority-placements-verify': 24 * HOUR,
  'social-scheduled-publish': MINUTE,
  'social-metrics-sync': 6 * HOUR,
  'geo-readiness': 24 * HOUR,
  'geo-prompt-sweep': HOUR,
} as const;

type JobName = keyof typeof JOB_INTERVALS;

// null = healthy tick; string = health.failure(code); { disabled } parks the
// component without marking it failed (e.g. a policy gate, not an error).
type JobVerdict = null | OperationalStatusCode | { disabled: OperationalStatusCode };

type CronJobDef = {
  name: JobName;
  label: string;
  // Initial delay before the first tick. Ignored when startAtUtc is set.
  startDelayMs?: number;
  // Daily UTC anchor: first tick at the next [hour, minute], then every
  // intervalMs. warmupDelayMs optionally adds one early tick at boot when the
  // anchor is more than a minute away (rollout readback).
  startAtUtc?: readonly [hour: number, minute: number];
  warmupDelayMs?: number;
  // false parks the job as disabled (kill switch) instead of scheduling it.
  enabledWhen?: boolean;
  disabledReason?: OperationalStatusCode;
  disabledLog?: string;
  // A missing table (migration not yet applied) disables instead of failing.
  missingRelation?: string;
  // Self-rescheduling jobs (long-running work) re-arm in `finally` instead of
  // using setInterval, so ticks can never overlap.
  recursive?: boolean;
  run: () => Promise<JobVerdict>;
};

const msUntilNextUtc = (hour: number, minute: number) => {
  const now = new Date();
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0),
  );
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
};

// All scheduled effects pass through the same database-elected owner.
export default definePlugin(() => {
  // Nitro also boots the app during prerender at build time — never start
  // timers there (a build would fire real reconcile/actions against prod).
  if ((import.meta as { prerender?: boolean }).prerender) return;
  for (const [name, expectedIntervalMs] of Object.entries(JOB_INTERVALS)) {
    operationalHealth.register({ name, kind: 'scheduled_job', expectedIntervalMs });
  }
  operationalHealth.register({ name: 'audit-log', kind: 'best_effort_sink' });
  if (process.env.TS_MAINTENANCE === '1') {
    for (const name of Object.keys(JOB_INTERVALS)) {
      operationalHealth.disabled(name, 'maintenance_mode');
    }
    console.log('[cron] TS_MAINTENANCE=1 — cron tasks disabled');
    return;
  }

  // Re-entrancy guard: setInterval does NOT wait for the previous callback to
  // finish; a tick running longer than its interval would stack concurrent
  // invocations (wasted Stripe/Google quota, racing backfill cursor writes).
  const owner = cronOwner(process.env.DATABASE_URL!);
  const running: Partial<Record<JobName, boolean>> = {};
  const arm = (def: CronJobDef) => {
    const intervalMs = JOB_INTERVALS[def.name];
    const tick = async () => {
      if (!def.recursive && running[def.name]) {
        operationalHealth.failure(def.name, 'overlap_skipped');
        console.warn(`[cron] ${def.name} still running — skipping overlapping tick`);
        return;
      }
      running[def.name] = true;
      try {
        if (!(await owner.ownsSchedule())) return;
        const verdict = await def.run();
        if (typeof verdict === 'string') operationalHealth.failure(def.name, verdict);
        else if (verdict) operationalHealth.disabled(def.name, verdict.disabled);
        else operationalHealth.success(def.name);
      } catch (err: unknown) {
        if (def.missingRelation && isExpectedMissingRelation(err, def.missingRelation)) {
          operationalHealth.disabled(def.name, 'migration_pending');
        } else {
          // Fixed code, never err.message: provider/DB error text can carry
          // secrets or tenant detail into logs (secrets policy).
          operationalHealth.failure(def.name, 'job_failed');
          console.error(`[${def.label}] Error: job_failed`);
        }
      } finally {
        running[def.name] = false;
        if (def.recursive) setTimeout(tick, intervalMs);
      }
    };
    if (def.enabledWhen === false) {
      operationalHealth.disabled(def.name, def.disabledReason ?? 'kill_switch');
      if (def.disabledLog) console.log(def.disabledLog);
      return;
    }
    if (def.recursive) {
      setTimeout(tick, def.startDelayMs ?? intervalMs);
      return;
    }
    if (def.startAtUtc) {
      const delay = msUntilNextUtc(def.startAtUtc[0], def.startAtUtc[1]);
      if (def.warmupDelayMs != null && delay > MINUTE) setTimeout(tick, def.warmupDelayMs);
      setTimeout(() => {
        void tick();
        setInterval(tick, intervalMs);
      }, delay);
      return;
    }
    setTimeout(tick, def.startDelayMs ?? 0);
    setInterval(tick, intervalMs);
  };

  let lastInboxDeliverySloAlertAt = 0;

  const jobs: CronJobDef[] = [
    // ── Stripe: hourly incremental reconcile ──
    // Webhooks are primary; reconcile is the safety net for missed deliveries
    // (5-minute overlap window), so hourly stays well under Stripe rate limits.
    {
      name: 'reconcile',
      label: 'Stripe Reconcile',
      startDelayMs: 30 * 1000,
      run: async () => {
        const { reconcileAllSites } = await import('../lib/stripe-reconcile');
        const result = await reconcileAllSites();
        const failed = result.results.filter((r) => r.error);
        if (result.sites > 0) {
          console.log(`[Stripe Reconcile] ${result.sites} site(s), ${failed.length} failed`);
          for (const f of failed) {
            console.error('[Stripe Reconcile] site_failed error=site_reconcile_failed');
          }
        }
        return failed.length > 0 ? 'partial_site_failure' : null;
      },
    },

    // ── Stripe: resumable backfill runner (one ≤500-item chunk per pass) ──
    // 30-min tick: sub-5-min polling kept Neon compute from ever idle-suspending.
    {
      name: 'backfill',
      label: 'Stripe Backfill',
      startDelayMs: 10 * 1000,
      run: async () => {
        const { runBackfills } = await import('../lib/stripe-backfill');
        const result = await runBackfills();
        if (result.sites > 0) {
          for (const r of result.results) {
            console.log(
              `[Stripe Backfill] site_failed processed=${r.processed} status=${r.status}${r.error ? ' error=site_backfill_failed' : ''}`,
            );
          }
        }
        return result.results.some((row) => row.error) ? 'partial_site_failure' : null;
      },
    },

    // ── Nightly cleanup: prune 30d+ webhook payloads (04:00 UTC) ──
    {
      name: 'cleanup',
      label: 'Nightly Cleanup',
      startAtUtc: [4, 0],
      run: async () => {
        const { runNightlyCleanup } = await import('../lib/stripe-cleanup');
        const result = await runNightlyCleanup();
        console.log(
          `[Nightly Cleanup] webhook_payloads=${result.payloads_pruned} platform_billing_payloads=${result.platform_billing_payloads_pruned} email_oauth_sessions=${result.email_oauth_sessions_pruned}`,
        );
        return null;
      },
    },

    // ── Nightly R2 orphan sweep (04:30 UTC — offset from stripe cleanup) ──
    {
      name: 'orphan-sweep',
      label: 'Inbox Orphan Sweep',
      startAtUtc: [4, 30],
      run: async () => {
        const { sweepOrphanAttachments } = await import('../lib/inbox-orphan-sweep');
        const result = await sweepOrphanAttachments();
        if (result.deleted > 0 || result.listed > 0) {
          console.log(
            `[Inbox Orphan Sweep] listed=${result.listed} deleted=${result.deleted} skipped_grace=${result.skipped_grace} skipped_referenced=${result.skipped_referenced}`,
          );
        }
        return null;
      },
    },

    // ── Arcops platform billing: authoritative subscription readback ──
    // Signed webhooks are primary. This daily pass repairs a missed delivery
    // by re-reading only subscription IDs already present in the platform
    // ledger. Rollout and deploys need a prompt authoritative readback instead
    // of an up-to-24-hour unknown health window, hence the boot warm-up.
    {
      name: 'platform-billing-reconcile',
      label: 'Platform Billing Reconcile',
      startAtUtc: [6, 0],
      warmupDelayMs: 30 * 1000,
      enabledWhen: process.env.ARCOPS_PLATFORM_BILLING_RECONCILE_ENABLED === '1',
      disabledLog:
        '[cron] ARCOPS_PLATFORM_BILLING_RECONCILE_ENABLED!=1 — platform billing reconcile disabled',
      run: async () => {
        const { reconcilePlatformSubscriptions } = await import('../lib/platform-billing/service');
        const result = await reconcilePlatformSubscriptions();
        if (result.checked > 0 || result.failed > 0) {
          console.log(
            `[Platform Billing Reconcile] checked=${result.checked} failed=${result.failed}`,
          );
        }
        return result.failed > 0 ? 'partial_site_failure' : null;
      },
    },

    // ── GSC sync (hourly tick, internally throttled to once/12h per site) ──
    {
      name: 'gsc-sync',
      label: 'GSC Sync',
      startDelayMs: 15 * 1000,
      run: async () => {
        const { syncAllConnections } = await import('../lib/gsc-sync');
        const result = await syncAllConnections();
        if ((result.synced ?? 0) > 0) {
          console.log(`[GSC Sync] Synced ${result.synced} site(s)`);
        }
        return null;
      },
    },

    // ── GSC anomaly monitor (daily): 7d-vs-28d drops + live key URL drift ──
    {
      name: 'gsc-anomalies',
      label: 'GSC Anomaly Monitor',
      startAtUtc: [6, 15],
      missingRelation: 'gsc_daily_totals',
      enabledWhen: process.env.GSC_ANOMALY_MONITOR_ENABLED !== '0',
      disabledLog: '[cron] GSC_ANOMALY_MONITOR_ENABLED=0 — GSC anomaly monitor disabled',
      run: async () => {
        const { runGscAnomalyChecks } = await import('../lib/gsc-anomalies');
        const result = await runGscAnomalyChecks();
        if (result.anomaliesDetected > 0 || result.eventsEmitted > 0) {
          console.log(
            `[GSC Anomalies] sites=${result.sitesChecked} detected=${result.anomaliesDetected} emitted=${result.eventsEmitted} ops_alerts=${result.opsAlertsSent}`,
          );
        }
        return null;
      },
    },

    // ── GSC index health & sitemap snapshots (daily): stratified URL Inspection ──
    {
      name: 'gsc-index-health',
      label: 'GSC Index Health',
      startAtUtc: [6, 45],
      missingRelation: 'gsc_index_samples',
      enabledWhen: process.env.GSC_INDEX_HEALTH_ENABLED !== '0',
      disabledLog: '[cron] GSC_INDEX_HEALTH_ENABLED=0 — GSC index health sampling disabled',
      run: async () => {
        const { runDailyGscIndexHealth } = await import('../lib/gsc-index-health');
        const result = await runDailyGscIndexHealth();
        if (result.urlsInspected > 0 || result.sitemapsSnapshotted > 0 || result.alertsSent > 0) {
          console.log(
            `[GSC Index Health] sites=${result.sitesChecked} sitemaps=${result.sitemapsSnapshotted} inspected=${result.urlsInspected} alerts=${result.alertsSent} failed=${result.sitesFailed}`,
          );
        }
        return result.sitesFailed > 0 && result.sitesFailed === result.sitesChecked
          ? 'partial_site_failure'
          : null;
      },
    },

    // ── Inbox: wake expired snoozes every minute ──
    {
      name: 'snooze-wake',
      label: 'Inbox Snooze',
      startDelayMs: 20 * 1000,
      run: async () => {
        const { wakeExpiredSnoozes } = await import('../lib/inbox');
        const result = await wakeExpiredSnoozes();
        if (result.woken > 0) {
          console.log(
            `[Inbox Snooze] woke ${result.woken} thread(s) across ${result.siteIds.length} site(s)`,
          );
        }
        return null;
      },
    },

    // ── Inbox: durable outbound delivery runner ──
    // The acceptance flag and runner kill switch are deliberately separate:
    // disabling new async accepts must still drain work already acknowledged.
    {
      name: 'inbox-deliveries',
      label: 'Inbox Deliveries',
      startDelayMs: 3 * 1000,
      missingRelation: 'inbox_outbound_deliveries',
      enabledWhen: process.env.INBOX_DELIVERY_RUNNER_ENABLED !== '0',
      disabledLog: '[cron] INBOX_DELIVERY_RUNNER_ENABLED=0 — durable inbox delivery frozen',
      run: async () => {
        const { runPendingInboxDeliveries } = await import('../lib/inbox-delivery-runner');
        const result = await runPendingInboxDeliveries();
        if (
          result.claimed > 0 ||
          result.failed > 0 ||
          result.recoveredUnknown > 0 ||
          result.queuedBacklog > 0
        ) {
          console.log(
            `[Inbox Deliveries] claimed=${result.claimed} sent=${result.sent} queued=${result.queued} failed=${result.failed} unknown=${result.unknown} recovered_unknown=${result.recoveredUnknown} backlog=${result.queuedBacklog} oldest_sec=${result.oldestQueuedAgeSeconds ?? 0}`,
          );
        }
        const deliverySloSeconds = Number(process.env.INBOX_DELIVERY_SLO_SECONDS ?? 60);
        const sloBreached =
          result.oldestQueuedAgeSeconds != null &&
          Number.isFinite(deliverySloSeconds) &&
          result.oldestQueuedAgeSeconds > deliverySloSeconds;
        if (sloBreached) {
          if (Date.now() - lastInboxDeliverySloAlertAt > 5 * MINUTE) {
            lastInboxDeliverySloAlertAt = Date.now();
            console.error(
              `[Inbox Deliveries] SLO breach: oldest queued delivery is ${result.oldestQueuedAgeSeconds}s (limit ${deliverySloSeconds}s)`,
            );
          }
          return 'slo_breach';
        }
        return null;
      },
    },

    // ── Inbox: async Layer-2 email decision runner (Gemini Decision 2) ──
    {
      name: 'inbox-decisions',
      label: 'Inbox Decisions',
      startDelayMs: 5 * 1000,
      recursive: true,
      missingRelation: 'inbox_thread_decisions',
      enabledWhen: isInboxDecisionConfigured(),
      disabledLog: '[cron] Layer-2 inbox decisions disabled (API key unset)',
      run: async () => {
        const { processPendingInboxDecisions } = await import('../lib/inbox-decision-runner');
        const result = await processPendingInboxDecisions({ limit: 5 });
        if (result.claimed > 0) {
          console.log(
            `[Inbox Decisions] claimed=${result.claimed} completed=${result.completed} suppressed=${result.suppressed} skipped=${result.skipped} failed=${result.failed}`,
          );
        }
        return result.failed > 0 && result.completed === 0 ? 'job_failed' : null;
      },
    },

    // ── Telegram: short-poll bots in polling mode + flush debounce buffers ──
    {
      name: 'telegram-poll',
      label: 'Telegram Bot Polling',
      startDelayMs: 6 * 1000,
      recursive: true,
      missingRelation: 'telegram_bots',
      enabledWhen: process.env.TELEGRAM_POLL_ENABLED !== '0',
      disabledLog: '[cron] TELEGRAM_POLL_ENABLED=0 — Telegram polling disabled',
      run: async () => {
        const { pollActiveTelegramBots } = await import('../lib/telegram/ingest');
        const result = await pollActiveTelegramBots();
        if (result.updatesProcessed > 0 || result.errors > 0) {
          console.log(
            `[Telegram Poll] bots=${result.botsPolled} updates=${result.updatesProcessed} buffered=${result.buffered} errors=${result.errors}`,
          );
        }
        return null;
      },
    },

    {
      name: 'telegram-flush',
      label: 'Telegram Inbound Buffer Flush',
      startDelayMs: 4 * 1000,
      missingRelation: 'telegram_inbound_buffers',
      enabledWhen: process.env.TELEGRAM_FLUSH_ENABLED !== '0',
      disabledLog: '[cron] TELEGRAM_FLUSH_ENABLED=0 — Telegram buffer flush disabled',
      run: async () => {
        const { flushDueTelegramBuffers } = await import('../lib/telegram/flush');
        const result = await flushDueTelegramBuffers();
        if (result.flushed > 0) {
          console.log(
            `[Telegram Flush] claimed=${result.claimed} flushed=${result.flushed} created=${result.threadsCreated} reused=${result.threadsReused}`,
          );
        }
        return null;
      },
    },

    {
      name: 'telegram-mod-notice-sweep',
      label: 'Telegram Moderation Notice Sweep',
      startDelayMs: 8 * 1000,
      missingRelation: 'telegram_moderation_actions',
      enabledWhen: process.env.TELEGRAM_MODERATION_SWEEP_ENABLED !== '0',
      disabledLog:
        '[cron] TELEGRAM_MODERATION_SWEEP_ENABLED=0 — Telegram moderation notice sweep disabled',
      run: async () => {
        const { deleteDueTelegramModerationNotices } = await import('../lib/telegram/moderation');
        const result = await deleteDueTelegramModerationNotices();
        if (result.checked > 0) {
          console.log(
            `[Telegram Moderation Sweep] checked=${result.checked} deleted=${result.deleted} failed=${result.failed}`,
          );
        }
        return null;
      },
    },

    // ── Discord: supervised Gateway v10 connections + flush debounce buffers ──
    {
      name: 'discord-gateway',
      label: 'Discord Gateway Supervisor',
      startDelayMs: 7 * 1000,
      missingRelation: 'discord_bots',
      enabledWhen: process.env.DISCORD_GATEWAY_ENABLED !== '0',
      disabledLog: '[cron] DISCORD_GATEWAY_ENABLED=0 — Discord gateway disabled',
      run: async () => {
        const { tickDiscordGatewaySupervisor } = await import('../lib/discord/supervisor');
        const result = await tickDiscordGatewaySupervisor();
        if (result.started > 0 || result.stopped > 0 || result.errors > 0) {
          console.log(
            `[Discord Gateway] active=${result.botsActive} started=${result.started} stopped=${result.stopped} locked=${result.skippedLocked} errors=${result.errors}`,
          );
        }
        return null;
      },
    },

    {
      name: 'discord-flush',
      label: 'Discord Inbound Buffer Flush',
      startDelayMs: 5 * 1000,
      missingRelation: 'discord_inbound_buffers',
      enabledWhen: process.env.DISCORD_GATEWAY_ENABLED !== '0',
      disabledLog: '[cron] DISCORD_GATEWAY_ENABLED=0 — Discord buffer flush disabled',
      run: async () => {
        const { flushDueDiscordBuffers } = await import('../lib/discord/flush');
        const result = await flushDueDiscordBuffers();
        if (result.flushed > 0) {
          console.log(
            `[Discord Flush] claimed=${result.claimed} flushed=${result.flushed} created=${result.threadsCreated} reused=${result.threadsReused}`,
          );
        }
        return null;
      },
    },

    {
      name: 'discord-mod-notice-sweep',
      label: 'Discord Moderation Notice Sweep',
      startDelayMs: 9 * 1000,
      missingRelation: 'discord_moderation_actions',
      enabledWhen: process.env.DISCORD_MODERATION_SWEEP_ENABLED !== '0',
      disabledLog:
        '[cron] DISCORD_MODERATION_SWEEP_ENABLED=0 — Discord moderation notice sweep disabled',
      run: async () => {
        const { deleteDueDiscordModerationNotices } = await import('../lib/discord/moderation');
        const result = await deleteDueDiscordModerationNotices();
        if (result.checked > 0) {
          console.log(
            `[Discord Moderation Sweep] checked=${result.checked} deleted=${result.deleted} failed=${result.failed}`,
          );
        }
        return null;
      },
    },

    // ── Agent action runner ──
    // Drains approved-but-pending actions; claimExecutableAction's CAS + the
    // re-entrancy guard keep it single-flight.
    {
      name: 'agent-actions',
      label: 'Agent Actions',
      startDelayMs: 25 * 1000,
      run: async () => {
        const { runPendingAgentActions } = await import('../lib/agent-ops/runner');
        const result = await runPendingAgentActions();
        if (result.processed > 0) {
          console.log(
            `[Agent Actions] processed=${result.processed} succeeded=${result.succeeded} failed=${result.failed} skipped=${result.skipped}`,
          );
        }
        return null;
      },
    },

    // ── Events: delivery runner (design §4) ──
    {
      name: 'event-deliveries',
      label: 'Event Deliveries',
      startDelayMs: 5 * 1000,
      run: async () => {
        const { runPendingDeliveries } = await import('../lib/events/runner');
        const result = await runPendingDeliveries();
        if (result.claimed > 0) {
          console.log(
            `[Event Deliveries] claimed=${result.claimed} succeeded=${result.succeeded} failed=${result.failed} dead=${result.dead}`,
          );
        }
        return null;
      },
    },

    // ── Bing + IndexNow: durable provider-operation recovery ──
    // Submission rows are claimed and committed before any provider call. A
    // crashed process leaves a dispatching row for this runner to reclaim
    // after the lease, so provider effects never depend on an open DB
    // transaction.
    {
      name: 'bing-submissions',
      label: 'Bing Operations',
      startDelayMs: 7 * 1000,
      missingRelation: 'bing_submissions',
      run: async () => {
        const { runPendingBingOperations } = await import('../lib/bing');
        const result = await runPendingBingOperations();
        const attempted = result.bing.attempted + result.indexnow.attempted;
        if (attempted > 0) {
          console.log(
            `[Bing Operations] bing=${JSON.stringify(result.bing)} indexnow=${JSON.stringify(result.indexnow)}`,
          );
        }
        return result.bing.failed > 0 || result.indexnow.failed > 0 ? 'job_failed' : null;
      },
    },

    // ── Events: revenue.anomaly deterministic thresholds ──
    {
      name: 'revenue-anomaly',
      label: 'Revenue Anomaly',
      startDelayMs: 45 * 1000,
      run: async () => {
        const { runRevenueAnomalyChecks } = await import('../lib/events/revenue-anomaly');
        const result = await runRevenueAnomalyChecks();
        if (result.fired.length > 0) {
          console.log(
            `[Revenue Anomaly] sites=${result.sites} fired=${result.fired.map((f) => `${f.siteId}:${f.metrics.join('+')}`).join(', ')}`,
          );
        }
        return null;
      },
    },

    // ── Arcops v2 expected events ("该发生的事没发生") ──
    // Silence-failure alarms: offline local agent daemon blocking queued jobs,
    // stuck agent drafting jobs, errored/unhealthy Telegram bots, failed or
    // stuck outbound inbox deliveries, and expiring/lapsed feature grants.
    // Read-only production-table queries; alerting goes through sendOpsAlert
    // (ops-alerts.ts), which de-duplicates per code+site(+scopeKey) for 6 h.
    {
      name: 'ops-expected-events',
      label: 'Ops Expected Events',
      startDelayMs: 80 * 1000,
      enabledWhen: process.env.OPS_EXPECTED_EVENTS_ENABLED === '1',
      disabledLog: '[cron] OPS_EXPECTED_EVENTS_ENABLED!=1 — expected event checks disabled',
      run: async () => {
        const { runExpectedEventChecks } = await import('../lib/ops-expected-events');
        const result = await runExpectedEventChecks();
        if (result.alerted > 0) {
          console.log(`[Ops Expected Events] checked=${result.checked} alerted=${result.alerted}`);
        }
        return null;
      },
    },

    // ── Ops Issues health sweep (30m): fact sheet, integration health, 7d verify ──
    {
      name: 'ops-issues-sweep',
      label: 'Ops Issues Sweep',
      startDelayMs: 90 * 1000,
      missingRelation: 'ops_issues',
      run: async () => {
        const { runOpsIssueHealthSweep } = await import('../lib/ops-issues-sweep');
        const result = await runOpsIssueHealthSweep();
        if (
          result.upserted > 0 ||
          result.autoResolved > 0 ||
          result.verifyingResolved > 0 ||
          result.verifyingReopened > 0
        ) {
          console.log(
            `[Ops Issues Sweep] sites=${result.sitesChecked} upserted=${result.upserted} auto_resolved=${result.autoResolved} verifying_resolved=${result.verifyingResolved} verifying_reopened=${result.verifyingReopened}`,
          );
        }
        return null;
      },
    },

    // ── Events: endpoint circuit breaker (daily 05:00 UTC, design §4) ──
    // An endpoint whose deliveries all fail for 3 consecutive days is
    // auto_disabled + emits integration.health.changed; recovery is manual.
    {
      name: 'circuit-breaker',
      label: 'Circuit Breaker',
      startAtUtc: [5, 0],
      run: async () => {
        const { runCircuitBreakerChecks } = await import('../lib/events/circuit-breaker');
        const result = await runCircuitBreakerChecks();
        if (result.tripped > 0 || result.incremented > 0) {
          console.log(
            `[Circuit Breaker] checked=${result.checked} incremented=${result.incremented} reset=${result.reset} tripped=${result.tripped}`,
          );
        }
        return null;
      },
    },

    // ── GEO Layer-1 technical readiness & AI crawler probes (daily 05:15 UTC) ──
    {
      name: 'geo-readiness',
      label: 'GEO Readiness Checks',
      startAtUtc: [5, 15],
      missingRelation: 'site_geo_readiness_checks',
      enabledWhen: process.env.GEO_READINESS_ENABLED !== '0',
      disabledLog: '[cron] GEO_READINESS_ENABLED=0 — GEO readiness checks disabled',
      run: async () => {
        const { runScheduledGeoReadinessChecks } = await import('../lib/geo/readiness');
        const result = await runScheduledGeoReadinessChecks();
        let gapsResolved = 0;
        let gapExpiryFailed = false;
        try {
          const { refreshExpiredCitationGapsForActiveSites } = await import('../lib/geo/service');
          const gapOut = await refreshExpiredCitationGapsForActiveSites();
          gapsResolved = gapOut.resolved;
        } catch (err) {
          gapExpiryFailed = true;
          console.error('[GEO Readiness] citation gap expiry failed:', err);
        }
        if (result.sitesChecked > 0 || result.failedCount > 0 || gapsResolved > 0) {
          console.log(
            `[GEO Readiness] sites=${result.sitesChecked} critical=${result.criticalCount} warning=${result.warningCount} failed=${result.failedCount} gaps_resolved=${gapsResolved}`,
          );
        }
        return result.failedCount > 0
          ? result.sitesChecked === 0
            ? 'job_failed'
            : 'partial_site_failure'
          : gapExpiryFailed
            ? 'partial_site_failure'
            : null;
      },
    },

    // ── GEO Phase 2 scheduled prompt visibility sweep (opt-in hourly tick) ──
    {
      name: 'geo-prompt-sweep',
      label: 'GEO Prompt Sweep',
      startDelayMs: 120 * 1000,
      missingRelation: 'site_geo_prompts',
      enabledWhen: process.env.GEO_PROMPT_SWEEP_ENABLED === '1',
      disabledLog: '[cron] GEO_PROMPT_SWEEP_ENABLED!=1 — scheduled GEO prompt sweep disabled',
      run: async () => {
        const { runScheduledGeoPromptSweep } = await import('../lib/geo/service');
        const result = await runScheduledGeoPromptSweep();
        if (result.runsCreated > 0 || result.errors > 0) {
          console.log(
            `[GEO Prompt Sweep] sites=${result.sitesChecked} runs=${result.runsCreated} errors=${result.errors}`,
          );
        }
        return result.errors > 0
          ? result.runsCreated === 0
            ? 'job_failed'
            : 'partial_site_failure'
          : null;
      },
    },

    // ── Authority placements: staggered daily live link & rel-drift verifier (05:30 UTC) ──
    {
      name: 'authority-placements-verify',
      label: 'Authority Placements Verify',
      startAtUtc: [5, 30],
      missingRelation: 'site_authority_placements',
      enabledWhen: process.env.AUTHORITY_PLACEMENTS_VERIFY_ENABLED !== '0',
      disabledLog:
        '[cron] AUTHORITY_PLACEMENTS_VERIFY_ENABLED=0 — authority placements verify disabled',
      run: async () => {
        const [{ systemDb }, { runScheduledAuthorityPlacementsVerify }] = await Promise.all([
          import('../lib/db/tenant'),
          import('../lib/db/site-authority'),
        ]);
        const result = await runScheduledAuthorityPlacementsVerify(systemDb, {
          maxSites: 50,
          maxPlacementsPerSite: 40,
          siteDelayMs: 500,
          siteTimeoutMs: 45_000,
        });
        if (result.placementsVerified > 0 || result.sitesFailed > 0) {
          console.log(
            `[Authority Placements Verify] sites=${result.sitesChecked} verified=${result.placementsVerified} live=${result.liveCount} lost=${result.lostCount} failed=${result.sitesFailed}`,
          );
        }
        return result.sitesFailed > 0 ? 'partial_site_failure' : null;
      },
    },

    // ── Social v2: scheduled X posts & auto-plug runner (1m, non-overlapping) ──
    {
      name: 'social-scheduled-publish',
      label: 'Social Scheduled Publish',
      startDelayMs: 35 * 1000,
      recursive: true,
      enabledWhen: process.env.SOCIAL_SCHEDULED_PUBLISH_ENABLED !== '0',
      disabledLog: '[cron] SOCIAL_SCHEDULED_PUBLISH_ENABLED=0 — social scheduled publish disabled',
      run: async () => {
        const [{ systemDb }, { runScheduledSocialPosts }] = await Promise.all([
          import('../lib/db/tenant'),
          import('../lib/db/site-social'),
        ]);
        const result = await runScheduledSocialPosts(systemDb, {
          maxPosts: 10,
          maxPlugs: 10,
        });
        if (result.postsAttempted > 0 || result.plugsAttempted > 0) {
          console.log(
            `[Social Scheduled Publish] sites=${result.sitesScanned} posts=${result.postsPublished}/${result.postsAttempted} failed=${result.postsFailed} plugs=${result.plugsPublished}/${result.plugsAttempted} plug_failed=${result.plugsFailed}`,
          );
        }
        return result.postsFailed > 0 || result.plugsFailed > 0 ? 'partial_site_failure' : null;
      },
    },

    // ── Social v2: closed-loop X metrics sync (6h, non-overlapping) ──
    {
      name: 'social-metrics-sync',
      label: 'Social Metrics Sync',
      startDelayMs: 120 * 1000,
      recursive: true,
      enabledWhen: process.env.SOCIAL_METRICS_SYNC_ENABLED !== '0',
      disabledLog: '[cron] SOCIAL_METRICS_SYNC_ENABLED=0 — social metrics sync disabled',
      run: async () => {
        const [{ systemDb }, { runScheduledSocialMetricsSync }] = await Promise.all([
          import('../lib/db/tenant'),
          import('../lib/db/site-social'),
        ]);
        const result = await runScheduledSocialMetricsSync(systemDb, {
          maxSites: 25,
          maxAgeDays: 30,
        });
        if (result.syncedCount > 0 || result.failedCount > 0) {
          console.log(
            `[Social Metrics Sync] sites=${result.sitesChecked} synced=${result.syncedCount} failed=${result.failedCount}`,
          );
        }
        return null;
      },
    },

    // ── Encryption: bounded key rotation pass (operator-enabled) ──
    // This job only rewrites Arcops ciphertext. It never calls a provider and
    // stays off until the expand migration + read-only inventory have passed.
    {
      name: 'crypto-rotation',
      label: 'Crypto Rotation',
      startDelayMs: 60 * 1000,
      enabledWhen: process.env.CRYPTO_ROTATION_ENABLED === '1',
      disabledLog: '[cron] CRYPTO_ROTATION_ENABLED!=1 — ciphertext rotation disabled',
      run: async () => {
        const { runCiphertextRotationBatch } = await import('../lib/crypto-rotation');
        const result = await runCiphertextRotationBatch({ batchSize: 25 });
        if (result.scanned > 0 || result.failed > 0) {
          console.log(
            `[Crypto Rotation] scanned=${result.scanned} rewritten=${result.rewritten} conflicts=${result.conflicts} failed=${result.failed}`,
          );
        }
        if (result.missingKey > 0) return 'crypto_key_missing';
        if (result.decryptFailed > 0) return 'crypto_decrypt_failed';
        return null;
      },
    },
  ];

  for (const job of jobs) arm(job);

  console.log(`[cron] nitro cron plugin armed: ${jobs.map((job) => job.name).join('/')}`);
});
