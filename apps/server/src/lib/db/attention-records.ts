// src/lib/db/attention-records.ts
// Durable attention/decision records (DELIVERABLE 1) domain module.
//
// A record means "this org (and site, when applicable) needs a human
// decision". The product parks work in states that wait for a human; this
// table is the durable surface of that wait. Minting happens at the exact
// point where work parks (see mintBlockedWorkCardRecord callers in
// organic-work.ts and the employee-control dispatcher); reads and resolution
// go through TenantScope, so every predicate carries the org exactly like
// the rest of the product.
//
// tenant-guard: the raw '@/db/client' may NOT be imported here; the db
// handle arrives as a parameter (the parking path passes its open
// transaction so the record commits atomically with the status flip).
import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import {
  ATTENTION_RESOLUTIONS,
  attentionRecords,
  growthWorkCards,
  type AttentionResolution,
} from '@/db/schema';
import { TenantError, type RawDb, type TenantScope } from './internal';
import { writeAuditEvent } from './audit-events';

export interface AttentionRecordSummary {
  id: number;
  recordUid: string;
  orgId: string;
  siteId: number | null;
  kind: string;
  subjectType: string;
  subjectId: string;
  occurrenceKey: string;
  reason: string;
  resolvedAt: Date | null;
  resolution: string | null;
  resolvedBy: string | null;
  createdAt: Date;
}

export interface ListAttentionRecordsFilter {
  siteId?: number;
  status?: 'open' | 'resolved';
  kind?: string;
  // Keyset cursor: rows are returned newest-first; pass the previous page's
  // next_cursor to walk backwards (same shape as the calendar history read).
  beforeId?: number;
  limit?: number;
}

export interface MintAttentionRecordInput {
  // System contexts (employee-control dispatcher) have no TenantScope; they
  // may omit orgId and the mint derives the org from the site row. A supplied
  // orgId is a CLAIM, never an override: the mint verifies it against the
  // site row inside the same transaction before any write, and a
  // contradiction throws (no row written, never silently preferred).
  // Org-level records (site_id NULL, allowed by the schema) are NOT mintable
  // through this function today; when they are, the org must come from a
  // TenantScope, never from an unvalidated argument.
  orgId?: string;
  siteId: number;
  kind: string;
  subjectType: string;
  subjectId: string;
  occurrenceKey: string;
  reason: string;
  now?: Date;
}

export function newAttentionRecordUid(): string {
  return `attn_${randomUUID()}`;
}

function present(row: typeof attentionRecords.$inferSelect): AttentionRecordSummary {
  return {
    id: row.id,
    recordUid: row.recordUid,
    orgId: row.orgId,
    siteId: row.siteId,
    kind: row.kind,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    occurrenceKey: row.occurrenceKey,
    reason: row.reason,
    resolvedAt: row.resolvedAt,
    resolution: row.resolution,
    resolvedBy: row.resolvedBy,
    createdAt: row.createdAt,
  };
}

// Mint a record for a condition that just started waiting for a human.
// Idempotent on the occurrence key: when an open record for the same
// (org, site, kind, occurrence_key) already exists, the existing row is
// returned with created=false and NO second open record is inserted.
export async function mintAttentionRecord(
  db: RawDb,
  input: MintAttentionRecordInput,
): Promise<{ record: AttentionRecordSummary | null; created: boolean }> {
  const now = input.now ?? new Date();
  // Resolve the site's org inside the same transaction BEFORE the insert.
  // When the caller supplies an orgId (a claim), it must agree with the site
  // row: a contradiction is a cross-tenant write attempt and is refused with
  // a typed error, writing nothing. Never silently prefer one of the two.
  const rows = (await db.execute(
    sql<{ org_id: string }>`SELECT org_id FROM sites WHERE id = ${input.siteId} LIMIT 1`,
  )) as Array<{ org_id: string }>;
  const siteOrgId = rows[0]?.org_id;
  if (!siteOrgId) return { record: null, created: false };
  if (input.orgId && input.orgId !== siteOrgId) {
    throw new TenantError(
      409,
      'attention_record_org_mismatch',
      `Site ${input.siteId} does not belong to org ${input.orgId}; refusing to mint the record.`,
    );
  }
  const orgId = siteOrgId;
  const recordUid = newAttentionRecordUid();
  const inserted = await db
    .insert(attentionRecords)
    .values({
      recordUid,
      orgId,
      siteId: input.siteId,
      kind: input.kind,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      occurrenceKey: input.occurrenceKey,
      reason: input.reason,
      createdAt: now,
    })
    .onConflictDoNothing({
      target: [
        attentionRecords.orgId,
        attentionRecords.siteId,
        attentionRecords.kind,
        attentionRecords.occurrenceKey,
      ],
      where: isNull(attentionRecords.resolvedAt),
    })
    .returning();
  if (inserted.length > 0) return { record: present(inserted[0]), created: true };

  const [existing] = await db
    .select()
    .from(attentionRecords)
    .where(
      and(
        eq(attentionRecords.orgId, orgId),
        eq(attentionRecords.siteId, input.siteId),
        eq(attentionRecords.kind, input.kind),
        eq(attentionRecords.occurrenceKey, input.occurrenceKey),
        isNull(attentionRecords.resolvedAt),
      ),
    )
    .limit(1);
  return { record: existing ? present(existing) : null, created: false };
}

