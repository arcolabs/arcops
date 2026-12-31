import type { DiscordChannel, DiscordMessage } from '@/lib/discord/client';
import { isLowSignalTgGreeting, isTrivialTgAck } from '@/lib/telegram/ingest-rules';

// Discord channel type constants (API v10)
export const DISCORD_CHANNEL_ANNOUNCEMENT_THREAD = 10;
export const DISCORD_CHANNEL_PUBLIC_THREAD = 11;
export const DISCORD_CHANNEL_PRIVATE_THREAD = 12;
export const DISCORD_CHANNEL_GUILD_FORUM = 15;

export type DiscordRouteMode = 'ticket' | 'thread' | 'public_flat' | 'guard_only' | 'ignore';

export interface DiscordBotPolicyConfig {
  botUserId: string;
  guildId: string;
  ticketCategoryIds: readonly string[];
  forumChannelIds: readonly string[];
  publicChannelIds: readonly string[];
  guardOnlyChannelIds: readonly string[];
  ticketPanelChannelId?: string | null;
  staffRoleIds: readonly string[];
  trustedRoleIds: readonly string[];
  adminDiscordUserIds: readonly string[];
}

export interface DiscordChannelRoute {
  mode: DiscordRouteMode;
  visibility: 'private' | 'public_group';
  conversationKey: string | null;
  channelId: string;
  parentChannelId: string | null;
  threadId: string | null;
  isThread: boolean;
  channelName: string | null;
  threadTitle: string | null;
}

export interface DiscordMediaAttachmentMeta {
  kind: 'image' | 'video' | 'audio' | 'file';
  tag: string;
  id: string;
  fileName: string | null;
  mimeType: string | null;
  fileSize: number | null;
  url: string | null;
  width: number | null;
  height: number | null;
}

export interface DiscordQuotedContextMeta {
  replyToMessageId: string;
  senderId: string | null;
  senderUsername: string | null;
  senderName: string | null;
  excerpt: string;
}

export type DiscordClassifiedMessage =
  | {
      kind: 'ignore';
      messageId: string;
      reason:
        | 'bot_author'
        | 'webhook_author'
        | 'system_message'
        | 'wrong_guild'
        | 'channel_unconfigured'
        | 'empty_message'
        | 'trivial_ack';
    }
  | {
      kind: 'guard_only';
      messageId: string;
      guildId: string;
      channelId: string;
      parentChannelId: string | null;
      threadId: string | null;
      isThread: boolean;
      channelName: string | null;
      threadTitle: string | null;
      authorId: string;
      authorUsername: string | null;
      authorDisplayName: string | null;
      isStaff: boolean;
      isTrustedRole: boolean;
      effectiveText: string;
      attachments: DiscordMediaAttachmentMeta[];
      replyToMessageId: string | null;
      quotedContext: DiscordQuotedContextMeta | null;
      eventDate: Date;
    }
  | {
      kind: 'staff_takeover';
      messageId: string;
      guildId: string;
      routeMode: 'ticket' | 'thread' | 'public_flat';
      conversationKey: string | null;
      channelId: string;
      parentChannelId: string | null;
      threadId: string | null;
      staffUserId: string;
      staffUsername: string | null;
      staffDisplayName: string | null;
      text: string;
      replyToMessageId: string | null;
      eventDate: Date;
    }
  | {
      kind: 'inbound';
      messageId: string;
      guildId: string;
      routeMode: 'ticket' | 'thread' | 'public_flat';
      visibility: 'private' | 'public_group';
      conversationKey: string;
      channelId: string;
      parentChannelId: string | null;
      threadId: string | null;
      isThread: boolean;
      channelName: string | null;
      threadTitle: string | null;
      discordUserId: string;
      discordUsername: string | null;
      senderDisplayName: string | null;
      isTrustedRole: boolean;
      replyToMessageId: string | null;
      quotedContext: DiscordQuotedContextMeta | null;
      effectiveText: string;
      attachments: DiscordMediaAttachmentMeta[];
      eventDate: Date;
    };

export function isDiscordThreadType(channelType: number | undefined): boolean {
  return (
    channelType === DISCORD_CHANNEL_ANNOUNCEMENT_THREAD ||
    channelType === DISCORD_CHANNEL_PUBLIC_THREAD ||
    channelType === DISCORD_CHANNEL_PRIVATE_THREAD
  );
}

