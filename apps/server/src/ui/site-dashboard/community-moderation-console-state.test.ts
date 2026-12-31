import { describe, expect, test } from 'bun:test';

import {
  filterModerationActions,
  filterModerationOverrides,
  isActionRevertableMute,
  mergeModerationActions,
  mergeModerationOverrides,
} from './community-moderation-console-state';

describe('community-moderation-console-state', () => {
  test('merges Telegram and Discord actions sorted by createdAt desc and id desc', () => {
    const merged = mergeModerationActions({
      telegram: [
        {
          siteId: 1,
          siteName: 'ExampleApp',
          siteDomain: 'partner.example.com',
          items: [
            {
              id: 5,
              org_id: 'org-1',
              site_id: 1,
              bot_id: 10,
              chat_id: -1001,
              tg_user_id: 111,
              tg_username: 'alice',
              thread_id: 42,
              kind: 'competitor_spam',
              action: 'delete_and_restrict_24h',
              status: 'applied',
              deleted_message_ids: [1, 2],
              notice_message_id: null,
              notice_delete_after: null,
              notice_deleted_at: null,
              decision_intent: 'competitor_poaching',
              decision_confidence: 0.97,
              reason: 'spam link',
              actor_email: null,
              reverted_at: null,
              reverted_by_email: null,
              created_at: '2026-12-26T10:00:00.000Z',
            },
          ],
        },
      ],
      discord: [
        {
          siteId: 2,
          siteName: 'PiAPI',
          siteDomain: 'piapi.ai',
          items: [
            {
              id: 9,
              org_id: 'org-1',
              site_id: 2,
              bot_id: 20,
              guild_id: '9001',
              channel_id: '8001',
              thread_id_external: null,
              discord_user_id: '777',
              discord_username: 'spammer_bob',
              inbox_thread_id: null,
              kind: 'guard_only_thread',
              action: 'delete_thread_and_timeout_24h',
              status: 'applied',
              deleted_message_ids: ['m1'],
              notice_channel_id: null,
              notice_message_id: null,
              notice_delete_after: null,
              notice_deleted_at: null,
              decision_intent: 'spam_ad',
              decision_confidence: 0.98,
              reason: 'ad thread in #please_read',
              actor_email: null,
              reverted_at: null,
              reverted_by_email: null,
              created_at: '2026-12-26T11:00:00.000Z',
            },
          ],
        },
      ],
    });

    expect(merged.map((r) => r.key)).toEqual(['dc-2-9', 'tg-1-5']);
    expect(merged[0]?.deletedCount).toBe(1);
    expect(merged[1]?.deletedCount).toBe(2);

    expect(
      filterModerationActions(merged, { channel: 'telegram', kind: 'all', search: '' }).map(
        (r) => r.key,
      ),
    ).toEqual(['tg-1-5']);
    expect(
      filterModerationActions(merged, {
        channel: 'all',
        kind: 'guard_only_thread',
        search: 'bob',
      }).map((r) => r.key),
    ).toEqual(['dc-2-9']);
    expect(filterModerationActions(merged, { channel: 'email', kind: 'all', search: '' })).toEqual(
      [],
    );
  });

  test('identifies revertable mute/timeout actions accurately', () => {
    expect(
      isActionRevertableMute({
        platform: 'telegram',
        action: 'delete_and_restrict_24h',
        status: 'applied',
      }),
    ).toBe(true);
    expect(
      isActionRevertableMute({
        platform: 'telegram',
        action: 'delete_and_restrict_24h',
        status: 'reverted',
      }),
    ).toBe(false);
    expect(
      isActionRevertableMute({
        platform: 'discord',
        action: 'delete_and_timeout_24h',
        status: 'applied',
      }),
    ).toBe(true);
    expect(
      isActionRevertableMute({
        platform: 'discord',
        action: 'delete_thread_and_timeout_24h',
        status: 'applied',
      }),
    ).toBe(false);
    expect(
      isActionRevertableMute({
        platform: 'discord',
        action: 'delete_pii_notice',
        status: 'applied',
      }),
    ).toBe(false);
  });

  test('merges and filters overrides cleanly', () => {
    const merged = mergeModerationOverrides({
      telegram: [
        {
          siteId: 1,
          siteName: 'ExampleApp',
          siteDomain: 'partner.example.com',
          items: [
            {
              id: 1,
              org_id: 'org-1',
              site_id: 1,
              tg_user_id: 111,
              tg_username: 'vip_user',
              override: 'trusted',
              reason: 'paid customer',
              created_by_email: 'kai@arcops.cc',
              created_at: '2026-12-26T09:00:00.000Z',
              updated_at: '2026-12-26T09:30:00.000Z',
            },
          ],
        },
      ],
      discord: [
        {
          siteId: 2,
          siteName: 'PiAPI',
          siteDomain: 'piapi.ai',
          items: [
            {
              id: 2,
              org_id: 'org-1',
              site_id: 2,
              discord_user_id: '999',
              discord_username: 'bad_actor',
              override: 'blocked',
              reason: 'banned',
              created_by_email: 'kai@arcops.cc',
              created_at: '2026-12-26T10:00:00.000Z',
              updated_at: '2026-12-26T10:30:00.000Z',
            },
          ],
        },
      ],
    });
    expect(merged.map((r) => r.key)).toEqual(['dc-ov-2-2', 'tg-ov-1-1']);
    expect(
      filterModerationOverrides(merged, { channel: 'all', search: 'vip' }).map((r) => r.key),
    ).toEqual(['tg-ov-1-1']);
    expect(
      filterModerationOverrides(merged, { channel: 'discord', search: '' }).map((r) => r.key),
    ).toEqual(['dc-ov-2-2']);
  });
});
