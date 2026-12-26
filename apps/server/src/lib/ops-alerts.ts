// src/lib/ops-alerts.ts
//
// V1 §10 "只给我们" alerting lane (2026-10-12): a minimal Lark custom-bot text
// post for operator-facing alerts (run/sandbox/readback failures, provider
// outages, budget trips, and expected-event misses from
// ops-expected-events.ts). Content is always our own deterministic facts, so a
// plain text message is sufficient — no card rendering, no untrusted content.
//
// Contract (V1 §10, slices S2 + S18):
//   * one alert per (code, siteId) at most every 6 h — expected events stay
//     violated for days, and re-alerting every cron tick would spam the ops
//     group. S18 (migration 0100) moved the dedupe off the in-memory Map into
//     ops_alert_deliveries: the Map emptied on every deploy, so still-open
//     conditions re-alerted after each restart. The slot is reserved
//     atomically (INSERT ... ON CONFLICT ... WHERE the previous send is older
//     than the window), so concurrent ticks and deploys can neither
//     double-send nor lose an alert. If the database is unreachable the lane
//     falls back to the in-memory Map so an outage still alerts.
//   * never throw: alerting must never break the caller's tick.
//   * never log the webhook URL (secrets policy — the URL is a credential).

import { sql } from 'drizzle-orm';

export type OpsAlertSeverity = 'p0' | 'p1' | 'p2' | 'info';

export interface OpsAlertInput {
  code: string;
  siteId?: number | null;
  siteDomain?: string | null;
  scopeKey?: string | null;
  title: string;
  severity?: OpsAlertSeverity;
  detail?: Record<string, unknown>;
}

const DEFAULT_EDGE_EVENTS_URL = 'https://edge.arcops.cc/v1/events';

function resolveEdgeEventsUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_EDGE_EVENTS_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      parsed.pathname = '/v1/events';
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

const DEDUPE_WINDOW_MS = 6 * 60 * 60 * 1000;
const DETAIL_MAX_LINES = 6;
const DETAIL_VALUE_MAX = 200;
// Bound on the fallback dedupe map so a long process cannot grow it without
// limit. At well under one alert per second this is unreachable; the prune
// below keeps it honest anyway.
const MAX_TRACKED_KEYS = 5000;

const lastAttemptAt = new Map<string, number>();

// systemDb is imported lazily: the unit suite runs this module with no
// DATABASE_URL, and src/db/client.ts throws at import time without one.
type SystemDb = (typeof import('@/lib/db/tenant'))['systemDb'];
let cachedSystemDb: SystemDb | null = null;

async function loadSystemDb(): Promise<SystemDb> {
  if (!cachedSystemDb) {
    cachedSystemDb = (await import('@/lib/db/tenant')).systemDb;
  }
  return cachedSystemDb;
}

let dbFallbackLogged = false;

export async function resetOpsAlertDedupeForTests(): Promise<void> {
  lastAttemptAt.clear();
  dbFallbackLogged = false;
  if (!process.env.DATABASE_URL) return;
  try {
    const db = await loadSystemDb();
    await db.execute(sql`DELETE FROM ops_alert_deliveries`);
  } catch {
    // Test helper: with no reachable database the map clear above is the
    // whole reset; pg suites surface a failed delete through their own
    // assertions.
  }
}

// Clears only the process-local fallback map, simulating a restart that kept
// the durable ops_alert_deliveries rows.
export function resetOpsAlertMemoryForTests(): void {
  lastAttemptAt.clear();
}

function stringifyDetailValue(value: unknown): string {
  let s: string;
  if (typeof value === 'string') {
    s = value;
  } else {
    try {
      s = JSON.stringify(value) ?? String(value);
    } catch {
      s = String(value);
    }
  }
  return s.length > DETAIL_VALUE_MAX ? s.slice(0, DETAIL_VALUE_MAX - 1) + '…' : s;
}

export function formatOpsAlertText(input: OpsAlertInput): string {
  const site = input.siteId == null ? '-' : String(input.siteId);
  const lines = [`[Arcops ops] ${input.code} site=${site} ${input.title}`];
  for (const [key, value] of Object.entries(input.detail ?? {}).slice(0, DETAIL_MAX_LINES)) {
    lines.push(`${key}: ${stringifyDetailValue(value)}`);
  }
  return lines.join('\n');
}

function pruneExpired(nowMs: number): void {
  if (lastAttemptAt.size < MAX_TRACKED_KEYS) return;
  for (const [key, at] of lastAttemptAt) {
    if (nowMs - at > DEDUPE_WINDOW_MS) lastAttemptAt.delete(key);
  }
}

type Reservation = 'reserved' | 'deduped' | 'unavailable';

