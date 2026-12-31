import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  inboxMessages,
  inboxThreads,
  telegramBots,
  telegramInboundBuffers,
  type TelegramInboundAttachment,
  type TelegramQuotedContext,
} from '@/db/schema';
import { emitSiteEvent } from '@/lib/events/emit';
import { maybeAutoEnqueueDraftReplyJob } from '@/lib/agent-jobs';
import { publish } from '@/lib/inbox-bus';
import { hydrateTelegramMessageAttachmentsToR2 } from '@/lib/telegram/attachments';
import type { downloadTelegramFile } from '@/lib/telegram/client';
import type { putAttachment } from '@/lib/r2';
import type { SystemDbHandle } from '@/lib/telegram/ingest';
import { isLowSignalTgGreeting } from '@/lib/telegram/ingest-rules';

const TG_REOPEN_WINDOW_MS = 4 * 60 * 60 * 1000;

export interface FlushDueTelegramBuffersResult {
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

interface DueBufferRow {
  id: number;
  bot_id: number;
  site_id: number;
  chat_id: number;
  topic_id: number | null;
  tg_user_id: number | null;
  tg_username: string | null;
  visibility: 'private' | 'public_group';
  individual_sender: boolean;
  reply_to_message_id: number | null;
  quoted_context_json: TelegramQuotedContext | null;
  message_ids_json: unknown;
  combined_text: string;
  attachments_json: unknown;
}

function asNumberArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => (typeof v === 'number' ? v : Number(v))).filter((v) => Number.isFinite(v));
}

function buildSenderHandle(row: DueBufferRow): string {
  if (row.tg_username) {
    const clean = row.tg_username.replace(/^@/, '');
    if (clean) return `@${clean}`;
  }
  if (row.tg_user_id !== null && Number.isFinite(row.tg_user_id)) {
    return `tg:${row.tg_user_id}`;
  }
  return `tg-anon:${row.chat_id}`;
}

function buildThreadSubject(row: DueBufferRow, senderHandle: string): string {
  if (row.visibility === 'private') {
    return `Telegram DM — ${senderHandle}`;
  }
  const topicPart = row.topic_id !== null ? ` #${row.topic_id}` : '';
  return `Telegram Group${topicPart} — ${senderHandle}`;
}

