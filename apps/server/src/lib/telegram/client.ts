const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 15_000;

export type TelegramFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface TelegramClientOptions {
  fetchFn?: TelegramFetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  can_read_all_group_messages?: boolean;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  is_forum?: boolean;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMediaFile {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  width?: number;
  height?: number;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  media_group_id?: string;
  reply_to_message?: TelegramMessage;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  sticker?: TelegramMediaFile;
  animation?: TelegramMediaFile;
  video?: TelegramMediaFile;
  voice?: TelegramMediaFile;
  audio?: TelegramMediaFile;
  is_automatic_forward?: boolean;
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  new_chat_members?: TelegramUser[];
  left_chat_member?: TelegramUser;
  new_chat_title?: string;
  group_chat_created?: boolean;
  supergroup_chat_created?: boolean;
  pinned_message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
}

export interface TelegramGetMeResult {
  id: number;
  is_bot: boolean;
  first_name: string;
  username: string | null;
  can_read_all_group_messages: boolean;
}

export interface TelegramSetWebhookInput {
  url: string;
  secretToken: string;
  allowedUpdates?: readonly string[];
  dropPendingUpdates?: boolean;
}

export interface TelegramGetUpdatesInput {
  offset?: number;
  limit?: number;
  timeout?: number;
  allowedUpdates?: readonly string[];
}

export interface TelegramGetFileResult {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
}

export interface TelegramSendMessageInput {
  chatId: number | string;
  text: string;
  replyToMessageId?: number | null;
  messageThreadId?: number | null;
  parseMode?: 'HTML' | 'MarkdownV2' | 'Markdown';
  disableWebPagePreview?: boolean;
}

export interface TelegramChatPermissions {
  can_send_messages?: boolean;
  can_send_audios?: boolean;
  can_send_documents?: boolean;
  can_send_photos?: boolean;
  can_send_videos?: boolean;
  can_send_video_notes?: boolean;
  can_send_voice_notes?: boolean;
  can_send_polls?: boolean;
  can_send_other_messages?: boolean;
  can_add_web_page_previews?: boolean;
  can_change_info?: boolean;
  can_invite_users?: boolean;
  can_pin_messages?: boolean;
  can_manage_topics?: boolean;
}

export interface TelegramChatMember {
  status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked' | string;
  user: TelegramUser;
  is_anonymous?: boolean;
  can_manage_chat?: boolean;
  can_delete_messages?: boolean;
  can_restrict_members?: boolean;
  until_date?: number;
}

export interface TelegramDeleteMessageInput {
  chatId: number | string;
  messageId: number;
}

export interface TelegramDeleteMessagesInput {
  chatId: number | string;
  messageIds: readonly number[];
}

export interface TelegramRestrictChatMemberInput {
  chatId: number | string;
  userId: number;
  permissions: TelegramChatPermissions;
  untilDate?: number;
  useIndependentChatPermissions?: boolean;
}

export interface TelegramBanChatMemberInput {
  chatId: number | string;
  userId: number;
  untilDate?: number;
  revokeMessages?: boolean;
}

export interface TelegramGetChatMemberInput {
  chatId: number | string;
  userId: number;
}

export interface TelegramGetChatInput {
  chatId: number | string;
}

export class TelegramApiError extends Error {
  readonly method: string;
  readonly httpStatus: number;
  readonly errorCode: number | null;
  readonly retryAfterSecs: number | null;
  readonly description: string;

  constructor(params: {
    method: string;
    httpStatus: number;
    errorCode?: number | null;
    retryAfterSecs?: number | null;
    description: string;
  }) {
    const retryPart =
      params.retryAfterSecs != null ? ` (retry_after=${params.retryAfterSecs}s)` : '';
    super(
      `Telegram ${params.method} failed (${params.errorCode ?? params.httpStatus}): ${params.description}${retryPart}`,
    );
    this.name = 'TelegramApiError';
    this.method = params.method;
    this.httpStatus = params.httpStatus;
    this.errorCode = params.errorCode ?? null;
    this.retryAfterSecs = params.retryAfterSecs ?? null;
    this.description = params.description;
  }
}

interface TelegramEnvelope<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}

