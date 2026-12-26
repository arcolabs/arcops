import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organization } from './auth';
import { sites } from './sites';

export const TOOL_ACTOR_TYPES = ['human', 'api_token', 'system'] as const;
export type ToolActorType = (typeof TOOL_ACTOR_TYPES)[number];

export const TOOL_BILLING_MODES = [
  'byok',
  'complimentary',
  'included_quota',
  'credit_charged',
  'cache_hit',
] as const;
export type ToolBillingMode = (typeof TOOL_BILLING_MODES)[number];

export const TOOL_LEDGER_STATUSES = ['reserved', 'succeeded', 'failed', 'refunded'] as const;
export type ToolLedgerStatus = (typeof TOOL_LEDGER_STATUSES)[number];

export const toolUsageLedger = pgTable(
  'tool_usage_ledger',
  {
    id: serial('id').primaryKey(),
    usageUid: text('usage_uid').notNull().unique(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    actorType: text('actor_type').$type<ToolActorType>().notNull(),
    toolName: text('tool_name').notNull(),
    provider: text('provider').notNull(),
    billingMode: text('billing_mode').$type<ToolBillingMode>().notNull(),
    cacheHit: boolean('cache_hit').notNull().default(false),
    rawCostMicros: integer('raw_cost_micros').notNull().default(0),
    billedCents: integer('billed_cents').notNull().default(0),
    status: text('status').$type<ToolLedgerStatus>().notNull(),
    requestMetaJson: jsonb('request_meta_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('idx_tool_usage_ledger_org_created').on(t.orgId, t.createdAt.desc()),
    index('idx_tool_usage_ledger_org_tool_created').on(t.orgId, t.toolName, t.createdAt.desc()),
    check(
      'tool_usage_ledger_actor_type_ck',
      sql`${t.actorType} IN ('human', 'api_token', 'system')`,
    ),
    check(
      'tool_usage_ledger_billing_mode_ck',
      sql`${t.billingMode} IN ('byok', 'complimentary', 'included_quota', 'credit_charged', 'cache_hit')`,
    ),
    check(
      'tool_usage_ledger_status_ck',
      sql`${t.status} IN ('reserved', 'succeeded', 'failed', 'refunded')`,
    ),
  ],
);

export const toolCacheEntries = pgTable(
  'tool_cache_entries',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    cacheKey: text('cache_key').notNull(),
    toolName: text('tool_name').notNull(),
    payloadJson: jsonb('payload_json').$type<unknown>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('tool_cache_entries_org_key_uq').on(t.orgId, t.cacheKey),
    index('idx_tool_cache_entries_expires_at').on(t.expiresAt),
  ],
);
