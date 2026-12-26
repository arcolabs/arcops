import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  productUsers,
  sites,
  telegramBots,
  telegramCustomerLinks,
  telegramLinkTokens,
  telegramUpdatesSeen,
} from '@/db/schema';
import { encryptSlot } from '@/lib/crypto';
import type { SystemDbHandle } from '@/lib/telegram/ingest';
import type { TgUpdate } from '@/lib/telegram/ingest-rules';

mock.module('@/db/client', () => ({ db: {} }));
const {
  consumeTelegramLinkToken,
  extractStartLinkToken,
  generateSignedLinkToken,
  hashTelegramLinkToken,
  mintTelegramLinkToken,
  resolveVerifiedTelegramCustomer,
  verifyLinkTokenSignature,
} = await import('@/lib/telegram/customer-links');
const { ingestTelegramUpdates } = await import('@/lib/telegram/ingest');
const { createTelegramLinkTokenHandler } =
  await import('@/routes/api/sites/$id/telegram/link-token');

interface LinkStore {
  nextId: number;
  sites: Array<Record<string, any>>;
  bots: Array<Record<string, any>>;
  productUsers: Array<Record<string, any>>;
  linkTokens: Array<Record<string, any>>;
  customerLinks: Array<Record<string, any>>;
  seen: Array<{ botId: number; updateId: number; seenAt: Date }>;
  buffers: Array<Record<string, any>>;
}

