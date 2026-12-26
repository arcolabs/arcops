// Unit tests for Arcops v2 expected-event classifiers (ops-expected-events.ts).
// Each classifier is a pure function over rows + a fixed clock; the read-only
// SQL queries are pinned by ops-expected-events.pg.test.ts against real Postgres.
//
// ops-expected-events.ts imports systemDb (= db from @/db/client) for the cron
// runner; @/db/client throws at import without DATABASE_URL, so the db module
// is mocked first and the module under test is imported dynamically after the
// mock.

import { describe, expect, mock, test } from 'bun:test';

import type {
  AgentJobStuckCandidateRow,
  AgentRuntimeOfflineCandidateRow,
  FeatureGrantExpiringCandidateRow,
  InboxDeliveryFailedCandidateRow,
  TelegramBotErrorCandidateRow,
} from './ops-expected-events';

mock.module('@/db/client', () => ({ db: {} }));

const {
  classifyAgentJobStuck,
  classifyAgentRuntimeOffline,
  classifyFeatureGrantExpiring,
  classifyInboxDeliveryFailed,
  classifyTelegramBotError,
  sanitizeTelegramError,
} = await import('./ops-expected-events');

const NOW = new Date('2026-12-09T12:00:00.000Z');
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

describe('classifyAgentRuntimeOffline', () => {
  test('alerts when no runtime is online > 10m and queued jobs waited > 2m', () => {
    const rows: AgentRuntimeOfflineCandidateRow[] = [
      {
        org_id: 'org_offline',
        org_slug: 'acme',
        latest_heartbeat_at: new Date(NOW.getTime() - 12 * MINUTE_MS),
        has_online_runtime: false,
        queued_jobs: 2,
        oldest_queued_at: new Date(NOW.getTime() - 3 * MINUTE_MS),
        sample_site_id: 6,
      },
      // Fresh heartbeat (within 10m) — skip.
      {
        org_id: 'org_healthy',
        org_slug: 'beta',
        latest_heartbeat_at: new Date(NOW.getTime() - 4 * MINUTE_MS),
        has_online_runtime: true,
        queued_jobs: 5,
        oldest_queued_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
        sample_site_id: 7,
      },
      // Queued job too fresh (<= 2m grace) — skip.
      {
        org_id: 'org_grace',
        org_slug: 'gamma',
        latest_heartbeat_at: new Date(NOW.getTime() - 25 * MINUTE_MS),
        has_online_runtime: false,
        queued_jobs: 1,
        oldest_queued_at: new Date(NOW.getTime() - 2 * MINUTE_MS),
        sample_site_id: 8,
      },
      // Offline heartbeat right at boundary (10m) — skip.
      {
        org_id: 'org_boundary',
        org_slug: 'delta',
        latest_heartbeat_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
        has_online_runtime: false,
        queued_jobs: 1,
        oldest_queued_at: new Date(NOW.getTime() - 5 * MINUTE_MS),
        sample_site_id: 9,
      },
    ];

    const hits = classifyAgentRuntimeOffline(rows, NOW);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      code: 'agent_runtime_offline',
      siteId: null,
      scopeKey: 'org:acme',
      severity: 'p1',
      detail: {
        org_slug: 'acme',
        queued_jobs: 2,
        offline_minutes: 12,
        oldest_queued_minutes: 3,
        sample_site_id: 6,
      },
    });
  });
});

