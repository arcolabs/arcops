// src/tests/revenue-journey-pageviews.pg.test.ts
//
// Guards the payment journey's page count on GET
// /api/analytics/:siteId/revenue-journey.
//
// Kai's ruling (2026-09-12, option A): that cell says "N pages", so it must show
// the pages the paying session opened, not the session's activity-event count.
// sessions.page_count also rises on custom events, which is why the two numbers
// differ on real data (dev: 4 of 12 sessions reported 2 pages for one page plus
// one custom event). The route now reports `pageviews` from page_views rows and
// keeps `page_count` as the activity count it always was.
//
// Both resolution paths are asserted, because they are separate code paths: a
// charge with first_session_id resolves straight to its session, and one with
// only first_visitor_id resolves through the visitor's earliest session.
//
// Requires ARCOPS_TEST_PG_URL (a throwaway Postgres); absent -> skips cleanly.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import { signSessionCookie } from './ba-session-cookie';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const DAY_MS = 86_400_000;

describePg('revenue journey page count (real Postgres)', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let invoke: (() => Promise<any>) | undefined;

  const orgId = crypto.randomUUID();
  let siteId: number;

  // The paying session opened two pages but fired four activity events.
  const sessionPageviews = 2;
  const sessionActivity = 4;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.DATABASE_URL_MIGRATE = PG_URL!;
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.BETTER_AUTH_URL ||= 'http://localhost';
    process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
    process.env.ORG_API_RATE_LIMIT_PER_MIN ||= '0';

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    for (const file of readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Revenue Journey Test', ${`revenue-${orgId}`}, now())
    `;
    const [site] = await sql`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, 'revenue-journey.test', 'Revenue Journey')
      RETURNING id
    `;
    siteId = site.id;

    const userId = crypto.randomUUID();
    const token = `tok-${crypto.randomUUID()}`;
    await sql`
      INSERT INTO "user" (id, name, email)
      VALUES (${userId}, 'Revenue Journey', ${`revenue-${userId}@test.local`})
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES (${`mem-${crypto.randomUUID()}`}, ${orgId}, ${userId}, 'owner', now())
    `;
    await sql`
      INSERT INTO session (id, expires_at, token, user_id, active_organization_id, created_at, updated_at)
      VALUES (${`sess-${crypto.randomUUID()}`}, ${new Date(Date.now() + DAY_MS)}, ${token}, ${userId}, ${orgId}, now(), now())
    `;
    const signed = await signSessionCookie(token, process.env.BETTER_AUTH_SECRET!);

    // Two sessions for one visitor. The charge points at the first; the second
    // exists so the visitor-fallback path is known to pick the earliest session.
    const visitorId = `visitor-${crypto.randomUUID()}`;
    const firstSessionId = `se-first-${crypto.randomUUID()}`;
    const laterSessionId = `se-later-${crypto.randomUUID()}`;
    const capturedAt = new Date();

    async function seedSession(opts: {
      id: string;
      startedAt: Date;
      pageCount: number;
      pageviews: number;
      pathname: string;
    }) {
      await sql`
        INSERT INTO sessions (id, site_id, visitor_id, started_at, last_activity, page_count,
                              is_bounce, duration, entry_page)
        VALUES (${opts.id}, ${siteId}, ${visitorId}, ${opts.startedAt}, ${opts.startedAt},
                ${opts.pageCount}, false, 60, ${opts.pathname})
      `;
      for (let i = 0; i < opts.pageviews; i += 1) {
        await sql`
          INSERT INTO page_views (site_id, session_id, visitor_id, pathname, timestamp)
          VALUES (${siteId}, ${opts.id}, ${visitorId}, ${opts.pathname}, ${opts.startedAt})
        `;
      }
    }

    await seedSession({
      id: firstSessionId,
      startedAt: capturedAt,
      pageCount: sessionActivity,
      pageviews: sessionPageviews,
      pathname: '/pricing',
    });
    await seedSession({
      id: laterSessionId,
      startedAt: new Date(capturedAt.getTime() + 3_600_000),
      pageCount: 9,
      pageviews: 9,
      pathname: '/docs',
    });

    const directCustomerId = `cus-direct-${crypto.randomUUID()}`;
    const fallbackCustomerId = `cus-fallback-${crypto.randomUUID()}`;
    await sql`
      INSERT INTO stripe_customers (site_id, stripe_customer_id, email, first_visitor_id, first_session_id)
      VALUES (${siteId}, ${directCustomerId}, 'direct@test.local', ${visitorId}, ${firstSessionId})
    `;
    await sql`
      INSERT INTO stripe_customers (site_id, stripe_customer_id, email, first_visitor_id, first_session_id)
      VALUES (${siteId}, ${fallbackCustomerId}, 'fallback@test.local', ${visitorId}, null)
    `;
    await sql`
      INSERT INTO stripe_charges (site_id, stripe_charge_id, stripe_customer_id, amount_cents,
                                  currency, product_type, status, captured_at)
      VALUES (${siteId}, ${`ch-direct-${crypto.randomUUID()}`}, ${directCustomerId}, 2900,
              'usd', 'subscription', 'succeeded', ${capturedAt})
    `;
    await sql`
      INSERT INTO stripe_charges (site_id, stripe_charge_id, stripe_customer_id, amount_cents,
                                  currency, product_type, status, captured_at)
      VALUES (${siteId}, ${`ch-fallback-${crypto.randomUUID()}`}, ${fallbackCustomerId}, 1900,
              'usd', 'subscription', 'succeeded', ${capturedAt})
    `;

    const routeModule: any = await import('@/routes/api/analytics/$siteId/revenue-journey');
    const handlers = routeModule.Route?.options?.server?.handlers;
    if (!handlers?.GET) throw new Error('revenue-journey route exposes no GET handler');
    invoke = async () => {
      const request = new Request(
        `http://localhost/api/analytics/${siteId}/revenue-journey?period=7d&limit=10`,
        { method: 'GET', headers: { cookie: `arcops.session_token=${signed}` } },
      );
      const response: Response = await handlers.GET({
        request,
        params: { siteId: String(siteId) },
      });
      expect(response.status).toBe(200);
      return response.json();
    };

    const client = await import('@/db/client');
    appClient = (client.db as any).$client;
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([appClient?.end({ timeout: 2 }), sql?.end({ timeout: 2 })]);
  }, 10_000);

  test('reports the session pageviews, not the activity-event count', async () => {
    const payload = await invoke!();
    const charges = payload.conversions as Array<Record<string, number>>;
    expect(charges.length).toBe(2);
    for (const charge of charges) {
      expect(charge.pageviews).toBe(sessionPageviews);
      expect(charge.pageviews).not.toBe(sessionActivity);
      // page_count stays what it always was, so the two numbers remain
      // available to anyone who wants the activity reading.
      expect(charge.page_count).toBe(sessionActivity);
    }
  });

  test('the visitor fallback resolves the earliest session and counts its pageviews', async () => {
    const payload = await invoke!();
    const fallback = (payload.conversions as Array<Record<string, number>>).find(
      (charge) => charge.page_count === sessionActivity,
    );
    expect(fallback).toBeTruthy();
    // The later session has nine pageviews; picking it would mean the fallback
    // ignored "earliest session for this visitor".
    expect(fallback!.pageviews).toBe(sessionPageviews);
  });
});
