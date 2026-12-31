const DEFAULT_DISCORD_API_BASE = 'https://discord.com/api/v10';
const DEFAULT_TIMEOUT_MS = 15_000;
export const DISCORD_MAX_MESSAGE_LEN = 2000;
export const DISCORD_MAX_THREAD_NAME_LEN = 100;

export type DiscordFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DiscordClientOptions {
  fetchFn?: DiscordFetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  discriminator?: string;
  bot?: boolean;
  avatar?: string | null;
}

export interface DiscordRole {
  id: string;
  name: string;
  permissions: string;
  position?: number;
  color?: number;
  managed?: boolean;
}

export interface DiscordPermissionOverwrite {
  id: string;
  type: number; // 0 = role, 1 = member
  allow: string;
  deny: string;
}

export interface DiscordChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string | null;
  parent_id?: string | null;
  position?: number;
  permission_overwrites?: DiscordPermissionOverwrite[];
  owner_id?: string;
  thread_metadata?: {
    archived?: boolean;
    locked?: boolean;
  };
}

export interface DiscordGuildMember {
  user?: DiscordUser;
  nick?: string | null;
  roles: string[];
  communication_disabled_until?: string | null;
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  content_type?: string | null;
  size: number;
  url: string;
  width?: number | null;
  height?: number | null;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordButtonComponent {
  type: 2;
  style: 1 | 2 | 3 | 4 | 5;
  label?: string;
  custom_id?: string;
  url?: string;
  disabled?: boolean;
}

export interface DiscordTextInputComponent {
  type: 4;
  custom_id: string;
  style: 1 | 2;
  label: string;
  min_length?: number;
  max_length?: number;
  required?: boolean;
  value?: string;
  placeholder?: string;
}

export interface DiscordActionRowComponent {
  type: 1;
  components: Array<DiscordButtonComponent | DiscordTextInputComponent>;
}

export interface DiscordInteractionComponentData {
  type?: number;
  custom_id?: string;
  component_type?: number;
  value?: string;
  components?: DiscordInteractionComponentData[];
  component?: DiscordInteractionComponentData;
}

export interface DiscordInteraction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  channel?: DiscordChannel;
  member?: DiscordGuildMember;
  user?: DiscordUser;
  data?: {
    custom_id?: string;
    component_type?: number;
    components?: DiscordInteractionComponentData[];
  };
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author?: DiscordUser;
  member?: DiscordGuildMember;
  content?: string;
  timestamp?: string;
  type?: number;
  webhook_id?: string;
  attachments?: DiscordAttachment[];
  message_reference?: {
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
  };
  referenced_message?: DiscordMessage | null;
  thread?: DiscordChannel;
}

export class DiscordApiError extends Error {
  readonly method: string;
  readonly path: string;
  readonly httpStatus: number;
  readonly errorCode: number | null;
  readonly retryAfterSecs: number | null;
  readonly description: string;

  constructor(params: {
    method: string;
    path: string;
    httpStatus: number;
    errorCode?: number | null;
    retryAfterSecs?: number | null;
    description: string;
  }) {
    const codePart = params.errorCode != null ? ` code=${params.errorCode}` : '';
    const retryPart =
      params.retryAfterSecs != null ? ` (retry_after=${params.retryAfterSecs}s)` : '';
    super(
      `Discord ${params.method} ${params.path} failed (${params.httpStatus}${codePart}): ${params.description}${retryPart}`,
    );
    this.name = 'DiscordApiError';
    this.method = params.method;
    this.path = params.path;
    this.httpStatus = params.httpStatus;
    this.errorCode = params.errorCode ?? null;
    this.retryAfterSecs = params.retryAfterSecs ?? null;
    this.description = params.description;
  }
}

function sanitizeBotToken(token: string): string {
  const clean = token.trim();
  if (!clean) {
    throw new DiscordApiError({
      method: 'AUTH',
      path: '/',
      httpStatus: 0,
      description: 'Discord bot token is empty',
    });
  }
  return clean;
}

