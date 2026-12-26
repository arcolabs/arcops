import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  agentJobs,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  telegramBots,
  telegramInboundBuffers,
  telegramUpdatesSeen,
  type TelegramInboundAttachment,
  type TelegramQuotedContext,
} from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import { getUpdates, type TelegramClientOptions } from '@/lib/telegram/client';
import { consumeTelegramLinkToken, extractStartLinkToken } from '@/lib/telegram/customer-links';
import {
  appendBufferedMessageText,
  classifyTelegramUpdate,
  type TgMediaAttachmentMeta,
  type TgQuotedContext,
  type TgUpdate,
} from '@/lib/telegram/ingest-rules';

const DEFAULT_ADMIN_TAKEOVER_MS = 30 * 60 * 1000;

export type SystemDbHandle = typeof systemDb;

export interface IngestTelegramUpdatesResult {
  botId: number;
  received: number;
  deduped: number;
  buffered: number;
  ignored: number;
  adminTakeovers: number;
  chatMigrations: number;
  linksVerified: number;
  maxUpdateId: number;
}

function asNumberArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function mapQuotedContext(raw: TgQuotedContext | null): TelegramQuotedContext | null {
  if (!raw) return null;
  return {
    messageId: raw.replyToMessageId,
    senderId: raw.fromUserId,
    senderUsername: raw.fromUsername,
    text: raw.excerpt || null,
  };
}

function mapAttachment(raw: TgMediaAttachmentMeta | null): TelegramInboundAttachment | null {
  if (!raw || !raw.fileId) return null;
  const mappedKind: TelegramInboundAttachment['kind'] =
    raw.kind === 'image_file' || raw.kind === 'file' ? 'document' : raw.kind;
  return {
    kind: mappedKind,
    fileId: raw.fileId,
    fileUniqueId: raw.fileUniqueId,
    fileName: raw.fileName,
    mimeType: raw.mimeType,
  };
}

