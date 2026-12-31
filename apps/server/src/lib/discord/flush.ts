import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  discordBots,
  discordInboundBuffers,
  inboxMessages,
  inboxThreads,
  type DiscordInboundAttachment,
  type DiscordQuotedContext,
  type InboxChannelContext,
} from '@/db/schema';
import { emitSiteEvent } from '@/lib/events/emit';
import { maybeAutoEnqueueDraftReplyJob } from '@/lib/agent-jobs';
import { publish } from '@/lib/inbox-bus';
import { isLowSignalTgGreeting } from '@/lib/telegram/ingest-rules';
import type { DiscordDbHandle } from '@/lib/discord/ingest';

const DISCORD_REOPEN_WINDOW_MS = 4 * 60 * 60 * 1000;

export interface FlushDueDiscordBuffersResult {
  claimed: number;
  flushed: number;
  threadsCreated: number;
  threadsReused: number;
  events: Array<{
    siteId: number;
    threadId: number;
    messageId: number;
    senderHandle: string;
    visibility: 'private' | 'public_group';
    subject: string;
    snippet: string;
  }>;
}

interface DueDiscordBufferRow {
  id: number;
  bot_id: number;
  site_id: number;
  guild_id: string;
  channel_id: string;
  parent_channel_id: string | null;
  thread_id: string | null;
  conversation_key: string;
  visibility: 'private' | 'public_group';
  discord_user_id: string;
  discord_username: string | null;
  channel_name: string | null;
  thread_title: string | null;
  reply_to_message_id: string | null;
  quoted_context_json: DiscordQuotedContext | null;
  message_ids_json: unknown;
  combined_text: string;
  attachments_json: unknown;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => String(v)).filter(Boolean);
}

function buildSenderHandle(row: DueDiscordBufferRow): string {
  if (row.discord_username) {
    const clean = row.discord_username.replace(/^@/, '');
    if (clean) return `@${clean}`;
  }
  return `dc:${row.discord_user_id}`;
}

function buildThreadSubject(row: DueDiscordBufferRow, senderHandle: string): string {
  if (row.visibility === 'private') {
    const name = row.channel_name ? `#${row.channel_name.replace(/^#/, '')}` : 'Ticket';
    return `Discord ${name} — ${senderHandle}`;
  }
  if (row.thread_title) {
    return `Discord #${row.channel_name?.replace(/^#/, '') || 'thread'} — ${row.thread_title.slice(0, 80)}`;
  }
  const ch = row.channel_name ? `#${row.channel_name.replace(/^#/, '')}` : 'Channel';
  return `Discord ${ch} — ${senderHandle}`;
}

function buildChannelContext(row: DueDiscordBufferRow, lastMsgId: string): InboxChannelContext {
  return {
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    parent_channel_id: row.parent_channel_id,
    channel_name: row.channel_name,
    thread_id: row.thread_id,
    is_thread: row.thread_id !== null,
    bot_id: row.bot_id,
    last_inbound_message_id: lastMsgId,
  };
}

