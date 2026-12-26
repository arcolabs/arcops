import {
  bigint,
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

export interface TelegramQuotedContext {
  messageId: number;
  senderId?: number | null;
  senderUsername?: string | null;
  senderName?: string | null;
  text?: string | null;
}

export interface TelegramInboundAttachment {
  kind: 'photo' | 'document' | 'sticker' | 'animation' | 'video' | 'voice' | 'audio';
  fileId: string;
  fileUniqueId?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  width?: number | null;
  height?: number | null;
}

export const telegramBots = pgTable(
  'telegram_bots',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    // Globally unique Telegram numeric user id (stringified) to block cross-tenant token hijacking.
    botUid: text('bot_uid').notNull(),
    botUsername: text('bot_username'),
    encryptedBotToken: text('encrypted_bot_token').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    webhookSecret: text('webhook_secret').notNull(),
    ingestMode: text('ingest_mode').notNull().default('webhook'),
    allowedChatIdsJson: jsonb('allowed_chat_ids_json')
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    adminTgUserIdsJson: jsonb('admin_tg_user_ids_json')
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    forbiddenTermsJson: jsonb('forbidden_terms_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    debounceSecs: integer('debounce_secs').notNull().default(45),
    maxHoldSecs: integer('max_hold_secs').notNull().default(120),
    canReadAllGroupMessages: boolean('can_read_all_group_messages').notNull().default(false),
    lastUpdateId: bigint('last_update_id', { mode: 'number' }).notNull().default(0),
    status: text('status').notNull().default('paused'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('telegram_bots_bot_uid_uq').on(t.botUid),
    index('idx_telegram_bots_site').on(t.siteId),
    index('idx_telegram_bots_org_site').on(t.orgId, t.siteId),
    index('idx_telegram_bots_polling').on(t.ingestMode, t.status),
    check('telegram_bots_ingest_mode_ck', sql`${t.ingestMode} IN ('webhook', 'polling')`),
    check('telegram_bots_status_ck', sql`${t.status} IN ('paused', 'active', 'error')`),
    check(
      'telegram_bots_debounce_ck',
      sql`${t.debounceSecs} >= 0 AND ${t.maxHoldSecs} >= ${t.debounceSecs}`,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'telegram_bots_org_site_fk',
    }).onDelete('cascade'),
  ],
);

export const telegramUpdatesSeen = pgTable(
  'telegram_updates_seen',
  {
    botId: integer('bot_id')
      .notNull()
      .references(() => telegramBots.id, { onDelete: 'cascade' }),
    updateId: bigint('update_id', { mode: 'number' }).notNull(),
    seenAt: timestamp('seen_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.updateId], name: 'telegram_updates_seen_pk' })],
);

export const telegramInboundBuffers = pgTable(
  'telegram_inbound_buffers',
  {
    id: serial('id').primaryKey(),
    botId: integer('bot_id')
      .notNull()
      .references(() => telegramBots.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    chatId: bigint('chat_id', { mode: 'number' }).notNull(),
    topicId: bigint('topic_id', { mode: 'number' }),
    tgUserId: bigint('tg_user_id', { mode: 'number' }).notNull(),
    tgUsername: text('tg_username'),
    visibility: text('visibility').notNull(),
    individualSender: boolean('individual_sender').notNull().default(true),
    replyToMessageId: bigint('reply_to_message_id', { mode: 'number' }),
    quotedContextJson: jsonb('quoted_context_json').$type<TelegramQuotedContext | null>(),
    messageIdsJson: jsonb('message_ids_json')
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    combinedText: text('combined_text').notNull().default(''),
    attachmentsJson: jsonb('attachments_json')
      .$type<TelegramInboundAttachment[]>()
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
    uniqueIndex('telegram_inbound_buffers_active_uq')
      .on(t.botId, t.chatId, sql`COALESCE(${t.topicId}, 0)`, t.tgUserId)
      .where(sql`${t.state} = 'buffering' AND ${t.individualSender} = true`),
    index('idx_telegram_inbound_buffers_due').on(t.state, t.debounceUntil, t.maxHoldUntil),
    check(
      'telegram_inbound_buffers_visibility_ck',
      sql`${t.visibility} IN ('private', 'public_group')`,
    ),
    check(
      'telegram_inbound_buffers_state_ck',
      sql`${t.state} IN ('buffering', 'flushing', 'done')`,
    ),
  ],
);

export const telegramCustomerLinks = pgTable(
  'telegram_customer_links',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    tgUserId: bigint('tg_user_id', { mode: 'number' }).notNull(),
    tgUsername: text('tg_username'),
    productUserId: integer('product_user_id'),
    email: text('email'),
    verified: boolean('verified').notNull().default(false),
    verifiedVia: text('verified_via'),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('telegram_customer_links_site_tg_user_uq').on(t.siteId, t.tgUserId),
    index('idx_telegram_customer_links_site_product_user').on(t.siteId, t.productUserId),
    index('idx_telegram_customer_links_site_email').on(t.siteId, t.email),
  ],
);

export const telegramLinkTokens = pgTable(
  'telegram_link_tokens',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    productUserId: integer('product_user_id'),
    email: text('email'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    consumedByTgUserId: bigint('consumed_by_tg_user_id', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('telegram_link_tokens_hash_uq').on(t.tokenHash),
    index('idx_telegram_link_tokens_site_expires').on(t.siteId, t.expiresAt),
  ],
);