async function applyAdminTakeover(
  tx: Parameters<Parameters<SystemDbHandle['transaction']>[0]>[0],
  params: {
    siteId: number;
    botId: number;
    botUid: string;
    chatId: number;
    topicId: number | null;
    messageId: number;
    adminUserId: number;
    adminDisplayName: string | null;
    isAnonymousAdmin: boolean;
    text: string;
    replyToMessageId: number | null;
    eventDate: Date;
    now: Date;
    takeoverUntil: Date;
  },
): Promise<boolean> {
  let targetThreadId: number | null = null;
  let targetThreadTgUserId: number | null = null;

  if (params.replyToMessageId !== null) {
    const extId = `tg:${params.botUid}:${params.chatId}:${params.replyToMessageId}`;
    const [matchedMsg] = await tx
      .select({
        threadId: inboxMessages.threadId,
        tgUserId: inboxThreads.tgUserId,
      })
      .from(inboxMessages)
      .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
      .where(
        and(
          eq(inboxMessages.siteId, params.siteId),
          eq(inboxMessages.externalId, extId),
          eq(inboxThreads.channel, 'telegram'),
          eq(inboxThreads.tgBotId, params.botId),
        ),
      )
      .limit(1);
    if (matchedMsg) {
      targetThreadId = matchedMsg.threadId;
      targetThreadTgUserId = matchedMsg.tgUserId ?? null;
    }

    if (targetThreadId === null) {
      const [matchedByMeta] = await tx
        .select({
          threadId: inboxMessages.threadId,
          tgUserId: inboxThreads.tgUserId,
        })
        .from(inboxMessages)
        .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
        .where(
          and(
            eq(inboxMessages.siteId, params.siteId),
            eq(inboxThreads.channel, 'telegram'),
            eq(inboxThreads.tgBotId, params.botId),
            eq(inboxThreads.tgChatId, params.chatId),
            sql`(${inboxMessages.channelMetaJson}->>'tg_message_id' = ${String(params.replyToMessageId)} OR ${inboxMessages.channelMetaJson}->'tg_message_ids' @> ${JSON.stringify([params.replyToMessageId])}::jsonb)`,
          ),
        )
        .orderBy(desc(inboxMessages.id))
        .limit(1);
      if (matchedByMeta) {
        targetThreadId = matchedByMeta.threadId;
        targetThreadTgUserId = matchedByMeta.tgUserId ?? null;
      }
    }

    if (targetThreadId === null) {
      const [matchedThread] = await tx
        .select({ id: inboxThreads.id, tgUserId: inboxThreads.tgUserId })
        .from(inboxThreads)
        .where(
          and(
            eq(inboxThreads.siteId, params.siteId),
            eq(inboxThreads.channel, 'telegram'),
            eq(inboxThreads.tgBotId, params.botId),
            eq(inboxThreads.tgChatId, params.chatId),
            eq(inboxThreads.lastInboundTgMessageId, params.replyToMessageId),
          ),
        )
        .orderBy(desc(inboxThreads.id))
        .limit(1);
      if (matchedThread) {
        targetThreadId = matchedThread.id;
        targetThreadTgUserId = matchedThread.tgUserId ?? null;
      }
    }
  }

  const bufferTopicPredicate =
    params.topicId === null
      ? isNull(telegramInboundBuffers.topicId)
      : eq(telegramInboundBuffers.topicId, params.topicId);

  const threadTopicPredicate =
    params.topicId === null
      ? isNull(inboxThreads.tgTopicId)
      : eq(inboxThreads.tgTopicId, params.topicId);

  const activeBuffers = await tx
    .select({
      id: telegramInboundBuffers.id,
      tgUserId: telegramInboundBuffers.tgUserId,
      individualSender: telegramInboundBuffers.individualSender,
      messageIdsJson: telegramInboundBuffers.messageIdsJson,
    })
    .from(telegramInboundBuffers)
    .where(
      and(
        eq(telegramInboundBuffers.botId, params.botId),
        eq(telegramInboundBuffers.chatId, params.chatId),
        bufferTopicPredicate,
        eq(telegramInboundBuffers.state, 'buffering'),
      ),
    );

  // If replying explicitly to a message, resolve against buffered/previously
  // canceled buffers for that exact message — NEVER fall back to another
  // customer's most recent thread in the same chat/topic.
  let matchedExplicitBuffers: typeof activeBuffers = [];
  if (targetThreadId === null && params.replyToMessageId !== null) {
    const allChatBuffers = await tx
      .select({
        id: telegramInboundBuffers.id,
        tgUserId: telegramInboundBuffers.tgUserId,
        individualSender: telegramInboundBuffers.individualSender,
        messageIdsJson: telegramInboundBuffers.messageIdsJson,
        state: telegramInboundBuffers.state,
        flushedThreadId: telegramInboundBuffers.flushedThreadId,
      })
      .from(telegramInboundBuffers)
      .where(
        and(
          eq(telegramInboundBuffers.botId, params.botId),
          eq(telegramInboundBuffers.chatId, params.chatId),
          bufferTopicPredicate,
        ),
      )
      .orderBy(desc(telegramInboundBuffers.id));

    const hit = allChatBuffers.find((buf) =>
      asNumberArray(buf.messageIdsJson).includes(params.replyToMessageId!),
    );
    if (hit) {
      matchedExplicitBuffers = activeBuffers.filter((buf) =>
        hit.individualSender ? buf.tgUserId === hit.tgUserId : buf.id === hit.id,
      );
      if (hit.flushedThreadId != null) {
        targetThreadId = hit.flushedThreadId;
        targetThreadTgUserId = hit.individualSender ? hit.tgUserId : null;
      } else if (hit.individualSender) {
        const [customerThread] = await tx
          .select({ id: inboxThreads.id, tgUserId: inboxThreads.tgUserId })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, params.siteId),
              eq(inboxThreads.channel, 'telegram'),
              eq(inboxThreads.tgBotId, params.botId),
              eq(inboxThreads.tgChatId, params.chatId),
              threadTopicPredicate,
              eq(inboxThreads.tgUserId, hit.tgUserId),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
          .limit(1);
        if (customerThread) {
          targetThreadId = customerThread.id;
          targetThreadTgUserId = customerThread.tgUserId ?? null;
        }
      }
    }
  }

  if (targetThreadId === null && params.replyToMessageId === null) {
    const [latestThread] = await tx
      .select({ id: inboxThreads.id, tgUserId: inboxThreads.tgUserId })
      .from(inboxThreads)
      .where(
        and(
          eq(inboxThreads.siteId, params.siteId),
          eq(inboxThreads.channel, 'telegram'),
          eq(inboxThreads.tgBotId, params.botId),
          eq(inboxThreads.tgChatId, params.chatId),
          threadTopicPredicate,
          inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
        ),
      )
      .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      .limit(1);
    if (latestThread) {
      targetThreadId = latestThread.id;
      targetThreadTgUserId = latestThread.tgUserId ?? null;
    }
  }

  // Cancel only buffers confirmed to belong to the resolved customer/message.
  const matchedBufferIds =
    matchedExplicitBuffers.length > 0
      ? matchedExplicitBuffers.map((buf) => buf.id)
      : activeBuffers
          .filter((buf) => targetThreadTgUserId !== null && buf.tgUserId === targetThreadTgUserId)
          .map((buf) => buf.id);

  if (matchedBufferIds.length > 0) {
    await tx
      .update(telegramInboundBuffers)
      .set({
        state: 'done',
        flushedThreadId: targetThreadId,
      })
      .where(inArray(telegramInboundBuffers.id, matchedBufferIds));
  }

  if (targetThreadId === null) {
    return matchedBufferIds.length > 0;
  }

  const trimmedText = params.text.trim();
  if (trimmedText) {
    const extId = `tg:${params.botUid}:${params.chatId}:${params.messageId}`;
    await tx
      .insert(inboxMessages)
      .values({
        threadId: targetThreadId,
        siteId: params.siteId,
        externalId: extId,
        direction: 'outbound',
        fromEmail: null,
        fromName: params.adminDisplayName,
        senderHandle: params.adminDisplayName,
        toEmailsJson: null,
        ccEmailsJson: [],
        subject: null,
        snippet: trimmedText.slice(0, 200),
        bodyText: trimmedText,
        bodyHtml: null,
        sentByEmail: params.isAnonymousAdmin ? 'tg_admin:group' : `tg_admin:${params.adminUserId}`,
        channelMetaJson: {
          tg_chat_id: params.chatId,
          tg_topic_id: params.topicId,
          tg_message_id: params.messageId,
          reply_to_message_id: params.replyToMessageId,
          admin_takeover: true,
          anonymous_admin: params.isAnonymousAdmin,
        },
        receivedAt: params.eventDate,
        createdAt: params.now,
      })
      .onConflictDoNothing({ target: inboxMessages.externalId });
  }

  await tx
    .update(inboxThreads)
    .set({
      humanTakeoverUntil: params.takeoverUntil,
      lastMessageAt: sql`GREATEST(${inboxThreads.lastMessageAt}, ${params.eventDate.toISOString()}::timestamptz)`,
      unreadForOps: false,
    })
    .where(eq(inboxThreads.id, targetThreadId));

  await tx
    .update(agentJobs)
    .set({
      status: 'canceled',
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: params.now,
    })
    .where(
      and(
        eq(agentJobs.threadId, targetThreadId),
        inArray(agentJobs.status, ['queued', 'claimed', 'running']),
      ),
    );

  await tx
    .update(inboxDrafts)
    .set({ approvalStatus: 'rejected' })
    .where(
      and(
        eq(inboxDrafts.threadId, targetThreadId),
        inArray(inboxDrafts.approvalStatus, ['draft', 'pending_approval']),
      ),
    );

  return true;
}

