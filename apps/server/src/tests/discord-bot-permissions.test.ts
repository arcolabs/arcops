import { describe, expect, mock, test } from 'bun:test';
import {
  DISCORD_PERMISSION_BITS,
  REQUIRED_DISCORD_BOT_PERMISSIONS,
  TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS,
} from '@/lib/discord/permissions';

mock.module('@/db/client', () => ({ db: {} }));

const { createDiscordBotPermissionsHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/permissions');

function makeRes() {
  const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
  const res: any = {
    headersSent: false,
    setHeader() {},
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      res.headersSent = true;
      return res;
    },
  };
  return { res, out };
}

function makeBotDb(bot: Record<string, any>) {
  return {
    select() {
      const chain: any = {
        from: () => chain,
        where: () => chain,
        limit: () => Promise.resolve([bot]),
      };
      return chain;
    },
  } as any;
}

describe('GET /api/sites/:id/discord/bots/:botId/permissions', () => {
  test('returns 200 with empty channels without decrypting when no channels configured', async () => {
    let decryptCalls = 0;
    const handler = createDiscordBotPermissionsHandler({
      db: makeBotDb({
        id: 1,
        siteId: 1,
        orgId: 'org-1',
        botUid: 'synthetic_uid',
        botUsername: 'demo_bot',
        guildId: '200001',
        encryptedBotToken: 'bad',
        ciphertextKeyId: null,
        ticketCategoryIdsJson: [],
        forumChannelIdsJson: [],
        publicChannelIdsJson: [],
        guardOnlyChannelIdsJson: [],
        ticketPanelChannelId: null,
      }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => {
        decryptCalls += 1;
        return null;
      },
    });
    const r = makeRes();
    await handler({ method: 'GET', query: { id: '1', botId: '1' } }, r.res);
    expect(r.out.statusCode).toBe(200);
    expect(r.out.body).toEqual({
      bot_id: 1,
      bot_uid: 'synthetic_uid',
      bot_username: 'demo_bot',
      guild_id: '200001',
      all_ok: true,
      has_administrator: false,
      channels: [],
    });
    expect(decryptCalls).toBe(0);
  });

  test('returns 422 (never 500) on decrypt failure when channels exist', async () => {
    const r = makeRes();
    await createDiscordBotPermissionsHandler({
      db: makeBotDb({
        id: 2,
        siteId: 1,
        orgId: 'org-1',
        botUid: '100001',
        botUsername: 'demo_bot',
        guildId: '200001',
        encryptedBotToken: 'bad',
        ciphertextKeyId: null,
        ticketCategoryIdsJson: [],
        forumChannelIdsJson: [],
        publicChannelIdsJson: ['500001'],
        guardOnlyChannelIdsJson: [],
        ticketPanelChannelId: null,
      }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => null,
    })({ method: 'GET', query: { id: '1', botId: '2' } }, r.res);
    expect(r.out.statusCode).toBe(422);
    expect(r.out.body.error.code).toBe('discord_token_decrypt_failed');
  });

  test('computes effective BigInt permissions across guild channels including overwrites', async () => {
    const allRequired = REQUIRED_DISCORD_BOT_PERMISSIONS.reduce(
      (acc, name) => acc | DISCORD_PERMISSION_BITS[name],
      0n,
    );
    const r = makeRes();
    await createDiscordBotPermissionsHandler({
      db: makeBotDb({
        id: 3,
        siteId: 1,
        orgId: 'org-1',
        botUid: '100001',
        botUsername: 'demo_bot',
        guildId: '200001',
        encryptedBotToken: 'enc',
        ciphertextKeyId: null,
        ticketCategoryIdsJson: [],
        forumChannelIdsJson: [],
        publicChannelIdsJson: ['500001'],
        guardOnlyChannelIdsJson: ['600001'],
        ticketPanelChannelId: null,
      }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getGuildRolesFn: async () => [
        { id: '200001', name: '@everyone', permissions: '0' },
        { id: '700001', name: 'ArcopsBot', permissions: allRequired.toString() },
      ],
      getGuildMemberFn: async () => ({ roles: ['700001'] }),
      getGuildChannelsFn: async () => [
        { id: '500001', type: 0, name: 'support', permission_overwrites: [] },
        {
          id: '600001',
          type: 0,
          name: 'please-read',
          permission_overwrites: [
            {
              id: '700001',
              type: 0,
              allow: '0',
              deny: DISCORD_PERMISSION_BITS.MODERATE_MEMBERS.toString(),
            },
          ],
        },
      ],
    })({ method: 'GET', query: { id: '1', botId: '3' } }, r.res);

    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.all_ok).toBe(false);
    expect(r.out.body.has_administrator).toBe(false);
    expect(r.out.body.channels[0]!.ok).toBe(true);
    expect(r.out.body.channels[1]!.ok).toBe(false);
    expect(r.out.body.channels[1]!.missing_required).toEqual(['MODERATE_MEMBERS']);
  });

  test('checks minimal private ticket permissions (including CREATE_PRIVATE_THREADS) on ticket_panel channel', async () => {
    const modRequired = REQUIRED_DISCORD_BOT_PERMISSIONS.reduce(
      (acc, name) => acc | DISCORD_PERMISSION_BITS[name],
      0n,
    );
    const r = makeRes();
    await createDiscordBotPermissionsHandler({
      db: makeBotDb({
        id: 4,
        siteId: 1,
        orgId: 'org-1',
        botUid: '100001',
        botUsername: 'demo_bot',
        guildId: '200001',
        encryptedBotToken: 'enc',
        ciphertextKeyId: null,
        ticketCategoryIdsJson: [],
        forumChannelIdsJson: [],
        publicChannelIdsJson: [],
        guardOnlyChannelIdsJson: [],
        ticketPanelChannelId: '300099',
      }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getGuildRolesFn: async () => [
        { id: '200001', name: '@everyone', permissions: '0' },
        { id: '700001', name: 'ArcopsBot', permissions: modRequired.toString() },
      ],
      getGuildMemberFn: async () => ({ roles: ['700001'] }),
      getGuildChannelsFn: async () => [
        { id: '300099', type: 0, name: 'open-ticket', permission_overwrites: [] },
      ],
    })({ method: 'GET', query: { id: '1', botId: '4' } }, r.res);

    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.all_ok).toBe(false);
    expect(r.out.body.channels[0]).toMatchObject({
      channel_id: '300099',
      role: 'ticket_panel',
      ok: false,
      missing_required: ['CREATE_PRIVATE_THREADS'],
    });
    expect([...TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS]).toEqual([
      'VIEW_CHANNEL',
      'SEND_MESSAGES',
      'CREATE_PRIVATE_THREADS',
      'SEND_MESSAGES_IN_THREADS',
      'MANAGE_THREADS',
      'READ_MESSAGE_HISTORY',
    ]);
  });

  test('unions TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS when ticket_panel_channel_id overlaps public/guard/forum/category', async () => {
    const modRequired = REQUIRED_DISCORD_BOT_PERMISSIONS.reduce(
      (acc, name) => acc | DISCORD_PERMISSION_BITS[name],
      0n,
    );
    const r = makeRes();
    await createDiscordBotPermissionsHandler({
      db: makeBotDb({
        id: 5,
        siteId: 1,
        orgId: 'org-1',
        botUid: '100001',
        botUsername: 'demo_bot',
        guildId: '200001',
        encryptedBotToken: 'enc',
        ciphertextKeyId: null,
        ticketCategoryIdsJson: [],
        forumChannelIdsJson: [],
        publicChannelIdsJson: ['300099'],
        guardOnlyChannelIdsJson: [],
        ticketPanelChannelId: '300099',
      }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getGuildRolesFn: async () => [
        { id: '200001', name: '@everyone', permissions: '0' },
        { id: '700001', name: 'ArcopsBot', permissions: modRequired.toString() },
      ],
      getGuildMemberFn: async () => ({ roles: ['700001'] }),
      getGuildChannelsFn: async () => [
        { id: '300099', type: 0, name: 'support-and-tickets', permission_overwrites: [] },
      ],
    })({ method: 'GET', query: { id: '1', botId: '5' } }, r.res);

    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.all_ok).toBe(false);
    expect(r.out.body.channels[0]).toMatchObject({
      channel_id: '300099',
      role: 'public',
      roles: ['public', 'ticket_panel'],
      ok: false,
      missing_required: ['CREATE_PRIVATE_THREADS'],
    });
  });
});
