import { describe, expect, test } from 'bun:test';

import {
  appendBufferedMessageText,
  classifyTelegramUpdate,
  extractTgEffectiveText,
  extractTgQuotedContext,
  isLowSignalTgGreeting,
  isPureStartCommand,
  isTrivialTgAck,
  type TgBotPolicyConfig,
  type TgUpdate,
} from './ingest-rules';

const basePolicy: TgBotPolicyConfig = {
  botUserId: 999000,
  allowedChatIds: [-100123456],
  adminTgUserIds: [777001],
};

function makeGroupMsg(overrides: Record<string, unknown> = {}): TgUpdate {
  return {
    update_id: 1001,
    message: {
      message_id: 42,
      chat: { id: -100123456, type: 'supergroup', title: 'Support Group' },
      from: { id: 555001, is_bot: false, username: 'alice', first_name: 'Alice' },
      date: 1_765_000_000,
      text: 'My API key returns 401',
      ...overrides,
    },
  };
}

describe('Telegram ingest rules', () => {
  test('emits chat_migrated on migrate_to_chat_id before service suppression', () => {
    const res = classifyTelegramUpdate(
      makeGroupMsg({ migrate_to_chat_id: -100999888, text: undefined }),
      basePolicy,
    );
    expect(res).toEqual({
      kind: 'chat_migrated',
      updateId: 1001,
      fromChatId: -100123456,
      toChatId: -100999888,
    });
  });

  test('ignores is_automatic_forward, other bots, service messages, and unallowed groups', () => {
    expect(
      classifyTelegramUpdate(makeGroupMsg({ is_automatic_forward: true }), basePolicy),
    ).toMatchObject({ kind: 'ignore', reason: 'automatic_forward' });

    expect(
      classifyTelegramUpdate(
        makeGroupMsg({ from: { id: 888, is_bot: true, username: 'helper_bot' } }),
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'other_bot' });

    expect(
      classifyTelegramUpdate(
        makeGroupMsg({ new_chat_members: [{ id: 123, is_bot: false }], text: undefined }),
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'service_message' });

    expect(
      classifyTelegramUpdate(
        makeGroupMsg({ chat: { id: -100777777, type: 'supergroup', title: 'Other' } }),
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'chat_not_allowed' });
  });

  test('ignores edited_message and other non-message updates', () => {
    const res = classifyTelegramUpdate(
      {
        update_id: 1002,
        edited_message: {
          message_id: 42,
          chat: { id: -100123456, type: 'supergroup' },
          text: 'edited text',
        },
      },
      basePolicy,
    );
    expect(res).toEqual({ kind: 'ignore', updateId: 1002, reason: 'unsupported_update_type' });
  });

  test('suppresses trivial ack chatter when plain text, but never drops screenshots without caption', () => {
    for (const ack of ['ok', 'Thanks!', '👍', '好的', '收到！', 'ty']) {
      expect(isTrivialTgAck(ack)).toBe(true);
      expect(classifyTelegramUpdate(makeGroupMsg({ text: ack }), basePolicy)).toMatchObject({
        kind: 'ignore',
        reason: 'trivial_ack',
      });
    }

    const screenshotOnly = classifyTelegramUpdate(
      makeGroupMsg({
        text: undefined,
        caption: undefined,
        photo: [{ file_id: 'AgAC123', file_unique_id: 'uniq1', width: 1280, height: 720 }],
      }),
      basePolicy,
    );
    expect(screenshotOnly).toMatchObject({
      kind: 'inbound',
      visibility: 'public_group',
      effectiveText: '[Photo/screenshot attached]',
      attachment: { kind: 'photo', tag: '[Photo/screenshot attached]', fileId: 'AgAC123' },
    });

    const imageDocWithCaptionOk = classifyTelegramUpdate(
      makeGroupMsg({
        text: undefined,
        caption: 'ok',
        document: { file_id: 'doc1', mime_type: 'image/png', file_name: 'err.png' },
      }),
      basePolicy,
    );
    expect(imageDocWithCaptionOk).toMatchObject({
      kind: 'inbound',
      effectiveText: 'ok\n[Image file attached]',
    });
  });

  test('preserves media_group_id for album grouping and deduplicates repeated album tags', () => {
    const first = classifyTelegramUpdate(
      makeGroupMsg({
        message_id: 100,
        media_group_id: 'album_99',
        text: undefined,
        caption: 'Two screenshots of the error',
        photo: [{ file_id: 'p1' }],
      }),
      basePolicy,
    );
    const second = classifyTelegramUpdate(
      makeGroupMsg({
        message_id: 101,
        media_group_id: 'album_99',
        text: undefined,
        photo: [{ file_id: 'p2' }],
      }),
      basePolicy,
    );
    expect(first).toMatchObject({
      kind: 'inbound',
      mediaGroupId: 'album_99',
      effectiveText: 'Two screenshots of the error\n[Photo/screenshot attached]',
    });
    expect(second).toMatchObject({
      kind: 'inbound',
      mediaGroupId: 'album_99',
      effectiveText: '[Photo/screenshot attached]',
    });
    if (first.kind === 'inbound' && second.kind === 'inbound') {
      const combined = appendBufferedMessageText(first.effectiveText, second.effectiveText, {
        sameMediaGroup: true,
        attachmentTag: second.attachment?.tag,
      });
      expect(combined).toBe('Two screenshots of the error\n[Photo/screenshot attached]');
    }
  });

  test('detects anonymous group admin (sender_chat.id === chat.id) as admin_takeover while external sender_chat stays inbound', () => {
    const anonAdminPost = classifyTelegramUpdate(
      makeGroupMsg({
        from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
        sender_chat: { id: -100123456, type: 'supergroup', title: 'Support Group' },
        text: 'Looking into this now',
      }),
      basePolicy,
    );
    expect(anonAdminPost).toEqual({
      kind: 'admin_takeover',
      updateId: 1001,
      chatId: -100123456,
      topicId: null,
      messageId: 42,
      adminUserId: 0,
      adminUsername: null,
      adminDisplayName: 'Support Group',
      isAnonymousAdmin: true,
      text: 'Looking into this now',
      replyToMessageId: null,
      dateSeconds: 1_765_000_000,
    });

    const externalChannelPost = classifyTelegramUpdate(
      makeGroupMsg({
        from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
        sender_chat: { id: -100999777, type: 'channel', title: 'External Channel' },
        text: 'Forwarded question from external channel',
      }),
      basePolicy,
    );
    expect(externalChannelPost).toMatchObject({
      kind: 'inbound',
      individualSender: false,
      tgUserId: 0,
      senderDisplayName: 'External Channel',
      effectiveText: 'Forwarded question from external channel',
    });
  });

  test('extracts quoted_context on explicit replies while ignoring forum_topic_created root replies', () => {
    const replyToUserA = classifyTelegramUpdate(
      makeGroupMsg({
        message_id: 55,
        message_thread_id: 10,
        is_topic_message: true,
        from: { id: 555002, is_bot: false, username: 'bob' },
        text: 'Same issue here too',
        reply_to_message: {
          message_id: 41,
          chat: { id: -100123456, type: 'supergroup' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          text: 'My withdrawal is stuck for 2 hours',
        },
      }),
      basePolicy,
    );
    expect(replyToUserA).toMatchObject({
      kind: 'inbound',
      topicId: 10,
      replyToMessageId: 41,
      quotedContext: {
        replyToMessageId: 41,
        fromUserId: 555001,
        fromUsername: 'alice',
        fromIsBot: false,
        excerpt: 'My withdrawal is stuck for 2 hours',
      },
    });

    const forumRootMsg = makeGroupMsg({
      message_id: 56,
      message_thread_id: 10,
      reply_to_message: {
        message_id: 10,
        chat: { id: -100123456, type: 'supergroup' },
        forum_topic_created: { name: 'Billing' },
      },
    });
    expect(extractTgQuotedContext(forumRootMsg.message!)).toBeNull();
    expect(extractTgEffectiveText(forumRootMsg.message!)).toBe('My API key returns 401');
  });

  test('detects admin takeover in public groups even for short replies', () => {
    const adminReply = classifyTelegramUpdate(
      makeGroupMsg({
        message_id: 88,
        from: { id: 777001, is_bot: false, username: 'kai_admin' },
        text: 'ok looking into it',
        reply_to_message: {
          message_id: 42,
          chat: { id: -100123456, type: 'supergroup' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          text: 'My API key returns 401',
        },
      }),
      basePolicy,
    );
    expect(adminReply).toEqual({
      kind: 'admin_takeover',
      updateId: 1001,
      chatId: -100123456,
      topicId: null,
      messageId: 88,
      adminUserId: 777001,
      adminUsername: 'kai_admin',
      adminDisplayName: '@kai_admin',
      isAnonymousAdmin: false,
      text: 'ok looking into it',
      replyToMessageId: 42,
      dateSeconds: 1_765_000_000,
    });
  });

  test('sets topicId only when is_topic_message === true in public_group while keeping reply quote intact', () => {
    const nonTopicReply = classifyTelegramUpdate(
      makeGroupMsg({
        message_id: 70,
        message_thread_id: 41,
        from: { id: 555002, is_bot: false, username: 'bob' },
        text: 'Following up on this error',
        reply_to_message: {
          message_id: 41,
          chat: { id: -100123456, type: 'supergroup' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          text: 'Payment failed with 502',
        },
      }),
      basePolicy,
    );
    expect(nonTopicReply).toMatchObject({
      kind: 'inbound',
      topicId: null,
      replyToMessageId: 41,
      quotedContext: {
        replyToMessageId: 41,
        fromUserId: 555001,
        fromUsername: 'alice',
        excerpt: 'Payment failed with 502',
      },
    });

    const explicitlyFalseTopic = classifyTelegramUpdate(
      makeGroupMsg({
        message_id: 71,
        message_thread_id: 41,
        is_topic_message: false,
        text: 'Still not a forum topic',
      }),
      basePolicy,
    );
    expect(explicitlyFalseTopic).toMatchObject({ kind: 'inbound', topicId: null });

    const privateTopicIgnored = classifyTelegramUpdate(
      {
        update_id: 1004,
        message: {
          message_id: 6,
          message_thread_id: 99,
          is_topic_message: true,
          chat: { id: 555001, type: 'private' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          text: 'Private DM message',
        },
      },
      basePolicy,
    );
    expect(privateTopicIgnored).toMatchObject({ kind: 'inbound', topicId: null });
  });

  test('classifies pure /start as start_greeting in DM and empty_start in public_group without breaking deep links', () => {
    expect(isPureStartCommand('/start')).toBe(true);
    expect(isPureStartCommand('/start@my_support_bot')).toBe(true);
    expect(isPureStartCommand('  /start  ')).toBe(true);
    expect(isPureStartCommand('/start link_abcdef1234567890')).toBe(false);
    expect(isPureStartCommand('/start help')).toBe(false);

    const dmStart = classifyTelegramUpdate(
      {
        update_id: 1010,
        message: {
          message_id: 1,
          date: 1_765_000_200,
          chat: { id: 555001, type: 'private' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          text: '/start',
        },
      },
      basePolicy,
    );
    expect(dmStart).toEqual({
      kind: 'start_greeting',
      updateId: 1010,
      chatId: 555001,
      messageId: 1,
      tgUserId: 555001,
      tgUsername: 'alice',
      dateSeconds: 1_765_000_200,
    });

    const groupStart = classifyTelegramUpdate(makeGroupMsg({ text: '/start@my_bot' }), basePolicy);
    expect(groupStart).toEqual({ kind: 'ignore', updateId: 1001, reason: 'empty_start' });

    const configuredAdminStart = classifyTelegramUpdate(
      makeGroupMsg({
        from: { id: 777001, is_bot: false, username: 'kai_admin' },
        text: '/start',
      }),
      basePolicy,
    );
    expect(configuredAdminStart).toEqual({
      kind: 'ignore',
      updateId: 1001,
      reason: 'empty_start',
    });

    const anonAdminStart = classifyTelegramUpdate(
      makeGroupMsg({
        from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
        sender_chat: { id: -100123456, type: 'supergroup', title: 'Support Group' },
        text: '/start@my_bot',
      }),
      basePolicy,
    );
    expect(anonAdminStart).toEqual({
      kind: 'ignore',
      updateId: 1001,
      reason: 'empty_start',
    });

    const deepLink = classifyTelegramUpdate(
      {
        update_id: 1011,
        message: {
          message_id: 2,
          chat: { id: 555001, type: 'private' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          text: '/start link_abcdef1234567890',
        },
      },
      basePolicy,
    );
    expect(deepLink).toMatchObject({
      kind: 'inbound',
      effectiveText: '/start link_abcdef1234567890',
    });

    const startWithPhoto = classifyTelegramUpdate(
      {
        update_id: 1012,
        message: {
          message_id: 3,
          chat: { id: 555001, type: 'private' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          caption: '/start',
          photo: [{ file_id: 'ph1' }],
        },
      },
      basePolicy,
    );
    expect(startWithPhoto).toMatchObject({ kind: 'inbound' });
  });

  test('isLowSignalTgGreeting matches standalone greetings with optional punctuation or emojis only', () => {
    for (const greeting of [
      'hi',
      'Hi!',
      'hello 👋',
      'hello 👋🏻',
      'hey~',
      'yo!!!',
      'hola 😊',
      '你好',
      '您好！',
      '在吗？',
      '在么',
      '有人吗?',
      'hi\nhello',
    ]) {
      expect(isLowSignalTgGreeting(greeting)).toBe(true);
    }

    for (const substantive of [
      '',
      '   ',
      'hi my api key failed',
      'hello 401 error',
      '你好，我的订单没有到账',
      'hi\nmy export fails',
      'hi 123',
      '[Photo/screenshot attached]',
    ]) {
      expect(isLowSignalTgGreeting(substantive)).toBe(false);
    }
  });

  test('accepts private DM updates even when allowedChatIds only lists groups', () => {
    const dm = classifyTelegramUpdate(
      {
        update_id: 1003,
        message: {
          message_id: 5,
          chat: { id: 555001, type: 'private' },
          from: { id: 555001, is_bot: false, username: 'alice' },
          date: 1_765_000_100,
          text: 'Can you check my account?',
        },
      },
      basePolicy,
    );
    expect(dm).toMatchObject({
      kind: 'inbound',
      chatId: 555001,
      topicId: null,
      visibility: 'private',
      individualSender: true,
      tgUserId: 555001,
    });
  });
});
