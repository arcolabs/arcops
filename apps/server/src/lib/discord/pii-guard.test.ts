import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableName, type Table } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  discordModerationActions,
  discordModerationOverrides,
} from '@/db/schema/discord-moderation';
import { buildDiscordPiiNotice, handleDiscordPiiRedaction, scanPublicGroupPii } from './pii-guard';

function makeMockDb() {
  const actions: Array<Record<string, any>> = [];
  let nextId = 1;
  const db: any = {
    actions,
    select() {
      let table = '';
      const chain: any = {
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        where() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(resolve: (rows: any[]) => unknown) {
          if (table === 'discord_moderation_actions') {
            const hasNotice = actions.filter(
              (a) => a.kind === 'pii_redaction' && a.noticeMessageId != null,
            );
            return Promise.resolve(hasNotice.slice(0, 1)).then(resolve);
          }
          return Promise.resolve([]).then(resolve);
        },
      };
      return chain;
    },
    insert(t: Table) {
      const table = getTableName(t);
      let vals: Record<string, any> = {};
      const chain: any = {
        values(v: Record<string, any>) {
          vals = v;
          return chain;
        },
        returning() {
          const row = { id: nextId++, ...vals };
          if (table === 'discord_moderation_actions') actions.push(row);
          return Promise.resolve([row]);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('Discord public-channel PII guard', () => {
  test('reuses scanPublicGroupPii and excludes ordinary pricing/credit amounts', () => {
    const safe = scanPublicGroupPii('How many generations for $10 or 100 credits?', {
      siteDomain: 'piapi.ai',
    });
    expect(safe.matched).toBe(false);

    const flagged = scanPublicGroupPii('My key is sk_live_1234567890abcdef email me@gmail.com', {
      siteDomain: 'piapi.ai',
    });
    expect(flagged.matched).toBe(true);
    expect(flagged.flags).toContain('secret_pattern');
    expect(flagged.flags).toContain('email_address_in_public_group');
    expect(flagged.redactedText).not.toContain('sk_live_1234567890abcdef');
    expect(flagged.redactedText).not.toContain('me@gmail.com');
  });

  test('builds ZH/EN notices pointing to <#ticketPanelChannelId> (never Bot DM)', () => {
    const en = buildDiscordPiiNotice({
      text: 'My email is bob@example.com',
      ticketPanelChannelId: '123456789012345678',
      noticeTtlSecs: 60,
    });
    expect(en).toContain('<#123456789012345678>');
    expect(en).toContain('60s');
    expect(en.toLowerCase()).not.toContain('dm ');

    const zh = buildDiscordPiiNotice({
      text: '我的订单号是 ORD-123456',
      ticketPanelChannelId: '123456789012345678',
      noticeTtlSecs: 60,
    });
    expect(zh).toContain('<#123456789012345678>');
    expect(zh).toContain('60 秒');
    expect(zh).not.toContain('私聊');

    const fallback = buildDiscordPiiNotice({
      text: 'My email is bob@example.com',
      ticketPanelChannelId: null,
    });
    expect(fallback).toContain('private ticket');
    expect(fallback).not.toContain('<#');
  });

  test('deletes original message, sends ticket notice with notice_delete_after, and enforces 2-min cooldown', async () => {
    const db = makeMockDb();
    const deleted: Array<{ channelId: string; messageId: string }> = [];
    const sent: Array<{ channelId: string; content: string }> = [];
    const emitted: Array<{ type: string; data: Record<string, unknown> }> = [];
    const now = new Date('2026-12-26T16:00:00.000Z');

    const first = await handleDiscordPiiRedaction({
      db,
      orgId: 'org-1',
      siteId: 10,
      botId: 2,
      guildId: '111111111111111111',
      channelId: '222222222222222222',
      messageId: '333333333333333333',
      discordUserId: '444444444444444444',
      discordUsername: 'alice',
      ticketPanelChannelId: '555555555555555555',
      text: 'Please check alice@gmail.com',
      siteDomain: 'piapi.ai',
      now,
      deleteMsg: async (channelId, messageId) => {
        deleted.push({ channelId, messageId });
      },
      sendMsg: async (channelId, content) => {
        sent.push({ channelId, content });
        return { id: '666666666666666666' };
      },
      emitEventFn: async (_siteId, type, data) => {
        emitted.push({ type, data });
        return null;
      },
    });

    expect(first.matched).toBe(true);
    expect(first.deleted).toBe(true);
    expect(first.noticeSent).toBe(true);
    expect(first.noticeMessageId).toBe('666666666666666666');
    expect(first.cooldownSkipped).toBe(false);
    expect(deleted).toEqual([{ channelId: '222222222222222222', messageId: '333333333333333333' }]);
    expect(sent[0]?.content).toContain('<#555555555555555555>');
    expect(db.actions[0]?.noticeDeleteAfter?.toISOString()).toBe('2026-12-26T16:01:00.000Z');
    expect(emitted[0]?.type).toBe('inbox.discord.moderation');

    const second = await handleDiscordPiiRedaction({
      db,
      orgId: 'org-1',
      siteId: 10,
      botId: 2,
      guildId: '111111111111111111',
      channelId: '222222222222222222',
      messageId: '333333333333333334',
      discordUserId: '444444444444444444',
      discordUsername: 'alice',
      ticketPanelChannelId: '555555555555555555',
      text: 'And order #ORD-999999',
      siteDomain: 'piapi.ai',
      now: new Date(now.getTime() + 30_000),
      deleteMsg: async (channelId, messageId) => {
        deleted.push({ channelId, messageId });
      },
      sendMsg: async (channelId, content) => {
        sent.push({ channelId, content });
        return { id: '666666666666666667' };
      },
      emitEventFn: async () => null,
    });

    expect(second.deleted).toBe(true);
    expect(second.noticeSent).toBe(false);
    expect(second.cooldownSkipped).toBe(true);
    expect(sent).toHaveLength(1);
    expect(deleted).toHaveLength(2);
  });

  test('schema and migration 0130 define checks, composite FKs, and notice sweep partial index', () => {
    const actionsCfg = getTableConfig(discordModerationActions);
    expect(actionsCfg.checks.map((c) => c.name)).toContain('discord_moderation_actions_kind_ck');
    expect(actionsCfg.checks.map((c) => c.name)).toContain('discord_moderation_actions_action_ck');
    expect(actionsCfg.checks.map((c) => c.name)).toContain('discord_moderation_actions_status_ck');
    expect(actionsCfg.indexes.map((i) => i.config.name)).toContain('idx_dc_mod_actions_notice_due');

    const overridesCfg = getTableConfig(discordModerationOverrides);
    expect(overridesCfg.checks.map((c) => c.name)).toContain(
      'discord_moderation_overrides_override_ck',
    );
    expect(overridesCfg.indexes.map((i) => i.config.name)).toContain(
      'discord_moderation_overrides_site_user_uq',
    );

    const migrationSql = readFileSync(
      join(import.meta.dir, '../../db/migrations/0130_discord_moderation.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('CREATE TABLE "discord_moderation_actions"');
    expect(migrationSql).toContain('CREATE TABLE "discord_moderation_overrides"');
    expect(migrationSql).toContain('discord_moderation_actions_bot_id_discord_bots_id_fk');
    expect(migrationSql).toContain('discord_moderation_actions_org_site_fk');
    expect(migrationSql).toContain('discord_moderation_overrides_org_site_fk');
    expect(migrationSql).toContain('idx_dc_mod_actions_notice_due');
    expect(migrationSql).toContain('discord_moderation_overrides_site_user_uq');
  });
});