describe('classifyAgentJobStuck', () => {
  test('aggregates stuck jobs per site and skips queued jobs for already-offline orgs', () => {
    const rows: AgentJobStuckCandidateRow[] = [
      // Org already flagged offline: queued job skipped to avoid duplicate noise.
      {
        id: 1,
        job_uid: 'job_offline_queued',
        org_id: 'org_offline',
        site_id: 6,
        site_domain: 'app-a.test',
        kind: 'draft_reply',
        thread_id: 100,
        status: 'queued',
        created_at: new Date(NOW.getTime() - 30 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 30 * MINUTE_MS),
        lease_expires_at: null,
      },
      // Stuck queued job on site 10 (20m) + even older expired running lease (25m past expiry).
      {
        id: 2,
        job_uid: 'job_queued_20m',
        org_id: 'org_online',
        site_id: 10,
        site_domain: 'app-b.test',
        kind: 'draft_reply',
        thread_id: 101,
        status: 'queued',
        created_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        lease_expires_at: null,
      },
      {
        id: 3,
        job_uid: 'job_running_lease_expired',
        org_id: 'org_online',
        site_id: 10,
        site_domain: 'app-b.test',
        kind: 'draft_reply',
        thread_id: 102,
        status: 'running',
        created_at: new Date(NOW.getTime() - 40 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 35 * MINUTE_MS),
        lease_expires_at: new Date(NOW.getTime() - 25 * MINUTE_MS),
      },
      // Healthy queued (10m <= 15m) and fresh running lease (5m past expiry <= 10m).
      {
        id: 4,
        job_uid: 'job_fresh_queued',
        org_id: 'org_online',
        site_id: 11,
        site_domain: 'app-c.test',
        kind: 'draft_reply',
        thread_id: 103,
        status: 'queued',
        created_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
        lease_expires_at: null,
      },
      {
        id: 5,
        job_uid: 'job_fresh_lease',
        org_id: 'org_online',
        site_id: 11,
        site_domain: 'app-c.test',
        kind: 'draft_reply',
        thread_id: 104,
        status: 'claimed',
        created_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 15 * MINUTE_MS),
        lease_expires_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
      },
      // Reclaimed lease_expired failure (12m ago > 10m) — still alerts.
      {
        id: 6,
        job_uid: 'job_reclaimed_lease_expired',
        org_id: 'org_online',
        site_id: 12,
        site_domain: 'app-d.test',
        kind: 'draft_reply',
        thread_id: 105,
        status: 'failed',
        error_message: 'lease_expired',
        created_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 12 * MINUTE_MS),
        lease_expires_at: null,
      },
    ];

    const hits = classifyAgentJobStuck(rows, NOW, {
      skipQueuedOrgIds: new Set(['org_offline']),
    });
    expect(hits).toHaveLength(2);
    expect(hits[1]).toMatchObject({
      code: 'agent_job_stuck',
      siteId: 12,
      detail: {
        domain: 'app-d.test',
        oldest_job_uid: 'job_reclaimed_lease_expired',
        status: 'failed',
        stuck_minutes: 12,
      },
    });
    expect(hits[0]).toMatchObject({
      code: 'agent_job_stuck',
      siteId: 10,
      severity: 'p1',
      detail: {
        domain: 'app-b.test',
        stuck_count: 2,
        oldest_job_id: 3,
        oldest_job_uid: 'job_running_lease_expired',
        status: 'running',
        thread_id: 102,
        stuck_minutes: 25,
      },
    });
  });
});

describe('classifyTelegramBotError', () => {
  test('redacts bot tokens, flags error and active+last_error bots, ignores clean paused bots', () => {
    expect(
      sanitizeTelegramError(
        'request to https://api.telegram.org/bot123456789:AAH_secret_token_value_123456/getUpdates failed',
      ),
    ).toBe('request to https://api.telegram.org/bot[REDACTED]/getUpdates failed');

    const rows: TelegramBotErrorCandidateRow[] = [
      {
        bot_id: 1,
        site_id: 6,
        site_domain: 'app-a.test',
        bot_username: 'a_support_bot',
        ingest_mode: 'webhook',
        status: 'error',
        last_error: 'bot987654321:ABCDEFGHIJKLMNOPQRSTUVWX webhook 401 unauthorized',
        updated_at: NOW,
      },
      {
        bot_id: 2,
        site_id: 7,
        site_domain: 'app-b.test',
        bot_username: null,
        ingest_mode: 'polling',
        status: 'active',
        last_error: '409 Conflict: terminated by other getUpdates request',
        updated_at: NOW,
      },
      {
        bot_id: 3,
        site_id: 8,
        site_domain: 'app-c.test',
        bot_username: 'clean_paused_bot',
        ingest_mode: 'polling',
        status: 'paused',
        last_error: 'stale error from paused setup',
        updated_at: NOW,
      },
      {
        bot_id: 4,
        site_id: 9,
        site_domain: 'app-d.test',
        bot_username: 'healthy_bot',
        ingest_mode: 'polling',
        status: 'active',
        last_error: '   ',
        updated_at: NOW,
      },
    ];

    const hits = classifyTelegramBotError(rows);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      code: 'telegram_bot_error',
      siteId: 6,
      scopeKey: 'bot:1',
      severity: 'p1',
      detail: {
        domain: 'app-a.test',
        bot_id: 1,
        last_error: 'bot[REDACTED] webhook 401 unauthorized',
      },
    });
    expect(hits[1]).toMatchObject({
      code: 'telegram_bot_error',
      siteId: 7,
      scopeKey: 'bot:2',
      severity: 'p1',
      detail: {
        domain: 'app-b.test',
        bot_id: 2,
        last_error: '409 Conflict: terminated by other getUpdates request',
      },
    });
  });
});

