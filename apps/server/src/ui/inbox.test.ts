import { describe, expect, test } from 'bun:test';

import { parseRequestedDraftId, resolveRequestedDraftState } from '@/lib/requested-draft';
import {
  canMarkAllReadInScope,
  channelBadgeLabel,
  discordModerationActionLabel,
  discordModerationKindLabel,
  discordThreadKindLabel,
  draftApprovalLabel,
  findLatestRevertableDiscordTimeoutActionId,
  findLatestRevertableRestrictActionId,
  formatDiscordChannelLabel,
  formatDiscordModerationActionReceipt,
  formatModerationActionReceipt,
  formatTelegramHandle,
  inboxQueueUrl,
  isPublicGroupDraftSafetyBlocked,
  isThreadUnread,
  markAllReadTargetSiteId,
  readJson,
  statusLabel,
  telegramModerationActionLabel,
  telegramModerationKindLabel,
  threadHasPendingDraft,
  threadParticipants,
  threadStatusBadges,
  truncateModerationSnippet,
  type InboxThread,
} from './inbox';
import { inboxChannelParam } from './site-dashboard/inbox-params';

const thread: InboxThread = {
  id: 8,
  site_id: 3,
  subject: 'Question',
  participant_emails: ['person@example.com', 'support@example.com'],
  status: 'open',
  snoozed_until: null,
  last_message_at: '2026-07-29T12:00:00.000Z',
  assignee_email: null,
  unread_for_ops: true,
  created_at: '2026-07-29T12:00:00.000Z',
};

describe('inboxQueueUrl', () => {
  test('encodes filters and strips search whitespace', () => {
    expect(
      inboxQueueUrl(3, {
        status: 'open',
        unread: true,
        search: '  billing & refund  ',
        cursor: 'next/page',
      }),
    ).toBe(
      '/api/inbox/threads?limit=50&site=3&status=open&unread=true&search=billing+%26+refund&cursor=next%2Fpage',
    );
  });

  test('omits optional all/false/empty filters', () => {
    expect(inboxQueueUrl(undefined, { status: 'all', unread: false, search: ' ' })).toBe(
      '/api/inbox/threads?limit=50',
    );
    expect(
      inboxQueueUrl(undefined, { channel: 'all', status: 'all', unread: false, search: '' }),
    ).toBe('/api/inbox/threads?limit=50');
  });

  test('encodes non-all channel filter', () => {
    expect(inboxQueueUrl(3, { channel: 'telegram', status: 'open', unread: false })).toBe(
      '/api/inbox/threads?limit=50&site=3&channel=telegram&status=open',
    );
    expect(inboxQueueUrl(3, { channel: 'discord', status: 'open', unread: false })).toBe(
      '/api/inbox/threads?limit=50&site=3&channel=discord&status=open',
    );
  });
});

describe('discord inbox UI helpers', () => {
  test('formats discord channel badges, labels, kinds, and participants', () => {
    expect(channelBadgeLabel('discord', 'private')).toBe('Discord Ticket');
    expect(channelBadgeLabel('discord', 'public_group')).toBe('Discord');
    expect(channelBadgeLabel('discord', null)).toBe('Discord');
    expect(inboxChannelParam('discord')).toBe('discord');
    expect(
      formatDiscordChannelLabel({
        channel: 'discord',
        channel_context_json: { channel_name: 'billing-support', is_thread: false },
      }),
    ).toBe('#billing-support');
    expect(
      formatDiscordChannelLabel({
        channel: 'discord',
        channel_context_json: { channel_name: '##video-models' },
      }),
    ).toBe('#video-models');
    expect(
      formatDiscordChannelLabel({
        channel: 'telegram',
        channel_context_json: { channel_name: 'ignored' },
      }),
    ).toBeNull();
    expect(
      discordThreadKindLabel({
        channel: 'discord',
        visibility: 'private',
        channel_context_json: { is_thread: true },
      }),
    ).toBe('Private Ticket');
    expect(
      discordThreadKindLabel({
        channel: 'discord',
        visibility: 'public_group',
        channel_context_json: { is_thread: true },
      }),
    ).toBe('Thread');
    expect(
      discordThreadKindLabel({
        channel: 'discord',
        visibility: 'public_group',
        channel_context_json: { is_thread: false },
      }),
    ).toBeNull();
    expect(
      threadParticipants({
        ...thread,
        channel: 'discord',
        participant_emails: [],
        external_sender_handle: 'alice#1234',
        external_sender_id: '9876543210',
      }),
    ).toBe('alice#1234');
    expect(
      threadParticipants({
        ...thread,
        channel: 'discord',
        participant_emails: [],
        external_sender_handle: null,
        external_sender_id: '9876543210',
      }),
    ).toBe('discord:9876543210');
  });
});

