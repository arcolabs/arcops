import { pgTable, serial, integer, text, timestamp, index } from 'drizzle-orm/pg-core';
import { users } from './users';

// API tokens for the `ts` CLI. One row per issued token.
// `tokenHash` = sha256(plaintext token). Plaintext is shown to user
// exactly once at creation and never persisted.
//
// Scope ladder (least → most privilege):
//   read  — GET-only endpoints (analytics, listings)
//   write — also POST/PUT/DELETE on low-risk resources (campaigns, inbox status)
//   send  — also outbound side-effects (email reply). Granted explicitly.
//
// `revokedAt` is preferred over hard delete so audit_logs.targetId stays joinable.
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    scope: text('scope').notNull(), // 'read' | 'write' | 'send'
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [index('idx_api_tokens_hash').on(t.tokenHash), index('idx_api_tokens_user').on(t.userId)],
);
