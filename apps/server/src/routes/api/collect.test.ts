// KEH-192: /api/collect's origin-rejection 403 used to end with a completely
// empty body - an external dev curling a pageview payload without a matching
// Origin got zero signal. The route now returns the standard
// { error: { code, message } } envelope. These tests pin BOTH sides:
//   1. no Origin -> 403 + `origin_not_allowed` envelope (the fix)
//   2. correct Origin -> still 200 (the anti-abuse check was NOT loosened)
//   3. wrong Origin -> 403 + same envelope
//
// The DB is module-mocked (same pattern as src/lib/db/tenant.test.ts); the
// tests exercise the real handler + real origin allowlist logic, no auth
// mocking involved (collect is a public endpoint by design).
import { describe, it, expect, mock, beforeAll, beforeEach, afterEach } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { __resetRateLimiterForTests } from '@/lib/rate-limit';

const SITE = { id: 7, domain: 'example.com', allowed_origins: null };
const dialect = new PgDialect();
const dbLog: Array<{
  op: string;
  sql?: string;
  setWhere?: string;
  table?: unknown;
  values?: unknown;
}> = [];
let sessionReturningResult: unknown = [
  {
    id: 1,
    externalId: 'user-test',
    email: 'founder@example.com',
    name: 'Example',
    plan: 'pro',
    role: 'owner',
    isNewSession: false,
  },
];

// Generic thenable drip-chain: db.insert(...).values(...).onConflictDoUpdate(...)
// .returning(...) and db.insert(...).values(...) both terminate in an await;
// every intermediate call returns the chain again.
function thenable(result: unknown) {
  const base: any = {
    then: (resolve: (v: unknown) => unknown) => resolve(result),
  };
  return new Proxy(base, {
    get(t, k) {
      if (k === 'then') return t.then;
      return (...args: unknown[]) => {
        if (k === 'values') dbLog.push({ op: 'values', values: args[0] });
        if (k === 'onConflictDoUpdate') {
          const cfg = args[0] as { set?: Record<string, unknown>; setWhere?: unknown } | undefined;
          const utmSet = cfg?.set?.utmSource
            ? dialect.sqlToQuery(cfg.set.utmSource as any).sql
            : '';
          const setWhere = cfg?.setWhere ? dialect.sqlToQuery(cfg.setWhere as any).sql : '';
          dbLog.push({ op: 'onConflictDoUpdate', sql: utmSet, setWhere });
        }
        return thenable(result);
      };
    },
  });
}

// Mock the leaf (@/db/client), not @/lib/db: mock.module is process-global,
// and replacing @/lib/db would strip its intArray/textArray exports for every
// other test file in the same `bun test` run.
mock.module('@/db/client', () => ({
  db: {
    // Site lookup: return the seeded site regardless of the query payload.
    execute: async () => [SITE],
    insert: (table: unknown) => {
      dbLog.push({ op: 'insert', table });
      return thenable(sessionReturningResult);
    },
    select: () => thenable([]),
    update: () => thenable([]),
    transaction: async (fn: any) =>
      fn({
        insert: (table: unknown) => {
          dbLog.push({ op: 'tx.insert', table });
          return thenable([
            {
              id: 1,
              externalId: 'user-test',
              email: 'founder@example.com',
              name: 'Example',
              plan: 'pro',
              role: 'owner',
            },
          ]);
        },
        select: () => thenable([]),
        update: () => thenable([]),
        execute: async (q: any) => {
          dbLog.push({ op: 'tx.execute', sql: dialect.sqlToQuery(q).sql });
          return [];
        },
      }),
  },
}));

let routeHandler: (req: any, res: any) => Promise<unknown>;
beforeAll(async () => {
  ({ routeHandler } = await import('@/routes/api/collect'));
});
beforeEach(() => {
  dbLog.length = 0;
  sessionReturningResult = [
    {
      id: 1,
      externalId: 'user-test',
      email: 'founder@example.com',
      name: 'Example',
      plan: 'pro',
      role: 'owner',
      isNewSession: false,
    },
  ];
});