test('telegram & unified inbox helpers format labels and safety blocks cleanly', () => {
  expect(channelBadgeLabel('email', 'private')).toBe('Email');
  expect(channelBadgeLabel('telegram', 'private')).toBe('TG · DM');
  expect(channelBadgeLabel('telegram', 'public_group')).toBe('TG · Public Group');
  expect(formatTelegramHandle('alice', 1001)).toBe('@alice');
  expect(formatTelegramHandle(null, 1001)).toBe('tg:1001');
  expect(threadParticipants({ ...thread, participant_emails: [], tg_username: 'bob' })).toBe(
    '@bob',
  );
  expect(draftApprovalLabel('pending_approval')).toBe('Pending approval');
  expect(
    isPublicGroupDraftSafetyBlocked({ visibility: 'public_group' }, { safety_flags: ['email'] }),
  ).toBe(true);
  expect(
    isPublicGroupDraftSafetyBlocked({ visibility: 'private' }, { safety_flags: ['email'] }),
  ).toBe(false);
});

test('thread display helpers are deterministic', () => {
  expect(threadParticipants(thread)).toBe('person@example.com, support@example.com');
  expect(threadParticipants({ ...thread, participant_emails: [] })).toBe('Unknown sender');
  expect(statusLabel('snoozed')).toBe('Snoozed');
  expect(statusLabel('open')).toBe('Needs reply');
  expect(statusLabel('waiting')).toBe('Waiting on customer');
  expect(statusLabel('closed')).toBe('Resolved');
});