// Convenience for the one minting site implemented today: a growth work card
// parked as `blocked`. Called in one line from the parking transaction; the
// occurrence key is scoped to the card so repeated failures of the same card
// collapse onto one open record. A genuinely new record appends its two
// durable audit events (work_card.blocked + attention_record.opened) in the
// same transaction, each idempotent on the occurrence identity.
export async function mintBlockedWorkCardRecord(
  db: RawDb,
  input: {
    orgId?: string;
    siteId: number;
    workCardId: number;
    failureCode: string;
    actor: string;
    now?: Date;
  },
): Promise<{ record: AttentionRecordSummary | null; created: boolean }> {
  const [card] = await db
    .select({ workCardUid: growthWorkCards.workCardUid })
    .from(growthWorkCards)
    .where(eq(growthWorkCards.id, input.workCardId))
    .limit(1);
  if (!card) return { record: null, created: false };
  const minted = await mintAttentionRecord(db, {
    orgId: input.orgId,
    siteId: input.siteId,
    kind: 'work_card_blocked',
    subjectType: 'growth_work_card',
    subjectId: card.workCardUid,
    occurrenceKey: `work-card-blocked:${card.workCardUid}`,
    reason: `Work card parked as blocked: ${input.failureCode}. A human must decide whether to retry, rework, or dismiss it.`,
    now: input.now,
  });
  const record = minted.record;
  if (record && minted.created) {
    const orgId = record.orgId;
    const occurredAt = input.now ?? new Date();
    await writeAuditEvent(db, {
      orgId,
      siteId: input.siteId,
      actor: input.actor,
      action: 'work_card.blocked',
      subjectType: 'growth_work_card',
      subjectId: card.workCardUid,
      payloadJson: { failureCode: input.failureCode },
      idempotencyKey: `work-card-blocked:${orgId}:${input.siteId}:${card.workCardUid}:${record.recordUid}`,
      occurredAt,
    });
    await writeAuditEvent(db, {
      orgId,
      siteId: input.siteId,
      actor: input.actor,
      action: 'attention_record.opened',
      subjectType: 'attention_record',
      subjectId: record.recordUid,
      payloadJson: {
        kind: record.kind,
        subject_type: record.subjectType,
        subject_id: record.subjectId,
      },
      idempotencyKey: `attention-record-opened:${orgId}:${record.recordUid}`,
      occurredAt,
    });
  }
  return minted;
}

// List records for the scope's org, newest first. Tenant boundary is the
// org predicate; a site filter narrows within the org.
export async function listAttentionRecords(
  scope: TenantScope,
  filter: ListAttentionRecordsFilter,
): Promise<{ records: AttentionRecordSummary[]; nextCursor: number | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 200);
  const conds = [eq(attentionRecords.orgId, scope.orgId)];
  if (filter.siteId !== undefined) conds.push(eq(attentionRecords.siteId, filter.siteId));
  if (filter.status === 'open') conds.push(isNull(attentionRecords.resolvedAt));
  if (filter.status === 'resolved') conds.push(isNotNull(attentionRecords.resolvedAt));
  if (filter.kind !== undefined) conds.push(eq(attentionRecords.kind, filter.kind));
  if (filter.beforeId !== undefined) conds.push(lt(attentionRecords.id, filter.beforeId));

  const rows = await scope.db
    .select()
    .from(attentionRecords)
    .where(and(...conds))
    .orderBy(desc(attentionRecords.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    records: page.map(present),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  };
}

// Resolve a record: stamp resolution/resolved_by/resolved_at. The org
// predicate is the tenant boundary; a record in another org is "not found",
// never leaked. Resolving an already-resolved record is an idempotent no-op
// returning the stored resolution (first write wins).
export async function resolveAttentionRecord(
  scope: TenantScope,
  input: {
    recordUid: string;
    resolution: AttentionResolution | string;
    resolvedBy: string;
    now?: Date;
  },
): Promise<AttentionRecordSummary> {
  if (!ATTENTION_RESOLUTIONS.includes(input.resolution as AttentionResolution)) {
    throw new TenantError(
      422,
      'invalid_attention_resolution',
      `Resolution must be one of: ${ATTENTION_RESOLUTIONS.join(', ')}.`,
    );
  }
  const now = input.now ?? new Date();
  const updated = await scope.db
    .update(attentionRecords)
    .set({
      resolvedAt: now,
      resolution: input.resolution,
      resolvedBy: input.resolvedBy,
    })
    .where(
      and(
        eq(attentionRecords.recordUid, input.recordUid),
        eq(attentionRecords.orgId, scope.orgId),
        isNull(attentionRecords.resolvedAt),
      ),
    )
    .returning();
  if (updated.length > 0) {
    const record = present(updated[0]);
    // Same transaction as the resolution stamp; the idempotency key is the
    // record identity, so an idempotent re-resolve can never duplicate.
    await writeAuditEvent(scope.db, {
      orgId: scope.orgId,
      siteId: record.siteId,
      actor: input.resolvedBy,
      action: 'attention_record.resolved',
      subjectType: 'attention_record',
      subjectId: record.recordUid,
      payloadJson: { resolution: record.resolution },
      idempotencyKey: `attention-record-resolved:${scope.orgId}:${record.recordUid}`,
      occurredAt: now,
    });
    return record;
  }

  const [existing] = await scope.db
    .select()
    .from(attentionRecords)
    .where(
      and(eq(attentionRecords.recordUid, input.recordUid), eq(attentionRecords.orgId, scope.orgId)),
    )
    .limit(1);
  if (!existing) {
    throw new TenantError(404, 'attention_record_not_found', 'Attention record not found.');
  }
  return present(existing);
}
