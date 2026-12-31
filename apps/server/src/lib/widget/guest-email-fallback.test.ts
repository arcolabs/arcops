import { describe, expect, test } from 'bun:test';
import type { EmailProvider, OutboundEmail } from '@/lib/integrations/types';
import {
  buildGuestFallbackHeaders,
  sendOfflineGuestReplyEmail,
  type GuestFallbackThreadLike,
} from './guest-email-fallback';

function makeMockProvider(providerType: 'resend' | 'cloudflare_email' = 'resend') {
  const sent: OutboundEmail[] = [];
  const provider: EmailProvider = {
    provider: providerType,
    async send(msg) {
      sent.push(msg);
      return { messageId: `msg_${sent.length}` };
    },
    async verifyDomain() {
      return { status: 'verified' };
    },
    async parseInboundWebhook() {
      throw new Error('not implemented');
    },
    async doctor() {
      return { status: 'ok', checkedAt: new Date() };
    },
  };
  return { provider, sent };
}

function makeGuestThread(
  overrides: Partial<GuestFallbackThreadLike> = {},
): GuestFallbackThreadLike {
  return {
    id: 42,
    siteId: 7,
    channel: 'web_widget',
    subject: 'Pricing question',
    externalUserId: 'guest:0123456789abcdef0123456789abcdef',
    externalSenderHandle: 'visitor@example.com',
    channelContextJson: {
      widget_id: 10,
      user_email: 'visitor@example.com',
      guest: true,
      email_verified: false,
    },
    ...overrides,
  };
}

