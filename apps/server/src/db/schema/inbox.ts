import {
  pgTable,
  serial,
  integer,
  bigint,
  text,
  timestamp,
  boolean,
  jsonb,
  index,
  uniqueIndex,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';
import { organization } from './auth';
import { telegramBots } from './telegram';

export const inboxReceivingDomains = pgTable(
  'inbox_receiving_domains',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull().unique(),
    resendDomainId: text('resend_domain_id'),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [index('idx_inbox_rd_site').on(t.siteId)],
);

export interface InboxChannelContext {
  guild_id?: string | null;
  channel_id?: string | null;
  parent_channel_id?: string | null;
  channel_name?: string | null;
  thread_id?: string | null;
  is_thread?: boolean;
  bot_id?: number | null;
  last_inbound_message_id?: string | null;
  widget_id?: number | null;
  user_email?: string | null;
  user_name?: string | null;
  page_url?: string | null;
  guest?: boolean;
  email_verified?: boolean;
}

export const inboxThreads = pgTable(
  'inbox_threads',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    subject: text('subject'),
    participantEmailsJson: jsonb('participant_emails_json'),
    status: text('status').notNull().default('open'),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true, mode: 'date' }).notNull(),
    assigneeEmail: text('assignee_email'),
    unreadForOps: boolean('unread_for_ops').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true, mode: 'date' }),
    channel: text('channel').notNull().default('email'),
    visibility: text('visibility').notNull().default('private'),
    tgBotId: integer('tg_bot_id').references(() => telegramBots.id, { onDelete: 'set null' }),
    tgChatId: bigint('tg_chat_id', { mode: 'number' }),
    tgTopicId: bigint('tg_topic_id', { mode: 'number' }),
    tgUserId: bigint('tg_user_id', { mode: 'number' }),
    tgUsername: text('tg_username'),
    lastInboundTgMessageId: bigint('last_inbound_tg_message_id', { mode: 'number' }),
    humanTakeoverUntil: timestamp('human_takeover_until', { withTimezone: true, mode: 'date' }),
    linkedProductUserId: integer('linked_product_user_id'),
    classification: text('classification'),
    classificationReason: text('classification_reason'),
    conversationKey: text('conversation_key'),
    externalSenderId: text('external_sender_id'),
    externalSenderHandle: text('external_sender_handle'),
    externalUserId: text('external_user_id'),
    channelContextJson: jsonb('channel_context_json').$type<InboxChannelContext | null>(),
  },
  (t) => [
    index('idx_inbox_threads_site_status').on(t.siteId, t.status, t.lastMessageAt),
    index('idx_inbox_threads_site_channel_status').on(
      t.siteId,
      t.channel,
      t.status,
      t.lastMessageAt,
    ),
    index('idx_inbox_threads_snoozed').on(t.status, t.snoozedUntil),
    uniqueIndex('inbox_threads_tg_active_user_uq')
      .on(t.siteId, t.tgBotId, t.tgChatId, sql`COALESCE(${t.tgTopicId}, 0)`, t.tgUserId)
      .where(
        sql`${t.channel} = 'telegram' AND ${t.status} IN ('open', 'waiting', 'snoozed') AND ${t.tgUserId} IS NOT NULL`,
      ),
    uniqueIndex('inbox_threads_conversation_active_uq')
      .on(t.siteId, t.channel, t.conversationKey)
      .where(
        sql`${t.conversationKey} IS NOT NULL AND ${t.status} IN ('open', 'waiting', 'snoozed')`,
      ),
    index('idx_inbox_threads_widget_user')
      .on(t.siteId, t.externalUserId, t.lastMessageAt.desc(), t.id.desc())
      .where(sql`${t.channel} = 'web_widget' AND ${t.externalUserId} IS NOT NULL`),
    check(
      'inbox_threads_channel_ck',
      sql`${t.channel} IN ('email', 'telegram', 'discord', 'web_widget')`,
    ),
    check('inbox_threads_visibility_ck', sql`${t.visibility} IN ('private', 'public_group')`),
    check(
      'inbox_threads_classification_ck',
      sql`${t.classification} IS NULL OR ${t.classification} IN ('support', 'marketing', 'phishing', 'spam', 'auto_reply')`,
    ),
  ],
);

