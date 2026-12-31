import { describe, expect, mock, test } from 'bun:test';

mock.module('@/db/client', () => ({ db: {} }));

const { createTelegramBotPermissionsHandler } =
  await import('@/routes/api/sites/$id/telegram/bots/$botId/permissions');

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

describe('GET /api/sites/:id/telegram/bots/:botId/permissions', () => {
  test('returns 200 with empty chats without decrypting when bot has no group chats', async () => {
    let decryptCalls = 0;
    const handler = createTelegramBotPermissionsHandler({
      db: makeBotDb({
        id: 1,
        siteId: 1,
        orgId: 'org-1',
        botUid: 'not-a-number',
        botUsername: 'demo_bot',
        encryptedBotToken: 'invalid-cipher',
        ciphertextKeyId: null,
        allowedChatIdsJson: [],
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
      bot_uid: 'not-a-number',
      bot_username: 'demo_bot',
      all_ok: true,
      chats: [],
    });
    expect(decryptCalls).toBe(0);
  });

  test('returns 422 (never 500) on undecryptable token or non-numeric bot_uid when group chats exist', async () => {
    const baseBot = {
      id: 2,
      siteId: 1,
      orgId: 'org-1',
      botUid: '999001',
      botUsername: 'demo_bot',
      encryptedBotToken: 'bad',
      ciphertextKeyId: null,
      allowedChatIdsJson: [-100555],
    };

    const decryptFail = makeRes();
    await createTelegramBotPermissionsHandler({
      db: makeBotDb(baseBot),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => null,
    })({ method: 'GET', query: { id: '1', botId: '2' } }, decryptFail.res);
    expect(decryptFail.out.statusCode).toBe(422);
    expect(decryptFail.out.body.error.code).toBe('telegram_token_decrypt_failed');

    const badUid = makeRes();
    await createTelegramBotPermissionsHandler({
      db: makeBotDb({ ...baseBot, botUid: 'synthetic_uid' }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
    })({ method: 'GET', query: { id: '1', botId: '2' } }, badUid.res);
    expect(badUid.out.statusCode).toBe(422);
    expect(badUid.out.body.error.code).toBe('invalid_bot_uid');
  });

  test('checks group chat permissions and returns all_ok=true when admin can delete and restrict', async () => {
    const r = makeRes();
    await createTelegramBotPermissionsHandler({
      db: makeBotDb({
        id: 3,
        siteId: 1,
        orgId: 'org-1',
        botUid: '999001',
        botUsername: 'demo_bot',
        encryptedBotToken: 'enc',
        ciphertextKeyId: null,
        allowedChatIdsJson: [-100555, 12345],
      }),
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatMemberFn: async () => ({
        status: 'administrator',
        user: { id: 999001, is_bot: true },
        can_delete_messages: true,
        can_restrict_members: true,
      }),
    })({ method: 'GET', query: { id: '1', botId: '3' } }, r.res);
    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.all_ok).toBe(true);
    expect(r.out.body.chats).toEqual([
      {
        chat_id: -100555,
        status: 'administrator',
        can_delete_messages: true,
        can_restrict_members: true,
        ok: true,
        error: null,
      },
    ]);
  });
});
