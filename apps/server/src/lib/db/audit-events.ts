// src/lib/db/audit-events.ts
// Append-only durable audit log (DELIVERABLE 2) domain module.
//
// One row proves one state transition happened: org + actor + closed
// namespaced action + subject reference + redacted payload + occurred_at.
// There is no update or delete API anywhere; migration 0083 installs a
// row-level trigger so even direct SQL cannot mutate a row. Writes are
// idempotent on a hashed identity: the caller passes a logical
// `idempotencyKey`, we store sha256 of it, and a retried write with the same
// key collapses onto the committed row (unique per org).
//
// Scope discipline: only the state transitions reachable from the durable
// records mechanism write here today (work_card.blocked,
// attention_record.opened, attention_record.resolved,
// work_card.observation_closed); instrumenting the whole product is
// deliberately out of scope.
//
// Actor shape: the stored actor is an identity with one of four namespaces
// (the DB CHECK pins them). Product routes build richer strings that also name
// the transport (`browser:ba-user:<id>`, `ts-token:user:<n>`), so `writeAuditEvent`
// normalizes a transport-qualified actor down to its identity before validating.
// That normalization is the fix for a production defect: passing a route actor
// through unchanged made `invalid_audit_actor` throw inside the caller's
// transaction, which rolled back the operator action it was recording
// (2026-09-12: resolving a decision record 422'd and stayed open).
//
// tenant-guard: no '@/db/client' import; the db handle arrives as a parameter
// so callers write in their open transaction.
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, lte, lt } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import { AUDIT_EVENT_ACTIONS, auditEvents, type AuditEventAction } from '@/db/schema';
import { sha256Hex } from '@/lib/hash';
import { TenantError, type TenantScope } from './internal';

export interface AuditEventSummary {
  id: number;
  eventUid: string;
  orgId: string;
  siteId: number | null;
  actor: string;
  action: string;
  subjectType: string;
  subjectId: string;
  payloadJson: Record<string, unknown> | null;
  occurredAt: Date;
  createdAt: Date;
}

export interface WriteAuditEventInput {
  orgId: string;
  siteId?: number | null;
  actor: string;
  action: AuditEventAction | string;
  vocabulary?: 'native' | 'ported';
  subjectType: string;
  subjectId: string;
  payloadJson?: Record<string, unknown>;
  // Logical identity of the event. Retried writes with the same key do not
  // duplicate; the stored identity is sha256 of this key.
  idempotencyKey: string;
  occurredAt?: Date;
}

export interface ListAuditEventsFilter {
  siteId?: number;
  actor?: string;
  action?: string;
  from?: Date;
  to?: Date;
  // Keyset cursor, newest-first (same shape as attention_records).
  beforeId?: number;
  limit?: number;
}

export function newAuditEventUid(): string {
  return `aud_${randomUUID()}`;
}

