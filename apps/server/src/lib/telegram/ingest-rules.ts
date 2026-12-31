export type TgChatType = 'private' | 'group' | 'supergroup' | 'channel';

export type TgUser = {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
  last_name?: string;
};

export type TgChat = {
  id: number;
  type: TgChatType | string;
  title?: string;
  username?: string;
};

export type TgMediaAttachmentMeta = {
  kind: 'photo' | 'image_file' | 'file' | 'video' | 'voice' | 'audio' | 'sticker';
  tag: string;
  fileId: string | null;
  fileUniqueId: string | null;
  fileName: string | null;
  mimeType: string | null;
  mediaGroupId: string | null;
};

export type TgQuotedContext = {
  replyToMessageId: number;
  fromUserId: number | null;
  fromUsername: string | null;
  fromIsBot: boolean;
  excerpt: string;
};

export type TgMessage = {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TgUser;
  sender_chat?: TgChat;
  chat: TgChat;
  date?: number;
  text?: string;
  caption?: string;
  media_group_id?: string;
  is_automatic_forward?: boolean;
  reply_to_message?: TgMessage & { forum_topic_created?: unknown };
  photo?: Array<{ file_id: string; file_unique_id?: string; width?: number; height?: number }>;
  document?: {
    file_id: string;
    file_unique_id?: string;
    file_name?: string;
    mime_type?: string;
  };
  video?: { file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string };
  voice?: { file_id: string; file_unique_id?: string; mime_type?: string };
  audio?: { file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string };
  sticker?: { file_id: string; file_unique_id?: string; emoji?: string };
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  [key: string]: unknown;
};

export type TgUpdate = {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  [key: string]: unknown;
};

export type TgBotPolicyConfig = {
  botUserId?: number | null;
  allowedChatIds: readonly number[];
  adminTgUserIds: readonly number[];
};

export type TgClassifiedUpdate =
  | {
      kind: 'ignore';
      updateId: number;
      reason:
        | 'unsupported_update_type'
        | 'automatic_forward'
        | 'service_message'
        | 'other_bot'
        | 'chat_not_allowed'
        | 'empty_message'
        | 'empty_start'
        | 'trivial_ack';
    }
  | {
      kind: 'start_greeting';
      updateId: number;
      chatId: number;
      messageId: number;
      tgUserId: number;
      tgUsername: string | null;
      dateSeconds: number | null;
    }
  | {
      kind: 'chat_migrated';
      updateId: number;
      fromChatId: number;
      toChatId: number;
    }
  | {
      kind: 'admin_takeover';
      updateId: number;
      chatId: number;
      topicId: number | null;
      messageId: number;
      adminUserId: number;
      adminUsername: string | null;
      adminDisplayName: string | null;
      isAnonymousAdmin: boolean;
      text: string;
      replyToMessageId: number | null;
      dateSeconds: number | null;
    }
  | {
      kind: 'inbound';
      updateId: number;
      chatId: number;
      topicId: number | null;
      visibility: 'private' | 'public_group';
      messageId: number;
      tgUserId: number;
      tgUsername: string | null;
      senderDisplayName: string | null;
      individualSender: boolean;
      mediaGroupId: string | null;
      replyToMessageId: number | null;
      quotedContext: TgQuotedContext | null;
      effectiveText: string;
      attachment: TgMediaAttachmentMeta | null;
      dateSeconds: number | null;
    };

// Built-in Telegram system sender IDs used when posting anonymously as a group
// or via a linked channel (sender_chat is set alongside from.is_bot = true).
const ANONYMOUS_SENDER_BOT_IDS = new Set([1087968824, 136817688]);

const SERVICE_FIELDS = [
  'new_chat_members',
  'new_chat_participant',
  'left_chat_member',
  'left_chat_participant',
  'new_chat_title',
  'new_chat_photo',
  'delete_chat_photo',
  'group_chat_created',
  'supergroup_chat_created',
  'channel_chat_created',
  'migrate_to_chat_id',
  'migrate_from_chat_id',
  'pinned_message',
  'forum_topic_created',
  'forum_topic_edited',
  'forum_topic_closed',
  'forum_topic_reopened',
  'video_chat_scheduled',
  'video_chat_started',
  'video_chat_ended',
  'video_chat_participants_invited',
  'message_auto_delete_timer_changed',
  'boost_added',
  'write_access_allowed',
] as const;

