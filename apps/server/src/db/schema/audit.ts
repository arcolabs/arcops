import { pgTable, serial, integer, text, timestamp, jsonb, index } from 'drizzle-orm/pg-core';
import { users } from './users';
import { organization } from './auth';
import { sites } from './sites';

// §8.3.2 ③ - send/write scope operation audit. `audit_logs` is the frozen legacy
// archive after the audit-ledger consolidation (live ledger: `audit_events`,
// schema/records.ts); it was the table behind the `arcops audit ls <site>` product
// feature ("what did my agent do for this site yesterday"). The org/api-key
// attribution columns (M9-ish, pulled forward into the §8.3.2 tenant-security工序)
// were stamped on write by `logAudit` from the request context:
//
//   * `org_id`   - P1 design §6.2.1 ("写时 stamp org_id" from req.org). Nullable:
//                  legacy rows + browser-path writes that haven't resolved an org
//                  stay NULL (backfilled later). Read side always filters
//                  `WHERE org_id = $orgId`, so NULL rows never cross orgs.
//   * `api_key_id` - the key that performed the op (BA apikey.id OR the legacy
//                  ts_ token id). Plain text, no FK: the dual-token system means
//                  it can resolve to either `apikey` or `api_tokens` (the latter
//                  retires in M8), so a single FK would lie. Null for browser path.
//   * `scope`   - the key's scope (read|write|send). The audit feature surfaces
//                  send/write-scope ops (what an agent did); reads are auditable
//                  but lower-signal. Null for browser path.
//   * `site_id` - the site a site-scoped op targeted (nullable: org-level ops
//                  like api_token.create have no site). Drives `audit ls <site>`.
//                  ON DELETE SET NULL so deleting a site keeps the audit history.
//
// All four are nullable-additive (no backfill required for the migration to be
// safe); existing rows get NULL and simply don't surface in org/site-scoped reads.
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    userEmail: text('user_email'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    metadata: jsonb('metadata'),
    // §8.3.2 ③ attribution (additive, nullable - see file header).
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    apiKeyId: text('api_key_id'),
    scope: text('scope'),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_audit_logs_created').on(t.createdAt),
    // Primary read path: `audit ls <site>` -> WHERE org_id = $orgId AND site_id = $siteId.
    index('idx_audit_logs_org_site_created').on(t.orgId, t.siteId, t.createdAt),
    // Org-level read path (all ops for an org, newest first).
    index('idx_audit_logs_org_created').on(t.orgId, t.createdAt),
  ],
);
