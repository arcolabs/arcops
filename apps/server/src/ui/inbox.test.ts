import { describe, expect, test } from 'bun:test';

import { parseRequestedDraftId, resolveRequestedDraftState } from '@/lib/requested-draft';
import {
  channelBadgeLabel,
  draftApprovalLabel,
  formatTelegramHandle,
  inboxQueueUrl,
  isPublicGroupDraftSafetyBlocked,
  readJson,
  statusLabel,
  threadParticipants,
  type InboxThread,
} from './inbox';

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
