import { db } from './db';
import { writeAuditEvent } from './db/audit-events';
import { mapLegacyAuditInput } from './audit-mapping';
import { operationalHealth } from '@/server/operational-health';

export {
  insertTransactionalCredentialAudit,
  type TransactionalCredentialAuditInput,
} from './transactional-audit';

operationalHealth.register({ name: 'audit-log', kind: 'best_effort_sink' });

// §8.3.2 ③ - send/write scope operation audit. `logAudit` adapts legacy call
// sites onto the org-scoped ledger. `siteId` is passed by site-scoped routes so
// `arcops audit ls <site>` can filter per-site.
//
// `logAudit` is best-effort: failures are swallowed so a logging glitch never
// blocks the underlying operation. `logAuditRequired` is reserved for an audit
// receipt that must exist before a destructive provider write begins. Callers
// without a request context (cron jobs, webhooks) omit `req` and the attribution
// columns stay NULL - those rows are still org-protected on read.

export type AuditActor = {
  userId?: number | null;
  email?: string | null;
};

// Minimal shape logAudit reads off the request. Kept structural (not importing
// the full NextReq type) so unit tests and non-shim callers can construct it.
export type AuditRequest = {
  user?: AuditActor | null;
  org?: { orgId?: string | null } | null;
  apiKey?: { id?: string | null; scope?: string | null } | null;
};

export type LogAuditInput = {
  // Legacy actor fields. When `req` is also passed and `user` is omitted,
  // user is derived from req.user so callers can drop the redundant arg.
  user?: AuditActor | null;
  action: string;
  targetType?: string | null;
  targetId?: string | number | null;
  metadata?: unknown;
  // §8.3.2 ③ attribution - stamp org_id / api_key_id / scope from the authed
  // request. Optional; NULL when absent (cron/webhook/browser-before-org-resolve).
  req?: AuditRequest | null;
  siteId?: number | null;
};

async function insertAudit(
  input: LogAuditInput,
): Promise<{ ledgerWriteFailed: boolean; actionDegraded: boolean; platformUnrecorded: boolean }> {
  const mapped = mapLegacyAuditInput(input);
  // No org means a platform-level action. The ledger is org-scoped by design
  // (fail-closed), so the archive was its only home and the archive is now
  // frozen: this action is not recorded anywhere. That is a real loss of
  // coverage, so it is reported instead of swallowed, and the call sites that
  // do know their org are the fix (pass `req`/`org`, which is a ledger row).
  if (!mapped.ledger) {
    return {
      ledgerWriteFailed: false,
      actionDegraded: false,
      platformUnrecorded: !mapped.orgId,
    };
  }

  try {
    await writeAuditEvent(db, mapped.ledger);
  } catch {
    // A ledger detail must never roll back the customer's operation.
    return { ledgerWriteFailed: true, actionDegraded: false, platformUnrecorded: false };
  }
  return {
    ledgerWriteFailed: false,
    actionDegraded: mapped.ledger.actionDegraded,
    platformUnrecorded: false,
  };
}

export async function logAuditRequired(input: LogAuditInput): Promise<void> {
  const result = await insertAudit(input);
  operationalHealth.success('audit-log');
  if (result.platformUnrecorded)
    operationalHealth.failure('audit-log', 'platform_action_unrecorded');
  else if (result.ledgerWriteFailed) operationalHealth.failure('audit-log', 'ledger_write_failed');
  else if (result.actionDegraded) operationalHealth.failure('audit-log', 'ledger_action_degraded');
}

export async function logAudit(input: LogAuditInput): Promise<void> {
  try {
    const result = await insertAudit(input);
    operationalHealth.success('audit-log');
    if (result.platformUnrecorded)
      operationalHealth.failure('audit-log', 'platform_action_unrecorded');
    else if (result.ledgerWriteFailed)
      operationalHealth.failure('audit-log', 'ledger_write_failed');
    else if (result.actionDegraded)
      operationalHealth.failure('audit-log', 'ledger_action_degraded');
  } catch {
    operationalHealth.failure('audit-log', 'write_failed');
    // Drizzle errors include bound values. Audit failures must never copy the
    // very identifiers or secrets the audit sink was meant to protect.
    console.error('[audit-log] write_failed');
  }
}