async function applyChatMigration(
  tx: Parameters<Parameters<SystemDbHandle['transaction']>[0]>[0],
  params: {
    botId: number;
    siteId: number;
    fromChatId: number;
    toChatId: number;
    currentAllowedChatIds: number[];
    now: Date;
  },
): Promise<number[]> {
  const nextAllowed = [
    ...new Set(
      params.currentAllowedChatIds.map((c) => (c === params.fromChatId ? params.toChatId : c)),
    ),
  ];
  await tx
    .update(telegramBots)
    .set({
      allowedChatIdsJson: nextAllowed,
      updatedAt: params.now,
    })
    .where(eq(telegramBots.id, params.botId));

  await tx
    .update(inboxThreads)
    .set({ tgChatId: params.toChatId })
    .where(
      and(
        eq(inboxThreads.siteId, params.siteId),
        eq(inboxThreads.channel, 'telegram'),
        eq(inboxThreads.tgBotId, params.botId),
        eq(inboxThreads.tgChatId, params.fromChatId),
      ),
    );

  await tx
    .update(telegramInboundBuffers)
    .set({ chatId: params.toChatId })
    .where(
      and(
        eq(telegramInboundBuffers.botId, params.botId),
        eq(telegramInboundBuffers.chatId, params.fromChatId),
        eq(telegramInboundBuffers.state, 'buffering'),
      ),
    );

  return nextAllowed;
}

