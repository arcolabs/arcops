import {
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
import { discordBots } from './discord';
import { inboxThreads } from './inbox';
import { sites } from './sites';

export const DISCORD_MODERATION_KINDS = [
  'pii_redaction',
  'competitor_spam',
  'guard_only_thread',
  'manual_action',
] as const;
export type DiscordModerationKind = (typeof DISCORD_MODERATION_KINDS)[number];

export const DISCORD_MODERATION_ACTIONS = [
  'delete_pii_notice',
  'delete_and_timeout_24h',
  'delete_thread_and_timeout_24h',
  'flagged_review',
  'dry_run_would_timeout',
  'manual_unmute',
  'manual_ban',
  'manual_delete_timeout',
  'manual_delete_thread',
  'manual_trust',
] as const;
export type DiscordModerationActionType = (typeof DISCORD_MODERATION_ACTIONS)[number];

export const DISCORD_MODERATION_STATUSES = ['applied', 'failed', 'reverted'] as const;
export type DiscordModerationStatus = (typeof DISCORD_MODERATION_STATUSES)[number];

export const DISCORD_MODERATION_OVERRIDE_VALUES = ['trusted', 'blocked'] as const;
export type DiscordModerationOverrideValue = (typeof DISCORD_MODERATION_OVERRIDE_VALUES)[number];

export const discordModerationActions = pgTable(
  'discord_moderation_actions',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    botId: integer('bot_id').references(() => discordBots.id, { onDelete: 'set null' }),
    guildId: text('guild_id').notNull(),
    channelId: text('channel_id').notNull(),
    threadIdExternal: text('thread_id_external'),
    discordUserId: text('discord_user_id').notNull(),
    discordUsername: text('discord_username'),
    inboxThreadId: integer('inbox_thread_id').references(() => inboxThreads.id, {
      onDelete: 'set null',
    }),
    kind: text('kind').notNull(),
    action: text('action').notNull(),
    status: text('status').notNull().default('applied'),
    deletedMessageIdsJson: jsonb('deleted_message_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    noticeChannelId: text('notice_channel_id'),
    noticeMessageId: text('notice_message_id'),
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
    index('idx_dc_mod_actions_site_created').on(t.siteId, t.createdAt),
    index('idx_dc_mod_actions_site_user').on(t.siteId, t.discordUserId, t.createdAt),
    index('idx_dc_mod_actions_inbox_thread')
      .on(t.inboxThreadId, t.createdAt)
      .where(sql`${t.inboxThreadId} IS NOT NULL`),
    index('idx_dc_mod_actions_notice_due')
      .on(t.noticeDeleteAfter)
      .where(
        sql`${t.noticeChannelId} IS NOT NULL AND ${t.noticeMessageId} IS NOT NULL AND ${t.noticeDeleteAfter} IS NOT NULL AND ${t.noticeDeletedAt} IS NULL`,
      ),
    check(
      'discord_moderation_actions_kind_ck',
      sql`${t.kind} IN ('pii_redaction','competitor_spam','guard_only_thread','manual_action')`,
    ),
    check(
      'discord_moderation_actions_action_ck',
      sql`${t.action} IN ('delete_pii_notice','delete_and_timeout_24h','delete_thread_and_timeout_24h','flagged_review','dry_run_would_timeout','manual_unmute','manual_ban','manual_delete_timeout','manual_delete_thread','manual_trust')`,
    ),
    check(
      'discord_moderation_actions_status_ck',
      sql`${t.status} IN ('applied','failed','reverted')`,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'discord_moderation_actions_org_site_fk',
    }).onDelete('cascade'),
  ],
);

export const discordModerationOverrides = pgTable(
  'discord_moderation_overrides',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    discordUserId: text('discord_user_id').notNull(),
    discordUsername: text('discord_username'),
    override: text('override').notNull(),
    reason: text('reason'),
    createdByEmail: text('created_by_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('discord_moderation_overrides_site_user_uq').on(t.siteId, t.discordUserId),
    index('idx_dc_mod_overrides_org_site').on(t.orgId, t.siteId),
    check('discord_moderation_overrides_override_ck', sql`${t.override} IN ('trusted','blocked')`),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'discord_moderation_overrides_org_site_fk',
    }).onDelete('cascade'),
  ],
);