/** Determine the 4-mode routing policy for a Discord channel or thread. */
export function resolveDiscordChannelRoute(
  channel: DiscordChannel,
  policy: DiscordBotPolicyConfig,
  opts: { authorId?: string | null; parentChannel?: DiscordChannel | null } = {},
): DiscordChannelRoute {
  const isThread = isDiscordThreadType(channel.type);
  const parentId = channel.parent_id ?? null;
  const grandParentId = opts.parentChannel?.parent_id ?? null;
  const channelName = isThread
    ? (opts.parentChannel?.name ?? channel.name ?? null)
    : (channel.name ?? null);
  const threadTitle = isThread ? (channel.name ?? null) : null;

  const base = {
    channelId: channel.id,
    parentChannelId: parentId,
    threadId: isThread ? channel.id : null,
    isThread,
    channelName,
    threadTitle,
  };

  if (isThread) {
    const isTicketPanelPrivateThread =
      channel.type === DISCORD_CHANNEL_PRIVATE_THREAD &&
      parentId !== null &&
      typeof policy.ticketPanelChannelId === 'string' &&
      policy.ticketPanelChannelId.length > 0 &&
      parentId === policy.ticketPanelChannelId;

    if (
      isTicketPanelPrivateThread ||
      (parentId && policy.ticketCategoryIds.includes(parentId)) ||
      (channel.type === DISCORD_CHANNEL_PRIVATE_THREAD &&
        grandParentId !== null &&
        policy.ticketCategoryIds.includes(grandParentId))
    ) {
      return {
        ...base,
        mode: 'ticket',
        visibility: 'private',
        conversationKey: `dc:ticket:${channel.id}`,
      };
    }
    if (
      parentId &&
      (policy.forumChannelIds.includes(parentId) || policy.publicChannelIds.includes(parentId))
    ) {
      return {
        ...base,
        mode: 'thread',
        visibility: 'public_group',
        conversationKey: `dc:thread:${channel.id}`,
      };
    }
    if (
      parentId &&
      (policy.guardOnlyChannelIds.includes(parentId) ||
        (grandParentId !== null && policy.guardOnlyChannelIds.includes(grandParentId)))
    ) {
      return {
        ...base,
        mode: 'guard_only',
        visibility: 'public_group',
        conversationKey: null,
      };
    }
    return {
      ...base,
      mode: 'ignore',
      visibility: 'public_group',
      conversationKey: null,
    };
  }

  if (parentId && policy.ticketCategoryIds.includes(parentId)) {
    return {
      ...base,
      mode: 'ticket',
      visibility: 'private',
      conversationKey: `dc:ticket:${channel.id}`,
    };
  }
  if (policy.publicChannelIds.includes(channel.id)) {
    const authorId = opts.authorId?.trim() || 'unknown';
    return {
      ...base,
      mode: 'public_flat',
      visibility: 'public_group',
      conversationKey: `dc:ch:${channel.id}:${authorId}`,
    };
  }
  if (
    policy.guardOnlyChannelIds.includes(channel.id) ||
    (parentId && policy.guardOnlyChannelIds.includes(parentId))
  ) {
    return {
      ...base,
      mode: 'guard_only',
      visibility: 'public_group',
      conversationKey: null,
    };
  }

  return {
    ...base,
    mode: 'ignore',
    visibility: 'public_group',
    conversationKey: null,
  };
}

export function extractDiscordAttachments(msg: DiscordMessage): DiscordMediaAttachmentMeta[] {
  if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) return [];
  return msg.attachments.map((att) => {
    const mime = att.content_type?.toLowerCase() ?? '';
    const kind: DiscordMediaAttachmentMeta['kind'] = mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'file';
    const tag =
      kind === 'image'
        ? '[Image attached]'
        : kind === 'video'
          ? '[Video attached]'
          : kind === 'audio'
            ? '[Audio attached]'
            : `[File attached${att.filename ? `: ${att.filename}` : ''}]`;
    return {
      kind,
      tag,
      id: att.id,
      fileName: att.filename ?? null,
      mimeType: att.content_type ?? null,
      fileSize: typeof att.size === 'number' ? att.size : null,
      url: att.url ?? null,
      width: att.width ?? null,
      height: att.height ?? null,
    };
  });
}

export function extractDiscordEffectiveText(
  msg: DiscordMessage,
  attachments: readonly DiscordMediaAttachmentMeta[] = extractDiscordAttachments(msg),
): string {
  const raw = typeof msg.content === 'string' ? msg.content.trim() : '';
  const tags = attachments.map((a) => a.tag);
  if (raw) {
    return tags.length > 0 ? `${raw}\n${tags.join('\n')}` : raw;
  }
  return tags.join('\n');
}

export function extractDiscordQuotedContext(msg: DiscordMessage): DiscordQuotedContextMeta | null {
  const refId = msg.message_reference?.message_id ?? msg.referenced_message?.id ?? null;
  if (!refId) return null;
  const parent = msg.referenced_message;
  const excerpt = parent
    ? extractDiscordEffectiveText(parent).replace(/\s+/g, ' ').trim().slice(0, 280)
    : '';
  return {
    replyToMessageId: refId,
    senderId: parent?.author?.id ?? null,
    senderUsername: parent?.author?.username ?? null,
    senderName: parent?.author?.global_name ?? parent?.author?.username ?? null,
    excerpt,
  };
}

