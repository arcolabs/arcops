import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  boolean,
  index,
  unique,
  uniqueIndex,
  check,
  foreignKey,
  primaryKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';
import { sites } from './sites';
import { organization, user as authUser } from './auth';

// Persistent transcript store for the quay Agent (Claude Agent SDK harness).
// The SDK's own on-disk sessions are NOT relied upon; instead we rebuild the
// prompt from these rows each turn (the runpei-agent pattern), which keeps the
// agent stateless and the DB the source of truth. A conversation is scoped to a
// single site or to the whole portfolio.

export const agentConversations = pgTable(
  'agent_conversations',
  {
    id: serial('id').primaryKey(),
    threadUid: text('thread_uid')
      .notNull()
      .default(sql`'eth_' || replace(gen_random_uuid()::text, '-', '')`),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    scope: text('scope').notNull().default('site'), // site | portfolio
    origin: text('origin').notNull().default('user'),
    lifecycle: text('lifecycle').notNull().default('open'),
    title: text('title'),
    meaningfulActivityAt: timestamp('meaningful_activity_at', { withTimezone: true, mode: 'date' }),
    meaningfulActivityType: text('meaningful_activity_type'),
    createdByType: text('created_by_type').notNull().default('user'),
    createdByUserId: text('created_by_user_id').references(() => authUser.id, {
      onDelete: 'set null',
    }),
    createdByRef: text('created_by_ref'),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('agent_conversations_thread_uid_uq').on(t.threadUid),
    unique('agent_conversations_site_id_uq').on(t.siteId, t.id),
    unique('agent_conversations_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    index('idx_agent_conversations_user').on(t.userId, t.lastMessageAt),
    index('idx_agent_conversations_org').on(t.orgId, t.lastMessageAt),
    index('idx_agent_conversations_site').on(t.siteId, t.lastMessageAt),
    index('idx_agent_conversations_site_lifecycle_activity').on(
      t.siteId,
      t.lifecycle,
      t.meaningfulActivityAt,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'agent_conversations_org_site_fk',
    }).onUpdate('cascade'),
    check(
      'agent_conversations_origin_ck',
      sql`${t.origin} IN ('user', 'runtime_discovered', 'legacy_import')`,
    ),
    check(
      'agent_conversations_lifecycle_ck',
      sql`${t.lifecycle} IN ('open', 'paused', 'closed', 'canceled')`,
    ),
    check(
      'agent_conversations_meaningful_activity_type_ck',
      sql`${t.meaningfulActivityType} IS NULL OR ${t.meaningfulActivityType} IN ('message', 'progress', 'artifact', 'approval', 'blocker', 'decision', 'result')`,
    ),
    check(
      'agent_conversations_created_by_type_ck',
      sql`${t.createdByType} IN ('user', 'runtime', 'system', 'migration', 'legacy')`,
    ),
    check('agent_conversations_site_org_ck', sql`${t.siteId} IS NULL OR ${t.orgId} IS NOT NULL`),
  ],
);

export const agentMessages = pgTable(
  'agent_messages',
  {
    id: serial('id').primaryKey(),
    entryUid: text('entry_uid')
      .notNull()
      .default(sql`'ete_' || replace(gen_random_uuid()::text, '-', '')`),
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => agentConversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(), // user | assistant | tool | system
    kind: text('kind').notNull().default('message'),
    visibility: text('visibility').notNull().default('thread'),
    meaningful: boolean('meaningful').notNull().default(false),
    producerType: text('producer_type').notNull().default('human'),
    producerRef: text('producer_ref'),
    content: text('content'),
    // Tool calls / results and other structured turn metadata, for replay + UI.
    toolCallsJson: jsonb('tool_calls_json'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('agent_messages_entry_uid_uq').on(t.entryUid),
    unique('agent_messages_conversation_id_uq').on(t.conversationId, t.id),
    index('idx_agent_messages_conversation').on(t.conversationId, t.id),
    index('idx_agent_messages_conversation_meaningful').on(t.conversationId, t.meaningful, t.id),
    check(
      'agent_messages_kind_ck',
      sql`${t.kind} IN ('message', 'progress', 'artifact', 'approval', 'blocker', 'decision', 'result', 'control_ack', 'provider_activity')`,
    ),
    check('agent_messages_visibility_ck', sql`${t.visibility} IN ('thread', 'internal')`),
    check(
      'agent_messages_producer_type_ck',
      sql`${t.producerType} IN ('human', 'runtime', 'system', 'migration', 'legacy')`,
    ),
    check(
      'agent_messages_provider_activity_ck',
      sql`${t.kind} <> 'provider_activity' OR (${t.visibility} = 'internal' AND ${t.meaningful} = false)`,
    ),
  ],
);

// Thread is the product-domain name. Physical table names stay stable during
// the expand phase so old binaries can roll back without losing data.
export const employeeThreads = agentConversations;
export const employeeThreadEntries = agentMessages;

export const employeeThreadReadStates = pgTable(
  'employee_thread_read_states',
  {
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    lastReadEntryId: integer('last_read_entry_id'),
    lastReadAt: timestamp('last_read_at', { withTimezone: true, mode: 'date' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.threadId, t.userId], name: 'employee_thread_read_states_pk' }),
    index('idx_employee_thread_read_states_user').on(t.orgId, t.userId, t.updatedAt),
    foreignKey({
      columns: [t.orgId, t.siteId, t.threadId],
      foreignColumns: [agentConversations.orgId, agentConversations.siteId, agentConversations.id],
      name: 'employee_thread_read_states_thread_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    foreignKey({
      columns: [t.threadId, t.lastReadEntryId],
      foreignColumns: [agentMessages.conversationId, agentMessages.id],
      name: 'employee_thread_read_states_entry_fk',
    }),
  ],
);