async function callTelegramApi<T>(
  token: string,
  method: string,
  payload: Record<string, unknown> | undefined,
  opts: TelegramClientOptions = {},
): Promise<T> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new TelegramApiError({
      method,
      httpStatus: 0,
      description: 'Telegram bot token is empty',
    });
  }
  const baseUrl = (opts.apiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, '');
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${baseUrl}/bot${cleanToken}/${method}`;

  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let parsed: TelegramEnvelope<T> | null = null;
  const rawText = await res.text();
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as TelegramEnvelope<T>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok || !parsed?.ok || parsed.result === undefined) {
    const retryAfterRaw = parsed?.parameters?.retry_after;
    const retryAfterSecs =
      typeof retryAfterRaw === 'number' && Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
        ? Math.ceil(retryAfterRaw)
        : null;
    throw new TelegramApiError({
      method,
      httpStatus: res.status,
      errorCode: parsed?.error_code ?? res.status,
      retryAfterSecs,
      description: parsed?.description || rawText.slice(0, 200) || `HTTP ${res.status}`,
    });
  }

  return parsed.result;
}

export async function getMe(
  token: string,
  opts?: TelegramClientOptions,
): Promise<TelegramGetMeResult> {
  const raw = await callTelegramApi<TelegramUser>(token, 'getMe', {}, opts);
  return {
    id: raw.id,
    is_bot: raw.is_bot ?? true,
    first_name: raw.first_name ?? '',
    username: raw.username ?? null,
    can_read_all_group_messages: raw.can_read_all_group_messages === true,
  };
}

export async function setWebhook(
  token: string,
  input: TelegramSetWebhookInput,
  opts?: TelegramClientOptions,
): Promise<boolean> {
  return callTelegramApi<boolean>(
    token,
    'setWebhook',
    {
      url: input.url,
      secret_token: input.secretToken,
      ...(input.allowedUpdates ? { allowed_updates: [...input.allowedUpdates] } : {}),
      ...(input.dropPendingUpdates !== undefined
        ? { drop_pending_updates: input.dropPendingUpdates }
        : {}),
    },
    opts,
  );
}

export async function deleteWebhook(
  token: string,
  input: { dropPendingUpdates?: boolean } = {},
  opts?: TelegramClientOptions,
): Promise<boolean> {
  return callTelegramApi<boolean>(
    token,
    'deleteWebhook',
    {
      ...(input.dropPendingUpdates !== undefined
        ? { drop_pending_updates: input.dropPendingUpdates }
        : {}),
    },
    opts,
  );
}

export async function getUpdates(
  token: string,
  input: TelegramGetUpdatesInput = {},
  opts?: TelegramClientOptions,
): Promise<TelegramUpdate[]> {
  return callTelegramApi<TelegramUpdate[]>(
    token,
    'getUpdates',
    {
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
      ...(input.allowedUpdates ? { allowed_updates: [...input.allowedUpdates] } : {}),
    },
    opts,
  );
}

export async function getFile(
  token: string,
  fileId: string,
  opts?: TelegramClientOptions,
): Promise<TelegramGetFileResult> {
  return callTelegramApi<TelegramGetFileResult>(token, 'getFile', { file_id: fileId }, opts);
}

export async function downloadTelegramFile(
  token: string,
  fileId: string,
  opts: TelegramClientOptions & { maxBytes: number },
): Promise<{ bytes: Buffer; filePath: string; fileSize: number | null }> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new TelegramApiError({
      method: 'getFile',
      httpStatus: 0,
      description: 'Telegram bot token is empty',
    });
  }
  const meta = await getFile(cleanToken, fileId, opts);
  const filePath =
    typeof meta.file_path === 'string' ? meta.file_path.trim().replace(/^\/+/, '') : '';
  if (!filePath || filePath.includes('..')) {
    throw new TelegramApiError({
      method: 'getFile',
      httpStatus: 404,
      description: 'Telegram file_path unavailable',
    });
  }
  if (typeof meta.file_size === 'number' && meta.file_size > opts.maxBytes) {
    throw new Error('attachment_too_large');
  }

  const baseUrl = (opts.apiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, '');
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${baseUrl}/file/bot${cleanToken}/${filePath}`;
  const res = await fetchFn(url, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new TelegramApiError({
      method: 'fileDownload',
      httpStatus: res.status,
      description: `Telegram file download failed (HTTP ${res.status})`,
    });
  }

  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > opts.maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new Error('attachment_too_large');
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > opts.maxBytes) throw new Error('attachment_too_large');
    return { bytes: buf, filePath, fileSize: meta.file_size ?? buf.length };
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('attachment_too_large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  return { bytes, filePath, fileSize: meta.file_size ?? bytes.length };
}

