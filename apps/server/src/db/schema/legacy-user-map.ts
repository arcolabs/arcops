import {
  pgTable,
  bigserial,
  integer,
  text,
  timestamp,
  index,
  unique,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';
import { user, organization } from './auth';

// ── M3 identity-bridge cluster (P1 design §1.2.1–1.2.3) ─────────────────────
// All three tables are migration-era artifacts, written ONLY by
// scripts/migrate-legacy-identity.ts. They have no runtime writers; the only
// runtime reader is src/lib/db/tenant.ts (legacy_token_org org resolution)
// until M8 retires the ts_ path.

// §1.2.1 — the ONLY legacy identity bridge. M9 FK re-points read this table,
// never an email join. After legacy `users` drops (M9) the legacy_user_id FK
// disappears with the table and the column stays as read-only provenance.
export const legacyUserMap = pgTable(
  'legacy_user_map',
  {
    legacyUserId: integer('legacy_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    betterAuthUserId: text('better_auth_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // Which migration run created the row; rollback handle (§1.5 M3).
    migrationRun: text('migration_run').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    // 1:1 — one legacy user maps to exactly one BA user, and vice versa.
    uniqueIndex('legacy_user_map_legacy_uq').on(t.legacyUserId),
    uniqueIndex('legacy_user_map_ba_uq').on(t.betterAuthUserId),
    index('legacy_user_map_run').on(t.migrationRun),
  ],
);

// §1.2.2 — append-only creation ledger. The ONLY basis on which M3 rollback
// may delete Better Auth entities; never delete by (org,user), email, or any
// guessed predicate. `skipped` rows are audit-only and never enter a delete
// set. The UNIQUE makes re-running a run safe without double-booking.
export const migrationCreatedEntities = pgTable(
  'migration_created_entities',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: text('run_id').notNull(),
    tableName: text('table_name').notNull(),
    // Real PK of the created (or pre-existing, skipped) row; member uses
    // member.id, legacy_user_map/legacy_token_org use the legacy user id.
    rowId: text('row_id').notNull(),
    outcome: text('outcome').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'migration_created_entities_table_chk',
      sql`table_name IN ('organization', 'user', 'member', 'legacy_user_map', 'legacy_token_org')`,
    ),
    check('migration_created_entities_outcome_chk', sql`outcome IN ('created', 'skipped')`),
    unique('migration_created_entities_run_table_row_uq').on(t.runId, t.tableName, t.rowId),
    index('migration_created_entities_run_idx').on(t.runId, t.outcome, t.tableName),
  ],
);

// §1.2.3 — explicit ts_ token-actor → org binding. The compat layer accepts
// exactly one row per token_user_id; zero/multiple rows or a missing org are
// all fail-closed 401. v1 binds everything to 'arco-labs'. Retires with
// api_tokens in M8. (The UNIQUE on (token_user_id, org_id) is implied by the
// PK but kept verbatim from the reviewed design SQL.)
export const legacyTokenOrg = pgTable(
  'legacy_token_org',
  {
    tokenUserId: integer('token_user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    migrationRun: text('migration_run').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('legacy_token_org_user_org_uq').on(t.tokenUserId, t.orgId),
    index('legacy_token_org_run_idx').on(t.migrationRun),
  ],
);
