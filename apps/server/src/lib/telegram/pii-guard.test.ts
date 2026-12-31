import { describe, expect, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import {
  buildPiiRedirectNotice,
  handlePublicGroupPiiRedaction,
  scanPublicGroupPii,
} from './pii-guard';

function makeMockDb() {
  const actions: Array<Record<string, any>> = [];
  let nextId = 1;
  const db: any = {
    actions,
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
        limit() {
          return chain;
        },
        then(resolve: (rows: any[]) => unknown) {
          if (table === 'telegram_moderation_actions') {
            const hasNotice = actions.filter(
              (a) => a.kind === 'pii_redaction' && a.noticeMessageId != null,
            );
            return Promise.resolve(hasNotice.slice(0, 1)).then(resolve);
          }
          return Promise.resolve([]).then(resolve);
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
        returning() {
          const row = { id: nextId++, ...vals };
          if (table === 'telegram_moderation_actions') actions.push(row);
          return Promise.resolve([row]);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('public-group PII guard', () => {
  test('allows ordinary pricing/credit questions and site-owned support emails', () => {
    for (const safeText of [
      'How many images can I generate for $10?',
      'Does the starter pack include 100 credits or 500 credits?',
      'Is 50 RMB / 1000 credits still available?',
      'Please email support@partner.example.com for enterprise pricing.',
    ]) {
      const res = scanPublicGroupPii(safeText, {
        siteDomain: 'partner.example.com',
        allowedSupportEmails: ['support@partner.example.com'],
      });
      expect(res.matched).toBe(false);
      expect(res.flags).toEqual([]);
      expect(res.redactedText).toBe(safeText);
    }
  });

  test('detects and redacts secrets, non-site emails, phones, order IDs, tx hashes, and wallets', () => {
    const sample = [
      'key sk_live_1234567890abcdef',
      'email alice@gmail.com',
      'phone +1 415-555-0199',
      'order #ORD-987654321',
      'tx 0x' + 'a'.repeat(64),
      'wallet 0x' + 'b'.repeat(40),
    ].join(' | ');

    const res = scanPublicGroupPii(sample, { siteDomain: 'partner.example.com' });
    expect(res.matched).toBe(true);
    expect(res.flags).toContain('secret_pattern');
    expect(res.flags).toContain('email_address_in_public_group');
    expect(res.flags).toContain('phone_number_in_public_group');
    expect(res.flags).toContain('order_id_in_public_group');
    expect(res.flags).toContain('tx_hash_in_public_group');
    expect(res.flags).toContain('wallet_address_in_public_group');
    expect(res.redactedText).not.toContain('sk_live_1234567890abcdef');
    expect(res.redactedText).not.toContain('alice@gmail.com');
    expect(res.redactedText).not.toContain('415-555-0199');
    expect(res.redactedText).not.toContain('ORD-987654321');
    expect(res.redactedText).not.toContain('a'.repeat(64));
    expect(res.redactedText).not.toContain('b'.repeat(40));
  });

  test('builds language-matched ZH and EN polite DM redirect notices mentioning @bot_username', () => {
    const zh = buildPiiRedirectNotice({
      text: '我的订单号是 ORD-123456',
      botUsername: '@exampleapp_support_bot',
      noticeTtlSecs: 60,
    });
    expect(zh).toContain('@exampleapp_support_bot');
    expect(zh).toContain('60 秒');

    const en = buildPiiRedirectNotice({
      text: 'My email is bob@example.com',
      botUsername: 'exampleapp_support_bot',
      noticeTtlSecs: 60,
    });
    expect(en).toContain('DM @exampleapp_support_bot');
    expect(en).toContain('60s');
  });

  test('deletes original message, sends notice with DB notice_delete_after, and enforces 2-min cooldown', async () => {
    const db = makeMockDb();
    const deleted: Array<{ chatId: number | string; messageId: number }> = [];
    const sent: Array<{ chatId: number | string; text: string }> = [];
    const emitted: Array<{ type: string; data: Record<string, unknown> }> = [];
    const now = new Date('2026-12-26T12:00:00.000Z');

    const first = await handlePublicGroupPiiRedaction({
      db,
      orgId: 'org-1',
      siteId: 10,
      botId: 3,
      botUsername: 'arc_support_bot',
      token: 'tok',
      chatId: -100123,
      topicId: 7,
      messageId: 501,
      tgUserId: 9001,
      tgUsername: 'alice',
      text: 'My email is alice@gmail.com',
      siteDomain: 'arcops.cc',
      now,
      deleteMessageFn: async (_t, input) => {
        deleted.push(input);
        return true;
      },
      sendMessageFn: async (_t, input) => {
        sent.push({ chatId: input.chatId, text: input.text });
        return { message_id: 777, chat: { id: -100123, type: 'supergroup' }, date: 1700000000 };
      },
      emitEventFn: async (_siteId, type, data) => {
        emitted.push({ type, data });
        return null;
      },
    });

    expect(first.matched).toBe(true);
    expect(first.deleted).toBe(true);
    expect(first.noticeSent).toBe(true);
    expect(first.noticeMessageId).toBe(777);
    expect(first.cooldownSkipped).toBe(false);
    expect(deleted).toEqual([{ chatId: -100123, messageId: 501 }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('@arc_support_bot');
    expect(db.actions[0]?.noticeDeleteAfter?.toISOString()).toBe('2026-12-26T12:01:00.000Z');
    expect(emitted[0]?.type).toBe('inbox.telegram.moderation');

    // Second message within 2 min cooldown: still deletes original message, skips notice spam.
    const second = await handlePublicGroupPiiRedaction({
      db,
      orgId: 'org-1',
      siteId: 10,
      botId: 3,
      botUsername: 'arc_support_bot',
      token: 'tok',
      chatId: -100123,
      topicId: 7,
      messageId: 502,
      tgUserId: 9001,
      tgUsername: 'alice',
      text: 'Also my order #ORD-555555',
      siteDomain: 'arcops.cc',
      now: new Date(now.getTime() + 30_000),
      deleteMessageFn: async (_t, input) => {
        deleted.push(input);
        return true;
      },
      sendMessageFn: async (_t, input) => {
        sent.push({ chatId: input.chatId, text: input.text });
        return { message_id: 778, chat: { id: -100123, type: 'supergroup' }, date: 1700000030 };
      },
      emitEventFn: async () => null,
    });

    expect(second.deleted).toBe(true);
    expect(second.noticeSent).toBe(false);
    expect(second.cooldownSkipped).toBe(true);
    expect(sent).toHaveLength(1);
    expect(deleted).toHaveLength(2);
  });
});