export async function sendMessage(
  token: string,
  input: TelegramSendMessageInput,
  opts?: TelegramClientOptions,
): Promise<TelegramMessage> {
  return callTelegramApi<TelegramMessage>(
    token,
    'sendMessage',
    {
      chat_id: input.chatId,
      text: input.text,
      allow_sending_without_reply: true,
      ...(input.replyToMessageId != null ? { reply_to_message_id: input.replyToMessageId } : {}),
      ...(input.messageThreadId != null ? { message_thread_id: input.messageThreadId } : {}),
      ...(input.parseMode ? { parse_mode: input.parseMode } : {}),
      ...(input.disableWebPagePreview !== undefined
        ? { disable_web_page_preview: input.disableWebPagePreview }
        : {}),
    },
    opts,
  );
}

export async function deleteMessage(
  token: string,
  input: TelegramDeleteMessageInput,
  opts?: TelegramClientOptions,
): Promise<boolean> {
  return callTelegramApi<boolean>(
    token,
    'deleteMessage',
    {
      chat_id: input.chatId,
      message_id: input.messageId,
    },
    opts,
  );
}

/** Delete 1..100 messages in a single Telegram Bot API batch call. */
export async function deleteMessages(
  token: string,
  input: TelegramDeleteMessagesInput,
  opts?: TelegramClientOptions,
): Promise<boolean> {
  const uniqueIds = [
    ...new Set(input.messageIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  ];
  if (uniqueIds.length === 0 || uniqueIds.length > 100) {
    throw new TelegramApiError({
      method: 'deleteMessages',
      httpStatus: 0,
      description: `deleteMessages requires between 1 and 100 valid message IDs (got ${uniqueIds.length})`,
    });
  }
  return callTelegramApi<boolean>(
    token,
    'deleteMessages',
    {
      chat_id: input.chatId,
      message_ids: uniqueIds,
    },
    opts,
  );
}

export async function restrictChatMember(
  token: string,
  input: TelegramRestrictChatMemberInput,
  opts?: TelegramClientOptions,
): Promise<boolean> {
  return callTelegramApi<boolean>(
    token,
    'restrictChatMember',
    {
      chat_id: input.chatId,
      user_id: input.userId,
      permissions: input.permissions,
      ...(input.untilDate !== undefined ? { until_date: input.untilDate } : {}),
      ...(input.useIndependentChatPermissions !== undefined
        ? { use_independent_chat_permissions: input.useIndependentChatPermissions }
        : {}),
    },
    opts,
  );
}

export async function banChatMember(
  token: string,
  input: TelegramBanChatMemberInput,
  opts?: TelegramClientOptions,
): Promise<boolean> {
  return callTelegramApi<boolean>(
    token,
    'banChatMember',
    {
      chat_id: input.chatId,
      user_id: input.userId,
      ...(input.untilDate !== undefined ? { until_date: input.untilDate } : {}),
      ...(input.revokeMessages !== undefined ? { revoke_messages: input.revokeMessages } : {}),
    },
    opts,
  );
}

export async function getChatMember(
  token: string,
  input: TelegramGetChatMemberInput,
  opts?: TelegramClientOptions,
): Promise<TelegramChatMember> {
  return callTelegramApi<TelegramChatMember>(
    token,
    'getChatMember',
    {
      chat_id: input.chatId,
      user_id: input.userId,
    },
    opts,
  );
}

export async function getChat(
  token: string,
  input: TelegramGetChatInput,
  opts?: TelegramClientOptions,
): Promise<TelegramChat> {
  return callTelegramApi<TelegramChat>(
    token,
    'getChat',
    {
      chat_id: input.chatId,
    },
    opts,
  );
}