const ACK_WORDS = new Set([
  'ok',
  'okay',
  'k',
  'kk',
  'thanks',
  'thank',
  'you',
  'thx',
  'ty',
  'tysm',
  'tx',
  'got',
  'it',
  'understood',
  'cool',
  'great',
  'nice',
  'good',
  'yes',
  'yep',
  'yeah',
  'yup',
  'no',
  'nope',
  'sure',
  'np',
  'yw',
  'alright',
  'fine',
  'roger',
  'noted',
  'done',
  'merci',
  'gracias',
  '谢谢',
  '好的',
  '好',
  '收到',
  '明白',
  '嗯',
  '嗯嗯',
  '👍',
  '👍🏻',
  '👍🏼',
  '👌',
  '🙏',
  '❤️',
  '❤',
  '✅',
  '🤝',
  '👏',
  '+1',
]);

/** Extract media tag and metadata from a Telegram message if it carries an attachment. */
export function extractTgMediaInfo(msg: TgMessage): TgMediaAttachmentMeta | null {
  const mediaGroupId =
    typeof msg.media_group_id === 'string' && msg.media_group_id.trim()
      ? msg.media_group_id.trim()
      : null;

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1]!;
    return {
      kind: 'photo',
      tag: '[Photo/screenshot attached]',
      fileId: largest.file_id ?? null,
      fileUniqueId: largest.file_unique_id ?? null,
      fileName: null,
      mimeType: 'image/jpeg',
      mediaGroupId,
    };
  }
  if (msg.document && typeof msg.document === 'object') {
    const mime = typeof msg.document.mime_type === 'string' ? msg.document.mime_type : null;
    const isImage = mime?.toLowerCase().startsWith('image/') ?? false;
    return {
      kind: isImage ? 'image_file' : 'file',
      tag: isImage ? '[Image file attached]' : '[File attached]',
      fileId: msg.document.file_id ?? null,
      fileUniqueId: msg.document.file_unique_id ?? null,
      fileName: msg.document.file_name ?? null,
      mimeType: mime,
      mediaGroupId,
    };
  }
  if (msg.video && typeof msg.video === 'object') {
    return {
      kind: 'video',
      tag: '[Video attached]',
      fileId: msg.video.file_id ?? null,
      fileUniqueId: msg.video.file_unique_id ?? null,
      fileName: msg.video.file_name ?? null,
      mimeType: msg.video.mime_type ?? null,
      mediaGroupId,
    };
  }
  if (msg.voice && typeof msg.voice === 'object') {
    return {
      kind: 'voice',
      tag: '[Voice message attached]',
      fileId: msg.voice.file_id ?? null,
      fileUniqueId: msg.voice.file_unique_id ?? null,
      fileName: null,
      mimeType: msg.voice.mime_type ?? null,
      mediaGroupId,
    };
  }
  if (msg.audio && typeof msg.audio === 'object') {
    return {
      kind: 'audio',
      tag: '[Voice message attached]',
      fileId: msg.audio.file_id ?? null,
      fileUniqueId: msg.audio.file_unique_id ?? null,
      fileName: msg.audio.file_name ?? null,
      mimeType: msg.audio.mime_type ?? null,
      mediaGroupId,
    };
  }
  if (msg.sticker && typeof msg.sticker === 'object') {
    const emoji = typeof msg.sticker.emoji === 'string' ? msg.sticker.emoji.trim() : '';
    return {
      kind: 'sticker',
      tag: emoji ? `[Sticker ${emoji}]` : '[Sticker]',
      fileId: msg.sticker.file_id ?? null,
      fileUniqueId: msg.sticker.file_unique_id ?? null,
      fileName: null,
      mimeType: null,
      mediaGroupId,
    };
  }
  return null;
}

/**
 * Extract readable text for a Telegram message. Pure media/screenshot messages
 * without captions always preserve their media tag across both DM and public
 * group chats so support screenshots are never dropped.
 */
export function extractTgEffectiveText(msg: TgMessage): string {
  const rawText = (
    typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : ''
  ).trim();
  const media = extractTgMediaInfo(msg);
  if (rawText) {
    return media ? `${rawText}\n${media.tag}` : rawText;
  }
  return media ? media.tag : '';
}

/** Return true when a Telegram message carries a service event rather than user content. */
export function isTgServiceMessage(msg: TgMessage): boolean {
  for (const field of SERVICE_FIELDS) {
    if (msg[field] !== undefined) return true;
  }
  return false;
}

const PURE_START_COMMAND_RE = /^\s*\/start(?:@[A-Za-z0-9_]+)?\s*$/i;

const LOW_SIGNAL_GREETING_WORDS = new Set([
  'hi',
  'hello',
  'hey',
  'yo',
  'hola',
  '你好',
  '您好',
  '在吗',
  '在么',
  '有人吗',
]);

