// src/db/schema/records.ts
// Durable records (DELIVERABLE 1): attention/decision records.
//
// A row means "this org (and site, when applicable) needs a human decision".
// The wait for a human is durable here, not just a status value on the work
// item: who must act is implicit in the org/site scope, and the resolution
// columns record that someone resolved it and how.
//
// * `kind` is a closed vocabulary (check constraint): the code paths that
//   mint records pass a literal from `ATTENTION_RECORD_KINDS`.
// * `occurrence_key` collapses repeated occurrences of the same condition
//   onto ONE open record (partial unique index over
//   (org_id, site_id, kind, occurrence_key) WHERE resolved_at IS NULL).
//   Resolving a record re-arms the key, so the condition may re-open fresh.
// * Resolution vocabulary is closed: approved / dismissed / obeyed, and the
//   resolved_* columns are all-NULL exactly when the record is open.
// * Tenancy: org_id is NOT NULL; every read/resolve predicate includes the
//   org (TenantScope) exactly like the rest of the product.
import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  uniqueIndex,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organization } from './auth';
import { sites } from './sites';

export const ATTENTION_RECORD_KINDS = ['work_card_blocked'] as const;
export type AttentionRecordKind = (typeof ATTENTION_RECORD_KINDS)[number];

export const ATTENTION_RESOLUTIONS = ['approved', 'dismissed', 'obeyed'] as const;
export type AttentionResolution = (typeof ATTENTION_RESOLUTIONS)[number];

export const attentionRecords = pgTable(
  'attention_records',
  {
    id: serial('id').primaryKey(),
    recordUid: text('record_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    // Nullable: org-level conditions (no site) can park on the workspace.
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    occurrenceKey: text('occurrence_key').notNull(),
    reason: text('reason').notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    resolution: text('resolution'),
    resolvedBy: text('resolved_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('attention_records_uid_uq').on(t.recordUid),
    // One OPEN record per (org, site, kind, occurrence). Repeated occurrences
    // of the same condition collapse onto the open row instead of minting a
    // second one; resolution re-arms the key.
    uniqueIndex('attention_records_open_uq')
      .on(t.orgId, t.siteId, t.kind, t.occurrenceKey)
      .where(sql`${t.resolvedAt} IS NULL`),
    index('attention_records_org_open').on(t.orgId, t.resolvedAt, t.id),
    check('attention_records_kind_ck', sql`${t.kind} IN ('work_card_blocked')`),
    check(
      'attention_records_open_ck',
      sql`(${t.resolvedAt} IS NULL) = (${t.resolution} IS NULL AND ${t.resolvedBy} IS NULL)`,
    ),
    check(
      'attention_records_resolution_ck',
      sql`${t.resolution} IS NULL OR ${t.resolution} IN ('approved', 'dismissed', 'obeyed')`,
    ),
  ],
);

// ── Append-only durable audit log (DELIVERABLE 2) ──────────────────────────
//
// `audit_logs` (schema/audit.ts) is the frozen legacy user-action log (formerly
// behind `arcops audit ls`); it is NOT this. `audit_events` is the durable,
// append-only surface for state transitions the product must be able to
// prove: org + actor + shape-checked namespaced action + subject +
// redacted payload + occurred_at. There is deliberately no update or delete
// API, and migration 0083 installs a row-level trigger so even a direct SQL
// session cannot mutate a row (the pg suite asserts this). Migration 0089
// exempts foreign-key cascades from that trigger, because a cascade is not a
// mutation attempt: without the exemption the first row made the product's own
// site-deletion route raise.
//
// * `action` is a SHAPE-checked namespaced vocabulary: one or more lowercase
//   dot-separated segments. The database enforces the shape rather than a
//   closed list, so an action that already existed on the legacy audit log can
//   be ported without a migration. AUDIT_EVENT_ACTIONS names the ledger's
//   native actions, and a test pins the reviewed vocabulary so a typo in a call
//   site is caught in CI instead of at write time.
// * `actor` is namespaced too: `user:<id>` (human), `employee:<id>` (agent
//   runtime), `system:<module>` and `server:<module>` (server components), and
//   `api_key:<id>` (a request authenticated by an API key). Enforced by CHECK.
// * `site_id` is NULLed rather than cascaded when a site is deleted, so the
//   record outlives its subject: deleting a site must not erase the workspace's
//   history of it. `org_id` still cascades, because a deleted workspace has no
//   reader left.
// * `idempotency_key` stores sha256(caller's logical key): a retried write
//   with the same key collapses onto the committed row instead of
//   duplicating. Unique per org.
// * Tenancy: org_id NOT NULL; every read predicate carries the org.
export const AUDIT_EVENT_ACTIONS = [
  'attention_record.opened',
  'attention_record.resolved',
  'work_card.blocked',
  'work_card.observation_closed',
] as const;
export type AuditEventAction = (typeof AUDIT_EVENT_ACTIONS)[number];

// Actions used only by tenant-isolation tests. Keeping them in a separate
// vocabulary makes the product action list honest while still giving tests a
// reviewed, shape-checked name to use when probing the audit surface.
export const AUDIT_EVENT_TEST_ACTIONS = ['cross_tenant.audit_probe'] as const;
export type AuditEventTestAction = (typeof AUDIT_EVENT_TEST_ACTIONS)[number];

export const auditEvents = pgTable(
  'audit_events',
  {
    id: serial('id').primaryKey(),
    eventUid: text('event_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    // Payload is written redacted by the call site for the ledger's native
    // actions: never secrets, tokens, PII, or full request bodies - identifiers
    // and codes only. The legacy log's rows, when ported, carry the legacy
    // `metadata` verbatim instead: the same bytes the same database already
    // holds, so the redaction above describes the native events, not the
    // history. See `docs/design/audit-ledger-consolidation.md`.
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>(),
    // sha256 of the caller's logical event key; the hashed identity makes a
    // retried write idempotent without storing the raw key material.
    idempotencyKey: text('idempotency_key').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('audit_events_uid_uq').on(t.eventUid),
    uniqueIndex('audit_events_idempotency_uq').on(t.orgId, t.idempotencyKey),
    index('audit_events_org_occurred').on(t.orgId, t.occurredAt, t.id),
    check(
      'audit_events_action_ck',
      // Shape, not a closed list: `domain.event`, one or more lowercase
      // dot-separated segments (`work_card.blocked`, `inbox.thread.close`).
      // The database refuses a malformed action, and a ported call site whose
      // action already existed needs no migration. The reviewed vocabulary is
      // still enforced, one layer up and per writer: `writeAuditEvent` keeps
      // the closed `AUDIT_EVENT_ACTIONS` list for the ledger's own writers and
      // accepts any shape-valid action from the ported path.
      sql`${t.action} ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$'`,
    ),
    // Keep this expression identical to `audit_events_actor_ck` in migration
    // 0089 and to `isAuditActorShape`. A namespace alone is not an actor:
    // `api_key` names no key, so prefix-only let one string stand for every
    // token that ever wrote (the pg suite caught it on 2026-09-15).
    check('audit_events_actor_ck', sql`${t.actor} ~ '^(user|employee|system|server|api_key):.+$'`),
  ],
);
