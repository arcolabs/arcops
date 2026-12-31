import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { inboxDrafts } from '@/db/schema/inbox-drafts';
import { inboxMessages, inboxOutboundDeliveries, inboxThreads } from '@/db/schema/inbox';
import { telegramBots, telegramInboundBuffers, telegramUpdatesSeen } from '@/db/schema/telegram';
import {
  telegramModerationActions,
  telegramModerationOverrides,
} from '@/db/schema/telegram-moderation';
import {
  banChatMember,
  deleteMessage,
  deleteMessages,
  deleteWebhook,
  getChat,
  getChatMember,
  getMe,
  getUpdates,
  restrictChatMember,
  sendMessage,
  setWebhook,
  TelegramApiError,
  type TelegramFetch,
} from './client';

describe('Telegram Bot API client', () => {
  test('getMe returns normalized bot info including can_read_all_group_messages', async () => {
    const fetchFn: TelegramFetch = async (url, init) => {
      expect(String(url)).toBe('https://api.telegram.org/bot123:SECRET/getMe');
      expect(init?.method).toBe('POST');
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            id: 987654321,
            is_bot: true,
            first_name: 'SupportBot',
            username: 'exampleorg_support_bot',
            can_read_all_group_messages: false,
          },
        }),
        { status: 200 },
      );
    };

    const me = await getMe('123:SECRET', { fetchFn });
    expect(me).toEqual({
      id: 987654321,
      is_bot: true,
      first_name: 'SupportBot',
      username: 'exampleorg_support_bot',
      can_read_all_group_messages: false,
    });
  });

  test('setWebhook and deleteWebhook forward webhook url and secret_token', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn: TelegramFetch = async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    await setWebhook(
      '123:SECRET',
      {
        url: 'https://arcops.cc/api/inbox/telegram/webhook/987654321',
        secretToken: 'wh_sec_abc',
        allowedUpdates: ['message'],
      },
      { fetchFn },
    );
    await deleteWebhook('123:SECRET', { dropPendingUpdates: false }, { fetchFn });

    expect(calls[0]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/setWebhook',
      body: {
        url: 'https://arcops.cc/api/inbox/telegram/webhook/987654321',
        secret_token: 'wh_sec_abc',
        allowed_updates: ['message'],
      },
    });
    expect(calls[1]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/deleteWebhook',
      body: { drop_pending_updates: false },
    });
  });

  test('getUpdates forwards offset and timeout', async () => {
    const fetchFn: TelegramFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      expect(body).toEqual({ offset: 42, limit: 50, timeout: 0 });
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 42,
              message: {
                message_id: 100,
                chat: { id: -10099, type: 'supergroup' },
                date: 1700000000,
                text: 'hello',
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const updates = await getUpdates(
      '123:SECRET',
      { offset: 42, limit: 50, timeout: 0 },
      { fetchFn },
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.update_id).toBe(42);
  });

  test('sendMessage always sets allow_sending_without_reply and forwards reply/topic ids', async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchFn: TelegramFetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            message_id: 501,
            chat: { id: -10099, type: 'supergroup' },
            date: 1700000001,
            text: 'Reply text',
          },
        }),
        { status: 200 },
      );
    };

    const msg = await sendMessage(
      '123:SECRET',
      {
        chatId: -10099,
        text: 'Reply text',
        replyToMessageId: 100,
        messageThreadId: 77,
      },
      { fetchFn },
    );

    expect(msg.message_id).toBe(501);
    expect(sentBody).toEqual({
      chat_id: -10099,
      text: 'Reply text',
      allow_sending_without_reply: true,
      reply_to_message_id: 100,
      message_thread_id: 77,
    });
  });

  test('parses HTTP 429 retry_after into TelegramApiError without leaking bot token', async () => {
    const fetchFn: TelegramFetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 17',
          parameters: { retry_after: 17 },
        }),
        { status: 429 },
      );

    let caught: unknown;
    try {
      await sendMessage('999:SUPER_SECRET_TOKEN', { chatId: 123, text: 'hi' }, { fetchFn });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TelegramApiError);
    const apiErr = caught as TelegramApiError;
    expect(apiErr.httpStatus).toBe(429);
    expect(apiErr.errorCode).toBe(429);
    expect(apiErr.retryAfterSecs).toBe(17);
    expect(apiErr.message).not.toContain('SUPER_SECRET_TOKEN');
  });

  test('M1 schema and migration 0111 define partial unique indexes and nullable email columns', () => {
    const botsCfg = getTableConfig(telegramBots);
    expect(botsCfg.indexes.map((i) => i.config.name)).toContain('telegram_bots_bot_uid_uq');

    const updatesCfg = getTableConfig(telegramUpdatesSeen);
    expect(updatesCfg.primaryKeys[0]?.getName()).toBe('telegram_updates_seen_pk');

    const buffersCfg = getTableConfig(telegramInboundBuffers);
    expect(buffersCfg.indexes.map((i) => i.config.name)).toContain(
      'telegram_inbound_buffers_active_uq',
    );

    const threadsCfg = getTableConfig(inboxThreads);
    expect(threadsCfg.indexes.map((i) => i.config.name)).toContain(
      'inbox_threads_tg_active_user_uq',
    );

    const messagesCfg = getTableConfig(inboxMessages);
    expect(messagesCfg.columns.find((c) => c.name === 'from_email')?.notNull).toBe(false);
    expect(messagesCfg.columns.find((c) => c.name === 'to_emails_json')?.notNull).toBe(false);

    const deliveriesCfg = getTableConfig(inboxOutboundDeliveries);
    expect(deliveriesCfg.checks.map((c) => c.name)).toContain(
      'inbox_outbound_deliveries_provider_ck',
    );

    const draftsCfg = getTableConfig(inboxDrafts);
    expect(draftsCfg.columns.map((c) => c.name)).toContain('approval_status');
    expect(draftsCfg.columns.map((c) => c.name)).toContain('safety_flags_json');

    const migrationSql = readFileSync(
      join(import.meta.dir, '../../db/migrations/0111_telegram_unified_inbox.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('CREATE UNIQUE INDEX "telegram_bots_bot_uid_uq"');
    expect(migrationSql).toContain('CREATE UNIQUE INDEX "telegram_inbound_buffers_active_uq"');
    expect(migrationSql).toContain('CREATE UNIQUE INDEX "inbox_threads_tg_active_user_uq"');
    expect(migrationSql).toContain('ALTER COLUMN "from_email" DROP NOT NULL');
    expect(migrationSql).toContain('ALTER COLUMN "to_emails_json" DROP NOT NULL');
  });

  test('moderation client methods send expected Bot API payloads and validate deleteMessages bounds', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn: TelegramFetch = async (url, init) => {
      const urlStr = String(url);
      calls.push({
        url: urlStr,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      if (urlStr.endsWith('/getChatMember')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              status: 'administrator',
              user: { id: 987654321, is_bot: true },
              can_delete_messages: true,
              can_restrict_members: true,
            },
          }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith('/getChat')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { id: -10099, type: 'supergroup', title: 'Support Group' },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    await deleteMessage('123:SECRET', { chatId: -10099, messageId: 11 }, { fetchFn });
    await deleteMessages(
      '123:SECRET',
      { chatId: -10099, messageIds: [11, 12, 12, 0, -5, 13] },
      { fetchFn },
    );
    await restrictChatMember(
      '123:SECRET',
      {
        chatId: -10099,
        userId: 42,
        permissions: { can_send_messages: false },
        untilDate: 1700086400,
      },
      { fetchFn },
    );
    await banChatMember(
      '123:SECRET',
      { chatId: -10099, userId: 42, revokeMessages: true },
      { fetchFn },
    );
    const member = await getChatMember(
      '123:SECRET',
      { chatId: -10099, userId: 987654321 },
      { fetchFn },
    );
    const chat = await getChat('123:SECRET', { chatId: -10099 }, { fetchFn });

    expect(calls[0]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/deleteMessage',
      body: { chat_id: -10099, message_id: 11 },
    });
    expect(calls[1]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/deleteMessages',
      body: { chat_id: -10099, message_ids: [11, 12, 13] },
    });
    expect(calls[2]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/restrictChatMember',
      body: {
        chat_id: -10099,
        user_id: 42,
        permissions: { can_send_messages: false },
        until_date: 1700086400,
      },
    });
    expect(calls[3]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/banChatMember',
      body: { chat_id: -10099, user_id: 42, revoke_messages: true },
    });
    expect(calls[4]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/getChatMember',
      body: { chat_id: -10099, user_id: 987654321 },
    });
    expect(member.can_delete_messages).toBe(true);
    expect(member.can_restrict_members).toBe(true);
    expect(chat).toEqual({ id: -10099, type: 'supergroup', title: 'Support Group' });
    expect(calls[5]).toEqual({
      url: 'https://api.telegram.org/bot123:SECRET/getChat',
      body: { chat_id: -10099 },
    });

    await expect(
      deleteMessages('123:SECRET', { chatId: -10099, messageIds: [] }, { fetchFn }),
    ).rejects.toBeInstanceOf(TelegramApiError);
    await expect(
      deleteMessages(
        '123:SECRET',
        { chatId: -10099, messageIds: Array.from({ length: 101 }, (_, i) => i + 1) },
        { fetchFn },
      ),
    ).rejects.toBeInstanceOf(TelegramApiError);
  });

  test('Phase 2 moderation schema and migration 0128 define checks, composite FKs, and partial sweep index', () => {
    const actionsCfg = getTableConfig(telegramModerationActions);
    expect(actionsCfg.checks.map((c) => c.name)).toContain('telegram_moderation_actions_kind_ck');
    expect(actionsCfg.checks.map((c) => c.name)).toContain('telegram_moderation_actions_action_ck');
    expect(actionsCfg.checks.map((c) => c.name)).toContain('telegram_moderation_actions_status_ck');
    expect(actionsCfg.indexes.map((i) => i.config.name)).toContain('idx_tg_mod_actions_notice_due');

    const overridesCfg = getTableConfig(telegramModerationOverrides);
    expect(overridesCfg.checks.map((c) => c.name)).toContain(
      'telegram_moderation_overrides_override_ck',
    );
    expect(overridesCfg.indexes.map((i) => i.config.name)).toContain(
      'telegram_moderation_overrides_site_user_uq',
    );

    const migrationSql = readFileSync(
      join(import.meta.dir, '../../db/migrations/0128_telegram_moderation.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('CREATE TABLE "telegram_moderation_actions"');
    expect(migrationSql).toContain('CREATE TABLE "telegram_moderation_overrides"');
    expect(migrationSql).toContain('telegram_moderation_actions_org_site_fk');
    expect(migrationSql).toContain('telegram_moderation_overrides_org_site_fk');
    expect(migrationSql).toContain('idx_tg_mod_actions_notice_due');
    expect(migrationSql).toContain('telegram_moderation_overrides_site_user_uq');
  });
});
