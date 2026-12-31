import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

mock.module('@/db/client', () => ({ db: {} }));

const { createTelegramModerationActionsHandler } =
  await import('@/routes/api/sites/$id/telegram/moderation/actions');

const dialect = new PgDialect();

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

function makeDb(seed: {
  sites?: Array<Record<string, any>>;
  bots?: Array<Record<string, any>>;
  threads?: Array<Record<string, any>>;
  actions?: Array<Record<string, any>>;
  overrides?: Array<Record<string, any>>;
}) {
  const state = {
    sites: seed.sites ?? [{ id: 1, orgId: 'org-1' }],
    bots: seed.bots ?? [],
    threads: seed.threads ?? [],
    actions: seed.actions ?? [],
    overrides: seed.overrides ?? [],
    jobsUpdated: [] as Array<Record<string, any>>,
    nextId: 100,
  };

  function snakeToCamel(s: string): string {
    return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
  }

  function rowsFor(name: string): Array<Record<string, any>> {
    if (name === 'sites') return state.sites;
    if (name === 'telegram_bots') return state.bots;
    if (name === 'inbox_threads') return state.threads;
    if (name === 'telegram_moderation_actions') return state.actions;
    if (name === 'telegram_moderation_overrides') return state.overrides;
    return [];
  }

  function matches(row: Record<string, any>, whereExpr: any): boolean {
    if (!whereExpr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
    for (const rawPart of rawSql.split(/\s+and\s+/i)) {
      const part = rawPart.replace(/^\(+|\)+$/g, '').trim();
      let m = part.match(/"([^"]+)"\."([^"]+)"\s*=\s*\$(\d+)$/);
      if (m) {
        if (row[snakeToCamel(m[2])] !== params[Number(m[3]) - 1]) return false;
        continue;
      }
      m = part.match(/"([^"]+)"\."([^"]+)"\s+in\s*\(([^)]+)\)$/i);
      if (m) {
        const vals = [...m[3].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
        if (!vals.includes(row[snakeToCamel(m[2])])) return false;
      }
    }
    return true;
  }

  const db: any = {
    state,
    updateOrder: [] as string[],
    async transaction(fn: (tx: any) => Promise<any>) {
      return fn(db);
    },
    select() {
      let table = '';
      let whereExpr: any = null;
      let limitN = Infinity;
      const chain: any = {
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        innerJoin() {
          return chain;
        },
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        orderBy() {
          return chain;
        },
        for() {
          return chain;
        },
        limit(n: number) {
          limitN = n;
          return chain;
        },
        then(resolve: (rows: any[]) => unknown) {
          return Promise.resolve(
            rowsFor(table)
              .filter((r) => matches(r, whereExpr))
              .slice(0, limitN),
          ).then(resolve);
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
        onConflictDoUpdate() {
          return chain;
        },
        returning() {
          const row = { id: state.nextId++, ...vals };
          rowsFor(table).push(row);
          return Promise.resolve([row]);
        },
      };
      return chain;
    },
    update(t: Table) {
      const table = getTableName(t);
      db.updateOrder.push(table);
      let setVals: Record<string, any> = {};
      let whereExpr: any = null;
      const chain: any = {
        set(v: Record<string, any>) {
          setVals = v;
          return chain;
        },
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        returning() {
          const updated: any[] = [];
          for (const r of rowsFor(table)) {
            if (matches(r, whereExpr)) {
              Object.assign(r, setVals);
              updated.push(r);
            }
          }
          return Promise.resolve(updated);
        },
        then(resolve: (v: unknown) => unknown) {
          if (table === 'agent_jobs') state.jobsUpdated.push(setVals);
          for (const r of rowsFor(table)) {
            if (matches(r, whereExpr)) Object.assign(r, setVals);
          }
          return Promise.resolve(undefined).then(resolve);
        },
      };
      return chain;
    },
    delete(t: Table) {
      const table = getTableName(t);
      let whereExpr: any = null;
      const chain: any = {
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        returning() {
          const arr = rowsFor(table);
          const removed: any[] = [];
          for (let i = arr.length - 1; i >= 0; i--) {
            if (matches(arr[i], whereExpr)) {
              removed.push(arr.splice(i, 1)[0]);
            }
          }
          return Promise.resolve(removed);
        },
        then(resolve: (v: unknown) => unknown) {
          const arr = rowsFor(table);
          for (let i = arr.length - 1; i >= 0; i--) {
            if (matches(arr[i], whereExpr)) arr.splice(i, 1);
          }
          return Promise.resolve(undefined).then(resolve);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('POST /api/sites/:id/telegram/moderation/actions security & invariants', () => {
  const activeBot = {
    id: 10,
    orgId: 'org-1',
    siteId: 1,
    botUid: '999',
    status: 'active',
    encryptedBotToken: 'enc',
    ciphertextKeyId: null,
    allowedChatIdsJson: [-100555],
  };

  test('rejects conflicting thread targets, inactive bot, positive chat_id, unallowed chat, and cross-tenant bot_id on trust', async () => {
    const db = makeDb({
      bots: [activeBot, { ...activeBot, id: 11, status: 'paused' }],
      threads: [
        { id: 50, siteId: 1, channel: 'telegram', tgBotId: 10, tgChatId: -100555, tgUserId: 777 },
      ],
    });
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const conflict = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', thread_id: 50, tg_user_id: 888 },
      },
      conflict.res,
    );
    expect(conflict.out.statusCode).toBe(400);

    const dmChat = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', chat_id: 12345, tg_user_id: 777 },
      },
      dmChat.res,
    );
    expect(dmChat.out.statusCode).toBe(400);

    const pausedBot = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 11, chat_id: -100555, tg_user_id: 777 },
      },
      pausedBot.res,
    );
    expect(pausedBot.out.statusCode).toBe(409);

    const badChat = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, chat_id: -100999, tg_user_id: 777 },
      },
      badChat.res,
    );
    expect(badChat.out.statusCode).toBe(403);

    const crossTenantBotTrust = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'trust', bot_id: 9999, tg_user_id: 777 },
      },
      crossTenantBotTrust.res,
    );
    expect(crossTenantBotTrust.out.statusCode).toBe(404);
  });

  test('delete_and_mute does not create permanent blocked override and persists failed audit row on partial delete', async () => {
    const db = makeDb({
      bots: [activeBot],
      threads: [
        {
          id: 50,
          siteId: 1,
          channel: 'telegram',
          tgBotId: 10,
          tgChatId: -100555,
          tgUserId: 777,
          status: 'waiting',
        },
      ],
    });
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
      deleteMessageFn: async () => true,
      restrictChatMemberFn: async () => {
        throw new Error('CHAT_ADMIN_REQUIRED');
      },
    });

    const partial = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'delete_and_mute', thread_id: 50, message_ids: [91] },
      },
      partial.res,
    );
    expect(partial.out.statusCode).toBe(502);
    expect(db.state.overrides).toHaveLength(0);
    expect(db.state.actions[0]?.status).toBe('failed');
    expect(db.state.actions[0]?.deletedMessageIdsJson).toEqual([91]);

    // When restrict succeeds, still no permanent blocked override, and waiting thread closes + jobs canceled.
    const okHandler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
      deleteMessageFn: async () => true,
      restrictChatMemberFn: async () => true,
    });
    const ok = makeRes();
    await okHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'delete_and_mute', thread_id: 50, message_ids: [92] },
      },
      ok.res,
    );
    expect(ok.out.statusCode).toBe(200);
    expect(db.state.overrides).toHaveLength(0);
    expect(db.state.threads[0]?.status).toBe('closed');
    expect(db.state.threads[0]?.classification).toBe('spam');
    expect(db.state.jobsUpdated[0]?.status).toBe('canceled');
  });

  test('unmute rejects revert_action_id from a different chat', async () => {
    const db = makeDb({
      bots: [activeBot],
      actions: [
        {
          id: 77,
          orgId: 'org-1',
          siteId: 1,
          botId: 10,
          chatId: -100999,
          tgUserId: 777,
          action: 'delete_and_restrict_24h',
          status: 'applied',
        },
      ],
    });
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
      restrictChatMemberFn: async () => true,
    });

    const bad = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'unmute',
          bot_id: 10,
          chat_id: -100555,
          tg_user_id: 777,
          revert_action_id: 77,
        },
      },
      bad.res,
    );
    expect(bad.out.statusCode).toBe(400);
    expect(bad.out.body.error.code).toBe('invalid_revert_action');
  });

  test('rejects external channel thread with null tgUserId and rejects Telegram channel chat type', async () => {
    const db = makeDb({
      bots: [activeBot],
      threads: [
        { id: 80, siteId: 1, channel: 'telegram', tgBotId: 10, tgChatId: -100555, tgUserId: null },
      ],
    });
    const channelChatHandler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'channel' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const nullUserThread = makeRes();
    await channelChatHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', thread_id: 80, tg_user_id: 777 },
      },
      nullUserThread.res,
    );
    expect(nullUserThread.out.statusCode).toBe(400);
    expect(nullUserThread.out.body.error.code).toBe('conflicting_tg_user_id');

    const channelChat = makeRes();
    await channelChatHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, chat_id: -100555, tg_user_id: 777 },
      },
      channelChat.res,
    );
    expect(channelChat.out.statusCode).toBe(400);
    expect(channelChat.out.body.error.code).toBe('group_chat_required');

    // delete_and_mute succeeds on mute while delete fails -> returns warnings array
    const partialOkHandler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
      deleteMessageFn: async () => {
        throw new Error('MESSAGE_TOO_OLD');
      },
      restrictChatMemberFn: async () => true,
    });
    const warnRes = makeRes();
    await partialOkHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'delete_and_mute',
          bot_id: 10,
          chat_id: -100555,
          tg_user_id: 777,
          message_ids: [55],
        },
      },
      warnRes.res,
    );
    expect(warnRes.out.statusCode).toBe(200);
    expect(warnRes.out.body.action.deleted_message_ids).toEqual([]);
    expect(warnRes.out.body.warnings?.[0]).toContain('delete_failed:');
  });

  test('fails closed with 409 site_org_changed when site moved to another org mid-request', async () => {
    const db = makeDb({
      sites: [{ id: 1, orgId: 'org-2' }],
      bots: [activeBot],
    });
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      banChatMemberFn: async () => true,
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const movedBan = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, chat_id: -100555, tg_user_id: 777 },
      },
      movedBan.res,
    );
    expect(movedBan.out.statusCode).toBe(409);
    expect(movedBan.out.body.error.code).toBe('site_org_changed');
    expect(db.state.overrides).toHaveLength(0);
    expect(db.state.actions).toHaveLength(0);

    const movedTrust = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'trust', tg_user_id: 777 },
      },
      movedTrust.res,
    );
    expect(movedTrust.out.statusCode).toBe(409);
    expect(movedTrust.out.body.error.code).toBe('site_org_changed');
    expect(db.state.overrides).toHaveLength(0);
    expect(db.state.actions).toHaveLength(0);
  });

  test('locks telegram_bots before moderation writes and fails closed if bot disappears mid-flight', async () => {
    const db = makeDb({
      bots: [activeBot],
      actions: [
        {
          id: 88,
          orgId: 'org-1',
          siteId: 1,
          botId: 10,
          chatId: -100555,
          tgUserId: 777,
          action: 'delete_and_restrict_24h',
          status: 'applied',
        },
      ],
    });
    const events: string[] = [];
    const origSelect = db.select.bind(db);
    const origUpdate = db.update.bind(db);
    const origInsert = db.insert.bind(db);
    let insideTx = false;
    db.transaction = async (fn: (tx: any) => Promise<any>) => {
      insideTx = true;
      try {
        return await fn(db);
      } finally {
        insideTx = false;
      }
    };
    db.select = () => {
      const chain = origSelect();
      const origFrom = chain.from.bind(chain);
      chain.from = (t: Table) => {
        if (insideTx) events.push(`lock:${getTableName(t)}`);
        return origFrom(t);
      };
      return chain;
    };
    db.update = (t: Table) => {
      if (insideTx) events.push(`update:${getTableName(t)}`);
      return origUpdate(t);
    };
    db.insert = (t: Table) => {
      if (insideTx) events.push(`insert:${getTableName(t)}`);
      return origInsert(t);
    };

    const okHandler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      restrictChatMemberFn: async () => true,
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const okRes = makeRes();
    await okHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'unmute',
          bot_id: 10,
          chat_id: -100555,
          tg_user_id: 777,
          revert_action_id: 88,
        },
      },
      okRes.res,
    );
    expect(okRes.out.statusCode).toBe(200);
    expect(events.slice(0, 4)).toEqual([
      'lock:sites',
      'lock:telegram_bots',
      'update:telegram_moderation_actions',
      'insert:telegram_moderation_actions',
    ]);

    // Simulate bot deleted between pre-check and transaction lock.
    const goneDb = makeDb({
      bots: [activeBot],
    });
    const goneHandler = createTelegramModerationActionsHandler({
      db: goneDb,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      banChatMemberFn: async () => {
        goneDb.state.bots.length = 0;
        return true;
      },
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });
    const goneRes = makeRes();
    await goneHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, chat_id: -100555, tg_user_id: 777 },
      },
      goneRes.res,
    );
    expect(goneRes.out.statusCode).toBe(404);
    expect(goneRes.out.body.error.code).toBe('telegram_bot_not_found');
    expect(goneDb.state.overrides).toHaveLength(0);
    expect(goneDb.state.actions).toHaveLength(0);
  });

  test('DELETE removes only tenant-scoped override without inserting into actions table', async () => {
    const now = new Date();
    const db = makeDb({
      overrides: [
        {
          id: 1,
          orgId: 'org-1',
          siteId: 1,
          tgUserId: 777,
          tgUsername: 'alice',
          override: 'trusted',
          reason: 'ok',
          createdByEmail: 'op@example.com',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 2,
          orgId: 'org-2',
          siteId: 1,
          tgUserId: 777,
          tgUsername: 'alice',
          override: 'blocked',
          reason: 'other tenant',
          createdByEmail: 'other@example.com',
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const audits: Array<Record<string, any>> = [];
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      logAuditFn: async (entry: any) => {
        audits.push(entry);
      },
    });

    const badRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', tg_user_id: 'abc' } }, badRes.res);
    expect(badRes.out.statusCode).toBe(400);

    const sciRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', tg_user_id: '1e2' } }, sciRes.res);
    expect(sciRes.out.statusCode).toBe(400);

    const delRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', tg_user_id: '777' } }, delRes.res);
    expect(delRes.out.statusCode).toBe(200);
    expect(delRes.out.body.ok).toBe(true);
    expect(delRes.out.body.removed).toBe(true);
    expect(delRes.out.body.override.override).toBe('trusted');
    expect(db.state.actions).toHaveLength(0);
    expect(db.state.overrides).toHaveLength(1);
    expect(db.state.overrides[0].orgId).toBe('org-2');
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('telegram.moderation.override_removed');

    const repeatRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', tg_user_id: '777' } }, repeatRes.res);
    expect(repeatRes.out.statusCode).toBe(200);
    expect(repeatRes.out.body.removed).toBe(false);
    expect(repeatRes.out.body.override).toBeNull();
    expect(audits).toHaveLength(1);
  });

  test('unmute in group A reverts group A action while preserving site-wide blocked override from group B', async () => {
    const now = new Date();
    const db = makeDb({
      bots: [activeBot],
      actions: [
        {
          id: 95,
          orgId: 'org-1',
          siteId: 1,
          botId: 10,
          chatId: -100555,
          tgUserId: 777,
          tgUsername: 'alice',
          threadId: null,
          kind: 'competitor_spam',
          action: 'delete_and_restrict_24h',
          status: 'applied',
          deletedMessageIdsJson: [1],
          createdAt: now,
        },
      ],
      overrides: [
        {
          id: 9,
          orgId: 'org-1',
          siteId: 1,
          tgUserId: 777,
          tgUsername: 'alice',
          override: 'blocked',
          reason: 'banned in group B',
          createdByEmail: 'op@example.com',
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      restrictChatMemberFn: async () => true,
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const unmuteRes = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'unmute',
          bot_id: 10,
          chat_id: -100555,
          tg_user_id: 777,
          revert_action_id: 95,
        },
      },
      unmuteRes.res,
    );
    expect(unmuteRes.out.statusCode).toBe(200);
    expect(db.state.actions.find((a) => a.id === 95)?.status).toBe('reverted');
    expect(db.state.overrides).toHaveLength(1);
    expect(db.state.overrides[0]?.override).toBe('blocked');
  });

  test('updates telegram_inbound_buffers before inbox_threads to match flush lock order', async () => {
    const db = makeDb({
      bots: [activeBot],
      threads: [
        {
          id: 90,
          siteId: 1,
          channel: 'telegram',
          tgUserId: 777,
          tgChatId: -100555,
          status: 'open',
        },
      ],
    });
    const handler = createTelegramModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChatFn: async () => ({ id: -100555, type: 'supergroup' }),
      banChatMemberFn: async () => true,
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const res = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', thread_id: 90, tg_user_id: 777 },
      },
      res.res,
    );
    expect(res.out.statusCode).toBe(200);
    const bufIdx = db.updateOrder.indexOf('telegram_inbound_buffers');
    const threadIdx = db.updateOrder.indexOf('inbox_threads');
    expect(bufIdx).toBeGreaterThanOrEqual(0);
    expect(threadIdx).toBeGreaterThan(bufIdx);
  });
});
