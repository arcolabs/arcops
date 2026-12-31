import { and, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  agentJobs,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  sites,
  telegramBots,
  telegramInboundBuffers,
  telegramUpdatesSeen,
  type TelegramInboundAttachment,
  type TelegramQuotedContext,
} from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import { getUpdates, sendMessage, type TelegramClientOptions } from '@/lib/telegram/client';
import { consumeTelegramLinkToken, extractStartLinkToken } from '@/lib/telegram/customer-links';
import {
  appendBufferedMessageText,
  classifyTelegramUpdate,
  isLowSignalTgGreeting,
  type TgMediaAttachmentMeta,
  type TgQuotedContext,
  type TgUpdate,
} from '@/lib/telegram/ingest-rules';
import {
  DEFAULT_TELEGRAM_MODERATION_POLICY,
  getSiteTelegramModerationPolicy,
  moderatePublicGroupInbound,
  type ModeratePublicGroupInboundInput,
  type ModeratePublicGroupOutcome,
  type TelegramModerationPolicy,
} from '@/lib/telegram/moderation';
import {
  handlePublicGroupPiiRedaction,
  scanPublicGroupPii,
  type HandlePublicGroupPiiRedactionInput,
  type HandlePublicGroupPiiRedactionResult,
} from '@/lib/telegram/pii-guard';

