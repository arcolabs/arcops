import {
  bigint,
  check,
  doublePrecision,
  foreignKey,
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
import { inboxThreads } from './inbox';
import { sites } from './sites';
import { telegramBots } from './telegram';

export const TELEGRAM_MODERATION_KINDS = [
  'pii_redaction',
  'competitor_spam',
  'manual_action',
] as const;
export type TelegramModerationKind = (typeof TELEGRAM_MODERATION_KINDS)[number];

export const TELEGRAM_MODERATION_ACTIONS = [
  'delete_pii_notice',
  'delete_and_restrict_24h',
  'flagged_review',
  'dry_run_would_restrict',
  'manual_unmute',
  'manual_ban',
  'manual_delete_mute',
  'manual_trust',
] as const;
export type TelegramModerationActionType = (typeof TELEGRAM_MODERATION_ACTIONS)[number];

export const TELEGRAM_MODERATION_STATUSES = ['applied', 'failed', 'reverted'] as const;
export type TelegramModerationStatus = (typeof TELEGRAM_MODERATION_STATUSES)[number];

export const TELEGRAM_MODERATION_OVERRIDE_VALUES = ['trusted', 'blocked'] as const;
export type TelegramModerationOverrideValue = (typeof TELEGRAM_MODERATION_OVERRIDE_VALUES)[number];

export const telegramModerationActions = pgTable(
  'telegram_moderation_actions',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    botId: integer('bot_id').references(() => telegramBots.id, { onDelete: 'set null' }),
    chatId: bigint('chat_id', { mode: 'number' }).notNull(),
    tgUserId: bigint('tg_user_id', { mode: 'number' }).notNull(),
    tgUsername: text('tg_username'),
    threadId: integer('thread_id').references(() => inboxThreads.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    action: text('action').notNull(),
    status: text('status').notNull().default('applied'),
    deletedMessageIdsJson: jsonb('deleted_message_ids_json')
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    noticeMessageId: bigint('notice_message_id', { mode: 'number' }),
    noticeDeleteAfter: timestamp('notice_delete_after', { withTimezone: true, mode: 'date' }),
    noticeDeletedAt: timestamp('notice_deleted_at', { withTimezone: true, mode: 'date' }),
    decisionIntent: text('decision_intent'),
    decisionConfidence: doublePrecision('decision_confidence'),
    reason: text('reason'),
    actorEmail: text('actor_email'),
    revertedAt: timestamp('reverted_at', { withTimezone: true, mode: 'date' }),
    revertedByEmail: text('reverted_by_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_tg_mod_actions_site_created').on(t.siteId, t.createdAt),
    index('idx_tg_mod_actions_site_user').on(t.siteId, t.tgUserId, t.createdAt),
    index('idx_tg_mod_actions_thread')
      .on(t.threadId, t.createdAt)
      .where(sql`${t.threadId} IS NOT NULL`),
    index('idx_tg_mod_actions_notice_due')
      .on(t.noticeDeleteAfter)
      .where(
        sql`${t.noticeMessageId} IS NOT NULL AND ${t.noticeDeleteAfter} IS NOT NULL AND ${t.noticeDeletedAt} IS NULL`,
      ),
    check(
      'telegram_moderation_actions_kind_ck',
      sql`${t.kind} IN ('pii_redaction','competitor_spam','manual_action')`,
    ),
    check(
      'telegram_moderation_actions_action_ck',
      sql`${t.action} IN ('delete_pii_notice','delete_and_restrict_24h','flagged_review','dry_run_would_restrict','manual_unmute','manual_ban','manual_delete_mute','manual_trust')`,
    ),
    check(
      'telegram_moderation_actions_status_ck',
      sql`${t.status} IN ('applied','failed','reverted')`,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'telegram_moderation_actions_org_site_fk',
    }).onDelete('cascade'),
  ],
);

export const telegramModerationOverrides = pgTable(
  'telegram_moderation_overrides',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    tgUserId: bigint('tg_user_id', { mode: 'number' }).notNull(),
    tgUsername: text('tg_username'),
    override: text('override').notNull(),
    reason: text('reason'),
    createdByEmail: text('created_by_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('telegram_moderation_overrides_site_user_uq').on(t.siteId, t.tgUserId),
    index('idx_tg_mod_overrides_org_site').on(t.orgId, t.siteId),
    check('telegram_moderation_overrides_override_ck', sql`${t.override} IN ('trusted','blocked')`),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'telegram_moderation_overrides_org_site_fk',
    }).onDelete('cascade'),
  ],
);