// Claims the durable dedupe slot for this key. Runs on systemDb directly, so
// it never joins (or blocks on) a caller's transaction: callers fire alerts
// with `void`, sometimes from inside a transaction callback. Timestamps are
// bound as ISO strings with an explicit cast: drizzle's raw execute() cannot
// serialize a Date parameter under Bun (ERR_INVALID_ARG_TYPE in bytes.js).
async function reserveDedupeSlot(
  key: string,
  input: OpsAlertInput,
  nowIso: string,
): Promise<Reservation> {
  if (!process.env.DATABASE_URL) return 'unavailable';
  try {
    const db = await loadSystemDb();
    const rows = await db.execute(sql`
      INSERT INTO ops_alert_deliveries (dedupe_key, code, site_id, last_sent_at, send_count)
      VALUES (${key}, ${input.code}, ${input.siteId ?? null}, ${nowIso}::timestamptz, 1)
      ON CONFLICT (dedupe_key) DO UPDATE SET
        last_sent_at = EXCLUDED.last_sent_at,
        send_count = ops_alert_deliveries.send_count + 1
      WHERE ops_alert_deliveries.last_sent_at
            <= EXCLUDED.last_sent_at - ${DEDUPE_WINDOW_MS} * INTERVAL '1 millisecond'
      RETURNING dedupe_key
    `);
    return rows.length > 0 ? 'reserved' : 'deduped';
  } catch (err) {
    if (!dbFallbackLogged) {
      dbFallbackLogged = true;
      console.error(
        `[ops-alerts] dedupe store unavailable, using in-memory fallback: ${(err as Error).message}`,
      );
    }
    return 'unavailable';
  }
}

// A failed send (transport error, non-2xx HTTP status such as 401/5xx, or Lark
// logical error) must NEVER consume the 6 h dedupe slot: rewind our own
// reservation so the next tick retries while still recording `last_status`.
// Guarded on `last_sent_at` so a later reservation is never rewound.
async function releaseDedupeSlot(
  db: SystemDb,
  key: string,
  nowIso: string,
  status = 'transport_error',
): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE ops_alert_deliveries
      SET last_sent_at = 'epoch'::timestamptz,
          last_status = ${status},
          send_count = GREATEST(send_count - 1, 0)
      WHERE dedupe_key = ${key} AND last_sent_at = ${nowIso}::timestamptz
    `);
  } catch {
    // best effort
  }
}

// Informational outcome of the completed send; the dedupe decision itself
// reads last_sent_at alone. Guarded on last_sent_at so a newer reservation's
// status is never overwritten by a stale writer.
async function recordDeliveryStatus(
  db: SystemDb,
  key: string,
  nowIso: string,
  status: string,
): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE ops_alert_deliveries SET last_status = ${status}
      WHERE dedupe_key = ${key} AND last_sent_at = ${nowIso}::timestamptz
    `);
  } catch {
    // best effort
  }
}

function normalizeAlertSiteDomain(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  return cleaned || null;
}

async function resolveAlertSiteDomain(input: OpsAlertInput, db: SystemDb | null): Promise<string> {
  const explicit = normalizeAlertSiteDomain(input.siteDomain);
  if (explicit) return explicit;
  if (input.siteId == null) return 'arcops.cc';
  if (db) {
    try {
      const rows = (await db.execute(
        sql`SELECT domain FROM sites WHERE id = ${input.siteId} LIMIT 1`,
      )) as Array<{ domain?: string | null }>;
      const resolved = normalizeAlertSiteDomain(rows[0]?.domain);
      if (resolved) return resolved;
    } catch {
      // Best-effort lookup; never block alert delivery.
    }
  }
  return `site:${input.siteId}`;
}

function buildEdgeEventPayload(
  input: OpsAlertInput,
  key: string,
  nowIso: string,
  siteDomain: string,
) {
  const scopeKey = input.scopeKey?.trim() || '';
  const baseTarget = input.siteId != null ? `site:${input.siteId}` : 'platform';
  const target =
    input.siteId != null
      ? scopeKey
        ? `${baseTarget}:${scopeKey}`
        : baseTarget
      : scopeKey || 'platform';
  const fingerprintBase = input.siteId != null ? String(input.siteId) : 'platform';
  const fingerprintTarget = scopeKey ? `${fingerprintBase}:${scopeKey}` : fingerprintBase;
  return {
    schema_version: 1 as const,
    source: 'arcops-server',
    source_event_id: `arcops-ops:${key}:${nowIso}`,
    site: siteDomain,
    category: 'incident' as const,
    severity: input.severity ?? 'p1',
    kind: input.code,
    target,
    summary: input.title,
    detail: {
      siteId: input.siteId ?? null,
      ...(siteDomain !== 'arcops.cc' ? { siteDomain } : {}),
      ...(input.detail ?? {}),
    },
    fingerprint_hint: `arcops-server:${input.code}:${fingerprintTarget}`,
  };
}