describe('readJson', () => {
  test('returns a successful JSON body', async () => {
    await expect(
      readJson<{ ok: boolean }>(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ).resolves.toEqual({ ok: true });
  });

  test('uses the structured API message for errors', async () => {
    await expect(
      readJson(
        new Response(JSON.stringify({ code: 'reply_failed', message: 'Reply was rejected.' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ).rejects.toThrow('Reply was rejected.');
  });

  test('extracts nested ApiError envelope messages on 413 responses', async () => {
    await expect(
      readJson(
        new Response(
          JSON.stringify({
            error: {
              code: 'payload_too_large',
              message:
                'Email and attachments exceed the provider size limit (5 MB encoded for Cloudflare Email).',
            },
          }),
          {
            status: 413,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      ),
    ).rejects.toThrow(
      'Email and attachments exceed the provider size limit (5 MB encoded for Cloudflare Email).',
    );
  });
});

describe('requested draft resolution helpers', () => {
  test('parses valid positive integer draft IDs only', () => {
    expect(parseRequestedDraftId(42)).toBe(42);
    expect(parseRequestedDraftId('42')).toBe(42);
    expect(parseRequestedDraftId(0)).toBeUndefined();
    expect(parseRequestedDraftId('-3')).toBeUndefined();
    expect(parseRequestedDraftId('abc')).toBeUndefined();
  });

  test('classifies active, sent, rejected, and superseded states', () => {
    expect(
      resolveRequestedDraftState({
        sentAt: '2026-12-09T01:00:00Z',
        approvalStatus: 'approved',
        isActive: false,
      }),
    ).toBe('sent');
    expect(
      resolveRequestedDraftState({ sentAt: null, approvalStatus: 'rejected', isActive: false }),
    ).toBe('rejected');
    expect(
      resolveRequestedDraftState({
        sentAt: null,
        approvalStatus: 'rejected',
        approvedByEmail: 'system:superseded',
        isActive: false,
      }),
    ).toBe('superseded');
    expect(
      resolveRequestedDraftState({
        sentAt: null,
        approvalStatus: 'pending_approval',
        isActive: true,
      }),
    ).toBe('active');
    expect(
      resolveRequestedDraftState({
        sentAt: null,
        approvalStatus: 'pending_approval',
        isActive: false,
      }),
    ).toBe('superseded');
  });
});

describe('telegram moderation UI helpers', () => {
  test('formats moderation action and kind labels cleanly', () => {
    expect(telegramModerationActionLabel('delete_pii_notice')).toBe('PII redacted');
    expect(telegramModerationActionLabel('delete_and_restrict_24h', 'applied', 2)).toBe(
      'Deleted & muted 24h',
    );
    expect(telegramModerationActionLabel('delete_and_restrict_24h', 'applied', 0)).toBe(
      'Muted 24h',
    );
    expect(telegramModerationActionLabel('delete_and_restrict_24h', 'failed')).toBe('Mute failed');
    expect(telegramModerationActionLabel('delete_and_restrict_24h', 'reverted')).toBe(
      'Mute reverted',
    );
    expect(telegramModerationActionLabel('flagged_review')).toBe('Flagged for review');
    expect(telegramModerationActionLabel('manual_delete_mute', 'applied', 1)).toBe(
      'Deleted & muted 24h',
    );
    expect(telegramModerationActionLabel('manual_delete_mute', 'applied', 0)).toBe('Muted 24h');
    expect(telegramModerationActionLabel('manual_delete_mute', 'failed')).toBe('Mute failed');
    expect(telegramModerationActionLabel('manual_ban')).toBe('Banned');
    expect(telegramModerationActionLabel('manual_unmute')).toBe('Unmuted');
    expect(telegramModerationActionLabel('manual_trust')).toBe('Trusted');
    expect(telegramModerationKindLabel('pii_redaction')).toBe('PII');
    expect(telegramModerationKindLabel('competitor_spam')).toBe('Anti-spam');
    expect(telegramModerationKindLabel('manual_action')).toBe('Manual');
    expect(statusLabel('spam')).toBe('Spam');
  });

  test('finds only the latest applied restrict action id matching current chat', () => {
    expect(
      findLatestRevertableRestrictActionId(
        [
          { id: 13, action: 'delete_and_restrict_24h', status: 'applied', chat_id: -2002 },
          { id: 12, action: 'delete_pii_notice', status: 'applied', chat_id: -1001 },
          { id: 11, action: 'delete_and_restrict_24h', status: 'reverted', chat_id: -1001 },
          { id: 10, action: 'manual_delete_mute', status: 'applied', chat_id: -1001 },
          { id: 9, action: 'delete_and_restrict_24h', status: 'applied', chat_id: -1001 },
        ],
        -1001,
      ),
    ).toBe(10);
    expect(
      findLatestRevertableRestrictActionId(
        [
          { id: 13, action: 'delete_and_restrict_24h', status: 'applied', chat_id: -2002 },
          { id: 3, action: 'delete_and_restrict_24h', status: 'failed', chat_id: -1001 },
        ],
        -1001,
      ),
    ).toBeUndefined();
    expect(
      findLatestRevertableRestrictActionId(
        [{ id: 10, action: 'manual_delete_mute', status: 'applied', chat_id: -1001 }],
        null,
      ),
    ).toBeUndefined();
  });

  test('truncates moderation message snippets safely as plain text', () => {
    expect(truncateModerationSnippet('   ')).toBe('(no text)');
    expect(truncateModerationSnippet('hello   world\nagain', 30)).toBe('hello world again');
    expect(truncateModerationSnippet('abcdefghij', 6)).toBe('abcde…');
  });

  test('reports accurate moderation receipts for full and partial delete_and_mute outcomes', () => {
    expect(
      formatModerationActionReceipt('delete_and_mute', {
        action: { deleted_message_ids: [101, 102] },
      }),
    ).toEqual({ text: 'Deleted 2 messages & muted user for 24h.', tone: 'ok' });
    expect(
      formatModerationActionReceipt('delete_and_mute', {
        action: { deleted_message_ids: [] },
        warnings: ['delete_failed:Forbidden'],
      }),
    ).toEqual({ text: 'User muted for 24h (message delete failed).', tone: 'warn' });
    expect(
      formatModerationActionReceipt('delete_and_mute', {
        action: { deleted_message_ids: [] },
      }),
    ).toEqual({ text: 'User muted for 24h (no recent messages deleted).', tone: 'ok' });
  });
});

describe('discord moderation UI helpers', () => {
  test('formats discord moderation action and kind labels truthfully', () => {
    expect(discordModerationActionLabel('delete_pii_notice')).toBe('PII redacted');
    expect(discordModerationActionLabel('delete_and_timeout_24h', 'applied', 3)).toBe(
      'Deleted & timed out 24h',
    );
    expect(discordModerationActionLabel('delete_and_timeout_24h', 'applied', 0)).toBe(
      'Timed out 24h',
    );
    expect(discordModerationActionLabel('delete_and_timeout_24h', 'failed')).toBe('Timeout failed');
    expect(discordModerationActionLabel('delete_thread_and_timeout_24h', 'reverted')).toBe(
      'Timeout reverted',
    );
    expect(discordModerationActionLabel('manual_delete_timeout', 'applied', 1)).toBe(
      'Deleted & timed out 24h',
    );
    expect(discordModerationActionLabel('manual_delete_timeout', 'applied', 0)).toBe(
      'Timed out 24h',
    );
    expect(discordModerationActionLabel('manual_delete_thread')).toBe('Thread deleted');
    expect(discordModerationActionLabel('manual_ban')).toBe('Banned');
    expect(discordModerationActionLabel('manual_unmute')).toBe('Unmuted');
    expect(discordModerationActionLabel('manual_trust')).toBe('Trusted');
    expect(discordModerationActionLabel('flagged_review')).toBe('Flagged for review');
    expect(discordModerationActionLabel('dry_run_would_timeout')).toBe('Dry run: timeout');
    expect(discordModerationKindLabel('pii_redaction')).toBe('PII');
    expect(discordModerationKindLabel('competitor_spam')).toBe('Anti-spam');
    expect(discordModerationKindLabel('guard_only_thread')).toBe('Guard-only thread');
    expect(discordModerationKindLabel('manual_action')).toBe('Manual');
  });

  test('finds only the latest applied timeout action id matching current channel', () => {
    expect(
      findLatestRevertableDiscordTimeoutActionId(
        [
          { id: 25, action: 'delete_and_timeout_24h', status: 'applied', channel_id: 'ch-other' },
          { id: 24, action: 'delete_pii_notice', status: 'applied', channel_id: 'ch-1' },
          {
            id: 23,
            action: 'delete_thread_and_timeout_24h',
            status: 'reverted',
            channel_id: 'ch-1',
          },
          { id: 22, action: 'manual_delete_timeout', status: 'applied', channel_id: 'ch-1' },
          { id: 21, action: 'delete_and_timeout_24h', status: 'applied', channel_id: 'ch-1' },
        ],
        'ch-1',
      ),
    ).toBe(22);
    expect(
      findLatestRevertableDiscordTimeoutActionId(
        [
          {
            id: 25,
            action: 'delete_thread_and_timeout_24h',
            status: 'applied',
            channel_id: 'ch-other',
          },
          { id: 20, action: 'manual_delete_timeout', status: 'failed', channel_id: 'ch-1' },
        ],
        'ch-1',
      ),
    ).toBeUndefined();
    expect(
      findLatestRevertableDiscordTimeoutActionId(
        [{ id: 22, action: 'manual_delete_timeout', status: 'applied', channel_id: 'ch-1' }],
        null,
      ),
    ).toBeUndefined();
  });

  test('reports accurate discord moderation receipts including partial delete warnings', () => {
    expect(
      formatDiscordModerationActionReceipt('delete_and_mute', {
        action: { deleted_message_ids: ['111', '222'] },
      }),
    ).toEqual({ text: 'Deleted 2 messages & timed out user for 24h.', tone: 'ok' });
    expect(
      formatDiscordModerationActionReceipt('delete_and_mute', {
        action: { deleted_message_ids: [] },
        warnings: ['delete_failed:Missing Permissions'],
      }),
    ).toEqual({ text: 'User timed out for 24h (message delete failed).', tone: 'warn' });
    expect(
      formatDiscordModerationActionReceipt('delete_and_mute', {
        action: { deleted_message_ids: [] },
      }),
    ).toEqual({ text: 'User timed out for 24h (no recent messages deleted).', tone: 'ok' });
    expect(formatDiscordModerationActionReceipt('delete_thread')).toEqual({
      text: 'Discord thread deleted.',
      tone: 'ok',
    });
  });
});

describe('read/unread separation UI helpers', () => {
  test('isThreadUnread reflects unread_for_ops only, independent of status or drafts', () => {
    expect(isThreadUnread({ unread_for_ops: true })).toBe(true);
    expect(isThreadUnread({ unread_for_ops: false })).toBe(false);
  });

  test('threadHasPendingDraft ignores closed and spam threads', () => {
    expect(threadHasPendingDraft({ status: 'open', draft_count: 1 })).toBe(true);
    expect(threadHasPendingDraft({ status: 'waiting', draft_count: 2 })).toBe(true);
    expect(threadHasPendingDraft({ status: 'open', draft_count: 0 })).toBe(false);
    expect(threadHasPendingDraft({ status: 'closed', draft_count: 1 })).toBe(false);
    expect(threadHasPendingDraft({ status: 'spam', draft_count: 1 })).toBe(false);
  });

  test('threadStatusBadges separates Open and Pending approval cleanly from unread', () => {
    expect(threadStatusBadges({ status: 'open' }, false)).toEqual([
      { label: 'Open', kind: 'open' },
    ]);
    expect(threadStatusBadges({ status: 'open' }, true)).toEqual([
      { label: 'Open', kind: 'open' },
      { label: 'Pending approval', kind: 'pending_approval' },
    ]);
    expect(threadStatusBadges({ status: 'waiting' }, true)).toEqual([
      { label: 'Waiting', kind: 'waiting' },
      { label: 'Pending approval', kind: 'pending_approval' },
    ]);
    expect(threadStatusBadges({ status: 'snoozed' }, false)).toEqual([
      { label: 'Snoozed', kind: 'snoozed' },
    ]);
    expect(threadStatusBadges({ status: 'closed' }, true)).toEqual([
      { label: 'Closed', kind: 'closed' },
    ]);
    expect(threadStatusBadges({ status: 'spam' }, false)).toEqual([]);
  });

  test('markAllReadTargetSiteId and canMarkAllReadInScope respect site and active filters', () => {
    expect(markAllReadTargetSiteId(7, 'all')).toBe(7);
    expect(markAllReadTargetSiteId(7, 12)).toBe(12);

    expect(
      canMarkAllReadInScope({
        loadedThreads: [
          { site_id: 7, unread_for_ops: false },
          { site_id: 12, unread_for_ops: true },
        ],
        targetSiteId: 7,
        targetSiteUnread: 0,
        status: 'all',
        channel: 'all',
      }),
    ).toBe(false);

    expect(
      canMarkAllReadInScope({
        loadedThreads: [{ site_id: 7, unread_for_ops: false }],
        targetSiteId: 7,
        targetSiteUnread: 3,
        status: 'all',
        channel: 'all',
      }),
    ).toBe(true);

    expect(
      canMarkAllReadInScope({
        loadedThreads: [{ site_id: 7, unread_for_ops: false }],
        targetSiteId: 7,
        targetSiteUnread: 3,
        status: 'all',
        channel: 'discord',
      }),
    ).toBe(false);

    expect(
      canMarkAllReadInScope({
        loadedThreads: [{ site_id: 7, unread_for_ops: true }],
        targetSiteId: 7,
        targetSiteUnread: 0,
        status: 'all',
        channel: 'discord',
        search: 'refund',
      }),
    ).toBe(true);
  });
});
