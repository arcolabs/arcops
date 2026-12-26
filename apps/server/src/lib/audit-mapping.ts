import { randomUUID } from 'node:crypto';
import { isAuditActionShape } from './db/audit-events';
import type { LogAuditInput } from './audit';

export type MappedAuditEvent = {
  orgId: string;
  siteId: number | null;
  actor: string;
  action: string;
  vocabulary: 'ported';
  subjectType: string;
  subjectId: string;
  payloadJson?: Record<string, unknown>;
  // This is the logical key passed to writeAuditEvent, which stores its sha256.
  idempotencyKey: string;
  occurredAt: Date;
  actionDegraded: boolean;
};

export type MappedLegacyAudit = {
  orgId: string | null;
  ledger: MappedAuditEvent | null;
};

function nonEmpty(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeAction(action: string): string {
  const sanitized = action
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return sanitized || 'unknown';
}

function mappedAction(action: string): { value: string; degraded: boolean } {
  if (isAuditActionShape(action)) return { value: action, degraded: false };
  return { value: `legacy.${sanitizeAction(action)}`, degraded: true };
}

function actorFor(input: LogAuditInput, action: string): string {
  const user = input.user ?? input.req?.user ?? null;
  if (user?.userId != null) return `user:${user.userId}`;
  const email = nonEmpty(user?.email);
  // The legacy writer stamped API-key writes into the *email* column as
  // `api-key:<id>`; 329 of the 861 rows ported on 2026-09-16 carry that marker.
  // Reading it as a person files an API key's action under `user:`, which is the
  // quiet-falsehood class this ledger exists to remove. The rule is deliberately
  // narrow: the marker must be shaped like an id (no `@`, no whitespace), so a
  // real address is never re-read as a key, and a real `userId` still wins above.
  const syntheticKey = /^api-key:([^@\s]+)$/.exec(email ?? '');
  if (syntheticKey) return `api_key:${nonEmpty(input.req?.apiKey?.id) ?? syntheticKey[1]}`;
  if (email) return `user:${email}`;
  const apiKeyId = nonEmpty(input.req?.apiKey?.id);
  if (apiKeyId) return `api_key:${apiKeyId}`;
  const module = nonEmpty(action.split('.')[0]) ?? 'audit';
  return `server:${module}`;
}

function subjectFor(input: LogAuditInput, orgId: string, siteId: number | null) {
  const targetType = nonEmpty(input.targetType);
  const targetId = input.targetId == null ? null : String(input.targetId).trim();
  if (targetType && targetId) return { subjectType: targetType, subjectId: targetId };
  if (siteId != null) return { subjectType: 'site', subjectId: String(siteId) };
  return { subjectType: 'workspace', subjectId: orgId };
}

function payloadFor(input: LogAuditInput): Record<string, unknown> | undefined {
  const metadata = input.metadata;
  const payload =
    metadata == null ? undefined : isPlainObject(metadata) ? { ...metadata } : { metadata };
  const apiKeyId = nonEmpty(input.req?.apiKey?.id);
  const scope = nonEmpty(input.req?.apiKey?.scope);
  if (!payload && !apiKeyId && !scope) return undefined;
  return { ...(payload ?? {}), ...(apiKeyId ? { apiKeyId } : {}), ...(scope ? { scope } : {}) };
}

export function mapLegacyAuditInput(
  input: LogAuditInput,
  occurredAt = new Date(),
): MappedLegacyAudit {
  const user = input.user ?? input.req?.user ?? null;
  const orgId = input.req?.org?.orgId ?? null;
  const siteId = input.siteId ?? null;
  const action = mappedAction(input.action);
  if (!orgId) return { orgId, ledger: null };

  const subject = subjectFor(input, orgId, siteId);
  return {
    orgId,
    ledger: {
      orgId,
      siteId,
      actor: actorFor(input, input.action),
      action: action.value,
      vocabulary: 'ported',
      subjectType: subject.subjectType,
      subjectId: subject.subjectId,
      payloadJson: payloadFor(input),
      idempotencyKey: randomUUID(),
      occurredAt,
      actionDegraded: action.degraded,
    },
  };
}