const DEFAULT_ADMIN_TAKEOVER_MS = 30 * 60 * 1000;
const ADMIN_TAKEOVER_UNREPLIED_WINDOW_MS = 5 * 60 * 1000;
const LOW_SIGNAL_GREETING_HOLD_SECS = 180;
export const START_GREETING_REPLY_TEXT =
  'Hi! Please share your question or issue here and our team will assist you.';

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
  piiRedacted: number;
  moderated: number;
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
    // Only attach an unreplied public-group admin message when uniquely one
    // active thread had activity in the 5-minute window up through the admin's message;
    // allow +999ms because Telegram message timestamps have 1-second resolution.
    const recentCutoff = new Date(params.eventDate.getTime() - ADMIN_TAKEOVER_UNREPLIED_WINDOW_MS);
    const eventUpperBound = new Date(params.eventDate.getTime() + 999);
    const recentThreads = await tx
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
          gte(inboxThreads.lastMessageAt, recentCutoff),
          lte(inboxThreads.lastMessageAt, eventUpperBound),
        ),
      )
      .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      .limit(2);
    if (recentThreads.length === 1) {
      targetThreadId = recentThreads[0]!.id;
      targetThreadTgUserId = recentThreads[0]!.tgUserId ?? null;
    }
  }

  // Cancel only buffers confirmed to belong to the resolved customer/message.
  // For non-explicit matches, never cancel buffers that are empty or contain
  // messages newer than the admin's message_id (e.g. delayed webhook delivery).
  const matchedBufferIds =
    matchedExplicitBuffers.length > 0
      ? matchedExplicitBuffers.map((buf) => buf.id)
      : activeBuffers
          .filter((buf) => {
            if (targetThreadTgUserId === null || buf.tgUserId !== targetThreadTgUserId) {
              return false;
            }
            const bufMessageIds = asNumberArray(buf.messageIdsJson);
            return bufMessageIds.length > 0 && bufMessageIds.every((id) => id <= params.messageId);
          })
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
    clientOpts?: TelegramClientOptions;
    moderationPolicy?: TelegramModerationPolicy;
    decisionConfigured?: boolean;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    piiRedactionFn?: (
      input: HandlePublicGroupPiiRedactionInput,
    ) => Promise<HandlePublicGroupPiiRedactionResult>;
    moderationFn?: (input: ModeratePublicGroupInboundInput) => Promise<ModeratePublicGroupOutcome>;
  } = {},
): Promise<IngestTelegramUpdatesResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const takeoverMs = opts.adminTakeoverMs ?? DEFAULT_ADMIN_TAKEOVER_MS;
  const decryptFn = opts.decryptTokenFn ?? decrypt;
  const piiRedactionFn = opts.piiRedactionFn ?? handlePublicGroupPiiRedaction;
  const moderationFn = opts.moderationFn ?? moderatePublicGroupInbound;

  const [bot] = await db.select().from(telegramBots).where(eq(telegramBots.id, botId)).limit(1);

  if (!bot) {
    throw new Error(`telegram_bot_not_found:${botId}`);
  }

  let allowedChatIds = asNumberArray(bot.allowedChatIdsJson);
  const adminTgUserIds = asNumberArray(bot.adminTgUserIdsJson);
  const botNumericId = Number(bot.botUid);
  const botUserId = Number.isFinite(botNumericId) ? botNumericId : null;

  const hasGroupUpdates = updates.some(
    (u) => u?.message?.chat?.type !== undefined && u.message.chat.type !== 'private',
  );
  let siteDomain: string | null = null;
  let siteName: string | null = null;
  let moderationPolicy: TelegramModerationPolicy = opts.moderationPolicy ?? {
    ...DEFAULT_TELEGRAM_MODERATION_POLICY,
  };
  let policyLoadFailed = false;
  if (hasGroupUpdates) {
    const [siteRow] = await db
      .select({ domain: sites.domain, name: sites.name })
      .from(sites)
      .where(eq(sites.id, bot.siteId))
      .limit(1);
    siteDomain = siteRow?.domain ?? null;
    siteName = siteRow?.name ?? null;
    if (!opts.moderationPolicy) {
      try {
        moderationPolicy = await getSiteTelegramModerationPolicy(db, bot.siteId);
      } catch (err) {
        // Fail safe on transient DB errors: never run destructive external
        // Telegram API actions when policy could not be read, while still
        // scrubbing local buffers/quoted context deterministically.
        policyLoadFailed = true;
        console.warn(
          `[telegram/ingest] moderation policy load failed site=${bot.siteId}, failing safe to off: ${(err as Error).message}`,
        );
        moderationPolicy = {
          mode: 'off',
          piiAutoRedact: false,
          autoRestrictThreshold: DEFAULT_TELEGRAM_MODERATION_POLICY.autoRestrictThreshold,
          flagReviewThreshold: DEFAULT_TELEGRAM_MODERATION_POLICY.flagReviewThreshold,
        };
      }
    }
  }

  const result: IngestTelegramUpdatesResult = {
    botId: bot.id,
    received: updates.length,
    deduped: 0,
    buffered: 0,
    ignored: 0,
    adminTakeovers: 0,
    chatMigrations: 0,
    linksVerified: 0,
    piiRedacted: 0,
    moderated: 0,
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

      if (classified.kind === 'start_greeting') {
        return { kind: 'start_greeting' as const };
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

      // Phase 2A PII fast-path: synchronous pure-regex scan BEFORE buffering so raw
      // secrets/emails/phones/order IDs/tx hashes/wallets never enter buffers, quoted
      // context, tickets, or Decision 2 prompts. Quoted excerpts are scrubbed for ALL
      // public_group messages (including external sender_chat identities) and local
      // scrubbing stays active on transient policy DB read errors. External Telegram
      // deletion & redirect notice run ONLY for individual senders after commit and
      // only when policy was successfully loaded with piiAutoRedact enabled.
      const isPublicGroup = classified.visibility === 'public_group';
      const isPublicGroupUserMsg = isPublicGroup && classified.individualSender;
      const shouldScrubLocalPii =
        isPublicGroup && (policyLoadFailed || moderationPolicy.piiAutoRedact);
      const piiScan = shouldScrubLocalPii
        ? scanPublicGroupPii(classified.effectiveText, { siteDomain })
        : { matched: false, flags: [] as string[], redactedText: classified.effectiveText };
      const textForBuffer = piiScan.matched ? piiScan.redactedText : classified.effectiveText;

      const rawQuotedExcerpt = classified.quotedContext?.excerpt ?? null;
      const quotedExcerptForStore =
        shouldScrubLocalPii && rawQuotedExcerpt
          ? scanPublicGroupPii(rawQuotedExcerpt, { siteDomain }).redactedText
          : rawQuotedExcerpt;

      const mappedAttachment = mapAttachment(classified.attachment);
      const rawMappedQuoted = mapQuotedContext(classified.quotedContext);
      const mappedQuoted =
        rawMappedQuoted && quotedExcerptForStore !== rawQuotedExcerpt
          ? { ...rawMappedQuoted, text: quotedExcerptForStore || null }
          : rawMappedQuoted;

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
          .for('update')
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
          const nextCombinedText = appendBufferedMessageText(existing.combinedText, textForBuffer);
          const wasGreeting =
            existingAttachments.length === 0 && isLowSignalTgGreeting(existing.combinedText);
          const isNowGreeting =
            nextAttachments.length === 0 && isLowSignalTgGreeting(nextCombinedText);
          const candidateDebounceMs = now.getTime() + bot.debounceSecs * 1000;
          // Extend maxHoldUntil only if a substantive follow-up arrives after an
          // observation window has already elapsed without flushing.
          const nextMaxHoldUntil =
            wasGreeting && !isNowGreeting && existing.maxHoldUntil.getTime() < now.getTime()
              ? new Date(now.getTime() + bot.maxHoldSecs * 1000)
              : existing.maxHoldUntil;
          const nextDebounceUntil =
            wasGreeting && isNowGreeting
              ? existing.debounceUntil
              : new Date(Math.min(candidateDebounceMs, nextMaxHoldUntil.getTime()));

          const [updatedBuf] = await tx
            .update(telegramInboundBuffers)
            .set({
              tgUsername: classified.tgUsername ?? existing.tgUsername,
              replyToMessageId: existing.replyToMessageId ?? classified.replyToMessageId,
              quotedContextJson: existing.quotedContextJson ?? mappedQuoted,
              messageIdsJson: nextMessageIds,
              combinedText: nextCombinedText,
              attachmentsJson: nextAttachments,
              debounceUntil: nextDebounceUntil,
              maxHoldUntil: nextMaxHoldUntil,
            })
            .where(
              and(
                eq(telegramInboundBuffers.id, existing.id),
                eq(telegramInboundBuffers.state, 'buffering'),
              ),
            )
            .returning({ id: telegramInboundBuffers.id });

          // If flush concurrently claimed/finished the buffer before our update,
          // fall through and insert a fresh buffering row so the message is never lost.
          if (updatedBuf) {
            return {
              kind: 'buffered' as const,
              isPublicGroupUserMsg,
              piiMatched: piiScan.matched,
              sanitizedText: textForBuffer,
              sanitizedQuotedExcerpt: quotedExcerptForStore,
            };
          }
        }
      }

      const isGreetingCandidate =
        classified.individualSender && !mappedAttachment && isLowSignalTgGreeting(textForBuffer);
      let useGreetingObservationWindow = false;
      if (isGreetingCandidate) {
        const threadTopicPredicate =
          classified.topicId === null
            ? isNull(inboxThreads.tgTopicId)
            : eq(inboxThreads.tgTopicId, classified.topicId);
        const [activeThread] = await tx
          .select({ id: inboxThreads.id })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, bot.siteId),
              eq(inboxThreads.channel, 'telegram'),
              eq(inboxThreads.tgBotId, bot.id),
              eq(inboxThreads.tgChatId, classified.chatId),
              threadTopicPredicate,
              eq(inboxThreads.tgUserId, classified.tgUserId),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
            ),
          )
          .limit(1);
        useGreetingObservationWindow = !activeThread;
      }

      const maxHoldUntil = useGreetingObservationWindow
        ? new Date(now.getTime() + LOW_SIGNAL_GREETING_HOLD_SECS * 1000)
        : new Date(now.getTime() + bot.maxHoldSecs * 1000);
      const debounceUntil = useGreetingObservationWindow
        ? maxHoldUntil
        : new Date(Math.min(maxHoldUntil.getTime(), now.getTime() + bot.debounceSecs * 1000));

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
        combinedText: textForBuffer,
        attachmentsJson: mappedAttachment ? [mappedAttachment] : [],
        state: 'buffering',
        firstSeenAt: now,
        debounceUntil,
        maxHoldUntil,
        flushedThreadId: null,
      });

      return {
        kind: 'buffered' as const,
        isPublicGroupUserMsg,
        piiMatched: piiScan.matched,
        sanitizedText: textForBuffer,
        sanitizedQuotedExcerpt: quotedExcerptForStore,
      };
    });

    if (outcome.kind === 'deduped') result.deduped += 1;
    else if (outcome.kind === 'ignored') result.ignored += 1;
    else if (outcome.kind === 'start_greeting' && classified.kind === 'start_greeting') {
      result.ignored += 1;
      const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (token) {
        try {
          await sendMessage(
            token,
            { chatId: classified.chatId, text: START_GREETING_REPLY_TEXT },
            opts.clientOpts,
          );
        } catch (err) {
          console.warn(
            `[telegram/ingest] start greeting reply failed bot=${bot.id} chat=${classified.chatId}: ${(err as Error).message}`,
          );
        }
      }
    } else if (outcome.kind === 'admin_takeover') result.adminTakeovers += 1;
    else if (outcome.kind === 'chat_migrated') {
      allowedChatIds = outcome.updatedAllowed;
      result.chatMigrations += 1;
    } else if (outcome.kind === 'link_verified') {
      result.linksVerified += 1;
    } else if (outcome.kind === 'buffered') {
      result.buffered += 1;

      // Phase 2 post-commit fast-path (OUTSIDE DB tx so no row locks are held during HTTP calls).
      if (outcome.isPublicGroupUserMsg && !policyLoadFailed && classified.kind === 'inbound') {
        const shouldRunExternalPii = outcome.piiMatched && moderationPolicy.piiAutoRedact;
        const needsToken = shouldRunExternalPii || moderationPolicy.mode !== 'off';
        const token = needsToken ? decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId) : null;

        if (shouldRunExternalPii && token) {
          try {
            const piiRes = await piiRedactionFn({
              db,
              orgId: bot.orgId,
              siteId: bot.siteId,
              botId: bot.id,
              botUsername: bot.botUsername,
              token,
              chatId: classified.chatId,
              topicId: classified.topicId,
              messageId: classified.messageId,
              tgUserId: classified.tgUserId,
              tgUsername: classified.tgUsername,
              text: classified.effectiveText,
              siteDomain,
              now,
              clientOpts: opts.clientOpts,
            });
            if (piiRes.matched) result.piiRedacted += 1;
          } catch (err) {
            console.warn(
              `[telegram/ingest] pii redaction failed bot=${bot.id} chat=${classified.chatId}: ${(err as Error).message}`,
            );
          }
        }

        if (moderationPolicy.mode !== 'off' && token) {
          try {
            const modRes = await moderationFn({
              db,
              orgId: bot.orgId,
              siteId: bot.siteId,
              siteName,
              siteDomain,
              botId: bot.id,
              token,
              chatId: classified.chatId,
              topicId: classified.topicId,
              tgUserId: classified.tgUserId,
              tgUsername: classified.tgUsername,
              adminTgUserIds,
              currentMessageId: classified.messageId,
              currentText: outcome.sanitizedText,
              quotedExcerpt: outcome.sanitizedQuotedExcerpt ?? null,
              now,
              policy: moderationPolicy,
              clientOpts: opts.clientOpts,
              decisionConfigured: opts.decisionConfigured,
            });
            if (modRes.outcome === 'restricted') {
              result.moderated += 1;
            }
          } catch (err) {
            console.warn(
              `[telegram/ingest] moderation failed bot=${bot.id} chat=${classified.chatId}: ${(err as Error).message}`,
            );
          }
        }
      }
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
        const res = await ingestTelegramUpdates(bot.id, updates as TgUpdate[], {
          db,
          clientOpts: opts.clientOpts,
        });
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
