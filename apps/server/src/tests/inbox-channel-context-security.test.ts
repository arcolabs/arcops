import { describe, expect, it } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test';
process.env.BETTER_AUTH_SECRET ??= '0123456789abcdef0123456789abcdef';

const { buildVisibilityRedlines, isVerifiedWebWidgetIdentity } = await import('@/lib/facts');
const { createThreadContextHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/context');

const dialect = new PgDialect();

function makeRes() {
  const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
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
}

function makeEmptyFactSheet() {
  return {
    derived: [],
    policies: [],
    forbidden_terms: [],
    has_stale_facts: false,
  };
}

describe('inbox thread context security (#53)', () => {
  it('isVerifiedWebWidgetIdentity rejects guest/unverified widget identities and accepts authenticated widget users', () => {
    expect(
      isVerifiedWebWidgetIdentity({
        externalUserId: 'guest:0123456789abcdef0123456789abcdef',
        channelContextJson: { guest: true, email_verified: false, user_email: 'victim@acme.test' },
      }),
    ).toBe(false);
    expect(
      isVerifiedWebWidgetIdentity({
        externalUserId: 'usr_non_guest_uid',
        channelContextJson: { guest: true, user_email: 'victim@acme.test' },
      }),
    ).toBe(false);
    expect(
      isVerifiedWebWidgetIdentity({
        externalUserId: 'usr_non_guest_uid',
        channelContextJson: { email_verified: false, user_email: 'victim@acme.test' },
      }),
    ).toBe(false);
    expect(
      isVerifiedWebWidgetIdentity({
        externalUserId: null,
        channelContextJson: { user_email: 'victim@acme.test' },
      }),
    ).toBe(false);
    expect(
      isVerifiedWebWidgetIdentity({
        externalUserId: 'usr_42',
        channelContextJson: { widget_id: 1, user_email: 'alice@acme.test' },
      }),
    ).toBe(true);
    expect(
      isVerifiedWebWidgetIdentity({
        externalUserId: 'usr_42',
        channelContextJson: { widget_id: 1, email_verified: true, guest: false },
      }),
    ).toBe(true);

    expect(
      buildVisibilityRedlines({
        channel: 'web_widget',
        visibility: 'private',
        tgVerified: null,
        widgetVerified: false,
      }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('UNVERIFIED WEB WIDGET GUEST')]));
    expect(
      buildVisibilityRedlines({
        channel: 'web_widget',
        visibility: 'private',
        tgVerified: null,
        widgetVerified: true,
      }),
    ).not.toEqual(expect.arrayContaining([expect.stringContaining('UNVERIFIED WEB WIDGET GUEST')]));
  });

  it('blocks guest web_widget threads from Stripe/cross-channel lookups using self-reported email', async () => {
    const tablesQueried: string[] = [];
    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            tablesQueried.push(table);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              return Promise.resolve([{ id: 1, name: 'Acme', domain: 'acme.test' }]).then(resolve);
            }
            if (table === 'inbox_threads') {
              return Promise.resolve([
                {
                  id: 90,
                  channel: 'web_widget',
                  visibility: 'private',
                  tgChatId: null,
                  tgTopicId: null,
                  tgUserId: null,
                  tgUsername: null,
                  externalSenderId: 'guest:0123456789abcdef0123456789abcdef',
                  externalSenderHandle: 'victim@acme.test',
                  externalUserId: 'guest:0123456789abcdef0123456789abcdef',
                  channelContextJson: {
                    widget_id: 10,
                    user_email: 'victim@acme.test',
                    guest: true,
                    email_verified: false,
                  },
                  linkedProductUserId: null,
                  participantEmailsJson: [],
                },
              ]).then(resolve);
            }
            if (table === 'stripe_customers') {
              throw new Error('Guest web_widget thread must NEVER query stripe_customers');
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const handler = createThreadContextHandler({
      db: mockDb,
      verifySiteAccess: async () => 'org-1',
      getFactSheetFn: async () => makeEmptyFactSheet() as any,
    });

    const { res, out } = makeRes();
    await handler(
      {
        method: 'GET',
        query: { id: '1', threadId: '90' },
        org: { orgId: 'org-1' },
      },
      res,
    );

    expect(out.statusCode).toBe(200);
    expect(out.body.channel).toBe('web_widget');
    expect(out.body.widget_verified).toBe(false);
    expect(out.body.customer_matched).toBe(false);
    expect(out.body.counterparty_email).toBeNull();
    expect(out.body.product_user_id).toBeNull();
    expect(out.body.stripe).toEqual({ matched: false });
    expect(out.body.other_threads).toEqual([]);
    expect(out.body.visibility_redlines).toEqual(
      expect.arrayContaining([expect.stringContaining('UNVERIFIED WEB WIDGET GUEST')]),
    );
    expect(tablesQueried).not.toContain('stripe_customers');
  });

  it('allows authenticated HMAC web_widget threads to resolve Stripe customer context', async () => {
    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              return Promise.resolve([{ id: 1, name: 'Acme', domain: 'acme.test' }]).then(resolve);
            }
            if (table === 'inbox_threads') {
              return Promise.resolve([
                {
                  id: 91,
                  channel: 'web_widget',
                  visibility: 'private',
                  tgChatId: null,
                  tgTopicId: null,
                  tgUserId: null,
                  tgUsername: null,
                  externalSenderId: 'usr_42',
                  externalSenderHandle: 'alice@acme.test',
                  externalUserId: 'usr_42',
                  channelContextJson: {
                    widget_id: 10,
                    user_email: 'alice@acme.test',
                  },
                  linkedProductUserId: null,
                  participantEmailsJson: ['alice@acme.test'],
                },
              ]).then(resolve);
            }
            if (table === 'stripe_customers') {
              return Promise.resolve([
                {
                  stripeCustomerId: 'cus_alice',
                  email: 'alice@acme.test',
                  createdAt: new Date('2026-01-01T00:00:00.000Z'),
                },
              ]).then(resolve);
            }
            if (table === 'stripe_charges') {
              return Promise.resolve([{ total: 4900 }]).then(resolve);
            }
            if (table === 'stripe_refunds') {
              return Promise.resolve([
                { refundTotal: 0, disputeWithdrawn: 0, disputeReversed: 0, n: 0 },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const handler = createThreadContextHandler({
      db: mockDb,
      verifySiteAccess: async () => 'org-1',
      getFactSheetFn: async () => makeEmptyFactSheet() as any,
    });

    const { res, out } = makeRes();
    await handler(
      {
        method: 'GET',
        query: { id: '1', threadId: '91' },
        org: { orgId: 'org-1' },
      },
      res,
    );

    expect(out.statusCode).toBe(200);
    expect(out.body.widget_verified).toBe(true);
    expect(out.body.customer_matched).toBe(true);
    expect(out.body.counterparty_email).toBe('alice@acme.test');
    expect(out.body.stripe.matched).toBe(true);
    expect(out.body.stripe.customer_id).toBe('cus_alice');
  });

  it('resolves multi-user Discord thread speaker from latest inbound channelMetaJson.dc_user_id, never thread opener', async () => {
    async function runDiscordScenario(
      dcLinkForBob: { productUserId: number | null; email: string | null } | null,
    ) {
      const dcLinkLookups: Array<{ sql: string; params: unknown[] }> = [];
      const stripeLookups: Array<{ sql: string; params: unknown[] }> = [];
      const mockDb: any = {
        select() {
          let table = '';
          let whereExpr: any = null;
          const chain: any = {
            from(t: Table) {
              table = getTableName(t);
              return chain;
            },
            innerJoin: () => chain,
            where(expr: any) {
              whereExpr = expr;
              return chain;
            },
            orderBy: () => chain,
            limit: () => chain,
            then(resolve: (rows: any[]) => unknown) {
              if (table === 'sites') {
                return Promise.resolve([{ id: 1, name: 'Acme', domain: 'acme.test' }]).then(
                  resolve,
                );
              }
              if (table === 'inbox_threads') {
                return Promise.resolve([
                  {
                    id: 55,
                    channel: 'discord',
                    visibility: 'public_group',
                    tgChatId: null,
                    tgTopicId: null,
                    tgUserId: null,
                    tgUsername: null,
                    externalSenderId: 'userA_verified',
                    externalSenderHandle: '@alice_verified',
                    externalUserId: null,
                    channelContextJson: { guild_id: 'g1', channel_id: 'c1', thread_id: 't1' },
                    linkedProductUserId: 111,
                    participantEmailsJson: ['alice@acme.test'],
                  },
                ]).then(resolve);
              }
              if (table === 'inbox_messages') {
                return Promise.resolve([
                  {
                    id: 602,
                    threadId: 55,
                    direction: 'inbound',
                    senderHandle: '@bob_replier',
                    bodyText: 'Check my billing!',
                    receivedAt: new Date('2026-12-30T10:00:00.000Z'),
                    channelMetaJson: { dc_user_id: 'userB', dc_username: 'bob_replier' },
                  },
                ]).then(resolve);
              }
              if (table === 'discord_customer_links') {
                if (whereExpr) dcLinkLookups.push(dialect.sqlToQuery(whereExpr));
                return Promise.resolve(dcLinkForBob ? [dcLinkForBob] : []).then(resolve);
              }
              if (table === 'stripe_customers') {
                if (whereExpr) stripeLookups.push(dialect.sqlToQuery(whereExpr));
                return Promise.resolve([]).then(resolve);
              }
              return Promise.resolve([]).then(resolve);
            },
          };
          return chain;
        },
      };

      const handler = createThreadContextHandler({
        db: mockDb,
        verifySiteAccess: async () => 'org-1',
        getFactSheetFn: async () => makeEmptyFactSheet() as any,
      });

      const { res, out } = makeRes();
      await handler(
        {
          method: 'GET',
          query: { id: '1', threadId: '55' },
          org: { orgId: 'org-1' },
        },
        res,
      );
      return { out, dcLinkLookups, stripeLookups };
    }

    // 1. Unverified Bob speaking in verified Alice's thread MUST get unverified state + zero Stripe queries.
    const unverified = await runDiscordScenario(null);
    expect(unverified.out.statusCode).toBe(200);
    expect(unverified.out.body.discord_user_id).toBe('userB');
    expect(unverified.out.body.discord_username).toBe('bob_replier');
    expect(unverified.out.body.discord_verified).toBe(false);
    expect(unverified.out.body.customer_matched).toBe(false);
    expect(unverified.out.body.product_user_id).toBeNull();
    expect(unverified.out.body.stripe).toEqual({ matched: false });
    expect(unverified.dcLinkLookups.flatMap((q) => q.params)).toContain('userB');
    expect(unverified.dcLinkLookups.flatMap((q) => q.params)).not.toContain('userA_verified');
    expect(unverified.stripeLookups).toHaveLength(0);

    // 2. Verified Bob with null productUserId MUST NOT inherit Alice's thread.linkedProductUserId (111).
    const verifiedBob = await runDiscordScenario({
      productUserId: null,
      email: 'bob@acme.test',
    });
    expect(verifiedBob.out.statusCode).toBe(200);
    expect(verifiedBob.out.body.discord_user_id).toBe('userB');
    expect(verifiedBob.out.body.discord_verified).toBe(true);
    expect(verifiedBob.out.body.counterparty_email).toBe('bob@acme.test');
    expect(verifiedBob.out.body.product_user_id).toBeNull();
    const stripeParams = verifiedBob.stripeLookups.flatMap((q) => q.params);
    expect(stripeParams).toContain('bob@acme.test');
    expect(stripeParams).not.toContain('alice@acme.test');
    expect(stripeParams).not.toContain(111);
  });
});