export const inboxMessages = pgTable(
  'inbox_messages',
  {
    id: serial('id').primaryKey(),
    threadId: integer('thread_id')
      .notNull()
      .references(() => inboxThreads.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    externalId: text('external_id').unique(),
    direction: text('direction').notNull(),
    fromEmail: text('from_email'),
    fromName: text('from_name'),
    toEmailsJson: jsonb('to_emails_json'),
    ccEmailsJson: jsonb('cc_emails_json'),
    senderHandle: text('sender_handle'),
    channelMetaJson: jsonb('channel_meta_json').$type<Record<string, unknown> | null>(),
    subject: text('subject'),
    snippet: text('snippet'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull(),
    sentByEmail: text('sent_by_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    bodyText: text('body_text'),
    bodyHtml: text('body_html'),
    attachmentsJson: jsonb('attachments_json'),
    contentFingerprint: text('content_fingerprint'),
  },
  (t) => [
    index('idx_inbox_messages_thread').on(t.threadId, t.receivedAt),
    index('idx_inbox_messages_site').on(t.siteId, t.receivedAt),
    index('idx_inbox_messages_fingerprint_received')
      .on(t.contentFingerprint, t.receivedAt.desc())
      .where(sql`${t.contentFingerprint} IS NOT NULL`),
  ],
);

// Durable acceptance record for outbound email. The HTTP request commits the
// message and this row together, then a system runner performs the provider
// call. `unknown` is terminal until a human explicitly accepts duplicate risk.
export const inboxOutboundDeliveries = pgTable(
  'inbox_outbound_deliveries',
  {
    id: serial('id').primaryKey(),
    deliveryUid: text('delivery_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id')
      .notNull()
      .references(() => inboxThreads.id, { onDelete: 'cascade' }),
    messageId: integer('message_id')
      .notNull()
      .references(() => inboxMessages.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerBindingKey: text('provider_binding_key'),
    status: text('status').notNull().default('queued'),
    attemptCount: integer('attempt_count').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    providerMessageId: text('provider_message_id'),
    providerEventStatus: text('provider_event_status'),
    providerEventAt: timestamp('provider_event_at', { withTimezone: true, mode: 'date' }),
    providerEventJson: jsonb('provider_event_json'),
    headersJson: jsonb('headers_json'),
    lastErrorCode: text('last_error_code'),
    lastError: text('last_error'),
    acceptedByEmail: text('accepted_by_email').notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
    failedAt: timestamp('failed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('inbox_outbound_deliveries_uid_uq').on(t.deliveryUid),
    uniqueIndex('inbox_outbound_deliveries_message_uq').on(t.messageId),
    index('inbox_outbound_deliveries_claim').on(t.status, t.availableAt),
    index('inbox_outbound_deliveries_org_site').on(t.orgId, t.siteId, t.acceptedAt),
    index('inbox_outbound_deliveries_provider_message').on(t.provider, t.providerMessageId),
    check(
      'inbox_outbound_deliveries_provider_ck',
      sql`${t.provider} IN ('resend', 'cloudflare_email', 'telegram', 'discord')`,
    ),
    check(
      'inbox_outbound_deliveries_status_ck',
      sql`${t.status} IN ('queued', 'sending', 'sent', 'failed', 'unknown')`,
    ),
    check(
      'inbox_outbound_deliveries_provider_event_status_ck',
      sql`${t.providerEventStatus} IS NULL OR ${t.providerEventStatus} IN ('delivered', 'bounced', 'failed', 'complained')`,
    ),
    check('inbox_outbound_deliveries_attempt_count_ck', sql`${t.attemptCount} >= 0`),
    check(
      'inbox_outbound_deliveries_binding_length_ck',
      sql`${t.providerBindingKey} IS NULL OR length(${t.providerBindingKey}) BETWEEN 1 AND 256`,
    ),
    check(
      'inbox_outbound_deliveries_executable_binding_ck',
      sql`${t.status} NOT IN ('queued', 'sending') OR ${t.providerBindingKey} IS NOT NULL`,
    ),
    check(
      'inbox_outbound_deliveries_lease_ck',
      sql`(${t.status} = 'sending') = (${t.leaseToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL)`,
    ),
    check(
      'inbox_outbound_deliveries_terminal_time_ck',
      sql`(${t.status} != 'sent' OR ${t.sentAt} IS NOT NULL)
      AND (${t.status} NOT IN ('failed', 'unknown') OR ${t.failedAt} IS NOT NULL)`,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'inbox_outbound_deliveries_org_site_fk',
    }).onDelete('cascade'),
  ],
);