export async function flushDueTelegramBuffers(
  opts: {
    db?: SystemDbHandle;
    now?: Date;
    limit?: number;
    emitSideEffects?: boolean;
    downloadTelegramFileFn?: typeof downloadTelegramFile;
    putAttachmentFn?: typeof putAttachment;
  } = {},
): Promise<FlushDueTelegramBuffersResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(opts.limit ?? 25, 200));
  const emitSideEffects = opts.emitSideEffects ?? true;
  const hydrateTargets: Array<{
    siteId: number;
    threadId: number;
    messageId: number;
    botId: number;
    attachments: TelegramInboundAttachment[];
  }> = [];

  const txResult = await db.transaction(async (tx) => {
    const dueRows = (await tx.execute(sql`
      SELECT
        id,
        bot_id,
        site_id,
        chat_id,
        topic_id,
        tg_user_id,
        tg_username,
        visibility,
        individual_sender,
        reply_to_message_id,
        quoted_context_json,
        message_ids_json,
        combined_text,
        attachments_json
      FROM telegram_inbound_buffers
      WHERE state = 'buffering'
        AND (debounce_until <= ${now.toISOString()}::timestamptz OR max_hold_until <= ${now.toISOString()}::timestamptz)
      ORDER BY LEAST(debounce_until, max_hold_until), id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `)) as unknown as DueBufferRow[];

    const summary: FlushDueTelegramBuffersResult = {
      claimed: dueRows.length,
      flushed: 0,
      threadsCreated: 0,
      threadsReused: 0,
      events: [],
    };

    for (const rawRow of dueRows) {
      const row: DueBufferRow = {
        ...rawRow,
        id: Number(rawRow.id),
        bot_id: Number(rawRow.bot_id),
        site_id: Number(rawRow.site_id),
        chat_id: Number(rawRow.chat_id),
        topic_id:
          rawRow.topic_id === null || rawRow.topic_id === undefined
            ? null
            : Number(rawRow.topic_id),
        tg_user_id:
          rawRow.tg_user_id === null || rawRow.tg_user_id === undefined
            ? null
            : Number(rawRow.tg_user_id),
        reply_to_message_id:
          rawRow.reply_to_message_id === null || rawRow.reply_to_message_id === undefined
            ? null
            : Number(rawRow.reply_to_message_id),
      };

      await tx
        .update(telegramInboundBuffers)
        .set({ state: 'flushing' })
        .where(eq(telegramInboundBuffers.id, row.id));

      const [bot] = await tx
        .select({ id: telegramBots.id, botUid: telegramBots.botUid })
        .from(telegramBots)
        .where(eq(telegramBots.id, row.bot_id))
        .limit(1);

      if (!bot) {
        await tx
          .update(telegramInboundBuffers)
          .set({ state: 'done' })
          .where(eq(telegramInboundBuffers.id, row.id));
        continue;
      }

      const messageIds = asNumberArray(row.message_ids_json);
      const lastMsgId = messageIds.length > 0 ? messageIds[messageIds.length - 1] : row.id;
      const externalId = `tg:${bot.botUid}:${row.chat_id}:${lastMsgId}`;
      const senderHandle = buildSenderHandle(row);
      const subject = buildThreadSubject(row, senderHandle);
      const attachments = Array.isArray(row.attachments_json)
        ? (row.attachments_json as TelegramInboundAttachment[])
        : [];
      const bodyText = row.combined_text || '';
      const snippet = bodyText.slice(0, 500);

      let threadId: number | null = null;
      let reused = false;

      if (row.individual_sender && row.tg_user_id !== null) {
        const lockKey = `tg-thread:${row.site_id}:${row.bot_id}:${row.chat_id}:${row.topic_id ?? 0}:${row.tg_user_id}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

        const topicPredicate =
          row.topic_id === null
            ? isNull(inboxThreads.tgTopicId)
            : eq(inboxThreads.tgTopicId, row.topic_id);

        const [existingThread] = await tx
          .select({
            id: inboxThreads.id,
            tgUsername: inboxThreads.tgUsername,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, row.site_id),
              eq(inboxThreads.channel, 'telegram'),
              eq(inboxThreads.tgBotId, row.bot_id),
              eq(inboxThreads.tgChatId, row.chat_id),
              topicPredicate,
              eq(inboxThreads.tgUserId, row.tg_user_id),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
              or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
          .limit(1);

        const reopenCutoff = new Date(now.getTime() - TG_REOPEN_WINDOW_MS);
        let matchedThread = existingThread;
        let isReopen = false;
        if (!matchedThread) {
          // 4-hour reopen grace window: reopen the most recent non-spam closed thread
          // for the exact same (site, bot, chat, topic, user) key instead of fragmenting.
          const [reopenableThread] = await tx
            .select({
              id: inboxThreads.id,
              tgUsername: inboxThreads.tgUsername,
            })
            .from(inboxThreads)
            .where(
              and(
                eq(inboxThreads.siteId, row.site_id),
                eq(inboxThreads.channel, 'telegram'),
                eq(inboxThreads.tgBotId, row.bot_id),
                eq(inboxThreads.tgChatId, row.chat_id),
                topicPredicate,
                eq(inboxThreads.tgUserId, row.tg_user_id),
                eq(inboxThreads.status, 'closed'),
                or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
                gte(inboxThreads.lastMessageAt, reopenCutoff),
              ),
            )
            .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
            .limit(1);
          if (reopenableThread) {
            matchedThread = reopenableThread;
            isReopen = true;
          }
        }

        if (matchedThread) {
          // Re-verify non-spam and expected lifecycle state atomically on UPDATE so a
          // concurrent markThreadSpam cannot be overwritten back to 'open'.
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
          const [updatedThread] = await tx
            .update(inboxThreads)
            .set({
              status: 'open',
              snoozedUntil: null,
              unreadForOps: true,
              lastMessageAt: now,
              lastInboundTgMessageId: lastMsgId,
              tgUsername: row.tg_username ?? matchedThread.tgUsername,
            })
            .where(updateGuard)
            .returning({ id: inboxThreads.id });
          if (updatedThread) {
            threadId = updatedThread.id;
            reused = true;
          }
        }
      }

      if (threadId === null && attachments.length === 0 && isLowSignalTgGreeting(bodyText)) {
        // Keep the buffer row in 'done' state with flushedThreadId = null so
        // downstream moderation context windows still see the greeting without creating a ticket.
        await tx
          .update(telegramInboundBuffers)
          .set({
            state: 'done',
            flushedThreadId: null,
          })
          .where(eq(telegramInboundBuffers.id, row.id));
        continue;
      }

      if (threadId === null) {
        const [createdThread] = await tx
          .insert(inboxThreads)
          .values({
            siteId: row.site_id,
            channel: 'telegram',
            visibility: row.visibility,
            tgBotId: row.bot_id,
            tgChatId: row.chat_id,
            tgTopicId: row.topic_id,
            tgUserId: row.individual_sender ? row.tg_user_id : null,
            tgUsername: row.tg_username,
            lastInboundTgMessageId: lastMsgId,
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
            tg_message_ids: messageIds,
            tg_chat_id: row.chat_id,
            tg_topic_id: row.topic_id,
            tg_user_id: row.individual_sender ? row.tg_user_id : null,
            tg_username: row.tg_username,
            visibility: row.visibility,
            ...(row.reply_to_message_id !== null
              ? { reply_to_message_id: row.reply_to_message_id }
              : {}),
            ...(row.quoted_context_json ? { quoted_context: row.quoted_context_json } : {}),
            ...(attachments.length > 0 ? { tg_attachments: attachments } : {}),
          },
          receivedAt: now,
          createdAt: now,
        })
        .onConflictDoNothing({
          target: inboxMessages.externalId,
        })
        .returning({ id: inboxMessages.id });

      await tx
        .update(telegramInboundBuffers)
        .set({
          state: 'done',
          flushedThreadId: threadId,
        })
        .where(eq(telegramInboundBuffers.id, row.id));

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
        if (attachments.length > 0) {
          hydrateTargets.push({
            siteId: row.site_id,
            threadId,
            messageId: insertedMsg.id,
            botId: row.bot_id,
            attachments,
          });
        }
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
          channel: 'telegram',
          visibility: evt.visibility,
          fromEmail: '',
          fromName: evt.senderHandle,
          senderHandle: evt.senderHandle,
          subject: evt.subject,
          snippet: evt.snippet,
        });
      } catch (err) {
        console.error(
          `[telegram/flush] emit message.received failed site=${evt.siteId} thread=${evt.threadId}: ${(err as Error).message}`,
        );
      }

      const hydrateTarget = hydrateTargets.find(
        (t) => t.siteId === evt.siteId && t.messageId === evt.messageId,
      );
      if (hydrateTarget && hydrateTarget.attachments.length > 0) {
        try {
          await hydrateTelegramMessageAttachmentsToR2({
            db,
            siteId: hydrateTarget.siteId,
            messageId: hydrateTarget.messageId,
            threadId: hydrateTarget.threadId,
            botId: hydrateTarget.botId,
            tgAttachments: hydrateTarget.attachments,
            downloadTelegramFileFn: opts.downloadTelegramFileFn,
            putAttachmentFn: opts.putAttachmentFn,
          });
        } catch (err) {
          console.error(
            `[telegram/flush] attachment hydration failed site=${evt.siteId} msg=${evt.messageId}: ${(err as Error).message}`,
          );
        }
      }

      try {
        await maybeAutoEnqueueDraftReplyJob(
          db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
          { siteId: evt.siteId, threadId: evt.threadId, triggerMessageId: evt.messageId },
        );
      } catch (err) {
        console.error(
          `[telegram/flush] auto-draft enqueue failed site=${evt.siteId} thread=${evt.threadId}: ${(err as Error).message}`,
        );
      }
    }
  }

  return txResult;
}