describe('offline guest email fallback', () => {
  test('skips when subscriber is online', async () => {
    const mock = makeMockProvider('resend');
    const res = await sendOfflineGuestReplyEmail(
      {
        thread: makeGuestThread(),
        messageId: 101,
        replyBody: 'Hello!',
        siteName: 'ExampleApp',
        siteDomain: 'partner.example.com',
      },
      {
        hasSubscribersFn: () => true,
        loadWidgetThemeFn: async () => ({}),
        resolveOutboundChannelFn: async () => ({
          provider: mock.provider,
          address: 'exampleapp.7@arcops.cc',
          bindingKey: 'platform:arcops_resend:exampleapp.7@arcops.cc',
        }),
      },
    );
    expect(res).toEqual({ sent: false, reason: 'subscriber_online' });
    expect(mock.sent.length).toBe(0);
  });

  test('skips non-guest verified widget threads', async () => {
    const mock = makeMockProvider('resend');
    const res = await sendOfflineGuestReplyEmail(
      {
        thread: makeGuestThread({
          externalUserId: 'user_123',
          channelContextJson: { widget_id: 10, user_email: 'user@example.com' },
        }),
        messageId: 102,
        replyBody: 'Hello!',
        siteName: 'ExampleApp',
        siteDomain: 'partner.example.com',
      },
      {
        hasSubscribersFn: () => false,
        loadWidgetThemeFn: async () => ({}),
        resolveOutboundChannelFn: async () => ({
          provider: mock.provider,
          address: 'exampleapp.7@arcops.cc',
          bindingKey: 'platform:arcops_resend:exampleapp.7@arcops.cc',
        }),
      },
    );
    expect(res).toEqual({ sent: false, reason: 'not_guest_thread' });
    expect(mock.sent.length).toBe(0);
  });

  test('white-label site (hideBranding: true) strictly SKIPS platform:arcops_resend fallback', async () => {
    const mock = makeMockProvider('resend');
    const res = await sendOfflineGuestReplyEmail(
      {
        thread: makeGuestThread(),
        messageId: 103,
        replyBody: 'Your answer is ready.',
        siteName: 'ExampleLoop',
        siteDomain: 'exampleloop.io',
      },
      {
        hasSubscribersFn: () => false,
        loadWidgetThemeFn: async () => ({ hideBranding: true }),
        resolveOutboundChannelFn: async () => ({
          provider: mock.provider,
          address: 'exampleloop.7@arcops.cc',
          bindingKey: 'platform:arcops_resend:exampleloop.7@arcops.cc',
        }),
      },
    );
    expect(res).toEqual({ sent: false, reason: 'white_label_no_custom_sender' });
    expect(mock.sent.length).toBe(0);
  });

  test('non-white-label site falls back to platform:arcops_resend with Reply-To and threading headers', async () => {
    const mock = makeMockProvider('resend');
    const res = await sendOfflineGuestReplyEmail(
      {
        thread: makeGuestThread(),
        messageId: 104,
        replyBody: 'Thanks for reaching out!',
        siteName: 'ExampleApp',
        siteDomain: 'partner.example.com',
      },
      {
        hasSubscribersFn: () => false,
        loadWidgetThemeFn: async () => ({ hideBranding: false }),
        resolveOutboundChannelFn: async () => ({
          provider: mock.provider,
          address: 'exampleapp.7@arcops.cc',
          bindingKey: 'platform:arcops_resend:exampleapp.7@arcops.cc',
        }),
        resolveInboundSupportAddressFn: async () => 'support@partner.example.com',
      },
    );
    expect(res).toMatchObject({
      sent: true,
      mode: 'platform',
      fromAddress: 'exampleapp.7@arcops.cc',
      to: 'visitor@example.com',
    });
    expect(mock.sent.length).toBe(1);
    const mail = mock.sent[0]!;
    expect(mail.from).toBe('exampleapp.7@arcops.cc');
    expect(mail.replyTo).toBe('support@partner.example.com');
    expect(mail.subject).toBe('Re: Pricing question');
    expect(mail.headers?.['Message-ID']).toBe('<ww-msg-104@arcops.cc>');
    expect(mail.headers?.['In-Reply-To']).toBe('<ww-thread-42@arcops.cc>');
    expect(mail.headers?.References).toBe('<ww-thread-42@arcops.cc>');
  });

  test('white-label site WITH custom outbound sender sends from custom domain with zero arcops.cc leak', async () => {
    const mock = makeMockProvider('resend');
    const res = await sendOfflineGuestReplyEmail(
      {
        thread: makeGuestThread(),
        messageId: 105,
        replyBody: 'Custom reply body.',
        siteName: 'ExampleLoop',
        siteDomain: 'exampleloop.io',
      },
      {
        hasSubscribersFn: () => false,
        loadWidgetThemeFn: async () => ({ hideBranding: true }),
        resolveOutboundChannelFn: async () => ({
          provider: mock.provider,
          address: 'support@exampleloop.io',
          bindingKey: 'v2:conn:chan:1',
        }),
        resolveInboundSupportAddressFn: async () => 'help@exampleloop.io',
      },
    );
    expect(res).toMatchObject({
      sent: true,
      mode: 'custom',
      fromAddress: 'support@exampleloop.io',
      to: 'visitor@example.com',
    });
    const mail = mock.sent[0]!;
    expect(mail.from).toBe('support@exampleloop.io');
    expect(mail.replyTo).toBe('help@exampleloop.io');
    expect(mail.text).toBe('Custom reply body.');
    expect(JSON.stringify(mail)).not.toContain('arcops');
  });

  test('omits Message-ID header for cloudflare_email provider', () => {
    const headers = buildGuestFallbackHeaders({
      threadId: 9,
      messageId: 55,
      fromAddress: 'support@example.com',
      provider: 'cloudflare_email',
    });
    expect(headers['Message-ID']).toBeUndefined();
    expect(headers['In-Reply-To']).toBe('<ww-thread-9@example.com>');
    expect(headers.References).toBe('<ww-thread-9@example.com>');
  });

  test('skips when guest email is missing or malformed', async () => {
    const mock = makeMockProvider('resend');
    const res = await sendOfflineGuestReplyEmail(
      {
        thread: makeGuestThread({
          externalSenderHandle: 'guest:0123456789abcdef0123456789abcdef',
          channelContextJson: { guest: true, user_email: 'not-an-email' },
        }),
        messageId: 106,
        replyBody: 'Hello',
        siteName: 'ExampleApp',
        siteDomain: 'partner.example.com',
      },
      {
        hasSubscribersFn: () => false,
        loadWidgetThemeFn: async () => ({}),
        resolveOutboundChannelFn: async () => ({
          provider: mock.provider,
          address: 'exampleapp.7@arcops.cc',
          bindingKey: 'platform:arcops_resend:exampleapp.7@arcops.cc',
        }),
      },
    );
    expect(res).toEqual({ sent: false, reason: 'no_valid_email' });
    expect(mock.sent.length).toBe(0);
  });
});