function present(row: typeof auditEvents.$inferSelect): AuditEventSummary {
  return {
    id: row.id,
    eventUid: row.eventUid,
    orgId: row.orgId,
    siteId: row.siteId,
    actor: row.actor,
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    payloadJson: row.payloadJson,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

// Actor namespaces: `user:<id>` (human), `employee:<id>` (agent runtime),
// `system:<module>` and `server:<module>` (server components; `server:` is
// the convention growth_work_card_events already uses for its actor column),
// and `api_key:<id>` (a request authenticated by an API key, which the legacy
// audit log recorded as `api_key_id`).
const ACTOR_NAMESPACES = ['user', 'employee', 'system', 'server', 'api_key'] as const;

// Keep this expression identical to the audit_events_action_ck CHECK in
// migration 0089 (and `isAuditActorShape` to audit_events_actor_ck). The native action list below remains the typed vocabulary
// owned by this module; ported legacy actions use the same database shape.
const AUDIT_ACTION_SHAPE = /^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$/;

export function isAuditActionShape(action: string): boolean {
  return AUDIT_ACTION_SHAPE.test(action);
}

// A namespace alone is not an actor: `api_key` names no key, so the one string
// would stand for every token that ever wrote, and `user` would stand for
// everyone. The rule is `<namespace>:<identity>`, the same rule migration 0089
// puts on the column, so a caller cannot get a different answer from the
// database than from this function.
export function isAuditActorShape(actor: string): boolean {
  return new RegExp(`^(${ACTOR_NAMESPACES.join('|')}):.+$`).test(actor);
}

// How a request arrived, when the product actor says so. The audit record wants
// the identity the schema understands, not the transport: a recorded action has
// to name WHO decided, and the same human must not appear as two different
// actors depending on whether they used the dashboard or a token.
const ACTOR_TRANSPORT_PREFIXES = ['browser', 'ts-token'] as const;
const ACTOR_IDENTITY_MARKERS = ['user', 'ba-user'] as const;

// `browser:ba-user:<id>` -> `user:<id>`; `ts-token:user:<n>` -> `user:<n>`.
// Anything already namespaced, and anything whose shape this does not
// recognize, is returned untouched so the validation below refuses it loudly
// instead of guessing an identity.
export function normalizeAuditActor(actor: string): string {
  const segments = actor.split(':').filter(Boolean);
  const [head, ...rest] = segments;
  if (!head) return actor;
  if ((ACTOR_NAMESPACES as readonly string[]).includes(head)) return actor;
  if (!(ACTOR_TRANSPORT_PREFIXES as readonly string[]).includes(head)) return actor;
  const identity = rest.filter(
    (segment) => !(ACTOR_IDENTITY_MARKERS as readonly string[]).includes(segment),
  );
  return identity.length === 1 ? `user:${identity[0]}` : actor;
}

// Append one event. Idempotent: a conflicting (org, idempotency_key) row
// means the exact write already committed, so we return created=false and
// no second row lands. Nothing here ever updates or deletes.
//
// NOT a tenant gate: it validates only the actor namespace and the action, then
// stores `orgId`/`siteId` as given. Tenant safety rests on callers passing
// scope-derived values (e.g. `scope.orgId`) and on every read being org-scoped
// (`listAuditEvents` filters on `scope.orgId` first). Do not pass a caller- or
// request-supplied org here and expect this function to refuse it.
export async function writeAuditEvent(
  db: DBOrTx,
  input: WriteAuditEventInput,
): Promise<{ event: AuditEventSummary | null; created: boolean }> {
  const actor = normalizeAuditActor(input.actor);
  if (!isAuditActorShape(actor)) {
    throw new TenantError(
      422,
      'invalid_audit_actor',
      `Actor must be namespaced and name an identity: ${ACTOR_NAMESPACES.map((n) => `${n}:<id>`).join(' / ')}.`,
    );
  }
  const actionValid =
    input.vocabulary === 'ported'
      ? isAuditActionShape(input.action)
      : AUDIT_EVENT_ACTIONS.includes(input.action as AuditEventAction);
  if (!actionValid) {
    throw new TenantError(
      422,
      'invalid_audit_action',
      input.vocabulary === 'ported'
        ? 'Ported action must be lowercase dot-separated segments.'
        : `Action must be one of: ${AUDIT_EVENT_ACTIONS.join(', ')}.`,
    );
  }
  const eventUid = newAuditEventUid();
  const inserted = await db
    .insert(auditEvents)
    .values({
      eventUid,
      orgId: input.orgId,
      siteId: input.siteId ?? null,
      actor,
      action: input.action,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      payloadJson: input.payloadJson ?? null,
      idempotencyKey: sha256Hex(input.idempotencyKey),
      occurredAt: input.occurredAt ?? new Date(),
    })
    .onConflictDoNothing({
      target: [auditEvents.orgId, auditEvents.idempotencyKey],
    })
    .returning();
  if (inserted.length > 0) return { event: present(inserted[0]), created: true };
  const [existing] = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.orgId, input.orgId),
        eq(auditEvents.idempotencyKey, sha256Hex(input.idempotencyKey)),
      ),
    )
    .limit(1);
  return { event: existing ? present(existing) : null, created: false };
}

// List events for the scope's org, newest first. The org predicate is the
// tenant boundary; site/actor/action/time filters narrow within the org.
// Read-only by design - the append-only trigger rejects any mutation.
export async function listAuditEvents(
  scope: TenantScope,
  filter: ListAuditEventsFilter,
): Promise<{ events: AuditEventSummary[]; nextCursor: number | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 200);
  const conds = [eq(auditEvents.orgId, scope.orgId)];
  if (filter.siteId !== undefined) conds.push(eq(auditEvents.siteId, filter.siteId));
  if (filter.actor !== undefined) conds.push(eq(auditEvents.actor, filter.actor));
  if (filter.action !== undefined) conds.push(eq(auditEvents.action, filter.action));
  if (filter.from !== undefined) conds.push(gte(auditEvents.occurredAt, filter.from));
  if (filter.to !== undefined) conds.push(lte(auditEvents.occurredAt, filter.to));
  if (filter.beforeId !== undefined) conds.push(lt(auditEvents.id, filter.beforeId));

  const rows = await scope.db
    .select()
    .from(auditEvents)
    .where(and(...conds))
    .orderBy(desc(auditEvents.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    events: page.map(present),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  };
}

// Which actions this scope's log actually holds, so the operator's Action
// filter can offer what is there instead of a hand-maintained list. That list
// is how `work_card.observation_closed` came to appear in the log while staying
// unselectable (2026-09-12), and the audited surface is far wider than any list
// worth maintaining by hand.
//
// Org-scoped like every read here. It honours the site filter, because an
// operator looking at one product should not be offered another's actions, and
// deliberately ignores the actor/action/time filters: picking one action must
// not empty the list that offered it.
export async function listAuditEventActions(
  scope: TenantScope,
  filter: { siteId?: number } = {},
): Promise<string[]> {
  const conds = [eq(auditEvents.orgId, scope.orgId)];
  if (filter.siteId !== undefined) conds.push(eq(auditEvents.siteId, filter.siteId));
  const rows = await scope.db
    .selectDistinct({ action: auditEvents.action })
    .from(auditEvents)
    .where(and(...conds))
    .orderBy(auditEvents.action)
    .limit(200);
  return rows.map((row) => row.action);
}
