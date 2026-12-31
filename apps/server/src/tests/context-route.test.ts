import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableName, type Table } from 'drizzle-orm';

mock.module('@/db/client', () => ({ db: {} }));

const { createThreadContextHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/context');
const { createGscAnomaliesHandler } = await import('@/routes/api/sites/$id/gsc/anomalies');
const { queryCustomerDossier } = await import('@/lib/customer-dossier');

function makeRes() {
  const out: { statusCode: number; headers: Record<string, string>; body: any } = {
    statusCode: 200,
    headers: {},
    body: null,
  };
  const res: any = {
    headersSent: false,
    setHeader(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
    },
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

describe('Thread context API (token auth, TG verification gate, unified billing)', () => {
  test('route exports read-scoped withAuthOrToken + withTenant without raw db import', () => {
    const src = readFileSync(
      join(import.meta.dir, '../routes/api/sites/$id/inbox/threads/$threadId/context.ts'),
      'utf8',
    );
    expect(src).toContain("requiredScope: { GET: 'read' }");
    expect(src).toContain("requireFeature: 'unified_inbox'");
    expect(src).toContain('withAuthOrToken');
    expect(src).toContain('withTenant');
    expect(src).not.toContain("from '@/lib/db'");
  });

  test('unverified Telegram thread returns tg_verified=false and zero billing or other_threads', async () => {
    let inboxThreadQueryCount = 0;
    const db: any = {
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
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              return Promise.resolve([{ id: 1, name: 'Demo', domain: 'example.com' }]).then(
                resolve,
              );
            }
            if (table === 'inbox_threads') {
              inboxThreadQueryCount += 1;
              if (inboxThreadQueryCount > 1) {
                return Promise.resolve([]).then(resolve);
              }
              return Promise.resolve([
                {
                  id: 55,
                  channel: 'telegram',
                  visibility: 'public_group',
                  tgChatId: -100555,
                  tgTopicId: null,
                  tgUserId: 999111,
                  tgUsername: 'unverified_bob',
                  linkedProductUserId: null,
                  participantEmailsJson: ['victim@gmail.com'],
                },
              ]).then(resolve);
            }
            if (table === 'site_context_nodes') {
              return Promise.resolve([]).then(resolve);
            }
            if (
              table === 'telegram_moderation_overrides' ||
              table === 'telegram_moderation_actions' ||
              table === 'inbox_messages'
            ) {
              return Promise.resolve([]).then(resolve);
            }
            throw new Error(`Unexpected query on table ${table} for unverified TG user`);
          },
        };
        return chain;
      },
      // Handle innerJoin on inbox_messages for recent_group_messages
    };
    const origSelect = db.select.bind(db);
    db.select = () => {
      const chain = origSelect();
      chain.innerJoin = () => chain;
      return chain;
    };

    const handler = createThreadContextHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      resolveVerifiedTgFn: async () => null,
    });

    const r = makeRes();
    await handler(
      {
        method: 'GET',
        query: { id: '1', threadId: '55' },
        apiKey: { id: 12, scope: 'read', source: 'ts-token' },
      },
      r.res,
    );

    expect(r.out.statusCode).toBe(200);
    expect(r.out.body).toEqual({
      channel: 'telegram',
      visibility: 'public_group',
      tg_verified: false,
      tg_user_id: 999111,
      tg_username: 'unverified_bob',
      customer_matched: false,
      product_user_id: null,
      counterparty_email: null,
      stripe: { matched: false },
      attribution: null,
      other_threads: [],
      moderation: { override: null, actions: [] },
      recent_group_messages: [],
      related_tg_threads: [],
      fact_sheet: {
        derived: [],
        policies: [],
        has_stale_policies: false,
      },
      visibility_redlines: expect.arrayContaining([
        expect.stringContaining('PUBLIC GROUP CHAT'),
        expect.stringContaining('UNVERIFIED TELEGRAM USER'),
      ]),
    });
  });

  test('verified Telegram thread returns unified Stripe + canonical billing, attribution, and prior threads', async () => {
    const now = new Date('2026-12-08T07:00:00.000Z');
    let inboxThreadQueryCount = 0;
    const db: any = {
      select() {
        let table = '';
        let joinTable = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin(t: Table) {
            joinTable = getTableName(t);
            return chain;
          },
          where() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              return Promise.resolve([{ id: 1, name: 'Demo', domain: 'example.com' }]).then(
                resolve,
              );
            }
            if (table === 'inbox_threads' && joinTable === 'sites') {
              return Promise.resolve([
                {
                  id: 41,
                  channel: 'email',
                  subject: 'Prior invoice question',
                  status: 'closed',
                  last_message_at: now,
                  site_id: 1,
                  site_name: 'Demo',
                  site_domain: 'example.com',
                },
              ]).then(resolve);
            }
            if (table === 'inbox_threads') {
              inboxThreadQueryCount += 1;
              if (inboxThreadQueryCount > 1) {
                return Promise.resolve([]).then(resolve);
              }
              return Promise.resolve([
                {
                  id: 56,
                  channel: 'telegram',
                  visibility: 'private',
                  tgChatId: 777888,
                  tgTopicId: null,
                  tgUserId: 777888,
                  tgUsername: 'alice_tg',
                  linkedProductUserId: null,
                  participantEmailsJson: [],
                },
              ]).then(resolve);
            }
            if (table === 'stripe_customers') {
              return Promise.resolve([
                {
                  stripeCustomerId: 'oxapay:usr:42',
                  email: 'alice@customer.com',
                  createdAt: now,
                  firstUtmSource: 'reddit',
                  firstUtmMedium: 'social',
                  firstUtmCampaign: 'launch',
                  firstReferrerDomain: 'reddit.com',
                  firstLandingPath: '/pricing',
                  lastUtmSource: 'google',
                  lastUtmMedium: 'organic',
                  lastUtmCampaign: null,
                  lastReferrerDomain: 'google.com',
                  lastLandingPath: '/docs',
                },
              ]).then(resolve);
            }
            if (table === 'stripe_charges') {
              return Promise.resolve([{ total: 4900 }]).then(resolve);
            }
            if (table === 'stripe_refunds') {
              return Promise.resolve([
                { refundTotal: 900, disputeWithdrawn: 0, disputeReversed: 0, n: 1 },
              ]).then(resolve);
            }
            if (table === 'stripe_subscriptions') {
              return Promise.resolve([
                {
                  status: 'active',
                  mrrCents: 2900,
                  planInterval: 'month',
                  planAmountCents: 2900,
                  startedAt: now,
                  currentPeriodEnd: now,
                  cancelAtPeriodEnd: false,
                },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const handler = createThreadContextHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      resolveVerifiedTgFn: async () => ({
        tgUserId: 777888,
        tgUsername: 'alice_tg',
        productUserId: 42,
        email: 'alice@customer.com',
        verified: true,
        verifiedVia: 'deep_link',
        verifiedAt: now,
      }),
    });

    const r = makeRes();
    await handler(
      {
        method: 'GET',
        query: { id: '1', threadId: '56' },
        apiKey: { id: 12, scope: 'read', source: 'ts-token' },
      },
      r.res,
    );

    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.channel).toBe('telegram');
    expect(r.out.body.visibility).toBe('private');
    expect(r.out.body.tg_verified).toBe(true);
    expect(r.out.body.customer_matched).toBe(true);
    expect(r.out.body.counterparty_email).toBe('alice@customer.com');
    expect(r.out.body.stripe.matched).toBe(true);
    expect(r.out.body.stripe.lifetime_gross_cents).toBe(4900);
    expect(r.out.body.stripe.lifetime_refund_cents).toBe(900);
    expect(r.out.body.stripe.lifetime_net_cents).toBe(4000);
    expect(r.out.body.stripe.subscription.mrr_cents).toBe(2900);
    expect(r.out.body.attribution.first.source).toBe('reddit');
    expect(r.out.body.attribution.last.landing).toBe('/docs');
    expect(r.out.body.other_threads).toHaveLength(1);
    expect(r.out.body.other_threads[0].id).toBe(41);
  });

  test('unverified Discord thread returns discord_verified=false, moderation context, and zero billing/other_threads', async () => {
    const now = new Date('2026-12-26T12:00:00.000Z');
    let threadQueryCount = 0;
    const db: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin() {
            return chain;
          },
          where() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              return Promise.resolve([{ id: 1, name: 'Demo', domain: 'example.com' }]).then(
                resolve,
              );
            }
            if (table === 'inbox_threads') {
              threadQueryCount += 1;
              if (threadQueryCount > 1) {
                return Promise.resolve([
                  {
                    id: 77,
                    visibility: 'private',
                    channelContextJson: { guild_id: '200', channel_id: '300' },
                    status: 'open',
                    classification: null,
                    lastMessageAt: now,
                  },
                ]).then(resolve);
              }
              return Promise.resolve([
                {
                  id: 66,
                  channel: 'discord',
                  visibility: 'public_group',
                  externalSenderId: '999888',
                  externalSenderHandle: '@dc_bob',
                  channelContextJson: {
                    guild_id: '200',
                    channel_id: '500',
                    is_thread: false,
                  },
                  linkedProductUserId: null,
                  participantEmailsJson: [],
                },
              ]).then(resolve);
            }
            if (table === 'discord_moderation_overrides') {
              return Promise.resolve([
                {
                  override: 'trusted',
                  reason: 'beta tester',
                  createdByEmail: 'op@example.com',
                  updatedAt: now,
                },
              ]).then(resolve);
            }
            if (table === 'discord_moderation_actions') {
              return Promise.resolve([
                {
                  id: 12,
                  kind: 'manual_action',
                  action: 'manual_trust',
                  status: 'applied',
                  guildId: '200',
                  channelId: '500',
                  threadIdExternal: null,
                  decisionIntent: null,
                  decisionConfidence: null,
                  reason: 'beta tester',
                  actorEmail: 'op@example.com',
                  deletedMessageIdsJson: [],
                  noticeChannelId: null,
                  noticeMessageId: null,
                  revertedAt: null,
                  revertedByEmail: null,
                  createdAt: now,
                },
              ]).then(resolve);
            }
            if (table === 'discord_customer_links' || table === 'site_context_nodes') {
              return Promise.resolve([]).then(resolve);
            }
            if (table === 'inbox_messages') {
              return Promise.resolve([
                {
                  id: 501,
                  threadId: 66,
                  direction: 'inbound',
                  senderHandle: '@dc_bob',
                  bodyText: 'How do I check usage?',
                  receivedAt: now,
                  channelMetaJson: { dc_user_id: '999888', dc_username: 'dc_bob' },
                },
              ]).then(resolve);
            }
            throw new Error(`Unexpected query on table ${table} for unverified Discord user`);
          },
        };
        return chain;
      },
    };

    const handler = createThreadContextHandler({
      db,
      verifySiteAccess: async () => 'org-1',
    });

    const r = makeRes();
    await handler({ method: 'GET', query: { id: '1', threadId: '66' } }, r.res);

    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.channel).toBe('discord');
    expect(r.out.body.discord_verified).toBe(false);
    expect(r.out.body.discord_user_id).toBe('999888');
    expect(r.out.body.discord_username).toBe('dc_bob');
    expect(r.out.body.stripe).toEqual({ matched: false });
    expect(r.out.body.other_threads).toEqual([]);
    expect(r.out.body.moderation.override.override).toBe('trusted');
    expect(r.out.body.moderation.actions).toHaveLength(1);
    expect(r.out.body.related_discord_threads).toHaveLength(1);
    expect(r.out.body.related_discord_threads[0]!.id).toBe(77);
    expect(r.out.body.recent_group_messages).toHaveLength(1);
    expect(r.out.body.visibility_redlines).toEqual(
      expect.arrayContaining([
        expect.stringContaining('PUBLIC GROUP CHAT'),
        expect.stringContaining('UNVERIFIED DISCORD USER'),
      ]),
    );
  });

  test('queryCustomerDossier returns null for unverified Telegram user', async () => {
    const tx = {
      execute: async () => [],
    };
    const dossier = await queryCustomerDossier(tx, {
      siteId: 1,
      tgUserId: 999111,
      currentThreadId: 55,
    });
    expect(dossier).toBeNull();
  });

  test('GSC anomalies route returns report with read-scoped token auth', async () => {
    const db: any = {
      select() {
        const chain: any = {
          from() {
            return chain;
          },
          where() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            return Promise.resolve([{ id: 1, domain: 'example.com' }]).then(resolve);
          },
        };
        return chain;
      },
    };
    const gscHandler = createGscAnomaliesHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      inspectFn: async (site) => ({
        site_id: site.id,
        domain: site.domain,
        checked_at: '2026-12-08T07:00:00.000Z',
        anchor_date: '2026-12-05',
        thresholds: {
          drop_pct: 40,
          min_baseline_clicks_weekly: 50,
          min_baseline_impressions_weekly: 500,
        },
        metrics: {
          anchor_date: '2026-12-05',
          recent_days: 7,
          baseline_days: 28,
          recent_7d: { clicks: 20, impressions: 300 },
          baseline_weekly: { clicks: 100, impressions: 1000 },
          clicks_change_pct: -80,
          impressions_change_pct: -70,
        },
        urls_checked: [],
        anomalies: [
          {
            metric: 'gsc_clicks_drop_7d_vs_28d',
            severity: 'critical',
            threshold: 'drop >= 40%',
            window: '2026-11-29..2026-12-05',
            observed: '-80%',
            url: null,
            detail: 'GSC clicks dropped 80%',
          },
        ],
      }),
    });

    const r = makeRes();
    await gscHandler(
      {
        method: 'GET',
        query: { id: '1', check_urls: 'false' },
        apiKey: { id: 12, scope: 'read', source: 'ts-token' },
      },
      r.res,
    );
    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.site_id).toBe(1);
    expect(r.out.body.anomalies).toHaveLength(1);
    expect(r.out.body.anomalies[0].metric).toBe('gsc_clicks_drop_7d_vs_28d');
  });
});