const GREETING_STRIP_RE =
  /[\p{P}~～\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}\uFE0F\u200D]/gu;

/** Return true for a pure `/start` or `/start@bot` command without a deep-link payload or extra text. */
export function isPureStartCommand(text: string): boolean {
  return PURE_START_COMMAND_RE.test(text);
}

function isSingleLowSignalGreeting(line: string): boolean {
  const cleaned = line.replace(GREETING_STRIP_RE, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!cleaned) return false;
  return LOW_SIGNAL_GREETING_WORDS.has(cleaned);
}

/**
 * Return true when text consists solely of short standalone greeting words
 * (e.g. "hi", "hello 👋", "你好？", "在吗") with optional punctuation or emojis.
 */
export function isLowSignalTgGreeting(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every(isSingleLowSignalGreeting);
}

/** Return true for short acknowledgment chatter ("ok", "thx", "好的", thumbs-up). */
export function isTrivialTgAck(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const cleaned = trimmed.replace(/[!.,?~。！～\s]+$/g, '');
  if (!cleaned) return true;
  const words = cleaned
    .split(/\s+/)
    .map((w) => w.replace(/^[!.,?~]+|[!.,?~]+$/g, '').toLowerCase())
    .filter(Boolean);
  if (words.length === 0 || words.length > 2) return false;
  return words.every((w) => ACK_WORDS.has(w));
}

/** Extract bounded reply quote context when a Telegram message explicitly replies to another message. */
export function extractTgQuotedContext(msg: TgMessage): TgQuotedContext | null {
  const parent = msg.reply_to_message;
  if (!parent || parent.forum_topic_created !== undefined) return null;
  const replyToMessageId = typeof parent.message_id === 'number' ? parent.message_id : 0;
  if (!Number.isSafeInteger(replyToMessageId) || replyToMessageId <= 0) return null;

  const rawParentText = extractTgEffectiveText(parent);
  const excerpt = rawParentText.replace(/\s+/g, ' ').trim().slice(0, 280);
  return {
    replyToMessageId,
    fromUserId: typeof parent.from?.id === 'number' ? parent.from.id : null,
    fromUsername: typeof parent.from?.username === 'string' ? parent.from.username : null,
    fromIsBot: parent.from?.is_bot === true,
    excerpt,
  };
}

function formatSenderDisplayName(
  user: TgUser | undefined,
  senderChat: TgChat | undefined,
): string | null {
  if (user) {
    if (user.username) return `@${user.username}`;
    const full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
    if (full) return full;
    return `user:${user.id}`;
  }
  if (senderChat) {
    if (senderChat.username) return `@${senderChat.username}`;
    if (senderChat.title) return senderChat.title;
    return `chat:${senderChat.id}`;
  }
  return null;
}

/**
 * Deterministically classify an incoming Telegram Bot API update into an action:
 * ignore noise/bots/service updates, migrate supergroup IDs, detect admin takeover,
 * or emit a normalized inbound customer payload.
 */