function createStore(): LinkStore {
  const now = new Date('2026-12-08T10:00:00.000Z');
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const enc = encryptSlot('123456:TEST_BOT_TOKEN');
  return {
    nextId: 1,
    sites: [{ id: 1, orgId: 'org-1', domain: 'example.com' }],
    bots: [
      {
        id: 10,
        orgId: 'org-1',
        siteId: 1,
        botUid: '999001',
        botUsername: 'example_support_bot',
        encryptedBotToken: enc.ciphertext,
        ciphertextKeyId: enc.ciphertextKeyId,
        webhookSecret: 'sec-1',
        ingestMode: 'webhook',
        allowedChatIdsJson: [-100123456],
        adminTgUserIdsJson: [777000],
        forbiddenTermsJson: [],
        debounceSecs: 45,
        maxHoldSecs: 120,
        canReadAllGroupMessages: true,
        lastUpdateId: 0,
        status: 'active',
        lastError: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    productUsers: [],
    linkTokens: [],
    customerLinks: [],
    seen: [],
    buffers: [],
  };
}

const dialect = new PgDialect();

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesWhere(row: Record<string, any>, whereExpr: any): boolean {
  if (!whereExpr) return true;
  const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
  const clauses = rawSql.split(/\s+and\s+/i);
  let paramIdx = 0;
  for (const clause of clauses) {
    const isNullMatch = clause.match(/"([a-z0-9_]+)"\s+is\s+null/i);
    if (isNullMatch) {
      if (row[snakeToCamel(isNullMatch[1]!)] != null) return false;
      continue;
    }
    const gtMatch = clause.match(/"([a-z0-9_]+)"\s*>\s*\$\d+/i);
    if (gtMatch) {
      const expected = params[paramIdx++];
      const actual = row[snakeToCamel(gtMatch[1]!)];
      const toMs = (v: any) =>
        v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : Number(v);
      if (!(toMs(actual) > toMs(expected))) return false;
      continue;
    }
    const eqMatch = clause.match(/"([a-z0-9_]+)"\s*=\s*\$\d+/i);
    if (eqMatch) {
      const expected = params[paramIdx++];
      if (row[snakeToCamel(eqMatch[1]!)] !== expected) return false;
      continue;
    }
    const eqLiteralTrue = clause.match(/"([a-z0-9_]+)"\s*=\s*true/i);
    if (eqLiteralTrue) {
      if (row[snakeToCamel(eqLiteralTrue[1]!)] !== true) return false;
      continue;
    }
    const eqLiteralFalse = clause.match(/"([a-z0-9_]+)"\s*=\s*false/i);
    if (eqLiteralFalse) {
      if (row[snakeToCamel(eqLiteralFalse[1]!)] !== false) return false;
      continue;
    }
    const countParams = (clause.match(/\$\d+/g) ?? []).length;
    paramIdx += countParams;
  }
  return true;
}

function createFakeDb(store: LinkStore): SystemDbHandle {
  function rowsFor(tableName: string): Array<Record<string, any>> {
    switch (tableName) {
      case 'sites':
        return store.sites;
      case 'telegram_bots':
        return store.bots;
      case 'product_users':
        return store.productUsers;
      case 'telegram_link_tokens':
        return store.linkTokens;
      case 'telegram_customer_links':
        return store.customerLinks;
      case 'telegram_updates_seen':
        return store.seen;
      case 'telegram_inbound_buffers':
        return store.buffers;
      default:
        return [];
    }
  }

  const db: any = {
    transaction: async (fn: (tx: any) => Promise<any>) => fn(db),
    execute: async () => ({ rows: [] }),
    select: () => {
      let target = '';
      let predicate: any;
      let maxRows = Infinity;
      const q: any = {
        from: (t: unknown) => {
          target = getTableName(t as Table);
          return q;
        },
        where: (w: any) => {
          predicate = w;
          return q;
        },
        orderBy: () => q,
        limit: (n: number) => {
          maxRows = n;
          return q;
        },
        then: (resolve: (val: any) => void, reject: (err: any) => void) => {
          try {
            const matched = rowsFor(target)
              .filter((r) => matchesWhere(r, predicate))
              .slice(0, maxRows);
            resolve(matched);
          } catch (err) {
            reject(err);
          }
        },
      };
      return q;
    },
    insert: (t: unknown) => {
      const target = getTableName(t as Table);
      return {
        values: (vals: any) => {
          let onConflictIgnore = false;
          let onConflictUpdateSet: Record<string, any> | null = null;
          let returned = false;
          const runInsert = () => {
            const rows = rowsFor(target);
            const list = Array.isArray(vals) ? vals : [vals];
            const inserted: any[] = [];
            for (const v of list) {
              if (target === 'telegram_updates_seen') {
                const dup = rows.find((r) => r.botId === v.botId && r.updateId === v.updateId);
                if (dup && onConflictIgnore) continue;
              }
              if (target === 'telegram_customer_links') {
                const existing = rows.find(
                  (r) => r.siteId === v.siteId && r.tgUserId === v.tgUserId,
                );
                if (existing) {
                  if (onConflictUpdateSet) {
                    existing.tgUsername = v.tgUsername ?? existing.tgUsername;
                    existing.productUserId = v.productUserId ?? existing.productUserId;
                    existing.email = v.email ?? existing.email;
                    existing.verified = onConflictUpdateSet.verified ?? v.verified;
                    existing.verifiedVia = onConflictUpdateSet.verifiedVia ?? v.verifiedVia;
                    existing.verifiedAt = onConflictUpdateSet.verifiedAt ?? v.verifiedAt;
                    existing.updatedAt = onConflictUpdateSet.updatedAt ?? v.updatedAt;
                  }
                  inserted.push(existing);
                  continue;
                }
              }
              const row = { id: store.nextId++, ...v };
              rows.push(row);
              inserted.push(row);
            }
            return inserted;
          };
          const chain: any = {
            onConflictDoNothing: () => {
              onConflictIgnore = true;
              return chain;
            },
            onConflictDoUpdate: (opts: { set: Record<string, any> }) => {
              onConflictUpdateSet = opts.set;
              return chain;
            },
            returning: () => {
              returned = true;
              return Promise.resolve(runInsert());
            },
            then: (resolve: (val: any) => void, reject: (err: any) => void) => {
              try {
                const out = returned ? [] : runInsert();
                resolve(out);
              } catch (err) {
                reject(err);
              }
            },
          };
          return chain;
        },
      };
    },
    update: (t: unknown) => {
      const target = getTableName(t as Table);
      return {
        set: (updates: Record<string, any>) => {
          let predicate: any;
          const applyUpdate = () => {
            const matched = rowsFor(target).filter((r) => matchesWhere(r, predicate));
            for (const row of matched) {
              Object.assign(row, updates);
            }
            return matched;
          };
          const chain: any = {
            where: (w: any) => {
              predicate = w;
              return chain;
            },
            returning: () => Promise.resolve(applyUpdate()),
            then: (resolve: (val: any) => void, reject: (err: any) => void) => {
              try {
                resolve(applyUpdate());
              } catch (err) {
                reject(err);
              }
            },
          };
          return chain;
        },
      };
    },
  };
  return db as SystemDbHandle;
}

describe('telegram customer deep-link verification', () => {
  test('extractStartLinkToken parses /start and /start@bot deep-link payloads safely', () => {
    expect(extractStartLinkToken('/start link_0123456789abcdef0123456789abcdef')).toBe(
      '0123456789abcdef0123456789abcdef',
    );
    expect(
      extractStartLinkToken('/start@ExampleBot link_0123456789abcdef_deadbeefcafebabe01234567'),
    ).toBe('0123456789abcdef_deadbeefcafebabe01234567');
    expect(extractStartLinkToken('/start')).toBeNull();
    expect(extractStartLinkToken('/start link_short')).toBeNull();
    expect(extractStartLinkToken('my email is user@example.com')).toBeNull();
  });

  test('generateSignedLinkToken binds to siteId and stays within Telegram 64-char start payload limit', () => {
    const secret = 'test_tg_link_hmac_secret';
    const tokenSite1 = generateSignedLinkToken(1, secret);
    expect(`link_${tokenSite1}`.length).toBeLessThanOrEqual(64);
    expect(verifyLinkTokenSignature(1, tokenSite1, secret)).toBe(true);
    expect(verifyLinkTokenSignature(2, tokenSite1, secret)).toBe(false);
    const tampered = `${tokenSite1.slice(0, -1)}${tokenSite1.endsWith('0') ? '1' : '0'}`;
    expect(verifyLinkTokenSignature(1, tampered, secret)).toBe(false);
  });

  test('mintTelegramLinkToken + consumeTelegramLinkToken enforce single-use, TTL, and site isolation', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    const secret = 'unit_test_signing_secret';

    const minted = await mintTelegramLinkToken(db, {
      siteId: 1,
      productUserId: 42,
      email: 'Buyer@Example.com ',
      ttlSeconds: 600,
      now: t0,
      signingSecret: secret,
    });

    expect(minted.email).toBe('buyer@example.com');
    expect(minted.productUserId).toBe(42);
    expect(minted.deepLinkUrl).toBe(`https://t.me/example_support_bot?start=${minted.startParam}`);
    expect(store.linkTokens).toHaveLength(1);
    expect(store.linkTokens[0]?.tokenHash).toBe(hashTelegramLinkToken(minted.token));

    // Wrong site rejected
    const wrongSite = await consumeTelegramLinkToken(db, {
      siteId: 2,
      rawToken: minted.token,
      tgUserId: 9001,
      now: new Date(t0.getTime() + 10_000),
      signingSecret: secret,
    });
    expect(wrongSite.ok).toBe(false);

    // Valid first consumption sets verified = true
    const ok = await consumeTelegramLinkToken(db, {
      siteId: 1,
      rawToken: minted.token,
      tgUserId: 9001,
      tgUsername: 'alice_tg',
      now: new Date(t0.getTime() + 10_000),
      signingSecret: secret,
    });
    expect(ok).toEqual({
      ok: true,
      siteId: 1,
      tgUserId: 9001,
      tgUsername: 'alice_tg',
      productUserId: 42,
      email: 'buyer@example.com',
      verified: true,
      verifiedVia: 'deep_link',
      verifiedAt: new Date(t0.getTime() + 10_000),
    });

    // Replay with the same single-use token must fail
    const replay = await consumeTelegramLinkToken(db, {
      siteId: 1,
      rawToken: minted.token,
      tgUserId: 9002,
      now: new Date(t0.getTime() + 20_000),
      signingSecret: secret,
    });
    expect(replay).toEqual({ ok: false, reason: 'invalid_or_expired' });

    // Expired token fails
    const expiredToken = await mintTelegramLinkToken(db, {
      siteId: 1,
      email: 'expired@example.com',
      ttlSeconds: 60,
      now: t0,
      signingSecret: secret,
    });
    const expiredRes = await consumeTelegramLinkToken(db, {
      siteId: 1,
      rawToken: expiredToken.token,
      tgUserId: 9003,
      now: new Date(t0.getTime() + 61_000),
      signingSecret: secret,
    });
    expect(expiredRes).toEqual({ ok: false, reason: 'invalid_or_expired' });
  });

  test('resolveVerifiedTelegramCustomer never trusts unverified rows', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    store.customerLinks.push({
      id: 1,
      siteId: 1,
      tgUserId: 5555,
      tgUsername: 'spoofer',
      productUserId: 99,
      email: 'vip@example.com',
      verified: false,
      verifiedVia: null,
      verifiedAt: null,
    });

    expect(await resolveVerifiedTelegramCustomer(db, 1, 5555)).toBeNull();
  });

  test('ingestTelegramUpdates consumes /start link_<token> without buffering command noise', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    process.env.ARCOPS_TG_LINK_SECRET = 'ingest_test_secret';

    try {
      const minted = await mintTelegramLinkToken(db, {
        siteId: 1,
        productUserId: 77,
        email: 'verified@example.com',
        now: t0,
      });

      const update: TgUpdate = {
        update_id: 101,
        message: {
          message_id: 1,
          date: Math.floor(t0.getTime() / 1000),
          chat: { id: 88801, type: 'private' },
          from: { id: 88801, is_bot: false, first_name: 'Bob', username: 'bob_tg' },
          text: `/start ${minted.startParam}`,
        },
      };

      const res = await ingestTelegramUpdates(10, [update], { db, now: t0 });
      expect(res.linksVerified).toBe(1);
      expect(res.buffered).toBe(0);
      expect(store.buffers).toHaveLength(0);

      const resolved = await resolveVerifiedTelegramCustomer(db, 1, 88801);
      expect(resolved?.verified).toBe(true);
      expect(resolved?.productUserId).toBe(77);
      expect(resolved?.email).toBe('verified@example.com');
    } finally {
      delete process.env.ARCOPS_TG_LINK_SECRET;
    }
  });

  test('POST /api/sites/$id/telegram/link-token handler validates and mints deep link', async () => {
    const store = createStore();
    const db = createFakeDb(store);
    const handler = createTelegramLinkTokenHandler({
      withTenantFn: (async (_req: any, _res: any, fn: (tdb: any) => Promise<any>) =>
        fn({
          orgId: 'org-1',
          assertSiteInOrg: async () => undefined,
          mintTelegramLinkToken: (sid: number, opts: any) =>
            mintTelegramLinkToken(db, { siteId: sid, ...opts }),
        })) as any,
      logAuditFn: (() => undefined) as any,
    });

    const makeRes = () => {
      const out: { statusCode: number; body: any } = { statusCode: 0, body: null };
      const res: any = {
        status(code: number) {
          out.statusCode = code;
          return res;
        },
        json(payload: any) {
          out.body = payload;
          return res;
        },
        setHeader() {
          return res;
        },
      };
      return { res, out };
    };

    const missingId = makeRes();
    await handler({ method: 'POST', query: { id: '1' }, body: {} }, missingId.res);
    expect(missingId.out.statusCode).toBe(400);

    const ok = makeRes();
    await handler(
      {
        method: 'POST',
        query: { id: '1' },
        body: { product_user_id: 12, email: 'Customer@Example.com' },
      },
      ok.res,
    );
    expect(ok.out.statusCode).toBe(201);
    expect(ok.out.body.deep_link_url).toStartWith('https://t.me/example_support_bot?start=link_');
    expect(ok.out.body.token).toBeTruthy();
  });
});