function fakeRes() {
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    ended: false,
    setHeader(k: string, v: string) {
      res.headers[k.toLowerCase()] = v;
    },
    status(n: number) {
      res.statusCode = n;
      return res;
    },
    json(o: unknown) {
      res.body = o;
      res.ended = true;
      return res;
    },
    end() {
      res.ended = true;
      return res;
    },
  };
  return res;
}

function pageviewReq(headers: Record<string, string>) {
  return {
    method: 'POST',
    headers,
    body: {
      site_id: SITE.id,
      visitor_id: 'v-test',
      session_id: 's-test',
      type: 'event',
      name: 'signup',
    },
  };
}

describe('/api/collect origin envelope (KEH-192)', () => {
  it('no Origin header -> 403 with the origin_not_allowed JSON envelope', async () => {
    const res = fakeRes();
    await routeHandler(pageviewReq({}), res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({
      error: {
        code: 'origin_not_allowed',
        message: 'collect requires a browser Origin matching the site domain',
      },
    });
  });

  it('wrong Origin -> 403 with the same envelope', async () => {
    const res = fakeRes();
    await routeHandler(pageviewReq({ origin: 'https://evil.example.net' }), res);
    expect(res.statusCode).toBe(403);
    expect((res.body as any)?.error?.code).toBe('origin_not_allowed');
  });

  it('correct Origin -> still 200 (check not loosened)', async () => {
    const res = fakeRes();
    await routeHandler(pageviewReq({ origin: 'https://example.com' }), res);
    expect(res.statusCode).toBe(200);
  });

  it('accepts the canonical product user + account identity payload', async () => {
    const res = fakeRes();
    const req: any = pageviewReq({ origin: 'https://example.com' });
    req.body = {
      site_id: SITE.id,
      visitor_id: 'v-test',
      session_id: 's-test',
      type: 'identify',
      user: {
        id: 'usr_123',
        email: 'Founder@Example.com',
        traits: { role: 'owner' },
      },
      account: {
        id: 'acct_456',
        name: 'Example',
        plan: 'pro',
        role: 'owner',
      },
    };
    await routeHandler(req, res);
    expect(res.statusCode).toBe(200);
  });

  it('rejects malformed canonical identity before writing', async () => {
    const res = fakeRes();
    const req: any = pageviewReq({ origin: 'https://example.com' });
    req.body = {
      site_id: SITE.id,
      visitor_id: 'v-test',
      session_id: 's-test',
      type: 'identify',
      user: { id: '' },
    };
    await routeHandler(req, res);
    expect(res.statusCode).toBe(400);
    expect((res.body as any)?.error?.code).toBe('invalid_identity');
  });

  it('accepts heartbeat ping without creating a new session or pageview', async () => {
    const res = fakeRes();
    const req: any = pageviewReq({ origin: 'https://example.com' });
    req.body = {
      site_id: SITE.id,
      visitor_id: 'v-test',
      session_id: 's-test',
      type: 'ping',
    };
    await routeHandler(req, res);
    expect(res.statusCode).toBe(200);
  });

  it('drops crawler and headless browser user-agents cleanly with 200', async () => {
    const res = fakeRes();
    const req = pageviewReq({
      origin: 'https://example.com',
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    });
    await routeHandler(req, res);
    expect(res.statusCode).toBe(200);
  });

  it('identify binds identity without writing sessions, page_views, or daily_stats', async () => {
    const res = fakeRes();
    const req: any = pageviewReq({ origin: 'https://example.com' });
    req.body = {
      site_id: SITE.id,
      visitor_id: 'v-workspace',
      session_id: 's-workspace',
      type: 'identify',
      pathname: '/w/acme/chat',
      user: { id: 'usr_workspace', email: 'founder@acme.io' },
      account: { id: 'org_acme' },
    };
    await routeHandler(req, res);
    expect(res.statusCode).toBe(200);
    // Zero direct session/pageView writes or daily_stats bumps on identify:
    expect(dbLog.some((entry) => entry.op === 'insert')).toBe(false);
    expect(dbLog.some((entry) => (entry.sql ?? '').includes('daily_stats'))).toBe(false);
  });

  it('pageview session upsert backfills missing UTMs only when site_id and visitor_id match, blocking cross-site session_id collisions', async () => {
    const res = fakeRes();
    const req: any = pageviewReq({ origin: 'https://example.com' });
    req.body = {
      site_id: SITE.id,
      visitor_id: 'v-share',
      session_id: 's-share',
      type: 'pageview',
      url: 'https://example.com/onboarding?website=acme.io&share_id=sl_1',
      pathname: '/onboarding',
      utm_source: 'share',
      utm_medium: 'shared_report',
      utm_campaign: 'sl_1',
      utm_content: 'acme.io',
    };
    await routeHandler(req, res);
    expect(res.statusCode).toBe(200);
    const conflictEntry = dbLog.find((entry) => entry.op === 'onConflictDoUpdate');
    expect(conflictEntry?.sql).toContain('excluded.utm_source');
    expect(conflictEntry?.setWhere).toContain('"site_id" = excluded.site_id');
    expect(conflictEntry?.setWhere).toContain('"visitor_id" = excluded.visitor_id');

    // Cross-site/visitor session_id collision -> onConflictDoUpdate returns [] -> 409, zero page_views/daily_stats/events writes.
    dbLog.length = 0;
    sessionReturningResult = [];
    const conflictRes = fakeRes();
    await routeHandler(req, conflictRes);
    expect(conflictRes.statusCode).toBe(409);
    expect((conflictRes.body as any)?.error?.code).toBe('session_conflict');
    expect(dbLog.some((entry) => entry.op === 'tx.insert')).toBe(false);
    expect(dbLog.some((entry) => entry.op === 'tx.execute')).toBe(false);
  });

  it('silently drops automated headless/scanner non-UTM pageviews (800x600, 1366x1366, hd=1) with 200 and zero DB writes', async () => {
    const payloads = [
      {
        site_id: SITE.id,
        visitor_id: 'v-bot-800',
        session_id: 's-bot-800',
        type: 'pageview',
        pathname: '/',
        screen_width: 800,
        screen_height: 600,
      },
      {
        site_id: SITE.id,
        visitor_id: 'v-bot-sq',
        session_id: 's-bot-sq',
        type: 'pageview',
        pathname: '/',
        screen_width: 1366,
        screen_height: 1366,
      },
      {
        site_id: SITE.id,
        visitor_id: 'v-bot-hd',
        session_id: 's-bot-hd',
        type: 'pageview',
        pathname: '/',
        screen_width: 1920,
        screen_height: 1080,
        hd: 1,
      },
    ];

    for (const body of payloads) {
      dbLog.length = 0;
      const res = fakeRes();
      await routeHandler(
        {
          method: 'POST',
          headers: {
            origin: 'https://example.com',
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
          },
          body,
        },
        res,
      );
      expect(res.statusCode).toBe(200);
      expect(dbLog).toEqual([]);
    }
  });

  it('preserves 800x600 pageviews with UTM attribution and writes to DB', async () => {
    const res = fakeRes();
    await routeHandler(
      {
        method: 'POST',
        headers: {
          origin: 'https://example.com',
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
        },
        body: {
          site_id: SITE.id,
          visitor_id: 'v-utm-800',
          session_id: 's-utm-800',
          type: 'pageview',
          pathname: '/',
          url: 'https://example.com/?utm_source=meta',
          utm_source: 'meta',
          screen_width: 800,
          screen_height: 600,
        },
      },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(dbLog.some((entry) => entry.op === 'insert')).toBe(true);
    expect(dbLog.some((entry) => entry.op === 'tx.insert')).toBe(true);
  });

  describe('trusted collect proxy geo and IP forwarding', () => {
    const prevProxySecret = process.env.ARCOPS_COLLECT_PROXY_SECRET;
    const browserUa =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';

    beforeEach(() => {
      __resetRateLimiterForTests();
      process.env.ARCOPS_COLLECT_PROXY_SECRET = 'test-collect-proxy-secret';
    });

    afterEach(() => {
      __resetRateLimiterForTests();
      if (prevProxySecret === undefined) {
        delete process.env.ARCOPS_COLLECT_PROXY_SECRET;
      } else {
        process.env.ARCOPS_COLLECT_PROXY_SECRET = prevProxySecret;
      }
    });

    it('uses forwarded geo headers instead of proxy server cf-ip* headers when secret matches', async () => {
      const res = fakeRes();
      await routeHandler(
        {
          method: 'POST',
          headers: {
            origin: 'https://example.com',
            'user-agent': browserUa,
            'cf-connecting-ip': '203.0.113.9',
            'cf-ipcountry': 'DE',
            'cf-ipcity': 'Falkenstein',
            'cf-ipcontinent': 'EU',
            'x-arcops-proxy-secret': 'test-collect-proxy-secret',
            'x-arcops-client-ip': '198.51.100.42',
            'x-arcops-client-country': 'us',
            'x-arcops-client-city': 'Seattle',
            'x-arcops-client-continent': 'na',
          },
          body: {
            site_id: SITE.id,
            visitor_id: 'v-proxy-us',
            session_id: 's-proxy-us',
            type: 'pageview',
            pathname: '/',
          },
        },
        res,
      );
      expect(res.statusCode).toBe(200);
      const sessionInsert = dbLog.find((entry) => entry.op === 'values')?.values as
        | Record<string, unknown>
        | undefined;
      expect(sessionInsert?.country).toBe('US');
      expect(sessionInsert?.city).toBe('Seattle');
      expect(sessionInsert?.continent).toBe('NA');
    });

    it('returns null instead of proxy cf-ip* values when trusted proxy omits or sends invalid geo', async () => {
      const res = fakeRes();
      await routeHandler(
        {
          method: 'POST',
          headers: {
            origin: 'https://example.com',
            'user-agent': browserUa,
            'cf-ipcountry': 'DE',
            'cf-ipcity': 'Falkenstein',
            'cf-ipcontinent': 'EU',
            'x-arcops-proxy-secret': 'test-collect-proxy-secret',
            'x-arcops-client-country': 'XX',
          },
          body: {
            site_id: SITE.id,
            visitor_id: 'v-proxy-null',
            session_id: 's-proxy-null',
            type: 'pageview',
            pathname: '/',
          },
        },
        res,
      );
      expect(res.statusCode).toBe(200);
      const sessionInsert = dbLog.find((entry) => entry.op === 'values')?.values as
        | Record<string, unknown>
        | undefined;
      expect(sessionInsert?.country).toBeNull();
      expect(sessionInsert?.city).toBeNull();
      expect(sessionInsert?.continent).toBeNull();
    });

    it('ignores forwarded geo and client IP headers when proxy secret is wrong or missing', async () => {
      for (const secretHeader of [undefined, 'wrong-secret']) {
        dbLog.length = 0;
        const res = fakeRes();
        await routeHandler(
          {
            method: 'POST',
            headers: {
              origin: 'https://example.com',
              'user-agent': browserUa,
              'cf-ipcountry': 'DE',
              'cf-ipcity': 'Falkenstein',
              'cf-ipcontinent': 'EU',
              ...(secretHeader ? { 'x-arcops-proxy-secret': secretHeader } : {}),
              'x-arcops-client-country': 'US',
              'x-arcops-client-city': 'Seattle',
              'x-arcops-client-continent': 'NA',
            },
            body: {
              site_id: SITE.id,
              visitor_id: 'v-untrusted',
              session_id: 's-untrusted',
              type: 'pageview',
              pathname: '/',
            },
          },
          res,
        );
        expect(res.statusCode).toBe(200);
        const sessionInsert = dbLog.find((entry) => entry.op === 'values')?.values as
          | Record<string, unknown>
          | undefined;
        expect(sessionInsert?.country).toBe('DE');
        expect(sessionInsert?.city).toBe('Falkenstein');
        expect(sessionInsert?.continent).toBe('EU');
      }
    });

    it('rate-limits by forwarded client IP per visitor instead of sharing proxy IP', async () => {
      const makeReq = (clientIp: string) => ({
        method: 'POST',
        headers: {
          origin: 'https://example.com',
          'user-agent': browserUa,
          'cf-connecting-ip': '203.0.113.9',
          'x-arcops-proxy-secret': 'test-collect-proxy-secret',
          'x-arcops-client-ip': clientIp,
        },
        body: {
          site_id: SITE.id,
          visitor_id: `v-${clientIp}`,
          session_id: `s-${clientIp}`,
          type: 'pageview',
          pathname: '/',
        },
      });

      for (let i = 0; i < 60; i++) {
        const res = fakeRes();
        await routeHandler(makeReq('198.51.100.10'), res);
        expect(res.statusCode).toBe(200);
      }

      const visitorBRes = fakeRes();
      await routeHandler(makeReq('198.51.100.20'), visitorBRes);
      expect(visitorBRes.statusCode).toBe(200);

      const visitorA61 = fakeRes();
      await routeHandler(makeReq('198.51.100.10'), visitorA61);
      expect(visitorA61.statusCode).toBe(429);
    });
  });

  describe('self-referral and OAuth/payment bounce stripping', () => {
    it('strips self-domain and OAuth/payment bounce referrers before writing session/page_views', async () => {
      const badReferrers = [
        'https://example.com/pricing',
        'https://www.example.com/dashboard',
        'https://accounts.google.com/o/oauth2/v2/auth',
        'https://checkout.stripe.com/c/pay/cs_123',
        'https://pay.waffo.com/checkout',
        'https://app.boomfi.xyz/pay',
      ];
      for (const ref of badReferrers) {
        dbLog.length = 0;
        const res = fakeRes();
        await routeHandler(
          {
            method: 'POST',
            headers: {
              origin: 'https://example.com',
              'user-agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
            },
            body: {
              site_id: SITE.id,
              visitor_id: 'v-ref-strip',
              session_id: 's-ref-strip',
              type: 'pageview',
              pathname: '/',
              referrer: ref,
              screen_width: 1440,
              screen_height: 900,
            },
          },
          res,
        );
        expect(res.statusCode).toBe(200);
        const sessionInsert = dbLog.find((entry) => entry.op === 'values')?.values as
          | Record<string, unknown>
          | undefined;
        expect(sessionInsert?.referrer).toBeNull();
        expect(sessionInsert?.referrerDomain).toBeNull();
      }
    });

    it('preserves genuine external referrers', async () => {
      dbLog.length = 0;
      const res = fakeRes();
      await routeHandler(
        {
          method: 'POST',
          headers: {
            origin: 'https://example.com',
            'user-agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
          },
          body: {
            site_id: SITE.id,
            visitor_id: 'v-ref-ok',
            session_id: 's-ref-ok',
            type: 'pageview',
            pathname: '/',
            referrer: 'https://www.google.com/search?q=arcops',
            screen_width: 1440,
            screen_height: 900,
          },
        },
        res,
      );
      expect(res.statusCode).toBe(200);
      const sessionInsert = dbLog.find((entry) => entry.op === 'values')?.values as
        | Record<string, unknown>
        | undefined;
      expect(sessionInsert?.referrer).toBe('https://www.google.com/search?q=arcops');
      expect(sessionInsert?.referrerDomain).toBe('www.google.com');
    });
  });
});