export function isDiscordStaff(
  authorId: string,
  memberRoles: readonly string[],
  policy: DiscordBotPolicyConfig,
): boolean {
  if (policy.adminDiscordUserIds.includes(authorId)) return true;
  return memberRoles.some((r) => policy.staffRoleIds.includes(r));
}

export function isDiscordTrustedRole(
  memberRoles: readonly string[],
  policy: DiscordBotPolicyConfig,
): boolean {
  return memberRoles.some((r) => policy.trustedRoleIds.includes(r));
}

export { isLowSignalTgGreeting, isTrivialTgAck };

/** Compare two Discord snowflake IDs safely using BigInt (avoids JS float truncation). */
export function compareSnowflakes(a: string, b: string): number {
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  } catch {
    return a.localeCompare(b);
  }
}

export function classifyDiscordMessage(
  msg: DiscordMessage,
  channel: DiscordChannel,
  policy: DiscordBotPolicyConfig,
  opts: { parentChannel?: DiscordChannel | null; now?: Date } = {},
): DiscordClassifiedMessage {
  const messageId = msg.id;
  if (msg.webhook_id) {
    return { kind: 'ignore', messageId, reason: 'webhook_author' };
  }
  if (!msg.author || msg.author.bot === true) {
    return { kind: 'ignore', messageId, reason: 'bot_author' };
  }
  // Only process DEFAULT (0) and REPLY (19) user messages.
  if (msg.type !== undefined && msg.type !== 0 && msg.type !== 19) {
    return { kind: 'ignore', messageId, reason: 'system_message' };
  }
  const guildId = msg.guild_id ?? channel.guild_id ?? '';
  if (!guildId || guildId !== policy.guildId) {
    return { kind: 'ignore', messageId, reason: 'wrong_guild' };
  }

  const authorId = msg.author.id;
  const route = resolveDiscordChannelRoute(channel, policy, {
    authorId,
    parentChannel: opts.parentChannel,
  });
  if (route.mode === 'ignore') {
    return { kind: 'ignore', messageId, reason: 'channel_unconfigured' };
  }

  const memberRoles = Array.isArray(msg.member?.roles) ? msg.member.roles : [];
  const staff = isDiscordStaff(authorId, memberRoles, policy);
  const trustedRole = isDiscordTrustedRole(memberRoles, policy);
  const attachments = extractDiscordAttachments(msg);
  const effectiveText = extractDiscordEffectiveText(msg, attachments);
  const quotedContext = extractDiscordQuotedContext(msg);
  const replyToMessageId = quotedContext?.replyToMessageId ?? null;
  const parsedTs = msg.timestamp ? new Date(msg.timestamp) : null;
  const eventDate =
    parsedTs && Number.isFinite(parsedTs.getTime()) ? parsedTs : (opts.now ?? new Date());
  const authorUsername = msg.author.username || null;
  const authorDisplayName = msg.member?.nick || msg.author.global_name || authorUsername || null;

  if (route.mode === 'guard_only') {
    return {
      kind: 'guard_only',
      messageId,
      guildId,
      channelId: route.channelId,
      parentChannelId: route.parentChannelId,
      threadId: route.threadId,
      isThread: route.isThread,
      channelName: route.channelName,
      threadTitle: route.threadTitle,
      authorId,
      authorUsername,
      authorDisplayName,
      isStaff: staff,
      isTrustedRole: trustedRole,
      effectiveText,
      attachments,
      replyToMessageId,
      quotedContext,
      eventDate,
    };
  }

  if (staff) {
    return {
      kind: 'staff_takeover',
      messageId,
      guildId,
      routeMode: route.mode,
      conversationKey: route.mode === 'public_flat' ? null : route.conversationKey,
      channelId: route.channelId,
      parentChannelId: route.parentChannelId,
      threadId: route.threadId,
      staffUserId: authorId,
      staffUsername: authorUsername,
      staffDisplayName: authorDisplayName,
      text: effectiveText,
      replyToMessageId,
      eventDate,
    };
  }

  if (!effectiveText) {
    return { kind: 'ignore', messageId, reason: 'empty_message' };
  }

  if (
    route.visibility === 'public_group' &&
    attachments.length === 0 &&
    isTrivialTgAck(effectiveText)
  ) {
    return { kind: 'ignore', messageId, reason: 'trivial_ack' };
  }

  return {
    kind: 'inbound',
    messageId,
    guildId,
    routeMode: route.mode,
    visibility: route.visibility,
    conversationKey: route.conversationKey!,
    channelId: route.channelId,
    parentChannelId: route.parentChannelId,
    threadId: route.threadId,
    isThread: route.isThread,
    channelName: route.channelName,
    threadTitle: route.threadTitle,
    discordUserId: authorId,
    discordUsername: authorUsername,
    senderDisplayName: authorDisplayName,
    isTrustedRole: trustedRole,
    replyToMessageId,
    quotedContext,
    effectiveText,
    attachments,
    eventDate,
  };
}