export function classifyTelegramUpdate(
  update: TgUpdate,
  policy: TgBotPolicyConfig,
): TgClassifiedUpdate {
  const updateId = update.update_id;
  const msg = update.message;
  if (!msg || !msg.chat || typeof msg.chat.id !== 'number' || typeof msg.message_id !== 'number') {
    return { kind: 'ignore', updateId, reason: 'unsupported_update_type' };
  }

  if (typeof msg.migrate_to_chat_id === 'number' && Number.isSafeInteger(msg.migrate_to_chat_id)) {
    return {
      kind: 'chat_migrated',
      updateId,
      fromChatId: msg.chat.id,
      toChatId: msg.migrate_to_chat_id,
    };
  }

  if (msg.is_automatic_forward === true) {
    return { kind: 'ignore', updateId, reason: 'automatic_forward' };
  }

  if (isTgServiceMessage(msg)) {
    return { kind: 'ignore', updateId, reason: 'service_message' };
  }

  const hasSenderChat = msg.sender_chat != null;
  const fromId = typeof msg.from?.id === 'number' ? msg.from.id : null;
  const isFromAnonymousSystemBot = fromId !== null && ANONYMOUS_SENDER_BOT_IDS.has(fromId);

  if (msg.from?.is_bot === true && !(hasSenderChat && isFromAnonymousSystemBot)) {
    return { kind: 'ignore', updateId, reason: 'other_bot' };
  }

  const chatId = msg.chat.id;
  const visibility: 'private' | 'public_group' =
    msg.chat.type === 'private' ? 'private' : 'public_group';

  // allowedChatIds restricts which group/supergroup chats a bot ingests; direct private DMs
  // remain open unless specifically filtered downstream.
  if (
    visibility === 'public_group' &&
    policy.allowedChatIds.length > 0 &&
    !policy.allowedChatIds.includes(chatId)
  ) {
    return { kind: 'ignore', updateId, reason: 'chat_not_allowed' };
  }

  const individualSender = !hasSenderChat && fromId !== null && !isFromAnonymousSystemBot;
  const tgUserId = individualSender ? fromId : 0;
  const tgUsername =
    individualSender && typeof msg.from?.username === 'string'
      ? msg.from.username
      : typeof msg.sender_chat?.username === 'string'
        ? msg.sender_chat.username
        : null;

  // Telegram sets message_thread_id on ordinary replies inside non-forum groups;
  // only treat it as a forum topic when is_topic_message is explicitly true.
  const topicId =
    visibility === 'public_group' &&
    msg.is_topic_message === true &&
    typeof msg.message_thread_id === 'number' &&
    msg.message_thread_id > 0
      ? msg.message_thread_id
      : null;

  const quotedContext = extractTgQuotedContext(msg);
  const replyToMessageId = quotedContext?.replyToMessageId ?? null;
  const dateSeconds = typeof msg.date === 'number' && Number.isFinite(msg.date) ? msg.date : null;

  const isAnonymousAdmin = visibility === 'public_group' && msg.sender_chat?.id === chatId;
  const isConfiguredAdmin =
    visibility === 'public_group' && individualSender && policy.adminTgUserIds.includes(tgUserId);

  const attachment = extractTgMediaInfo(msg);
  const effectiveText = extractTgEffectiveText(msg);

  // Handle pure /start commands (without deep-link payload, extra text, or attachments)
  // before admin takeover so admins sending /start in a public group never hijack threads.
  if (effectiveText && !attachment && isPureStartCommand(effectiveText)) {
    if (visibility === 'private') {
      return {
        kind: 'start_greeting',
        updateId,
        chatId,
        messageId: msg.message_id,
        tgUserId,
        tgUsername,
        dateSeconds,
      };
    }
    return { kind: 'ignore', updateId, reason: 'empty_start' };
  }

  if (isAnonymousAdmin || isConfiguredAdmin) {
    const displayUser = isFromAnonymousSystemBot ? undefined : msg.from;
    const adminDisplayName =
      formatSenderDisplayName(displayUser, msg.sender_chat) ??
      formatSenderDisplayName(msg.from, msg.sender_chat);
    return {
      kind: 'admin_takeover',
      updateId,
      chatId,
      topicId,
      messageId: msg.message_id,
      adminUserId: isAnonymousAdmin ? 0 : tgUserId,
      adminUsername: tgUsername,
      adminDisplayName,
      isAnonymousAdmin,
      text: effectiveText,
      replyToMessageId,
      dateSeconds,
    };
  }

  if (!effectiveText) {
    return { kind: 'ignore', updateId, reason: 'empty_message' };
  }

  // Only drop trivial acknowledgment chatter when no media/screenshot is attached.
  if (!attachment && isTrivialTgAck(effectiveText)) {
    return { kind: 'ignore', updateId, reason: 'trivial_ack' };
  }

  const mediaGroupId =
    typeof msg.media_group_id === 'string' && msg.media_group_id.trim()
      ? msg.media_group_id.trim()
      : null;

  const displayUser = isFromAnonymousSystemBot ? undefined : msg.from;
  const senderDisplayName =
    formatSenderDisplayName(displayUser, msg.sender_chat) ??
    formatSenderDisplayName(msg.from, msg.sender_chat);

  return {
    kind: 'inbound',
    updateId,
    chatId,
    topicId,
    visibility,
    messageId: msg.message_id,
    tgUserId,
    tgUsername,
    senderDisplayName,
    individualSender,
    mediaGroupId,
    replyToMessageId,
    quotedContext,
    effectiveText,
    attachment,
    dateSeconds,
  };
}

/** Combine an incoming message into an existing buffered message text, deduplicating album media tags. */
export function appendBufferedMessageText(
  existingText: string,
  incomingText: string,
  opts: { sameMediaGroup?: boolean; attachmentTag?: string | null } = {},
): string {
  if (!existingText) return incomingText;
  if (!incomingText) return existingText;
  if (
    opts.sameMediaGroup &&
    opts.attachmentTag &&
    incomingText === opts.attachmentTag &&
    existingText.includes(opts.attachmentTag)
  ) {
    return existingText;
  }
  return `${existingText}\n${incomingText}`;
}
