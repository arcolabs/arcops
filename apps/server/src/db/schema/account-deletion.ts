import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

// Personal-account deletion receipt. Core identity fields are deliberately
// limited to opaque IDs and workspace IDs; email, avatar, provider tokens, and
// free-form errors never enter this ledger.
export const accountDeletionRequests = pgTable(
  'account_deletion_requests',
  {
    id: text('id').primaryKey(),
    idempotencyKeyHash: text('idempotency_key_hash').notNull(),
    betterAuthUserId: text('better_auth_user_id').notNull(),
    workspaceIds: jsonb('workspace_ids').$type<string[]>().notNull(),
    state: text('state').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('account_deletion_requests_idempotency_uq').on(t.idempotencyKeyHash),
    uniqueIndex('account_deletion_requests_subject_uq').on(t.betterAuthUserId),
    index('account_deletion_requests_created_idx').on(t.createdAt),
    check('account_deletion_requests_state_chk', sql`${t.state} IN ('processing', 'completed')`),
  ],
);
