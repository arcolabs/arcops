import type { InboxChannelContext, WebWidgetTheme } from '@/db/schema';
import type { EmailProvider } from '@/lib/integrations/types';
import { isGuestExternalUserId, normalizeAndValidateGuestEmail } from './auth';
import { hasActiveWidgetSubscribers } from './bus';

export interface OutboundEmailChannelLike {
  provider: EmailProvider;
  address: string | null;
  bindingKey: string;
}

export interface GuestFallbackThreadLike {
  id: number;
  siteId: number;
  channel: string;
  subject: string | null;
  externalUserId: string | null;
  externalSenderHandle: string | null;
  channelContextJson: InboxChannelContext | null;
}

export type GuestFallbackDecision =
  | {
      action: 'send';
      mode: 'custom' | 'platform';
      channel: OutboundEmailChannelLike;
      fromAddress: string;
      replyTo: string | null;
    }
  | {
      action: 'skip';
      reason:
        | 'not_web_widget'
        | 'not_guest_thread'
        | 'no_valid_email'
        | 'subscriber_online'
        | 'no_outbound_channel'
        | 'white_label_no_custom_sender'
        | 'no_sender_address';
    };

export function isGuestWidgetThread(thread: GuestFallbackThreadLike): boolean {
  return thread.channelContextJson?.guest === true || isGuestExternalUserId(thread.externalUserId);
}

export function resolveGuestFallbackEmail(thread: GuestFallbackThreadLike): string | null {
  return (
    normalizeAndValidateGuestEmail(thread.channelContextJson?.user_email) ??
    normalizeAndValidateGuestEmail(thread.externalSenderHandle)
  );
}

function normalizeBareSiteDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  if (!cleaned || !cleaned.includes('.') || /[\s;,'"/\\]/.test(cleaned)) return null;
  return cleaned;
}

export function isPlatformResendBindingKey(bindingKey: string | null | undefined): boolean {
  return typeof bindingKey === 'string' && bindingKey.startsWith('platform:arcops_resend:');
}

export function extractEmailDomain(address: string | null | undefined): string | null {
  if (!address) return null;
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  return address
    .slice(at + 1)
    .trim()
    .toLowerCase();
}

export function resolveGuestFallbackSenderPolicy(input: {
  channel: OutboundEmailChannelLike | null;
  theme: WebWidgetTheme | null | undefined;
  siteDomain: string | null | undefined;
  inboundSupportAddress?: string | null;
}): GuestFallbackDecision {
  const { channel, theme, siteDomain, inboundSupportAddress } = input;
  const hideBranding = theme?.hideBranding === true;

  if (!channel) {
    return {
      action: 'skip',
      reason: hideBranding ? 'white_label_no_custom_sender' : 'no_outbound_channel',
    };
  }

  const isPlatform = isPlatformResendBindingKey(channel.bindingKey);
  if (isPlatform) {
    // White-label sites (hideBranding === true) MUST NEVER fall back to
    // platform:arcops_resend or leak @arcops.cc in From: headers.
    if (hideBranding) {
      return { action: 'skip', reason: 'white_label_no_custom_sender' };
    }
    const fromAddress = normalizeAndValidateGuestEmail(channel.address);
    if (!fromAddress) {
      return { action: 'skip', reason: 'no_sender_address' };
    }
    const replyTo = normalizeAndValidateGuestEmail(inboundSupportAddress) ?? fromAddress;
    return {
      action: 'send',
      mode: 'platform',
      channel,
      fromAddress,
      replyTo,
    };
  }

  const bareDomain = normalizeBareSiteDomain(siteDomain);
  const fromAddress =
    normalizeAndValidateGuestEmail(channel.address) ??
    (bareDomain ? `support@${bareDomain}` : null);
  if (!fromAddress) {
    return { action: 'skip', reason: 'no_sender_address' };
  }

  const replyTo = normalizeAndValidateGuestEmail(inboundSupportAddress) ?? fromAddress;
  return {
    action: 'send',
    mode: 'custom',
    channel,
    fromAddress,
    replyTo,
  };
}

export function buildGuestFallbackHeaders(input: {
  threadId: number;
  messageId: number;
  fromAddress: string;
  provider: EmailProvider['provider'];
}): Record<string, string> {
  const msgDomain = extractEmailDomain(input.fromAddress) ?? 'localhost';
  const anchor = `<ww-thread-${input.threadId}@${msgDomain}>`;
  const headers: Record<string, string> = {
    'In-Reply-To': anchor,
    References: anchor,
  };
  // Cloudflare Email Service rejects explicit Message-ID headers (returns internal_server).
  if (input.provider !== 'cloudflare_email') {
    headers['Message-ID'] = `<ww-msg-${input.messageId}@${msgDomain}>`;
  }
  return headers;
}

export interface SendOfflineGuestReplyEmailInput {
  thread: GuestFallbackThreadLike;
  messageId: number;
  replyBody: string;
  siteName: string;
  siteDomain: string | null;
}

export interface SendOfflineGuestReplyEmailDeps {
  hasSubscribersFn?: (siteId: number, externalUserId: string) => boolean;
  loadWidgetThemeFn: (siteId: number) => Promise<WebWidgetTheme | null>;
  resolveOutboundChannelFn: (siteId: number) => Promise<OutboundEmailChannelLike | null>;
  resolveInboundSupportAddressFn?: (siteId: number) => Promise<string | null>;
}

export type SendOfflineGuestReplyEmailResult =
  | { sent: true; mode: 'custom' | 'platform'; fromAddress: string; to: string; messageId: string }
  | { sent: false; reason: Extract<GuestFallbackDecision, { action: 'skip' }>['reason'] };

export async function sendOfflineGuestReplyEmail(
  input: SendOfflineGuestReplyEmailInput,
  deps: SendOfflineGuestReplyEmailDeps,
): Promise<SendOfflineGuestReplyEmailResult> {
  const { thread } = input;
  if (thread.channel !== 'web_widget') {
    return { sent: false, reason: 'not_web_widget' };
  }
  if (!isGuestWidgetThread(thread)) {
    return { sent: false, reason: 'not_guest_thread' };
  }

  const recipientEmail = resolveGuestFallbackEmail(thread);
  if (!recipientEmail) {
    return { sent: false, reason: 'no_valid_email' };
  }

  const checkSubscribers = deps.hasSubscribersFn ?? hasActiveWidgetSubscribers;
  if (thread.externalUserId && checkSubscribers(thread.siteId, thread.externalUserId)) {
    return { sent: false, reason: 'subscriber_online' };
  }

  const theme = await deps.loadWidgetThemeFn(thread.siteId);
  const channel = await deps.resolveOutboundChannelFn(thread.siteId);
  const inboundSupportAddress = deps.resolveInboundSupportAddressFn
    ? await deps.resolveInboundSupportAddressFn(thread.siteId)
    : null;

  const decision = resolveGuestFallbackSenderPolicy({
    channel,
    theme,
    siteDomain: input.siteDomain,
    inboundSupportAddress,
  });
  if (decision.action === 'skip') {
    return { sent: false, reason: decision.reason };
  }

  const subjectBase = (thread.subject ?? '').trim();
  const subject = subjectBase
    ? subjectBase.toLowerCase().startsWith('re:')
      ? subjectBase
      : `Re: ${subjectBase}`
    : `Re: ${input.siteName || 'Support'} inquiry`;

  const headers = buildGuestFallbackHeaders({
    threadId: thread.id,
    messageId: input.messageId,
    fromAddress: decision.fromAddress,
    provider: decision.channel.provider.provider,
  });

  const text =
    theme?.hideBranding === true
      ? input.replyBody
      : `${input.replyBody}\n\n---\nReply to this email to continue your conversation with ${input.siteName || 'Support'}.`;

  const result = await decision.channel.provider.send({
    from: decision.fromAddress,
    to: [recipientEmail],
    subject,
    text,
    ...(decision.replyTo ? { replyTo: decision.replyTo } : {}),
    headers,
  });

  return {
    sent: true,
    mode: decision.mode,
    fromAddress: decision.fromAddress,
    to: recipientEmail,
    messageId: result.messageId,
  };
}