export async function ingestTelegramUpdates(
  botId: number,
  updates: readonly TgUpdate[],
  opts: {
    db?: SystemDbHandle;
    now?: Date;
    adminTakeoverMs?: number;
  } = {},
): Promise<IngestTelegramUpdatesResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const takeoverMs = opts.adminTakeoverMs ?? DEFAULT_ADMIN_TAKEOVER_MS;

  const [bot] = await db.select().from(telegramBots).where(eq(telegramBots.id, botId)).limit(1);

  if (!bot) {
    throw new Error(`telegram_bot_not_found:${botId}`);
  }

  let allowedChatIds = asNumberArray(bot.allowedChatIdsJson);
  const adminTgUserIds = asNumberArray(bot.adminTgUserIdsJson);
  const botNumericId = Number(bot.botUid);
  const botUserId = Number.isFinite(botNumericId) ? botNumericId : null;

  const result: IngestTelegramUpdatesResult = {
    botId: bot.id,
    received: updates.length,
    deduped: 0,
    buffered: 0,
    ignored: 0,
    adminTakeovers: 0,
    chatMigrations: 0,
    linksVerified: 0,
    maxUpdateId: bot.lastUpdateId,
  };

  for (const update of updates) {
    if (typeof update?.update_id === 'number' && Number.isFinite(update.update_id)) {
      if (update.update_id > result.maxUpdateId) {
        result.maxUpdateId = update.update_id;
      }
    }

    const classified = classifyTelegramUpdate(update, {
      botUserId,
      allowedChatIds,
      adminTgUserIds,
    });

    const outcome = await db.transaction(async (tx) => {
      const [insertedSeen] = await tx
        .insert(telegramUpdatesSeen)
        .values({
          botId: bot.id,
          updateId: classified.updateId,
          seenAt: now,
        })
        .onConflictDoNothing()
        .returning({ updateId: telegramUpdatesSeen.updateId });

      if (!insertedSeen) {
        return { kind: 'deduped' as const };
      }

      if (classified.kind === 'ignore') {
        return { kind: 'ignored' as const };
      }

      if (classified.kind === 'chat_migrated') {
        const updatedAllowed = await applyChatMigration(tx, {
          botId: bot.id,
          siteId: bot.siteId,
          fromChatId: classified.fromChatId,
          toChatId: classified.toChatId,
          currentAllowedChatIds: allowedChatIds,
          now,
        });
        return { kind: 'chat_migrated' as const, updatedAllowed };
      }

      if (classified.kind === 'admin_takeover') {
        const eventDate =
          classified.dateSeconds !== null ? new Date(classified.dateSeconds * 1000) : now;
        await applyAdminTakeover(tx, {
          siteId: bot.siteId,
          botId: bot.id,
          botUid: bot.botUid,
          chatId: classified.chatId,
          topicId: classified.topicId,
          messageId: classified.messageId,
          adminUserId: classified.adminUserId,
          adminDisplayName: classified.adminDisplayName,
          isAnonymousAdmin: classified.isAnonymousAdmin,
          text: classified.text,
          replyToMessageId: classified.replyToMessageId,
          eventDate,
          now,
          takeoverUntil: new Date(now.getTime() + takeoverMs),
        });
        return { kind: 'admin_takeover' as const };
      }

      if (classified.individualSender) {
        const startLinkToken = extractStartLinkToken(classified.effectiveText);
        if (startLinkToken) {
          const linkRes = await consumeTelegramLinkToken(tx, {
            siteId: bot.siteId,
            rawToken: startLinkToken,
            tgUserId: classified.tgUserId,
            tgUsername: classified.tgUsername,
            now,
          });
          return {
            kind: linkRes.ok ? ('link_verified' as const) : ('ignored' as const),
          };
        }
      }

      const mappedAttachment = mapAttachment(classified.attachment);
      const mappedQuoted = mapQuotedContext(classified.quotedContext);

      if (classified.individualSender) {
        const lockKey = `tg-buf:${bot.id}:${classified.chatId}:${classified.topicId ?? 0}:${classified.tgUserId}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

        const topicPredicate =
          classified.topicId === null
            ? isNull(telegramInboundBuffers.topicId)
            : eq(telegramInboundBuffers.topicId, classified.topicId);

        const [existing] = await tx
          .select()
          .from(telegramInboundBuffers)
          .where(
            and(
              eq(telegramInboundBuffers.botId, bot.id),
              eq(telegramInboundBuffers.chatId, classified.chatId),
              topicPredicate,
              eq(telegramInboundBuffers.tgUserId, classified.tgUserId),
              eq(telegramInboundBuffers.state, 'buffering'),
              eq(telegramInboundBuffers.individualSender, true),
            ),
          )
          .limit(1);

        if (existing) {
          const existingIds = asNumberArray(existing.messageIdsJson);
          const nextMessageIds = existingIds.includes(classified.messageId)
            ? existingIds
            : [...existingIds, classified.messageId];
          const existingAttachments = Array.isArray(existing.attachmentsJson)
            ? (existing.attachmentsJson as TelegramInboundAttachment[])
            : [];
          const nextAttachments = mappedAttachment
            ? [...existingAttachments, mappedAttachment]
            : existingAttachments;
          const nextCombinedText = appendBufferedMessageText(
            existing.combinedText,
            classified.effectiveText,
          );
          const candidateDebounceMs = now.getTime() + bot.debounceSecs * 1000;
          const nextDebounceUntil = new Date(
            Math.min(candidateDebounceMs, existing.maxHoldUntil.getTime()),
          );

          await tx
            .update(telegramInboundBuffers)
            .set({
              tgUsername: classified.tgUsername ?? existing.tgUsername,
              replyToMessageId: existing.replyToMessageId ?? classified.replyToMessageId,
              quotedContextJson: existing.quotedContextJson ?? mappedQuoted,
              messageIdsJson: nextMessageIds,
              combinedText: nextCombinedText,
              attachmentsJson: nextAttachments,
              debounceUntil: nextDebounceUntil,
            })
            .where(eq(telegramInboundBuffers.id, existing.id));

          return { kind: 'buffered' as const };
        }
      }

      const maxHoldUntil = new Date(now.getTime() + bot.maxHoldSecs * 1000);
      const debounceUntil = new Date(
        Math.min(maxHoldUntil.getTime(), now.getTime() + bot.debounceSecs * 1000),
      );

      await tx.insert(telegramInboundBuffers).values({
        botId: bot.id,
        siteId: bot.siteId,
        chatId: classified.chatId,
        topicId: classified.topicId,
        tgUserId: classified.tgUserId,
        tgUsername: classified.tgUsername,
        visibility: classified.visibility,
        individualSender: classified.individualSender,
        replyToMessageId: classified.replyToMessageId,
        quotedContextJson: mappedQuoted,
        messageIdsJson: [classified.messageId],
        combinedText: classified.effectiveText,
        attachmentsJson: mappedAttachment ? [mappedAttachment] : [],
        state: 'buffering',
        firstSeenAt: now,
        debounceUntil,
        maxHoldUntil,
        flushedThreadId: null,
      });

      return { kind: 'buffered' as const };
    });

    if (outcome.kind === 'deduped') result.deduped += 1;
    else if (outcome.kind === 'ignored') result.ignored += 1;
    else if (outcome.kind === 'admin_takeover') result.adminTakeovers += 1;
    else if (outcome.kind === 'chat_migrated') {
      allowedChatIds = outcome.updatedAllowed;
      result.chatMigrations += 1;
    } else if (outcome.kind === 'link_verified') {
      result.linksVerified += 1;
    } else if (outcome.kind === 'buffered') {
      result.buffered += 1;
    }
  }

  if (result.maxUpdateId > bot.lastUpdateId) {
    await db
      .update(telegramBots)
      .set({
        lastUpdateId: result.maxUpdateId,
        lastError: null,
        updatedAt: now,
      })
      .where(
        and(eq(telegramBots.id, bot.id), sql`${telegramBots.lastUpdateId} < ${result.maxUpdateId}`),
      );
  }

  return result;
}

export interface PollActiveTelegramBotsResult {
  botsPolled: number;
  updatesProcessed: number;
  buffered: number;
  errors: number;
}

export async function pollActiveTelegramBots(
  opts: {
    db?: SystemDbHandle;
    clientOpts?: TelegramClientOptions;
  } = {},
): Promise<PollActiveTelegramBotsResult> {
  const db = opts.db ?? systemDb;
  const bots = await db
    .select()
    .from(telegramBots)
    .where(and(eq(telegramBots.ingestMode, 'polling'), eq(telegramBots.status, 'active')));

  const summary: PollActiveTelegramBotsResult = {
    botsPolled: 0,
    updatesProcessed: 0,
    buffered: 0,
    errors: 0,
  };

  for (const bot of bots) {
    const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) {
      summary.errors += 1;
      await db
        .update(telegramBots)
        .set({ lastError: 'bot_token_decrypt_failed', updatedAt: new Date() })
        .where(eq(telegramBots.id, bot.id));
      continue;
    }
    try {
      const updates = await getUpdates(
        token,
        {
          offset: bot.lastUpdateId > 0 ? bot.lastUpdateId + 1 : undefined,
          limit: 100,
          timeout: 0,
        },
        opts.clientOpts,
      );
      summary.botsPolled += 1;
      if (updates.length > 0) {
        const res = await ingestTelegramUpdates(bot.id, updates as TgUpdate[], { db });
        summary.updatesProcessed += res.received - res.deduped;
        summary.buffered += res.buffered;
        // Clear any stale poll error when updates arrived cleanly even if
        // every update was already seen (maxUpdateId <= lastUpdateId).
        if (bot.lastError && res.received === res.deduped) {
          await db
            .update(telegramBots)
            .set({ lastError: null, updatedAt: new Date() })
            .where(eq(telegramBots.id, bot.id));
        }
      } else if (bot.lastError) {
        await db
          .update(telegramBots)
          .set({ lastError: null, updatedAt: new Date() })
          .where(eq(telegramBots.id, bot.id));
      }
    } catch (err) {
      summary.errors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      await db
        .update(telegramBots)
        .set({ lastError: msg.slice(0, 500), updatedAt: new Date() })
        .where(eq(telegramBots.id, bot.id));
    }
  }

  return summary;
}

export { asStringArray };
