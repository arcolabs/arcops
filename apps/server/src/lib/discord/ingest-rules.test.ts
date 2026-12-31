import { describe, expect, test } from 'bun:test';
import {
  classifyDiscordMessage,
  compareSnowflakes,
  resolveDiscordChannelRoute,
  type DiscordBotPolicyConfig,
} from './ingest-rules';

const basePolicy: DiscordBotPolicyConfig = {
  botUserId: '100000000000000001',
  guildId: '200000000000000001',
  ticketCategoryIds: ['300000000000000001'],
  forumChannelIds: ['400000000000000001'],
  publicChannelIds: ['500000000000000001'],
  guardOnlyChannelIds: ['600000000000000001'],
  staffRoleIds: ['700000000000000001'],
  trustedRoleIds: ['700000000000000002'],
  adminDiscordUserIds: ['800000000000000001'],
};

describe('Discord ingest rules & 4-mode routing', () => {
  test('routes ticket category, forum thread, public_flat, guard_only, and private thread under ticket', () => {
    expect(
      resolveDiscordChannelRoute(
        { id: '310', type: 0, parent_id: '300000000000000001', name: 'ticket-0042' },
        basePolicy,
      ),
    ).toMatchObject({
      mode: 'ticket',
      visibility: 'private',
      conversationKey: 'dc:ticket:310',
    });

    expect(
      resolveDiscordChannelRoute(
        { id: '311', type: 12, parent_id: '310', name: 'priv-ticket' },
        basePolicy,
        { parentChannel: { id: '310', type: 0, parent_id: '300000000000000001', name: 'tickets' } },
      ),
    ).toMatchObject({
      mode: 'ticket',
      visibility: 'private',
      conversationKey: 'dc:ticket:311',
    });

    const panelPolicy: DiscordBotPolicyConfig = {
      ...basePolicy,
      ticketPanelChannelId: '300000000000000099',
    };
    expect(
      resolveDiscordChannelRoute(
        { id: '312', type: 12, parent_id: '300000000000000099', name: 'ticket-billing-alice' },
        panelPolicy,
      ),
    ).toMatchObject({
      mode: 'ticket',
      visibility: 'private',
      conversationKey: 'dc:ticket:312',
      isThread: true,
    });
    expect(
      resolveDiscordChannelRoute(
        { id: '313', type: 11, parent_id: '300000000000000099', name: 'public-thread-under-panel' },
        panelPolicy,
      ),
    ).toMatchObject({
      mode: 'ignore',
      conversationKey: null,
    });

    expect(
      resolveDiscordChannelRoute(
        { id: '410', type: 11, parent_id: '400000000000000001', name: 'API 401 Help' },
        basePolicy,
      ),
    ).toMatchObject({
      mode: 'thread',
      visibility: 'public_group',
      conversationKey: 'dc:thread:410',
      isThread: true,
    });

    expect(
      resolveDiscordChannelRoute(
        { id: '500000000000000001', type: 0, name: 'support-chat' },
        basePolicy,
        { authorId: '900000000000000001' },
      ),
    ).toMatchObject({
      mode: 'public_flat',
      visibility: 'public_group',
      conversationKey: 'dc:ch:500000000000000001:900000000000000001',
    });

    expect(
      resolveDiscordChannelRoute(
        { id: '600000000000000001', type: 0, name: 'please_read' },
        basePolicy,
      ),
    ).toMatchObject({
      mode: 'guard_only',
      visibility: 'public_group',
      conversationKey: null,
    });
  });

  test('ignores bots, webhooks, system messages, wrong guild, and unconfigured channels', () => {
    const ch = { id: '500000000000000001', type: 0, guild_id: basePolicy.guildId, name: 'support' };
    expect(
      classifyDiscordMessage(
        {
          id: '1',
          channel_id: ch.id,
          guild_id: basePolicy.guildId,
          author: { id: '2', username: 'b', bot: true },
          content: 'hi',
        },
        ch,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'bot_author' });
    expect(
      classifyDiscordMessage(
        {
          id: '2',
          channel_id: ch.id,
          guild_id: basePolicy.guildId,
          webhook_id: 'w1',
          author: { id: '2', username: 'w' },
          content: 'hi',
        },
        ch,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'webhook_author' });
    expect(
      classifyDiscordMessage(
        {
          id: '3',
          channel_id: ch.id,
          guild_id: basePolicy.guildId,
          type: 7,
          author: { id: '2', username: 'u' },
          content: 'joined',
        },
        ch,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'system_message' });
    expect(
      classifyDiscordMessage(
        {
          id: '4',
          channel_id: ch.id,
          guild_id: 'other',
          author: { id: '2', username: 'u' },
          content: 'hi',
        },
        ch,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'wrong_guild' });
    expect(
      classifyDiscordMessage(
        {
          id: '5',
          channel_id: '999',
          guild_id: basePolicy.guildId,
          author: { id: '2', username: 'u' },
          content: 'hi',
        },
        { id: '999', type: 0, guild_id: basePolicy.guildId, name: 'random' },
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'channel_unconfigured' });
  });

  test('detects staff via role or user ID and suppresses trivial acks only in public_group', () => {
    const pub = {
      id: '500000000000000001',
      type: 0,
      guild_id: basePolicy.guildId,
      name: 'support',
    };
    const tkt = {
      id: '310',
      type: 0,
      guild_id: basePolicy.guildId,
      parent_id: '300000000000000001',
      name: 'ticket-1',
    };

    expect(
      classifyDiscordMessage(
        {
          id: '10',
          channel_id: pub.id,
          guild_id: basePolicy.guildId,
          author: { id: '99', username: 'helper' },
          member: { roles: ['700000000000000001'] },
          content: 'Looking into this',
        },
        pub,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'staff_takeover', routeMode: 'public_flat', conversationKey: null });

    expect(
      classifyDiscordMessage(
        {
          id: '11',
          channel_id: tkt.id,
          guild_id: basePolicy.guildId,
          author: { id: '800000000000000001', username: 'admin' },
          content: 'Refund issued',
        },
        tkt,
        basePolicy,
      ),
    ).toMatchObject({
      kind: 'staff_takeover',
      routeMode: 'ticket',
      conversationKey: 'dc:ticket:310',
    });

    expect(
      classifyDiscordMessage(
        {
          id: '12',
          channel_id: pub.id,
          guild_id: basePolicy.guildId,
          author: { id: '55', username: 'cust' },
          content: 'thanks!',
        },
        pub,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'ignore', reason: 'trivial_ack' });

    expect(
      classifyDiscordMessage(
        {
          id: '13',
          channel_id: tkt.id,
          guild_id: basePolicy.guildId,
          author: { id: '55', username: 'cust' },
          content: 'thanks!',
        },
        tkt,
        basePolicy,
      ),
    ).toMatchObject({ kind: 'inbound', visibility: 'private' });
  });

  test('compareSnowflakes handles 64-bit snowflakes without precision loss', () => {
    expect(compareSnowflakes('1320000000000000001', '1320000000000000002')).toBe(-1);
    expect(compareSnowflakes('1320000000000000002', '1320000000000000002')).toBe(0);
    expect(compareSnowflakes('1320000000000000010', '1320000000000000002')).toBe(1);
  });
});