export async function flushDueDiscordBuffers(
  opts: {
    db?: DiscordDbHandle;
    now?: Date;
    limit?: number;
    emitSideEffects?: boolean;
  } = {},
): Promise<FlushDueDiscordBuffersResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(opts.limit ?? 25, 200));
  const emitSideEffects = opts.emitSideEffects ?? true;

  const txResult = await db.transaction(async (tx) => {
    const dueRows = (await tx.execute(sql`
      SELECT
        id,
        bot_id,
        site_id,
        guild_id,
        channel_id,
        parent_channel_id,
        thread_id,
        conversation_key,
        visibility,
        discord_user_id,
        discord_username,
        channel_name,
        thread_title,
        reply_to_message_id,
        quoted_context_json,
        message_ids_json,
        combined_text,
        attachments_json
      FROM discord_inbound_buffers
      WHERE state = 'buffering'
        AND (debounce_until <= ${now.toISOString()}::timestamptz OR max_hold_until <= ${now.toISOString()}::timestamptz)
      ORDER BY LEAST(debounce_until, max_hold_until), id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `)) as unknown as DueDiscordBufferRow[];

    const summary: FlushDueDiscordBuffersResult = {
      claimed: dueRows.length,
      flushed: 0,
      threadsCreated: 0,
      threadsReused: 0,
      events: [],
    };

    for (const rawRow of dueRows) {
      const row: DueDiscordBufferRow = {
        ...rawRow,
        id: Number(rawRow.id),
        bot_id: Number(rawRow.bot_id),
        site_id: Number(rawRow.site_id),
      };

      await tx
        .update(discordInboundBuffers)
        .set({ state: 'flushing' })
        .where(eq(discordInboundBuffers.id, row.id));

      const [bot] = await tx
        .select({ id: discordBots.id, botUid: discordBots.botUid })
        .from(discordBots)
        .where(eq(discordBots.id, row.bot_id))
        .limit(1);

      if (!bot) {
        await tx
          .update(discordInboundBuffers)
          .set({ state: 'done', flushedThreadId: null })
          .where(eq(discordInboundBuffers.id, row.id));
        continue;
      }

      const messageIds = asStringArray(row.message_ids_json);
      const lastMsgId = messageIds.length > 0 ? messageIds[messageIds.length - 1]! : String(row.id);
      const externalId = `dc:${bot.botUid}:${row.channel_id}:${lastMsgId}`;
      const senderHandle = buildSenderHandle(row);
      const subject = buildThreadSubject(row, senderHandle);
      const attachments = Array.isArray(row.attachments_json)
        ? (row.attachments_json as DiscordInboundAttachment[])
        : [];
      const bodyText = row.combined_text || '';
      const snippet = bodyText.slice(0, 500);
      const channelContext = buildChannelContext(row, lastMsgId);

      const lockKey = `dc-thread:${row.site_id}:${row.conversation_key}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

      let threadId: number | null = null;
      let reused = false;

      const [existingThread] = await tx
        .select({
          id: inboxThreads.id,
          externalSenderId: inboxThreads.externalSenderId,
          externalSenderHandle: inboxThreads.externalSenderHandle,
        })
        .from(inboxThreads)
        .where(
          and(
            eq(inboxThreads.siteId, row.site_id),
            eq(inboxThreads.channel, 'discord'),
            eq(inboxThreads.conversationKey, row.conversation_key),
            inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
            or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
          ),
        )
        .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
        .limit(1);

      const reopenCutoff = new Date(now.getTime() - DISCORD_REOPEN_WINDOW_MS);
      let matchedThread = existingThread;
      let isReopen = false;

      if (!matchedThread) {
        const [reopenable] = await tx
          .select({
            id: inboxThreads.id,
            externalSenderId: inboxThreads.externalSenderId,
            externalSenderHandle: inboxThreads.externalSenderHandle,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, row.site_id),
              eq(inboxThreads.channel, 'discord'),
              eq(inboxThreads.conversationKey, row.conversation_key),
              eq(inboxThreads.status, 'closed'),
              or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
              gte(inboxThreads.lastMessageAt, reopenCutoff),
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
          .limit(1);
        if (reopenable) {
          matchedThread = reopenable;
          isReopen = true;
        }
      }

      if (matchedThread) {
        const updateGuard = isReopen
          ? and(
              eq(inboxThreads.id, matchedThread.id),
              eq(inboxThreads.status, 'closed'),
              or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
              gte(inboxThreads.lastMessageAt, reopenCutoff),
            )
          : and(
              eq(inboxThreads.id, matchedThread.id),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
              or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
            );
        // Keep (externalSenderId, externalSenderHandle) strictly aligned: preserve the
        // original thread opener when another participant posts in the same dc:thread:.
        const keepOriginalSender =
          matchedThread.externalSenderId !== null &&
          matchedThread.externalSenderId !== row.discord_user_id;
        const [updatedThread] = await tx
          .update(inboxThreads)
          .set({
            status: 'open',
            snoozedUntil: null,
            unreadForOps: true,
            lastMessageAt: now,
            externalSenderId: keepOriginalSender
              ? matchedThread.externalSenderId
              : row.discord_user_id,
            externalSenderHandle: keepOriginalSender
              ? matchedThread.externalSenderHandle
              : senderHandle,
            channelContextJson: channelContext,
          })
          .where(updateGuard)
          .returning({ id: inboxThreads.id });
        if (updatedThread) {
          threadId = updatedThread.id;
          reused = true;
        }
      }

      // Drop standalone low-signal greetings in public_flat only when no active/reopenable
      // thread exists; keep the row so Phase D2 moderation context window sees it.
      const isPublicFlat = row.conversation_key.startsWith('dc:ch:');
      if (
        threadId === null &&
        isPublicFlat &&
        attachments.length === 0 &&
        isLowSignalTgGreeting(bodyText)
      ) {
        await tx
          .update(discordInboundBuffers)
          .set({ state: 'done', flushedThreadId: null })
          .where(eq(discordInboundBuffers.id, row.id));
        continue;
      }

      if (threadId === null) {
        const [createdThread] = await tx
          .insert(inboxThreads)
          .values({
            siteId: row.site_id,
            channel: 'discord',
            visibility: row.visibility,
            conversationKey: row.conversation_key,
            externalSenderId: row.discord_user_id,
            externalSenderHandle: senderHandle,
            channelContextJson: channelContext,
            subject,
            participantEmailsJson: [],
            status: 'open',
            unreadForOps: true,
            lastMessageAt: now,
            createdAt: now,
          })
          .returning({ id: inboxThreads.id });
        threadId = createdThread.id;
      }

      const [insertedMsg] = await tx
        .insert(inboxMessages)
        .values({
          threadId,
          siteId: row.site_id,
          externalId,
          direction: 'inbound',
          fromEmail: null,
          fromName: senderHandle,
          senderHandle,
          toEmailsJson: null,
          ccEmailsJson: [],
          subject,
          snippet,
          bodyText,
          bodyHtml: null,
          channelMetaJson: {
            dc_guild_id: row.guild_id,
            dc_channel_id: row.channel_id,
            dc_parent_channel_id: row.parent_channel_id,
            dc_thread_id: row.thread_id,
            dc_message_id: lastMsgId,
            dc_message_ids: messageIds,
            dc_user_id: row.discord_user_id,
            dc_username: row.discord_username,
            visibility: row.visibility,
            ...(row.reply_to_message_id !== null
              ? { reply_to_message_id: row.reply_to_message_id }
              : {}),
            ...(row.quoted_context_json ? { quoted_context: row.quoted_context_json } : {}),
            ...(attachments.length > 0 ? { dc_attachments: attachments } : {}),
          },
          receivedAt: now,
          createdAt: now,
        })
        .onConflictDoNothing({ target: inboxMessages.externalId })
        .returning({ id: inboxMessages.id });

      await tx
        .update(discordInboundBuffers)
        .set({ state: 'done', flushedThreadId: threadId })
        .where(eq(discordInboundBuffers.id, row.id));

      summary.flushed += 1;
      if (reused) summary.threadsReused += 1;
      else summary.threadsCreated += 1;

      if (insertedMsg) {
        summary.events.push({
          siteId: row.site_id,
          threadId,
          messageId: insertedMsg.id,
          senderHandle,
          visibility: row.visibility,
          subject,
          snippet: bodyText.slice(0, 600),
        });
      }
    }

    return summary;
  });

  if (emitSideEffects && txResult.events.length > 0) {
    const unreadCache = new Map<number, number>();
    for (const evt of txResult.events) {
      let unreadCount = unreadCache.get(evt.siteId);
      if (unreadCount === undefined) {
        const [row] = (await db.execute(sql`
          SELECT count(*)::int AS unread
            FROM inbox_threads
           WHERE site_id = ${evt.siteId}
             AND unread_for_ops = true
             AND status <> 'closed'
        `)) as unknown as Array<{ unread: number }>;
        unreadCount = Number(row?.unread ?? 0);
        unreadCache.set(evt.siteId, unreadCount);
      }

      publish(evt.siteId, {
        type: 'thread_new',
        siteId: evt.siteId,
        threadId: evt.threadId,
        unreadCount,
      });

      try {
        await emitSiteEvent(evt.siteId, 'inbox.message.received', {
          threadId: evt.threadId,
          messageId: evt.messageId,
          channel: 'discord',
          visibility: evt.visibility,
          fromEmail: '',
          fromName: evt.senderHandle,
          senderHandle: evt.senderHandle,
          subject: evt.subject,
          snippet: evt.snippet,
        });
      } catch (err) {
        console.error(
          `[discord/flush] emit message.received failed site=${evt.siteId} thread=${evt.threadId}: ${(err as Error).message}`,
        );
      }

      try {
        await maybeAutoEnqueueDraftReplyJob(
          db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
          { siteId: evt.siteId, threadId: evt.threadId, triggerMessageId: evt.messageId },
        );
      } catch (err) {
        console.error(
          `[discord/flush] auto-draft enqueue failed site=${evt.siteId} thread=${evt.threadId}: ${(err as Error).message}`,
        );
      }
    }
  }

  return txResult;
}
