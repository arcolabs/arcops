import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organization } from './auth';
import { sites } from './sites';

export interface DiscordQuotedContext {
  messageId: string;
  senderId?: string | null;
  senderUsername?: string | null;
  senderName?: string | null;
  text?: string | null;
}

export interface DiscordInboundAttachment {
  kind: 'image' | 'video' | 'audio' | 'file';
  id: string;
  fileName?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  url?: string | null;
  width?: number | null;
  height?: number | null;
}

export const discordBots = pgTable(
  'discord_bots',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    botUid: text('bot_uid').notNull(),
    applicationId: text('application_id'),
    botUsername: text('bot_username'),
    guildId: text('guild_id').notNull(),
    encryptedBotToken: text('encrypted_bot_token').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    ticketCategoryIdsJson: jsonb('ticket_category_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    forumChannelIdsJson: jsonb('forum_channel_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    publicChannelIdsJson: jsonb('public_channel_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    guardOnlyChannelIdsJson: jsonb('guard_only_channel_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    ticketPanelChannelId: text('ticket_panel_channel_id'),
    staffRoleIdsJson: jsonb('staff_role_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    trustedRoleIdsJson: jsonb('trusted_role_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    adminDiscordUserIdsJson: jsonb('admin_discord_user_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    forbiddenTermsJson: jsonb('forbidden_terms_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    autoThreadOnReply: boolean('auto_thread_on_reply').notNull().default(true),
    debounceSecs: integer('debounce_secs').notNull().default(30),
    maxHoldSecs: integer('max_hold_secs').notNull().default(90),
    gatewaySessionId: text('gateway_session_id'),
    gatewayResumeUrl: text('gateway_resume_url'),
    gatewayLastSeq: integer('gateway_last_seq'),
    status: text('status').notNull().default('paused'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('discord_bots_bot_uid_uq').on(t.botUid),
    index('idx_discord_bots_site').on(t.siteId),
    index('idx_discord_bots_org_site').on(t.orgId, t.siteId),
    index('idx_discord_bots_status').on(t.status),
    check('discord_bots_status_ck', sql`${t.status} IN ('paused', 'active', 'error')`),
    check(
      'discord_bots_debounce_ck',
      sql`${t.debounceSecs} >= 0 AND ${t.maxHoldSecs} >= ${t.debounceSecs}`,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'discord_bots_org_site_fk',
    }).onDelete('cascade'),
  ],
);

export const discordMessagesSeen = pgTable(
  'discord_messages_seen',
  {
    botId: integer('bot_id')
      .notNull()
      .references(() => discordBots.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    seenAt: timestamp('seen_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.messageId], name: 'discord_messages_seen_pk' })],
);

export const discordInboundBuffers = pgTable(
  'discord_inbound_buffers',
  {
    id: serial('id').primaryKey(),
    botId: integer('bot_id')
      .notNull()
      .references(() => discordBots.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    guildId: text('guild_id').notNull(),
    channelId: text('channel_id').notNull(),
    parentChannelId: text('parent_channel_id'),
    threadId: text('thread_id'),
    conversationKey: text('conversation_key').notNull(),
    visibility: text('visibility').notNull(),
    discordUserId: text('discord_user_id').notNull(),
    discordUsername: text('discord_username'),
    channelName: text('channel_name'),
    threadTitle: text('thread_title'),
    replyToMessageId: text('reply_to_message_id'),
    quotedContextJson: jsonb('quoted_context_json').$type<DiscordQuotedContext | null>(),
    messageIdsJson: jsonb('message_ids_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    combinedText: text('combined_text').notNull().default(''),
    attachmentsJson: jsonb('attachments_json')
      .$type<DiscordInboundAttachment[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    state: text('state').notNull().default('buffering'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    debounceUntil: timestamp('debounce_until', { withTimezone: true, mode: 'date' }).notNull(),
    maxHoldUntil: timestamp('max_hold_until', { withTimezone: true, mode: 'date' }).notNull(),
    flushedThreadId: integer('flushed_thread_id'),
  },
  (t) => [
    uniqueIndex('discord_inbound_buffers_active_uq')
      .on(t.botId, t.conversationKey, t.discordUserId)
      .where(sql`${t.state} = 'buffering'`),
    index('idx_discord_inbound_buffers_due').on(t.state, t.debounceUntil, t.maxHoldUntil),
    index('idx_discord_inbound_buffers_site_user').on(t.siteId, t.channelId, t.discordUserId),
    check(
      'discord_inbound_buffers_visibility_ck',
      sql`${t.visibility} IN ('private', 'public_group')`,
    ),
    check('discord_inbound_buffers_state_ck', sql`${t.state} IN ('buffering', 'flushing', 'done')`),
  ],
);

export const discordCustomerLinks = pgTable(
  'discord_customer_links',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    discordUserId: text('discord_user_id').notNull(),
    discordUsername: text('discord_username'),
    productUserId: integer('product_user_id'),
    email: text('email'),
    verified: boolean('verified').notNull().default(false),
    verifiedVia: text('verified_via'),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('discord_customer_links_site_user_uq').on(t.siteId, t.discordUserId),
    index('idx_discord_customer_links_site_product_user').on(t.siteId, t.productUserId),
    index('idx_discord_customer_links_site_email').on(t.siteId, t.email),
  ],
);
