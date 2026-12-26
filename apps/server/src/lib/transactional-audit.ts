import { writeAuditEvent } from './db/audit-events';
import { mapLegacyAuditInput } from './audit-mapping';
import { operationalHealth } from '@/server/operational-health';
import type { DBOrTx } from '@/db/types';

export type TransactionalCredentialAuditInput = {
  actor: { userId?: number | null; email: string };
  action: string;
  targetType: string;
  targetId?: string | number | null;
  siteId?: number | null;
  metadata?: unknown;
} & ({ auditScope: 'tenant'; orgId: string } | { auditScope: 'platform'; orgId?: never });

// This module is imported directly by credential writers; duplicate
// registration with audit.ts is intentionally idempotent.
operationalHealth.register({ name: 'audit-log', kind: 'best_effort_sink' });

function requiredAuditText(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`transactional_audit_${field}_required`);
  return normalized;
}

// Credential and binding mutations must call this with the SAME transaction
// object that performs the local state change. Ledger detail failures remain
// best-effort. Tenant writes require org attribution; L0
// platform writes are explicitly org-less but still require an attributable
// human actor.
export async function insertTransactionalCredentialAudit(
  writer: DBOrTx,
  input: TransactionalCredentialAuditInput,
): Promise<void> {
  const actorEmail = requiredAuditText(input.actor.email, 'actor');
  const action = requiredAuditText(input.action, 'action');
  const targetType = requiredAuditText(input.targetType, 'target_type');
  const orgId = input.auditScope === 'tenant' ? requiredAuditText(input.orgId, 'org') : null;
  const mapped = mapLegacyAuditInput({
    user: { userId: input.actor.userId ?? null, email: actorEmail },
    action,
    targetType,
    targetId: input.targetId,
    metadata: input.metadata,
    req: orgId ? { org: { orgId } } : null,
    siteId: input.siteId,
  });

  if (!mapped.ledger) return;

  try {
    await writeAuditEvent(writer as DBOrTx, mapped.ledger);
  } catch {
    operationalHealth.failure('audit-log', 'ledger_write_failed');
    return;
  }
  if (mapped.ledger.actionDegraded) {
    operationalHealth.failure('audit-log', 'ledger_action_degraded');
  }
}