describe('classifyInboxDeliveryFailed', () => {
  test('aggregates recent failed/unknown and stuck queued/sending deliveries per site without PII', () => {
    const rows: InboxDeliveryFailedCandidateRow[] = [
      {
        id: 1,
        delivery_uid: 'dl_failed_recent',
        site_id: 6,
        site_domain: 'app-a.test',
        thread_id: 50,
        provider: 'resend',
        status: 'failed',
        attempt_count: 5,
        available_at: new Date(NOW.getTime() - 2 * HOUR_MS),
        accepted_at: new Date(NOW.getTime() - 2 * HOUR_MS),
        lease_expires_at: null,
        failed_at: new Date(NOW.getTime() - 1 * HOUR_MS),
        updated_at: new Date(NOW.getTime() - 1 * HOUR_MS),
        last_error_code: 'resend_5xx',
      },
      {
        id: 2,
        delivery_uid: 'dl_stuck_queued',
        site_id: 6,
        site_domain: 'app-a.test',
        thread_id: 51,
        provider: 'telegram',
        status: 'queued',
        attempt_count: 1,
        available_at: new Date(NOW.getTime() - 11 * MINUTE_MS),
        accepted_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        lease_expires_at: null,
        failed_at: null,
        updated_at: new Date(NOW.getTime() - 15 * MINUTE_MS),
        last_error_code: 'telegram_rate_limited',
      },
      {
        id: 3,
        delivery_uid: 'dl_unknown_recent',
        site_id: 6,
        site_domain: 'app-a.test',
        thread_id: 52,
        provider: 'telegram',
        status: 'unknown',
        attempt_count: 1,
        available_at: new Date(NOW.getTime() - 3 * HOUR_MS),
        accepted_at: new Date(NOW.getTime() - 3 * HOUR_MS),
        lease_expires_at: null,
        failed_at: new Date(NOW.getTime() - 3 * HOUR_MS),
        updated_at: new Date(NOW.getTime() - 3 * HOUR_MS),
        last_error_code: 'ambiguous_timeout',
      },
      // Sending expired > 5m on site 7.
      {
        id: 4,
        delivery_uid: 'dl_sending_stuck',
        site_id: 7,
        site_domain: 'app-b.test',
        thread_id: 60,
        provider: 'cloudflare_email',
        status: 'sending',
        attempt_count: 1,
        available_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        accepted_at: new Date(NOW.getTime() - 20 * MINUTE_MS),
        lease_expires_at: new Date(NOW.getTime() - 6 * MINUTE_MS),
        failed_at: null,
        updated_at: new Date(NOW.getTime() - 16 * MINUTE_MS),
        last_error_code: null,
      },
      // Old failed > 24h and healthy queued/sending — ignored.
      {
        id: 5,
        delivery_uid: 'dl_old_failed',
        site_id: 8,
        site_domain: 'app-c.test',
        thread_id: 70,
        provider: 'resend',
        status: 'failed',
        attempt_count: 5,
        available_at: new Date(NOW.getTime() - 30 * HOUR_MS),
        accepted_at: new Date(NOW.getTime() - 30 * HOUR_MS),
        lease_expires_at: null,
        failed_at: new Date(NOW.getTime() - 25 * HOUR_MS),
        updated_at: new Date(NOW.getTime() - 25 * HOUR_MS),
        last_error_code: 'old_err',
      },
      {
        id: 6,
        delivery_uid: 'dl_fresh_backoff_queued',
        site_id: 8,
        site_domain: 'app-c.test',
        thread_id: 71,
        provider: 'telegram',
        status: 'queued',
        attempt_count: 1,
        available_at: new Date(NOW.getTime() + 60_000),
        accepted_at: new Date(NOW.getTime() - 5 * MINUTE_MS),
        lease_expires_at: null,
        failed_at: null,
        updated_at: new Date(NOW.getTime() - 5 * MINUTE_MS),
        last_error_code: 'telegram_rate_limited',
      },
      {
        id: 7,
        delivery_uid: 'dl_provider_bounced',
        site_id: 9,
        site_domain: 'app-d.test',
        thread_id: 80,
        provider: 'resend',
        status: 'sent',
        attempt_count: 1,
        available_at: new Date(NOW.getTime() - 30 * MINUTE_MS),
        accepted_at: new Date(NOW.getTime() - 30 * MINUTE_MS),
        lease_expires_at: null,
        failed_at: null,
        provider_event_status: 'bounced',
        provider_event_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
        updated_at: new Date(NOW.getTime() - 10 * MINUTE_MS),
        last_error_code: null,
      },
    ];

    const hits = classifyInboxDeliveryFailed(rows, NOW);
    expect(hits).toHaveLength(3);
    expect(hits[2]).toMatchObject({
      code: 'inbox_delivery_failed',
      siteId: 9,
      detail: {
        domain: 'app-d.test',
        affected_count: 1,
        failed_count: 1,
        oldest_delivery_uid: 'dl_provider_bounced',
      },
    });
    expect(hits[0]).toMatchObject({
      code: 'inbox_delivery_failed',
      siteId: 6,
      severity: 'p1',
      detail: {
        domain: 'app-a.test',
        affected_count: 3,
        failed_count: 1,
        unknown_count: 1,
        stuck_count: 1,
        oldest_delivery_uid: 'dl_unknown_recent',
        provider: 'telegram',
        last_error_code: 'ambiguous_timeout',
      },
    });
    expect(hits[1]).toMatchObject({
      code: 'inbox_delivery_failed',
      siteId: 7,
      severity: 'p1',
      detail: {
        domain: 'app-b.test',
        affected_count: 1,
        stuck_count: 1,
        oldest_delivery_uid: 'dl_sending_stuck',
      },
    });
  });
});

