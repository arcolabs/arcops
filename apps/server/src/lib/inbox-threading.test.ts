import { describe, expect, test } from 'bun:test';

import {
  canSubjectFallbackMatchThread,
  isGenericEmailSubject,
  isSpamThread,
  threadHasExternalParticipant,
} from './inbox-threading';

describe('inbox thread fallback matching', () => {
  test('matches the same external sender case-insensitively', () => {
    expect(
      threadHasExternalParticipant(
        ['support@example.com', 'Customer@External.test'],
        'customer@external.test',
      ),
    ).toBe(true);
  });

  test('does not treat the shared support address as customer overlap', () => {
    expect(
      threadHasExternalParticipant(
        ['support@example.com', 'first@external.test'],
        'second@external.test',
      ),
    ).toBe(false);
  });

  test('identifies generic email subjects that must skip headerless fallback matching', () => {
    for (const subject of [
      'hi',
      'Hello!',
      'hey',
      'help',
      'Support?',
      'question',
      'inquiry',
      'issue',
      'problem',
      'test',
      'feedback',
      'billing',
      'invoice',
      'urgent',
      '你好',
      '咨询',
      '问题？',
      '帮助',
    ]) {
      expect(isGenericEmailSubject(subject)).toBe(true);
    }

    for (const subject of ['', 'api key billing question', 'invoice #4021 failed', 'login issue']) {
      expect(isGenericEmailSubject(subject)).toBe(false);
    }
  });

  test('blocks spam threads and enforces 14-day window on closed threads for subject fallback', () => {
    const now = new Date('2026-12-26T12:00:00.000Z');
    const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

    expect(isSpamThread({ status: 'spam', classification: null })).toBe(true);
    expect(isSpamThread({ status: 'open', classification: 'spam' })).toBe(true);
    expect(isSpamThread({ status: 'closed', classification: 'support' })).toBe(false);

    expect(
      canSubjectFallbackMatchThread(
        { status: 'spam', classification: null, lastMessageAt: daysAgo(1) },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        { status: 'open', classification: 'spam', lastMessageAt: daysAgo(1) },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        { status: 'closed', classification: null, lastMessageAt: daysAgo(13) },
        now,
      ),
    ).toBe(true);
    expect(
      canSubjectFallbackMatchThread(
        { status: 'closed', classification: null, lastMessageAt: daysAgo(15) },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        { status: 'waiting', classification: null, lastMessageAt: daysAgo(20) },
        now,
      ),
    ).toBe(true);
  });

  test('never merges inbound emails into web_widget, non-email, guest, or unverified threads', () => {
    const now = new Date('2026-12-26T12:00:00.000Z');
    const recent = new Date(now.getTime() - 60_000);

    expect(
      canSubjectFallbackMatchThread(
        {
          channel: 'web_widget',
          status: 'open',
          classification: null,
          lastMessageAt: recent,
        },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        {
          channel: 'discord',
          status: 'open',
          classification: null,
          lastMessageAt: recent,
        },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        {
          channel: 'email',
          channelContextJson: { guest: true },
          status: 'open',
          classification: null,
          lastMessageAt: recent,
        },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        {
          channel: 'email',
          channelContextJson: { email_verified: false },
          status: 'open',
          classification: null,
          lastMessageAt: recent,
        },
        now,
      ),
    ).toBe(false);
    expect(
      canSubjectFallbackMatchThread(
        {
          channel: 'email',
          channelContextJson: null,
          status: 'open',
          classification: null,
          lastMessageAt: recent,
        },
        now,
      ),
    ).toBe(true);
  });
});