async function callDiscordApi<T>(
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
  opts: DiscordClientOptions = {},
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const cleanToken = sanitizeBotToken(token);
  const baseUrl = (opts.apiBaseUrl ?? DEFAULT_DISCORD_API_BASE).replace(/\/+$/, '');
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;

  const headers: Record<string, string> = {
    Authorization: `Bot ${cleanToken}`,
    'User-Agent': 'ArcopsInbox (https://arcops.cc, 1.0)',
    ...extraHeaders,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetchFn(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const rawText = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const rawRetry =
      typeof parsed?.retry_after === 'number'
        ? parsed.retry_after
        : Number(res.headers.get('retry-after') ?? NaN);
    const retryAfterSecs = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.ceil(rawRetry) : null;
    const errorCode = typeof parsed?.code === 'number' ? parsed.code : null;
    const description =
      typeof parsed?.message === 'string' && parsed.message.trim()
        ? parsed.message.trim()
        : rawText.slice(0, 200) || `HTTP ${res.status}`;
    throw new DiscordApiError({
      method,
      path,
      httpStatus: res.status,
      errorCode,
      retryAfterSecs,
      description,
    });
  }

  return (parsed ?? undefined) as T;
}

/** Split text into Discord-safe message chunks (<= maxLen characters). */
export function splitDiscordMessageChunks(
  text: string,
  maxLen: number = DISCORD_MAX_MESSAGE_LEN,
): string[] {
  const limit = Math.max(1, Math.min(maxLen, DISCORD_MAX_MESSAGE_LEN));
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > limit) {
    const slice = remaining.slice(0, limit);
    let cut = slice.lastIndexOf('\n');
    if (cut < Math.floor(limit * 0.4)) {
      cut = slice.lastIndexOf(' ');
    }
    if (cut < Math.floor(limit * 0.2)) {
      cut = limit;
    }
    const piece = remaining.slice(0, cut).trimEnd();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/** Sanitize a thread title to Discord's 100-character limit. */
export function sanitizeDiscordThreadName(raw: string, fallback = 'Support Thread'): string {
  const collapsed = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = collapsed || fallback;
  return base.slice(0, DISCORD_MAX_THREAD_NAME_LEN).trim() || fallback;
}

export async function getCurrentBotUser(
  token: string,
  opts?: DiscordClientOptions,
): Promise<DiscordUser> {
  return callDiscordApi<DiscordUser>(token, 'GET', '/users/@me', undefined, opts);
}

export async function getGuildChannels(
  token: string,
  guildId: string,
  opts?: DiscordClientOptions,
): Promise<DiscordChannel[]> {
  return callDiscordApi<DiscordChannel[]>(
    token,
    'GET',
    `/guilds/${encodeURIComponent(guildId)}/channels`,
    undefined,
    opts,
  );
}

export async function getGuildRoles(
  token: string,
  guildId: string,
  opts?: DiscordClientOptions,
): Promise<DiscordRole[]> {
  return callDiscordApi<DiscordRole[]>(
    token,
    'GET',
    `/guilds/${encodeURIComponent(guildId)}/roles`,
    undefined,
    opts,
  );
}

export async function getGuildMember(
  token: string,
  guildId: string,
  userId: string,
  opts?: DiscordClientOptions,
): Promise<DiscordGuildMember> {
  return callDiscordApi<DiscordGuildMember>(
    token,
    'GET',
    `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`,
    undefined,
    opts,
  );
}

export async function getChannel(
  token: string,
  channelId: string,
  opts?: DiscordClientOptions,
): Promise<DiscordChannel> {
  return callDiscordApi<DiscordChannel>(
    token,
    'GET',
    `/channels/${encodeURIComponent(channelId)}`,
    undefined,
    opts,
  );
}

export class DiscordPartialSendError extends Error {
  readonly sentMessages: DiscordMessage[];
  readonly causeError: unknown;

  constructor(sentMessages: DiscordMessage[], causeError: unknown) {
    const detail = causeError instanceof Error ? causeError.message : String(causeError);
    super(`Discord partial send after ${sentMessages.length} chunk(s): ${detail}`);
    this.name = 'DiscordPartialSendError';
    this.sentMessages = sentMessages;
    this.causeError = causeError;
  }
}

export async function sendChannelMessage(
  token: string,
  channelId: string,
  input: {
    content?: string;
    embeds?: DiscordEmbed[];
    components?: DiscordActionRowComponent[];
    replyToMessageId?: string | null;
    suppressEmbeds?: boolean;
  },
  opts?: DiscordClientOptions,
): Promise<DiscordMessage[]> {
  const hasEmbeds = Array.isArray(input.embeds) && input.embeds.length > 0;
  const hasComponents = Array.isArray(input.components) && input.components.length > 0;
  const chunks = splitDiscordMessageChunks(input.content ?? '', DISCORD_MAX_MESSAGE_LEN);
  if (chunks.length === 0 && !hasEmbeds) {
    throw new DiscordApiError({
      method: 'POST',
      path: `/channels/${channelId}/messages`,
      httpStatus: 422,
      description: 'Message content cannot be empty',
    });
  }
  const sendChunks = chunks.length > 0 ? chunks : [''];
  const sent: DiscordMessage[] = [];
  for (let i = 0; i < sendChunks.length; i += 1) {
    const isLast = i === sendChunks.length - 1;
    const payload: Record<string, unknown> = {
      content: sendChunks[i],
      allowed_mentions: { parse: ['users'] },
    };
    if (i === 0 && input.replyToMessageId) {
      payload.message_reference = {
        message_id: input.replyToMessageId,
        fail_if_not_exists: false,
      };
    }
    if (input.suppressEmbeds) {
      payload.flags = 4; // SUPPRESS_EMBEDS
    }
    if (isLast && hasEmbeds) {
      payload.embeds = input.embeds;
    }
    if (isLast && hasComponents) {
      payload.components = input.components;
    }
    try {
      const msg = await callDiscordApi<DiscordMessage>(
        token,
        'POST',
        `/channels/${encodeURIComponent(channelId)}/messages`,
        payload,
        opts,
      );
      sent.push(msg);
    } catch (err) {
      if (sent.length > 0) {
        throw new DiscordPartialSendError(sent, err);
      }
      throw err;
    }
  }
  return sent;
}

export async function createPrivateThread(
  token: string,
  channelId: string,
  input: { name: string; autoArchiveDurationMinutes?: 60 | 1440 | 4320 | 10080 },
  opts?: DiscordClientOptions,
): Promise<DiscordChannel> {
  return callDiscordApi<DiscordChannel>(
    token,
    'POST',
    `/channels/${encodeURIComponent(channelId)}/threads`,
    {
      name: sanitizeDiscordThreadName(input.name),
      type: 12, // GUILD_PRIVATE_THREAD
      invitable: false,
      auto_archive_duration: input.autoArchiveDurationMinutes ?? 1440,
    },
    opts,
  );
}

export async function addThreadMember(
  token: string,
  threadId: string,
  userId: string,
  opts?: DiscordClientOptions,
): Promise<void> {
  await callDiscordApi<void>(
    token,
    'PUT',
    `/channels/${encodeURIComponent(threadId)}/thread-members/${encodeURIComponent(userId)}`,
    undefined,
    opts,
  );
}

export async function archiveAndLockThread(
  token: string,
  threadId: string,
  opts?: DiscordClientOptions,
): Promise<DiscordChannel> {
  return callDiscordApi<DiscordChannel>(
    token,
    'PATCH',
    `/channels/${encodeURIComponent(threadId)}`,
    {
      archived: true,
      locked: true,
    },
    opts,
  );
}

function redactDiscordInteractionPath(rawPath: string): string {
  return rawPath
    .replace(/^(\/interactions\/[^/]+\/)[^/]+(\/.*)?$/, '$1<redacted>$2')
    .replace(/^(\/webhooks\/[^/]+\/)[^/]+(\/.*)?$/, '$1<redacted>$2');
}

async function callDiscordInteractionApi<T>(
  method: 'POST' | 'PATCH',
  path: string,
  body: Record<string, unknown>,
  opts: DiscordClientOptions = {},
  diagnosticPath?: string,
): Promise<T> {
  const baseUrl = (opts.apiBaseUrl ?? DEFAULT_DISCORD_API_BASE).replace(/\/+$/, '');
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const safePath = diagnosticPath ?? redactDiscordInteractionPath(path);

  const res = await fetchFn(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'ArcopsInbox (https://arcops.cc, 1.0)',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const rawText = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const errorCode = typeof parsed?.code === 'number' ? parsed.code : null;
    const description =
      typeof parsed?.message === 'string' && parsed.message.trim()
        ? parsed.message.trim()
        : rawText.slice(0, 200) || `HTTP ${res.status}`;
    throw new DiscordApiError({
      method,
      path: safePath,
      httpStatus: res.status,
      errorCode,
      description,
    });
  }

  return (parsed ?? undefined) as T;
}

export async function respondToInteraction(
  interactionId: string,
  interactionToken: string,
  payload: { type: number; data?: Record<string, unknown> },
  opts?: DiscordClientOptions,
): Promise<void> {
  await callDiscordInteractionApi<void>(
    'POST',
    `/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
    payload,
    opts,
    `/interactions/${encodeURIComponent(interactionId)}/<redacted>/callback`,
  );
}

export async function editOriginalInteractionResponse(
  applicationId: string,
  interactionToken: string,
  payload: {
    content?: string;
    embeds?: DiscordEmbed[];
    components?: DiscordActionRowComponent[];
  },
  opts?: DiscordClientOptions,
): Promise<DiscordMessage> {
  return callDiscordInteractionApi<DiscordMessage>(
    'PATCH',
    `/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
    payload,
    opts,
    `/webhooks/${encodeURIComponent(applicationId)}/<redacted>/messages/@original`,
  );
}

export async function createThreadFromMessage(
  token: string,
  channelId: string,
  messageId: string,
  input: { name: string; autoArchiveDurationMinutes?: 60 | 1440 | 4320 | 10080 },
  opts?: DiscordClientOptions,
): Promise<DiscordChannel> {
  return callDiscordApi<DiscordChannel>(
    token,
    'POST',
    `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/threads`,
    {
      name: sanitizeDiscordThreadName(input.name),
      auto_archive_duration: input.autoArchiveDurationMinutes ?? 1440,
    },
    opts,
  );
}

export async function deleteChannelMessage(
  token: string,
  channelId: string,
  messageId: string,
  opts?: DiscordClientOptions,
): Promise<void> {
  await callDiscordApi<void>(
    token,
    'DELETE',
    `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
    undefined,
    opts,
  );
}

/**
 * Bulk-delete 1..100+ messages from a channel. Uses single delete for 1 message,
 * batches of 100 for bulk-delete, and falls back to individual deletes if Discord
 * reports messages older than 14 days (code 50034).
 */
export async function bulkDeleteChannelMessages(
  token: string,
  channelId: string,
  messageIds: readonly string[],
  opts?: DiscordClientOptions,
): Promise<{ deletedIds: string[]; failedIds: string[] }> {
  const uniqueIds = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))];
  const deletedIds: string[] = [];
  const failedIds: string[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += 100) {
    const batch = uniqueIds.slice(offset, offset + 100);
    if (batch.length === 1) {
      try {
        await deleteChannelMessage(token, channelId, batch[0]!, opts);
        deletedIds.push(batch[0]!);
      } catch (err) {
        if (err instanceof DiscordApiError && (err.httpStatus === 404 || err.errorCode === 10008)) {
          deletedIds.push(batch[0]!);
        } else {
          failedIds.push(batch[0]!);
        }
      }
      continue;
    }

    try {
      await callDiscordApi<void>(
        token,
        'POST',
        `/channels/${encodeURIComponent(channelId)}/messages/bulk-delete`,
        { messages: batch },
        opts,
      );
      deletedIds.push(...batch);
    } catch (err) {
      if (err instanceof DiscordApiError && err.errorCode === 50034) {
        // One or more messages are older than 14 days — delete individually.
        for (const id of batch) {
          try {
            await deleteChannelMessage(token, channelId, id, opts);
            deletedIds.push(id);
          } catch (singleErr) {
            if (
              singleErr instanceof DiscordApiError &&
              (singleErr.httpStatus === 404 || singleErr.errorCode === 10008)
            ) {
              deletedIds.push(id);
            } else {
              failedIds.push(id);
            }
          }
        }
      } else {
        failedIds.push(...batch);
      }
    }
  }

  return { deletedIds, failedIds };
}

export async function deleteChannelOrThread(
  token: string,
  channelId: string,
  reason?: string,
  opts?: DiscordClientOptions,
): Promise<void> {
  const extraHeaders = reason ? { 'X-Audit-Log-Reason': encodeURIComponent(reason) } : undefined;
  await callDiscordApi<void>(
    token,
    'DELETE',
    `/channels/${encodeURIComponent(channelId)}`,
    undefined,
    opts,
    extraHeaders,
  );
}

export async function timeoutGuildMember(
  token: string,
  guildId: string,
  userId: string,
  until: Date | null,
  reason?: string,
  opts?: DiscordClientOptions,
): Promise<DiscordGuildMember> {
  const extraHeaders = reason ? { 'X-Audit-Log-Reason': encodeURIComponent(reason) } : undefined;
  return callDiscordApi<DiscordGuildMember>(
    token,
    'PATCH',
    `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`,
    { communication_disabled_until: until ? until.toISOString() : null },
    opts,
    extraHeaders,
  );
}

export async function banGuildMember(
  token: string,
  guildId: string,
  userId: string,
  input: { deleteMessageSeconds?: number; reason?: string } = {},
  opts?: DiscordClientOptions,
): Promise<void> {
  const deleteMessageSeconds = Math.max(0, Math.min(604_800, input.deleteMessageSeconds ?? 0));
  const extraHeaders = input.reason
    ? { 'X-Audit-Log-Reason': encodeURIComponent(input.reason) }
    : undefined;
  await callDiscordApi<void>(
    token,
    'PUT',
    `/guilds/${encodeURIComponent(guildId)}/bans/${encodeURIComponent(userId)}`,
    { delete_message_seconds: deleteMessageSeconds },
    opts,
    extraHeaders,
  );
}