describe('classifyFeatureGrantExpiring', () => {
  test('emits P1 for expiring grants within 14d and P0 with distinct scopeKey once lapsed', () => {
    const rows: FeatureGrantExpiringCandidateRow[] = [
      {
        grant_uid: 'fg_lapsed',
        org_id: 'org_1',
        org_slug: 'org-a',
        feature_key: 'unified_inbox',
        expires_at: new Date(NOW.getTime() - 2 * DAY_MS),
      },
      {
        grant_uid: 'fg_expiring',
        org_id: 'org_2',
        org_slug: 'org-b',
        feature_key: 'unified_inbox',
        expires_at: new Date(NOW.getTime() + 5 * DAY_MS),
      },
      {
        grant_uid: 'fg_safe',
        org_id: 'org_3',
        org_slug: 'org-c',
        feature_key: 'unified_inbox',
        expires_at: new Date(NOW.getTime() + 30 * DAY_MS),
      },
    ];

    const hits = classifyFeatureGrantExpiring(rows, NOW, { isGrantEnforced: () => true });
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      code: 'feature_grant_expiring',
      siteId: null,
      scopeKey: 'grant:org-a:unified_inbox:lapsed',
      severity: 'p0',
      detail: {
        org_slug: 'org-a',
        feature_key: 'unified_inbox',
        grant_uid: 'fg_lapsed',
        state: 'lapsed',
        days_remaining: -2,
      },
    });
    expect(hits[1]).toMatchObject({
      code: 'feature_grant_expiring',
      siteId: null,
      scopeKey: 'grant:org-b:unified_inbox:expiring',
      severity: 'p1',
      detail: {
        org_slug: 'org-b',
        feature_key: 'unified_inbox',
        grant_uid: 'fg_expiring',
        state: 'expiring',
        days_remaining: 5,
      },
    });

    // When a feature is default-on (not grant-enforced), legacy grant rows stay silent.
    expect(classifyFeatureGrantExpiring(rows, NOW, { isGrantEnforced: () => false })).toHaveLength(
      0,
    );
  });
});