type TargetDeliveryResult =
  | { ok: true }
  | { ok: false; transportError: boolean; statusCode: string };

async function postOpsAlertTarget(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  validateLarkCode: boolean,
): Promise<TargetDeliveryResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return {
      ok: false,
      transportError: true,
      statusCode: `transport:${(err as Error).message}`,
    };
  }
  if (!res.ok) {
    return { ok: false, transportError: false, statusCode: `http_${res.status}` };
  }
  if (validateLarkCode) {
    // Lark custom bots answer HTTP 200 with a non-zero logical code on failure
    // (same lesson as the events subsystem's lark transport).
    const body = (await res.json().catch(() => null)) as { code?: number; msg?: string } | null;
    if (body && typeof body.code === 'number' && body.code !== 0) {
      return {
        ok: false,
        transportError: false,
        statusCode: `lark_code_${body.code}`,
      };
    }
  }
  return { ok: true };
}

export async function sendOpsAlert(input: OpsAlertInput): Promise<boolean> {
  try {
    const edgeToken = process.env.ARCOPS_EDGE_TOKEN?.trim() || '';
    const larkUrl = process.env.ARCOPS_OPS_LARK_WEBHOOK_URL?.trim() || '';
    const useEdge = edgeToken.length > 0;
    const primaryUrl = useEdge ? resolveEdgeEventsUrl(process.env.ARCOPS_EDGE_URL) : larkUrl;
    if (!primaryUrl) {
      console.log(
        `[ops-alerts] ${input.code} site=${input.siteId ?? '-'} skipped: ARCOPS_EDGE_TOKEN / ARCOPS_OPS_LARK_WEBHOOK_URL not configured`,
      );
      return false;
    }
    const scopeKey = input.scopeKey?.trim() || '';
    const key = scopeKey
      ? `${input.code}|${input.siteId ?? ''}|${scopeKey}`
      : `${input.code}|${input.siteId ?? ''}`;
    const now = new Date();
    const nowIso = now.toISOString();

    const reservation = await reserveDedupeSlot(key, input, nowIso);
    if (reservation === 'deduped') return false;
    const db = reservation === 'reserved' ? await loadSystemDb() : null;
    if (!db) {
      // Database unreachable: fall back to the process-local map so an outage
      // still alerts (accepting that a restart re-alerts).
      const nowMs = now.getTime();
      const previous = lastAttemptAt.get(key);
      if (previous !== undefined && nowMs - previous < DEDUPE_WINDOW_MS) return false;
      pruneExpired(nowMs);
    }

    let result: TargetDeliveryResult;
    if (useEdge) {
      const siteDomain = await resolveAlertSiteDomain(input, db);
      result = await postOpsAlertTarget(
        primaryUrl,
        { 'content-type': 'application/json', authorization: `Bearer ${edgeToken}` },
        buildEdgeEventPayload(input, key, nowIso, siteDomain),
        false,
      );
      if (!result.ok && larkUrl) {
        console.warn(
          `[ops-alerts] ${input.code} edge failed (${result.statusCode}), falling back to Lark`,
        );
        result = await postOpsAlertTarget(
          larkUrl,
          { 'content-type': 'application/json' },
          { msg_type: 'text', content: { text: formatOpsAlertText(input) } },
          true,
        );
      }
    } else {
      result = await postOpsAlertTarget(
        larkUrl,
        { 'content-type': 'application/json' },
        { msg_type: 'text', content: { text: formatOpsAlertText(input) } },
        true,
      );
    }

    if (!result.ok) {
      // Never consume the 6 h dedupe window when delivery failed (transport
      // error, Edge HTTP 401/5xx, or Lark error code): rewind the durable slot
      // and leave the in-memory map unset so the next tick retries.
      const failureStatus = result.transportError ? 'transport_error' : result.statusCode;
      if (db) await releaseDedupeSlot(db, key, nowIso, failureStatus);
      console.error(
        `[ops-alerts] ${input.code} ${result.transportError ? 'send failed' : 'rejected'}: ${result.statusCode}`,
      );
      return false;
    }

    if (!db) lastAttemptAt.set(key, now.getTime());
    if (db) {
      await recordDeliveryStatus(db, key, nowIso, 'ok');
    }
    return true;
  } catch (err) {
    console.error(`[ops-alerts] ${input.code} send failed: ${(err as Error).message}`);
    return false;
  }
}
