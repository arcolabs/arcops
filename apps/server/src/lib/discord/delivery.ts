import { and, desc, eq, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  discordBots,
  inboxMessages,
  inboxThreads,
  sites,
  type InboxChannelContext,
} from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import { checkInboxOutboundSafety, type InboxVisibility } from '@/lib/inbox-safety';
import { EmailSendError } from '@/lib/integrations/types';
import {
  createThreadFromMessage,
  DiscordApiError,
  DiscordPartialSendError,
  sanitizeDiscordThreadName,
  sendChannelMessage,
  type DiscordClientOptions,
} from '@/lib/discord/client';
import type { DiscordDbHandle } from '@/lib/discord/ingest';

const DEFAULT_AUTO_REPLY_MAX_24H = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

export function getDiscordAutoReplyMax24h(): number {
  const raw = Number(process.env.DISCORD_AUTO_REPLY_MAX_24H ?? DEFAULT_AUTO_REPLY_MAX_24H);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_AUTO_REPLY_MAX_24H;
}

export function formatDiscordBotBindingKey(botId: number, botUid: string): string {
  return `dcbot:${botId}:${botUid}`;
}

export function parseDiscordBotBindingKey(
  key: string | null | undefined,
): { botId: number; botUid: string } | null {
  if (!key || !key.startsWith('dcbot:')) return null;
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

export async function enforceDiscordAutoReplyCap(params: {
  db?: DiscordDbHandle;
  siteId: number;
  channelId: string;
  humanTakeoverUntil: Date | null;
  excludeMessageId?: number;
  now?: Date;
}): Promise<void> {
  const db = params.db ?? systemDb;
  const now = params.now ?? new Date();

  if (params.humanTakeoverUntil && params.humanTakeoverUntil.getTime() > now.getTime()) {
    throw new EmailSendError(
      'discord',
      'discord_human_takeover_active',
      'Automated Discord reply suppressed because a staff member recently intervened.',
      'not_accepted',
      false,
    );
  }

  const max24h = getDiscordAutoReplyMax24h();
  const windowStart = new Date(now.getTime() - DAY_MS);
  const excludeClause =
    params.excludeMessageId !== undefined ? sql`m.id <> ${params.excludeMessageId}` : sql`true`;

  const [countRow] = (await db.execute(sql`
    SELECT count(*)::int AS cnt
      FROM inbox_messages m
      JOIN inbox_threads t ON t.id = m.thread_id
     WHERE m.site_id = ${params.siteId}
       AND t.channel = 'discord'
       AND COALESCE(t.channel_context_json->>'thread_id', t.channel_context_json->>'channel_id') = ${params.channelId}
       AND m.direction = 'outbound'
       AND m.received_at >= ${windowStart.toISOString()}::timestamptz
       AND (m.channel_meta_json->>'auto_reply') = 'true'
       AND (${excludeClause})
  `)) as unknown as Array<{ cnt: number }>;

  const count = Number(countRow?.cnt ?? 0);
  if (count >= max24h) {
    throw new EmailSendError(
      'discord',
      'discord_auto_reply_cap_exceeded',
      `Discord 24h auto-reply cap reached (${count}/${max24h}) for channel ${params.channelId}.`,
      'not_accepted',
      false,
    );
  }
}

export function mapDiscordSendError(err: unknown): EmailSendError {
  if (err instanceof EmailSendError) return err;
  if (err instanceof DiscordPartialSendError) {
    const firstId = err.sentMessages[0]?.id;
    return new EmailSendError(
      'discord',
      'discord_partial_send',
      err.message,
      'unknown',
      false,
      firstId ? { providerMessageId: firstId } : undefined,
    );
  }
  if (err instanceof DiscordApiError) {
    if (err.httpStatus === 429) {
      const retrySecs =
        typeof err.retryAfterSecs === 'number' && err.retryAfterSecs > 0 ? err.retryAfterSecs : 5;
      return new EmailSendError(
        'discord',
        'discord_rate_limited',
        err.message,
        'not_accepted',
        true,
        { retryAfterMs: retrySecs * 1000 },
      );
    }
    if (err.httpStatus === 0 || err.httpStatus >= 500) {
      return new EmailSendError(
        'discord',
        'discord_upstream_error',
        err.message,
        'not_accepted',
        true,
      );
    }
    return new EmailSendError('discord', 'discord_rejected', err.message, 'not_accepted', false);
  }
  return new EmailSendError(
    'discord',
    'discord_send_failed',
    err instanceof Error ? err.message : String(err),
    'unknown',
    false,
  );
}

export async function deliverQueuedDiscordMessage(input: {
  siteId: number;
  messageId: number;
  providerBindingKey: string | null;
  deliveryUid: string;
  headers: Record<string, string>;
  beforeProviderSend?: () => Promise<void>;
  db?: DiscordDbHandle;
  now?: Date;
  clientOpts?: DiscordClientOptions;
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
      'discord',
      'message_not_found',
      'Queued message no longer exists.',
      'not_accepted',
      false,
    );
  }

  const ctx = (row.thread.channelContextJson ?? null) as InboxChannelContext | null;
  const targetChannelId = ctx?.thread_id ?? ctx?.channel_id ?? null;
  if (row.thread.channel !== 'discord' || !targetChannelId) {
    throw new EmailSendError(
      'discord',
      'invalid_discord_thread',
      'Queued delivery target is not a valid Discord thread.',
      'not_accepted',
      false,
    );
  }

  const parsedBinding = parseDiscordBotBindingKey(input.providerBindingKey);
  const targetBotId = parsedBinding?.botId ?? ctx?.bot_id ?? null;

  const [bot] = targetBotId
    ? await db
        .select()
        .from(discordBots)
        .where(and(eq(discordBots.id, targetBotId), eq(discordBots.siteId, input.siteId)))
        .limit(1)
    : await db
        .select()
        .from(discordBots)
        .where(and(eq(discordBots.siteId, input.siteId), eq(discordBots.status, 'active')))
        .orderBy(desc(discordBots.id))
        .limit(1);

  if (!bot) {
    throw new EmailSendError(
      'discord',
      'discord_bot_not_found',
      'Discord bot configuration for this site was removed.',
      'not_accepted',
      false,
    );
  }
  if (bot.status !== 'active') {
    throw new EmailSendError(
      'discord',
      'discord_bot_paused',
      'Discord bot is not active.',
      'not_accepted',
      true,
    );
  }
  if (!ctx?.guild_id || ctx.guild_id !== bot.guildId) {
    throw new EmailSendError(
      'discord',
      'discord_guild_mismatch',
      'Discord thread guild does not match the linked bot guild.',
      'not_accepted',
      false,
    );
  }

  const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
  if (!token) {
    throw new EmailSendError(
      'discord',
      'discord_token_decrypt_failed',
      'Discord bot token could not be decrypted.',
      'not_accepted',
      false,
    );
  }

  const bodyText = row.message.bodyText ?? '';
  const safety = checkInboxOutboundSafety({
    body: bodyText,
    channel: 'discord',
    visibility: (row.thread.visibility as InboxVisibility) ?? 'private',
    siteDomain: row.domain,
    forbiddenTerms: asStringArray(bot.forbiddenTermsJson),
  });
  if (!safety.ok) {
    throw new EmailSendError(
      'discord',
      'outbound_safety_blocked',
      `Discord outbound safety check blocked delivery: ${safety.safetyFlags.join(', ')}`,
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
    await enforceDiscordAutoReplyCap({
      db,
      siteId: input.siteId,
      channelId: targetChannelId,
      humanTakeoverUntil: row.thread.humanTakeoverUntil,
      excludeMessageId: row.message.id,
      now,
    });
  }

  await input.beforeProviderSend?.();

  // Option B: Auto-thread on first reply in a public_flat channel.
  let sendChannelId = targetChannelId;
  let replyToMessageId: string | null = ctx?.last_inbound_message_id ?? null;

  if (
    row.thread.visibility === 'public_group' &&
    ctx?.is_thread !== true &&
    bot.autoThreadOnReply &&
    ctx?.channel_id &&
    ctx?.last_inbound_message_id
  ) {
    const titleSeed = row.thread.subject || bodyText || 'Support Thread';
    const threadName = sanitizeDiscordThreadName(titleSeed);
    try {
      const createdThread = await createThreadFromMessage(
        token,
        ctx.channel_id,
        ctx.last_inbound_message_id,
        { name: threadName },
        input.clientOpts,
      );
      sendChannelId = createdThread.id;
      replyToMessageId = null;

      const updatedCtx: InboxChannelContext = {
        ...ctx,
        parent_channel_id: ctx.channel_id,
        thread_id: createdThread.id,
        is_thread: true,
      };
      await db
        .update(inboxThreads)
        .set({
          conversationKey: `dc:thread:${createdThread.id}`,
          channelContextJson: updatedCtx,
        })
        .where(and(eq(inboxThreads.id, row.thread.id), eq(inboxThreads.siteId, input.siteId)));
    } catch (err) {
      // 160004 = thread already exists for this message; 50013 = missing permissions.
      // Fall back cleanly to inline reply in the parent channel.
      if (err instanceof DiscordApiError && (err.errorCode === 160004 || err.errorCode === 50013)) {
        sendChannelId = ctx.channel_id;
        replyToMessageId = ctx.last_inbound_message_id;
      } else {
        throw mapDiscordSendError(err);
      }
    }
  }

  try {
    const sent = await sendChannelMessage(
      token,
      sendChannelId,
      { content: bodyText, replyToMessageId },
      input.clientOpts,
    );
    const lastSentId = sent[sent.length - 1]?.id ?? '0';
    return { providerMessageId: `dc:${bot.botUid}:${sendChannelId}:${lastSentId}` };
  } catch (err) {
    throw mapDiscordSendError(err);
  }
}
