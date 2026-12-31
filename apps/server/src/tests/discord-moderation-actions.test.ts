import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

mock.module('@/db/client', () => ({ db: {} }));

const { createDiscordModerationActionsHandler } =
  await import('@/routes/api/sites/$id/discord/moderation/actions');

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
  buffers?: Array<Record<string, any>>;
  drafts?: Array<Record<string, any>>;
  agentJobs?: Array<Record<string, any>>;
  onLock?: (table: string) => void;
}) {
  const state = {
    sites: seed.sites ?? [{ id: 1, orgId: 'org-1' }],
    bots: seed.bots ?? [],
    threads: seed.threads ?? [],
    actions: seed.actions ?? [],
    overrides: seed.overrides ?? [],
    buffers: seed.buffers ?? [],
    drafts: seed.drafts ?? [],
    agentJobs: seed.agentJobs ?? [],
    nextId: 100,
    lockOrder: [] as string[],
  };

  function snakeToCamel(s: string): string {
    return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
  }

  function rowsFor(name: string): Array<Record<string, any>> {
    switch (name) {
      case 'sites':
        return state.sites;
      case 'discord_bots':
        return state.bots;
      case 'inbox_threads':
        return state.threads;
      case 'discord_moderation_actions':
        return state.actions;
      case 'discord_moderation_overrides':
        return state.overrides;
      case 'discord_inbound_buffers':
        return state.buffers;
      case 'inbox_drafts':
        return state.drafts;
      case 'agent_jobs':
        return state.agentJobs;
      default:
        return [];
    }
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
          state.lockOrder.push(`lock:${table}`);
          seed.onLock?.(table);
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
          state.lockOrder.push(`insert:${table}`);
          const row = { id: state.nextId++, ...vals };
          rowsFor(table).push(row);
          return Promise.resolve([row]);
        },
      };
      return chain;
    },
    update(t: Table) {
      const table = getTableName(t);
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
          state.lockOrder.push(`update:${table}`);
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
          state.lockOrder.push(`update:${table}`);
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
            if (matches(arr[i]!, whereExpr)) {
              removed.push(arr.splice(i, 1)[0]);
            }
          }
          return Promise.resolve(removed);
        },
        then(resolve: (v: unknown) => unknown) {
          const arr = rowsFor(table);
          for (let i = arr.length - 1; i >= 0; i--) {
            if (matches(arr[i]!, whereExpr)) arr.splice(i, 1);
          }
          return Promise.resolve(undefined).then(resolve);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('POST/GET /api/sites/:id/discord/moderation/actions', () => {
  const activeBot = {
    id: 10,
    orgId: 'org-1',
    siteId: 1,
    botUid: '100001',
    guildId: '200001',
    status: 'active',
    encryptedBotToken: 'enc',
    ciphertextKeyId: null,
    publicChannelIdsJson: ['500001'],
    forumChannelIdsJson: ['400001'],
    guardOnlyChannelIdsJson: ['600001'],
    ticketCategoryIdsJson: ['300001'],
    ticketPanelChannelId: '300099',
  };

  test('rejects conflicting thread targets, inactive bot, guild/channel mismatch, non-thread delete_thread, and cross-tenant bot_id on trust', async () => {
    const db = makeDb({
      bots: [activeBot, { ...activeBot, id: 11, status: 'paused' }],
      threads: [
        {
          id: 50,
          siteId: 1,
          channel: 'discord',
          externalSenderId: '777',
          externalSenderHandle: '@alice',
          channelContextJson: {
            guild_id: '200001',
            channel_id: '500001',
            bot_id: 10,
          },
        },
      ],
    });
    const handler = createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({
        id,
        type: id === '500001' ? 0 : 11,
        guild_id: '200001',
        parent_id: id === '999999' ? '888888' : '500001',
      }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const conflict = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', thread_id: 50, discord_user_id: '888' },
      },
      conflict.res,
    );
    expect(conflict.out.statusCode).toBe(400);

    const pausedBot = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 11, channel_id: '500001', discord_user_id: '777' },
      },
      pausedBot.res,
    );
    expect(pausedBot.out.statusCode).toBe(409);

    const badGuild = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'ban',
          bot_id: 10,
          guild_id: '999000',
          channel_id: '500001',
          discord_user_id: '777',
        },
      },
      badGuild.res,
    );
    expect(badGuild.out.statusCode).toBe(403);

    const badChannel = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, channel_id: '999999', discord_user_id: '777' },
      },
      badChannel.res,
    );
    expect(badChannel.out.statusCode).toBe(403);

    const deleteParent = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'delete_thread',
          bot_id: 10,
          channel_id: '500001',
          thread_id_external: '500001',
          discord_user_id: '777',
        },
      },
      deleteParent.res,
    );
    expect(deleteParent.out.statusCode).toBe(400);
    expect(deleteParent.out.body.error.code).toBe('thread_channel_required');

    // B3: flat-channel inbox thread_id + smuggled thread_id_external rejected
    const smuggledDelete = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'delete_thread',
          thread_id: 50,
          thread_id_external: '710099',
        },
      },
      smuggledDelete.res,
    );
    expect(smuggledDelete.out.statusCode).toBe(400);
    expect(smuggledDelete.out.body.error.code).toBe('thread_channel_required');

    // B4: empty allowlist refuses destructive actions even when bot is active
    const emptyAllowDb = makeDb({
      bots: [
        {
          ...activeBot,
          id: 12,
          publicChannelIdsJson: [],
          forumChannelIdsJson: [],
          guardOnlyChannelIdsJson: [],
          ticketCategoryIdsJson: [],
        },
      ],
    });
    const emptyAllowRes = makeRes();
    await createDiscordModerationActionsHandler({
      db: emptyAllowDb,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({ id, type: 0, guild_id: '200001' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    })(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 12, channel_id: '500001', discord_user_id: '777' },
      },
      emptyAllowRes.res,
    );
    expect(emptyAllowRes.out.statusCode).toBe(403);
    expect(emptyAllowRes.out.body.error.code).toBe('discord_channel_allowlist_empty');

    // B4: even configured channel_id MUST pass live guild ownership verification
    const wrongGuildChRes = makeRes();
    await createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({ id, type: 0, guild_id: 'other-guild' }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    })(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, channel_id: '500001', discord_user_id: '777' },
      },
      wrongGuildChRes.res,
    );
    expect(wrongGuildChRes.out.statusCode).toBe(403);
    expect(wrongGuildChRes.out.body.error.code).toBe('discord_guild_mismatch');

    const crossTenantBotTrust = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'trust', bot_id: 9999, discord_user_id: '777' },
      },
      crossTenantBotTrust.res,
    );
    expect(crossTenantBotTrust.out.statusCode).toBe(404);
  });

  test('delete_and_mute does not write blocked override, surfaces warnings on partial delete, and persists failed row on timeout error', async () => {
    const db = makeDb({
      bots: [activeBot],
      threads: [
        {
          id: 50,
          siteId: 1,
          channel: 'discord',
          externalSenderId: '777',
          channelContextJson: { guild_id: '200001', channel_id: '500001', bot_id: 10 },
          status: 'waiting',
        },
      ],
    });

    const partialRes = makeRes();
    await createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({ id, type: 0, guild_id: '200001' }),
      bulkDeleteChannelMessagesFn: async () => ({ deletedIds: ['1'], failedIds: ['2'] }),
      timeoutGuildMemberFn: async () => ({ roles: [] }),
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    })(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'delete_and_mute', thread_id: 50, message_ids: ['1', '2'] },
      },
      partialRes.res,
    );
    expect(partialRes.out.statusCode).toBe(200);
    expect(partialRes.out.body.warnings).toEqual(['delete_failed:failed_ids=1']);
    expect(db.state.overrides).toHaveLength(0);
    expect(db.state.threads[0]!.classification).toBe('spam');
    // B7: canonical lock order `sites -> discord_bots -> discord_inbound_buffers -> inbox_threads -> inbox_drafts -> agent_jobs -> discord_moderation_actions`
    expect(db.state.lockOrder.slice(0, 7)).toEqual([
      'lock:sites',
      'lock:discord_bots',
      'update:discord_inbound_buffers',
      'update:inbox_threads',
      'update:inbox_drafts',
      'update:agent_jobs',
      'insert:discord_moderation_actions',
    ]);

    const timeoutFailRes = makeRes();
    await createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({ id, type: 0, guild_id: '200001' }),
      bulkDeleteChannelMessagesFn: async () => ({ deletedIds: ['10'], failedIds: [] }),
      timeoutGuildMemberFn: async () => {
        throw new Error('Missing Permissions');
      },
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    })(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'delete_and_mute', thread_id: 50, message_ids: ['10'] },
      },
      timeoutFailRes.res,
    );
    expect(timeoutFailRes.out.statusCode).toBe(502);
    expect(timeoutFailRes.out.body.error.code).toBe('discord_timeout_failed');
    expect(db.state.actions[1]!.status).toBe('failed');
    expect(db.state.actions[1]!.deletedMessageIdsJson).toEqual(['10']);
  });

  test('unmute rejects cross-channel revert_action_id and ban enforces canonical lock order + site_org_changed 409', async () => {
    const db = makeDb({
      bots: [activeBot],
      actions: [
        {
          id: 5,
          orgId: 'org-1',
          siteId: 1,
          botId: 10,
          channelId: '600001',
          discordUserId: '777',
          action: 'delete_and_timeout_24h',
          status: 'applied',
        },
      ],
    });
    const handler = createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({ id, type: 0, guild_id: '200001' }),
      timeoutGuildMemberFn: async () => ({ roles: [] }),
      banGuildMemberFn: async () => {},
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });

    const badRevert = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'unmute',
          bot_id: 10,
          channel_id: '500001',
          discord_user_id: '777',
          revert_action_id: 5,
        },
      },
      badRevert.res,
    );
    expect(badRevert.out.statusCode).toBe(400);
    expect(badRevert.out.body.error.code).toBe('invalid_revert_action');

    const movedDb = makeDb({
      bots: [activeBot],
      onLock(table) {
        if (table === 'sites') {
          movedDb.state.sites[0]!.orgId = 'org-other';
        }
      },
    });
    const movedRes = makeRes();
    await createDiscordModerationActionsHandler({
      db: movedDb,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async (_tok, id) => ({ id, type: 0, guild_id: '200001' }),
      banGuildMemberFn: async () => {},
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    })(
      {
        method: 'POST',
        query: { id: '1' },
        body: { action: 'ban', bot_id: 10, channel_id: '500001', discord_user_id: '777' },
      },
      movedRes.res,
    );
    expect(movedRes.out.statusCode).toBe(409);
    expect(movedRes.out.body.error.code).toBe('site_org_changed');
  });

  test('GET returns scoped actions and overrides; delete_thread deletes thread and closes inbox thread', async () => {
    const now = new Date('2026-12-26T12:00:00.000Z');
    const db = makeDb({
      bots: [activeBot],
      threads: [
        {
          id: 51,
          siteId: 1,
          channel: 'discord',
          externalSenderId: '777',
          channelContextJson: {
            guild_id: '200001',
            channel_id: '600001',
            thread_id: '710001',
            is_thread: true,
            bot_id: 10,
          },
          status: 'open',
        },
      ],
    });
    const deleted: string[] = [];
    const postRes = makeRes();
    const handler = createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async () => ({
        id: '710001',
        type: 11,
        guild_id: '200001',
        parent_id: '600001',
      }),
      deleteChannelOrThreadFn: async (_tok, threadId) => {
        deleted.push(threadId);
      },
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });
    await handler(
      { method: 'POST', query: { id: '1' }, body: { action: 'delete_thread', thread_id: 51 } },
      postRes.res,
    );
    expect(postRes.out.statusCode).toBe(200);
    expect(deleted).toEqual(['710001']);
    expect(postRes.out.body.action.action).toBe('manual_delete_thread');

    // Add an override for GET readback check
    db.state.overrides.push({
      id: 1,
      orgId: 'org-1',
      siteId: 1,
      discordUserId: '777',
      discordUsername: 'alice',
      override: 'trusted',
      reason: 'ok',
      createdByEmail: 'op@example.com',
      createdAt: now,
      updatedAt: now,
    });
    const getRes = makeRes();
    await handler({ method: 'GET', query: { id: '1', discord_user_id: '777' } }, getRes.res);
    expect(getRes.out.statusCode).toBe(200);
    expect(getRes.out.body.actions).toHaveLength(1);
    expect(getRes.out.body.overrides).toHaveLength(1);
  });

  test('DELETE removes only tenant-scoped override without inserting into actions table', async () => {
    const now = new Date();
    const db = makeDb({
      overrides: [
        {
          id: 1,
          orgId: 'org-1',
          siteId: 1,
          discordUserId: '777',
          discordUsername: 'alice',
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
          discordUserId: '777',
          discordUsername: 'alice',
          override: 'blocked',
          reason: 'other tenant',
          createdByEmail: 'other@example.com',
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const audits: Array<Record<string, any>> = [];
    const handler = createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      logAuditFn: async (entry: any) => {
        audits.push(entry);
      },
    });

    const badRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', discord_user_id: 'nope' } }, badRes.res);
    expect(badRes.out.statusCode).toBe(400);

    const delRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', discord_user_id: '777' } }, delRes.res);
    expect(delRes.out.statusCode).toBe(200);
    expect(delRes.out.body.ok).toBe(true);
    expect(delRes.out.body.removed).toBe(true);
    expect(delRes.out.body.override.override).toBe('trusted');
    expect(db.state.actions).toHaveLength(0);
    expect(db.state.overrides).toHaveLength(1);
    expect(db.state.overrides[0]!.orgId).toBe('org-2');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('discord.moderation.override_removed');

    const repeatRes = makeRes();
    await handler({ method: 'DELETE', query: { id: '1', discord_user_id: '777' } }, repeatRes.res);
    expect(repeatRes.out.statusCode).toBe(200);
    expect(repeatRes.out.body.removed).toBe(false);
    expect(repeatRes.out.body.override).toBeNull();
    expect(audits).toHaveLength(1);
  });

  test('unmute keeps channel auth fail-closed on 404 and preserves site-wide blocked override', async () => {
    const now = new Date();
    const db = makeDb({
      bots: [activeBot],
      actions: [
        {
          id: 91,
          orgId: 'org-1',
          siteId: 1,
          botId: 10,
          guildId: '200001',
          channelId: '710099',
          threadIdExternal: '710099',
          discordUserId: '777',
          discordUsername: 'spammer',
          inboxThreadId: null,
          kind: 'guard_only_thread',
          action: 'delete_thread_and_timeout_24h',
          status: 'applied',
          deletedMessageIdsJson: ['m1'],
          createdAt: now,
        },
        {
          id: 92,
          orgId: 'org-1',
          siteId: 1,
          botId: 10,
          guildId: '200001',
          channelId: '600001',
          threadIdExternal: null,
          discordUserId: '777',
          discordUsername: 'spammer',
          inboxThreadId: null,
          kind: 'competitor_spam',
          action: 'delete_and_timeout_24h',
          status: 'applied',
          deletedMessageIdsJson: ['m2'],
          createdAt: now,
        },
      ],
      overrides: [
        {
          id: 12,
          orgId: 'org-1',
          siteId: 1,
          discordUserId: '777',
          discordUsername: 'spammer',
          override: 'blocked',
          reason: 'banned in another channel',
          createdByEmail: 'op@example.com',
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // (a) Deleted thread (404) must fail closed rather than bypassing channel allowlist.
    const failClosedHandler = createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async () => {
        throw new Error('Unknown Channel (404)');
      },
      logAuditFn: async () => {},
      emitEventFn: async () => null,
    });
    const failRes = makeRes();
    await failClosedHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          action: 'unmute',
          bot_id: 10,
          channel_id: '710099',
          discord_user_id: '777',
          revert_action_id: 91,
        },
      },
      failRes.res,
    );
    expect(failRes.out.statusCode).toBe(400);
    expect(failRes.out.body.error.code).toBe('channel_verification_failed');

    // (b) Valid channel unmute reverts the targeted action and preserves site-wide blocked override.
    const unmutedUsers: string[] = [];
    const okHandler = createDiscordModerationActionsHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      decryptTokenFn: () => 'tok',
      getChannelFn: async () => ({
        id: '600001',
        type: 0,
        guild_id: '200001',
        parent_id: null,
      }),
      timeoutGuildMemberFn: async (_tok, _guildId, userId, until) => {
        if (until === null) unmutedUsers.push(userId);
        return { roles: [] };
      },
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
          channel_id: '600001',
          discord_user_id: '777',
          revert_action_id: 92,
        },
      },
      okRes.res,
    );
    expect(okRes.out.statusCode).toBe(200);
    expect(unmutedUsers).toEqual(['777']);
    expect(db.state.actions.find((a) => a.id === 92)?.status).toBe('reverted');
    expect(db.state.overrides).toHaveLength(1);
    expect(db.state.overrides[0]?.override).toBe('blocked');
  });
});
