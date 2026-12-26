import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import { inboxMessages, inboxThreads, sites, telegramBots } from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import { checkInboxOutboundSafety, type InboxVisibility } from '@/lib/inbox-safety';
import { resolveTelegramThreadSafetyContext } from '@/lib/telegram/safety-context';
import { EmailSendError } from '@/lib/integrations/types';
import {
  sendMessage,
  TelegramApiError,
  type TelegramClientOptions,
  type TelegramMessage,
} from '@/lib/telegram/client';
import type { SystemDbHandle } from '@/lib/telegram/ingest';

const DEFAULT_AUTO_REPLY_MAX_24H = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

export function getTelegramAutoReplyMax24h(): number {
  const raw = Number(process.env.TELEGRAM_AUTO_REPLY_MAX_24H ?? DEFAULT_AUTO_REPLY_MAX_24H);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_AUTO_REPLY_MAX_24H;
}

export function formatTelegramBotBindingKey(botId: number, botUid: string): string {
  return `tgbot:${botId}:${botUid}`;
}

export function parseTelegramBotBindingKey(
  key: string | null | undefined,
): { botId: number; botUid: string } | null {
  if (!key || !key.startsWith('tgbot:')) return null;
  const parts = key.split(':');
  if (parts.length !== 3) return null;
  const botId = Number(parts[1]);
  const botUid = parts[2];
  if (!Number.isInteger(botId) || botId <= 0 || !botUid) return null;
  return { botId, botUid };
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

export async function enforceTelegramAutoReplyCap(params: {
  db?: SystemDbHandle;
  siteId: number;
  tgChatId: number;
  tgTopicId: number | null;
  humanTakeoverUntil: Date | null;
  excludeMessageId?: number;
  now?: Date;
}): Promise<void> {
  const db = params.db ?? systemDb;
  const now = params.now ?? new Date();

  if (params.humanTakeoverUntil && params.humanTakeoverUntil.getTime() > now.getTime()) {
    throw new EmailSendError(
      'telegram',
      'telegram_human_takeover_active',
      'Automated Telegram reply suppressed because a human admin recently intervened.',
      'not_accepted',
      false,
    );
  }

  const max24h = getTelegramAutoReplyMax24h();
  const windowStart = new Date(now.getTime() - DAY_MS);
  const excludeClause =
    params.excludeMessageId !== undefined
      ? ne(inboxMessages.id, params.excludeMessageId)
      : sql`true`;

  const [countRow] = (await db.execute(sql`
    SELECT count(*)::int AS cnt
      FROM inbox_messages m
      JOIN inbox_threads t ON t.id = m.thread_id
     WHERE m.site_id = ${params.siteId}
       AND t.channel = 'telegram'
       AND t.tg_chat_id = ${params.tgChatId}
       AND COALESCE(t.tg_topic_id, 0) = ${params.tgTopicId ?? 0}
       AND m.direction = 'outbound'
       AND m.received_at >= ${windowStart.toISOString()}::timestamptz
       AND (m.channel_meta_json->>'auto_reply') = 'true'
       AND (${excludeClause})
  `)) as unknown as Array<{ cnt: number }>;

  const count = Number(countRow?.cnt ?? 0);
  if (count >= max24h) {
    throw new EmailSendError(
      'telegram',
      'telegram_auto_reply_cap_exceeded',
      `Telegram 24h auto-reply cap reached (${count}/${max24h}) for chat ${params.tgChatId}.`,
      'not_accepted',
      false,
    );
  }
}

export function mapTelegramSendError(err: unknown): EmailSendError {
  if (err instanceof EmailSendError) return err;
  if (err instanceof TelegramApiError) {
    if (err.httpStatus === 429) {
      const retrySecs =
        typeof err.retryAfterSecs === 'number' && err.retryAfterSecs > 0 ? err.retryAfterSecs : 5;
      return new EmailSendError(
        'telegram',
        'telegram_rate_limited',
        err.message,
        'not_accepted',
        true,
        { retryAfterMs: retrySecs * 1000 },
      );
    }
    if (err.httpStatus === 0 || err.httpStatus >= 500) {
      return new EmailSendError(
        'telegram',
        'telegram_upstream_error',
        err.message,
        'not_accepted',
        true,
      );
    }
    return new EmailSendError('telegram', 'telegram_rejected', err.message, 'not_accepted', false);
  }
  return new EmailSendError(
    'telegram',
    'telegram_send_failed',
    err instanceof Error ? err.message : String(err),
    'unknown',
    false,
  );
}

export async function sendTelegramReplyDirect(params: {
  token: string;
  botUid: string;
  chatId: number;
  topicId: number | null;
  replyToMessageId: number | null;
  text: string;
  clientOpts?: TelegramClientOptions;
}): Promise<{ providerMessageId: string; message: TelegramMessage }> {
  try {
    const sent = await sendMessage(
      params.token,
      {
        chatId: params.chatId,
        text: params.text,
        replyToMessageId: params.replyToMessageId ?? undefined,
        messageThreadId: params.topicId ?? undefined,
      },
      params.clientOpts,
    );
    return {
      providerMessageId: `tg:${params.botUid}:${params.chatId}:${sent.message_id}`,
      message: sent,
    };
  } catch (err) {
    throw mapTelegramSendError(err);
  }
}

export async function deliverQueuedTelegramMessage(input: {
  siteId: number;
  messageId: number;
  providerBindingKey: string | null;
  deliveryUid: string;
  headers: Record<string, string>;
  beforeProviderSend?: () => Promise<void>;
  db?: SystemDbHandle;
  now?: Date;
  clientOpts?: TelegramClientOptions;
}): Promise<{ providerMessageId: string }> {
  const db = input.db ?? systemDb;
  const now = input.now ?? new Date();

  const [row] = await db
    .select({
      message: inboxMessages,
      thread: inboxThreads,
      domain: sites.domain,
    })
    .from(inboxMessages)
    .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
    .innerJoin(sites, eq(sites.id, inboxMessages.siteId))
    .where(and(eq(inboxMessages.id, input.messageId), eq(inboxMessages.siteId, input.siteId)))
    .limit(1);

  if (!row) {
    throw new EmailSendError(
      'telegram',
      'message_not_found',
      'Queued message no longer exists.',
      'not_accepted',
      false,
    );
  }
  if (row.thread.channel !== 'telegram' || row.thread.tgChatId === null) {
    throw new EmailSendError(
      'telegram',
      'invalid_telegram_thread',
      'Queued delivery target is not a valid Telegram thread.',
      'not_accepted',
      false,
    );
  }

  const parsedBinding = parseTelegramBotBindingKey(input.providerBindingKey);
  const targetBotId = parsedBinding?.botId ?? row.thread.tgBotId;

  const [bot] = targetBotId
    ? await db
        .select()
        .from(telegramBots)
        .where(and(eq(telegramBots.id, targetBotId), eq(telegramBots.siteId, input.siteId)))
        .limit(1)
    : await db
        .select()
        .from(telegramBots)
        .where(and(eq(telegramBots.siteId, input.siteId), eq(telegramBots.status, 'active')))
        .orderBy(desc(telegramBots.id))
        .limit(1);

  if (!bot) {
    throw new EmailSendError(
      'telegram',
      'telegram_bot_not_found',
      'Telegram bot configuration for this site was removed.',
      'not_accepted',
      false,
    );
  }
  if (bot.status !== 'active') {
    throw new EmailSendError(
      'telegram',
      'telegram_bot_paused',
      'Telegram bot is not active.',
      'not_accepted',
      true,
    );
  }

  const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
  if (!token) {
    throw new EmailSendError(
      'telegram',
      'telegram_token_decrypt_failed',
      'Telegram bot token could not be decrypted.',
      'not_accepted',
      false,
    );
  }

  const tgSafetyCtx = await resolveTelegramThreadSafetyContext(db, {
    siteId: input.siteId,
    threadId: row.thread.id,
    tgBotId: bot.id,
    tgUsername: row.thread.tgUsername ?? null,
  });

  const bodyText = row.message.bodyText ?? '';
  const safety = checkInboxOutboundSafety({
    body: bodyText,
    channel: 'telegram',
    visibility: (row.thread.visibility as InboxVisibility) ?? 'private',
    siteDomain: row.domain,
    tgUsername: row.thread.tgUsername,
    allowedTgHandles: tgSafetyCtx.allowedTgHandles,
    forbiddenTerms: asStringArray(bot.forbiddenTermsJson),
  });
  if (!safety.ok) {
    throw new EmailSendError(
      'telegram',
      'outbound_safety_blocked',
      `Telegram outbound safety check blocked delivery: ${safety.safetyFlags.join(', ')}`,
      'not_accepted',
      false,
    );
  }

  const meta =
    row.message.channelMetaJson && typeof row.message.channelMetaJson === 'object'
      ? (row.message.channelMetaJson as Record<string, unknown>)
      : null;
  const isAutoReply =
    input.headers['x-arcops-reply-source'] === 'agent_daemon' || meta?.auto_reply === true;
  if (isAutoReply) {
    await enforceTelegramAutoReplyCap({
      db,
      siteId: input.siteId,
      tgChatId: row.thread.tgChatId,
      tgTopicId: row.thread.tgTopicId,
      humanTakeoverUntil: row.thread.humanTakeoverUntil,
      excludeMessageId: row.message.id,
      now,
    });
  }

  await input.beforeProviderSend?.();

  const { providerMessageId } = await sendTelegramReplyDirect({
    token,
    botUid: bot.botUid,
    chatId: row.thread.tgChatId,
    topicId: row.thread.tgTopicId,
    replyToMessageId: row.thread.lastInboundTgMessageId,
    text: bodyText,
    clientOpts: input.clientOpts,
  });

  return { providerMessageId };
}
