import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

mock.module('@/db/client', () => ({ db: {} }));
const { createDiscordBotsHandler } = await import('@/routes/api/sites/$id/discord/bots/index');
const { createDiscordBotActivateHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/activate');
const { createDiscordBotChannelsHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/channels');

function mockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 200,
    body: null,
    headers: {},
  };
  return {
    out,
    res: {
      setHeader(k: string, v: string) {
        out.headers[k] = v;
      },
      status(code: number) {
        out.statusCode = code;
        return this;
      },
      json(body: any) {
        out.body = body;
        return this;
      },
    } as any,
  };
}

describe('Discord bot API routes', () => {
  test('POST create -> duplicate 409 -> activate -> GET channels tree without exposing token', async () => {
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const sites = [{ id: 1, orgId: 'org-1', domain: 'piapi.ai' }];
    const bots: Array<Record<string, any>> = [];
    let nextId = 1;
    const dialect = new PgDialect();
    const snakeToCamel = (s: string) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());

    const matches = (row: Record<string, any>, expr: any) => {
      if (!expr) return true;
      const { sql, params } = dialect.sqlToQuery(expr);
      for (const part of sql.split(/\s+and\s+/i)) {
        const m = part
          .replace(/^\(+|\)+$/g, '')
          .trim()
          .match(/"[^"]+"\."([^"]+)"\s*=\s*\$(\d+)$/);
        if (m && row[snakeToCamel(m[1])] !== params[Number(m[2]) - 1]) return false;
      }
      return true;
    };

    const fakeDb: any = {
      select() {
        let tbl = '';
        let whereExpr: any = null;
        const ch: any = {
          from(t: Table) {
            tbl = getTableName(t);
            return ch;
          },
          where(e: any) {
            whereExpr = e;
            return ch;
          },
          orderBy() {
            return ch;
          },
          limit() {
            return ch;
          },
          then(resolve: any) {
            const rows = tbl === 'sites' ? sites : tbl === 'discord_bots' ? bots : [];
            return Promise.resolve(rows.filter((r) => matches(r, whereExpr))).then(resolve);
          },
        };
        return ch;
      },
      insert() {
        let vals: any = null;
        let ignoreDup = false;
        const ch: any = {
          values(v: any) {
            vals = v;
            return ch;
          },
          onConflictDoNothing() {
            ignoreDup = true;
            return ch;
          },
          returning() {
            if (ignoreDup && bots.some((b) => b.botUid === vals.botUid)) {
              return Promise.resolve([]);
            }
            const row = { id: nextId++, ...vals };
            bots.push(row);
            return Promise.resolve([row]);
          },
        };
        return ch;
      },
      update() {
        let setVals: any = null;
        let whereExpr: any = null;
        const ch: any = {
          set(v: any) {
            setVals = v;
            return ch;
          },
          where(e: any) {
            whereExpr = e;
            return ch;
          },
          returning() {
            const updated = bots
              .filter((r) => matches(r, whereExpr))
              .map((r) => Object.assign(r, setVals));
            return Promise.resolve(updated);
          },
        };
        return ch;
      },
    };

    const mockFetch: typeof fetch = (async (url) => {
      const s = String(url);
      if (s.endsWith('/users/@me')) {
        return new Response(
          JSON.stringify({ id: '123456789012345678', username: 'piapi_bot', bot: true }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (s.endsWith('/channels')) {
        return new Response(
          JSON.stringify([{ id: '300000000000000001', name: 'tickets', type: 4, position: 1 }]),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (s.endsWith('/roles')) {
        return new Response(
          JSON.stringify([
            { id: '700000000000000001', name: 'Support', permissions: '0', position: 5 },
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const commonDeps = {
      db: fakeDb,
      clientOpts: { fetchFn: mockFetch },
      logAuditFn: async () => {},
      verifySiteAccess: async () => 'org-1',
      requireAdmin: async () => ({
        baUserId: 'ba-admin-1',
        actor: 'browser:ba-user:ba-admin-1',
        source: 'browser' as const,
        orgId: 'org-1',
        role: 'owner' as const,
      }),
    };

    const botsHandler = createDiscordBotsHandler(commonDeps);
    const create1 = mockRes();
    await botsHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          bot_token: 'SECRET_DC_TOK',
          guild_id: '200000000000000001',
          ticket_category_ids: ['300000000000000001'],
        },
        user: { email: 'ops@arcops.cc' },
      },
      create1.res,
    );
    expect(create1.out.statusCode).toBe(201);
    expect(create1.out.body.bot.has_token).toBe(true);
    expect(JSON.stringify(create1.out.body)).not.toContain('SECRET_DC_TOK');
    expect(create1.out.body.bot.encryptedBotToken).toBeUndefined();

    const createDup = mockRes();
    await botsHandler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { bot_token: 'SECRET_DC_TOK', guild_id: '200000000000000001' },
        user: { email: 'ops@arcops.cc' },
      },
      createDup.res,
    );
    expect(createDup.out.statusCode).toBe(409);
    expect(createDup.out.body.error.code).toBe('discord_bot_uid_already_registered');

    const activateHandler = createDiscordBotActivateHandler(commonDeps);
    const act = mockRes();
    await activateHandler(
      {
        method: 'POST',
        query: { id: '1', botId: '1' },
        body: { active: true },
        user: { email: 'ops@arcops.cc' },
      },
      act.res,
    );
    expect(act.out.statusCode).toBe(200);
    expect(act.out.body.bot.status).toBe('active');

    const channelsHandler = createDiscordBotChannelsHandler(commonDeps);
    const ch = mockRes();
    await channelsHandler({ method: 'GET', query: { id: '1', botId: '1' } }, ch.res);
    expect(ch.out.statusCode).toBe(200);
    expect(ch.out.body.channels).toHaveLength(1);
    expect(ch.out.body.roles).toHaveLength(1);
  });
});
