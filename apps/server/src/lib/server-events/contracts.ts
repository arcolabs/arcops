import crypto from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '@/lib/idempotency';

// Wire contract for POST /api/sites/:id/events (token-authenticated server
// events). Pure: no db import, so the bounds are unit-testable without
// DATABASE_URL. Every limit here is enforced before any database work.

export const SERVER_EVENTS_MAX_BATCH = 25;
export const SERVER_EVENT_NAME_MAX = 64;
export const SERVER_EVENT_PROPS_MAX_BYTES = 4_000; // same cap as /api/collect props
export const SERVER_EVENT_PROPS_MAX_KEYS = 50;
// A Stripe webhook is retried for up to 3 days; a queued product job may lag
// further. Older facts are refused so a replayed archive cannot backdate data.
export const SERVER_EVENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Clock skew allowance for a product server running slightly ahead. Within it
// the timestamp is clamped to the receive time; beyond it the request fails.
export const SERVER_EVENT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
// Room for a full batch with maximal props plus envelope overhead.
export const SERVER_EVENTS_MAX_BODY_BYTES = 128 * 1024;

// lower_snake words, optionally namespaced with '.' or ':' (pack_purchased,
// billing.subscription_started). No spaces, no '$' system names.
export const SERVER_EVENT_NAME_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)*$/;
// Opaque client key, e.g. "stripe:evt_1Q...:pack_purchased".
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\-]*$/;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const externalId = z.string().trim().min(1).max(200);

const propsSchema = z
  .record(z.string().min(1).max(100), z.unknown())
  .refine((value) => Object.keys(value).length <= SERVER_EVENT_PROPS_MAX_KEYS, {
    message: `props may have at most ${SERVER_EVENT_PROPS_MAX_KEYS} keys.`,
  })
  .refine((value) => jsonBytes(value) <= SERVER_EVENT_PROPS_MAX_BYTES, {
    message: `props must be at most ${SERVER_EVENT_PROPS_MAX_BYTES} bytes of JSON.`,
  });

export const serverEventInputSchema = z
  .object({
    idempotency_key: z
      .string()
      .min(1)
      .max(200)
      .regex(IDEMPOTENCY_KEY_PATTERN, 'idempotency_key may only contain A-Z a-z 0-9 . _ : -'),
    name: z
      .string()
      .min(1)
      .max(SERVER_EVENT_NAME_MAX)
      .regex(
        SERVER_EVENT_NAME_PATTERN,
        'name must be lower_snake_case (optionally . or : namespaced).',
      ),
    props: propsSchema.optional(),
    visitor_id: externalId.optional(),
    session_id: externalId.optional(),
    user_id: externalId.optional(),
    account_id: externalId.optional(),
    occurred_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export const serverEventsRequestSchema = z
  .object({
    events: z.array(serverEventInputSchema).min(1).max(SERVER_EVENTS_MAX_BATCH),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.events.forEach((event, index) => {
      if (seen.has(event.idempotency_key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['events', index, 'idempotency_key'],
          message: 'idempotency_key must be unique within one request.',
        });
      }
      seen.add(event.idempotency_key);
    });
  });

export type ServerEventInput = z.infer<typeof serverEventInputSchema>;

export type NormalizedServerEvent = ServerEventInput & {
  occurredAt: Date;
  fingerprint: string;
};

export type ServerEventsParseResult =
  | { ok: true; events: NormalizedServerEvent[] }
  | { ok: false; code: 'invalid_events'; message: string; field: string | null };

function containsNul(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some((item) => containsNul(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, item]) => key.includes('\u0000') || containsNul(item, depth + 1),
    );
  }
  return false;
}

// Fingerprint of what the client said, not of what Arcops resolved from it,
// so a retry of the same input always matches its first receipt even when
// the visitor graph has moved on in between.
export function fingerprintServerEvent(event: ServerEventInput): string {
  return crypto.createHash('sha256').update(canonicalJson(event)).digest('hex');
}

export function parseServerEventsRequest(body: unknown, now = new Date()): ServerEventsParseResult {
  // PostgreSQL text and jsonb reject NUL; refuse it here as a 422 instead of
  // letting the write fail as a 500.
  if (containsNul(body)) {
    return {
      ok: false,
      code: 'invalid_events',
      message: 'Event fields may not contain NUL characters.',
      field: null,
    };
  }
  const parsed = serverEventsRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      code: 'invalid_events',
      message: issue?.message ?? 'Invalid events payload.',
      field: issue?.path.join('.') || null,
    };
  }
  const events: NormalizedServerEvent[] = [];
  for (const [index, event] of parsed.data.events.entries()) {
    let occurredAt = now;
    if (event.occurred_at) {
      const at = new Date(event.occurred_at);
      const ageMs = now.getTime() - at.getTime();
      if (ageMs > SERVER_EVENT_MAX_AGE_MS || -ageMs > SERVER_EVENT_MAX_FUTURE_SKEW_MS) {
        return {
          ok: false,
          code: 'invalid_events',
          message: 'occurred_at must be within the last 7 days and at most 5 minutes ahead.',
          field: `events.${index}.occurred_at`,
        };
      }
      occurredAt = at.getTime() > now.getTime() ? now : at;
    }
    events.push({ ...event, occurredAt, fingerprint: fingerprintServerEvent(event) });
  }
  return { ok: true, events };
}

// Synthetic collector coordinates for events Arcops cannot stitch to a
// tracker visitor (posthog 'ph:' precedent). events.session_id/visitor_id are
// NOT NULL but carry no FK to sessions, so no sessions row is fabricated: the
// 'srv:' prefix keeps these out of every session/visitor KPI, and a stable
// per-user visitor keeps one product user's server events in one funnel walk.
export function syntheticVisitorId(
  event: Pick<ServerEventInput, 'user_id' | 'account_id' | 'idempotency_key'>,
): string {
  if (event.user_id) return `srv:u:${event.user_id}`;
  if (event.account_id) return `srv:a:${event.account_id}`;
  return `srv:k:${event.idempotency_key}`;
}

export function syntheticSessionId(event: Pick<ServerEventInput, 'idempotency_key'>): string {
  return `srv:s:${event.idempotency_key}`;
}

export type ServerEventAttribution = 'session' | 'visitor' | 'product_user' | 'synthetic';

export type ServerEventResult = {
  idempotency_key: string;
  status: 'created' | 'duplicate';
  event_id: number | null;
  name: string;
  visitor_id: string;
  session_id: string;
  attribution: ServerEventAttribution;
  product_user_linked: boolean;
};
