import { and, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import {
  agentJobs,
  discordBots,
  discordInboundBuffers,
  discordMessagesSeen,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  sites,
  type DiscordInboundAttachment,
  type DiscordQuotedContext,
} from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import {
  deleteChannelMessage,
  sendChannelMessage,
  type DiscordChannel,
  type DiscordClientOptions,
  type DiscordMessage,
} from '@/lib/discord/client';
import {
  classifyDiscordMessage,
  compareSnowflakes,
  isLowSignalTgGreeting,
  type DiscordBotPolicyConfig,
  type DiscordClassifiedMessage,
  type DiscordMediaAttachmentMeta,
  type DiscordQuotedContextMeta,
} from '@/lib/discord/ingest-rules';
import {
  loadDiscordModerationPolicySafe,
  moderateDiscordPublicInbound,
  type DiscordModerationPolicy,
  type ModerateDiscordPublicInboundInput,
  type ModerateDiscordPublicOutcome,
} from '@/lib/discord/moderation';
import {
  handleDiscordPiiRedaction,
  scanPublicGroupPii,
  type HandleDiscordPiiRedactionInput,
  type HandleDiscordPiiRedactionResult,
} from '@/lib/discord/pii-guard';
import { appendBufferedMessageText } from '@/lib/telegram/ingest-rules';

const DEFAULT_STAFF_TAKEOVER_MS = 30 * 60 * 1000;
const STAFF_TAKEOVER_UNREPLIED_WINDOW_MS = 5 * 60 * 1000;
const LOW_SIGNAL_GREETING_HOLD_SECS = 180;

export type DiscordDbHandle = typeof systemDb;

export interface DiscordPiiHookResult {
  deleted?: boolean;
  redactedText?: string | null;
}

export interface DiscordModerationHookResult {
  handled?: boolean;
}

export interface DiscordIngestHooks {
  /** Called outside DB tx for public_group messages (guard_only, public_flat, thread). */
  piiHook?: (input: {
    bot: typeof discordBots.$inferSelect;
    msg: DiscordMessage;
    channel: DiscordChannel;
    classified: Extract<DiscordClassifiedMessage, { kind: 'inbound' | 'guard_only' }>;
    now: Date;
  }) => Promise<DiscordPiiHookResult | null | undefined>;
  /** Called outside DB tx after dedup; returning { handled: true } suppresses buffering. */
  moderationHook?: (input: {
    bot: typeof discordBots.$inferSelect;
    msg: DiscordMessage;
    channel: DiscordChannel;
    classified: Extract<DiscordClassifiedMessage, { kind: 'inbound' | 'guard_only' }>;
    effectiveText: string;
    now: Date;
  }) => Promise<DiscordModerationHookResult | null | undefined>;
}

export interface IngestDiscordEventResult {
  botId: number;
  kind: 'deduped' | 'ignored' | 'guard_only' | 'staff_takeover' | 'buffered' | 'moderated';
  reason?: string;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function mapQuotedContext(raw: DiscordQuotedContextMeta | null): DiscordQuotedContext | null {
  if (!raw) return null;
  return {
    messageId: raw.replyToMessageId,
    senderId: raw.senderId,
    senderUsername: raw.senderUsername,
    senderName: raw.senderName,
    text: raw.excerpt || null,
  };
}

function mapAttachments(raw: readonly DiscordMediaAttachmentMeta[]): DiscordInboundAttachment[] {
  return raw.map((att) => ({
    kind: att.kind,
    id: att.id,
    fileName: att.fileName,
    mimeType: att.mimeType,
    fileSize: att.fileSize,
    url: att.url,
    width: att.width,
    height: att.height,
  }));
}

function buildBotPolicy(bot: typeof discordBots.$inferSelect): DiscordBotPolicyConfig {
  return {
    botUserId: bot.botUid,
    guildId: bot.guildId,
    ticketCategoryIds: asStringArray(bot.ticketCategoryIdsJson),
    forumChannelIds: asStringArray(bot.forumChannelIdsJson),
    publicChannelIds: asStringArray(bot.publicChannelIdsJson),
    guardOnlyChannelIds: asStringArray(bot.guardOnlyChannelIdsJson),
    ticketPanelChannelId: bot.ticketPanelChannelId,
    staffRoleIds: asStringArray(bot.staffRoleIdsJson),
    trustedRoleIds: asStringArray(bot.trustedRoleIdsJson),
    adminDiscordUserIds: asStringArray(bot.adminDiscordUserIdsJson),
  };
}

async function applyStaffTakeover(
  tx: Parameters<Parameters<DiscordDbHandle['transaction']>[0]>[0],
  params: {
    siteId: number;
    botId: number;
    botUid: string;
    guildId: string;
    routeMode: 'ticket' | 'thread' | 'public_flat';
    conversationKey: string | null;
    channelId: string;
    parentChannelId: string | null;
    threadId: string | null;
    messageId: string;
    staffUserId: string;
    staffDisplayName: string | null;
    text: string;
    replyToMessageId: string | null;
    eventDate: Date;
    now: Date;
    takeoverUntil: Date;
  },
): Promise<boolean> {
  let targetThreadId: number | null = null;
  let targetConversationKey: string | null = params.conversationKey;

  if (params.conversationKey !== null) {
    const [matched] = await tx
      .select({ id: inboxThreads.id, conversationKey: inboxThreads.conversationKey })
      .from(inboxThreads)
      .where(
        and(
          eq(inboxThreads.siteId, params.siteId),
          eq(inboxThreads.channel, 'discord'),
          eq(inboxThreads.conversationKey, params.conversationKey),
          inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
        ),
      )
      .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      .limit(1);
    if (matched) {
      targetThreadId = matched.id;
      targetConversationKey = matched.conversationKey;
    }
  } else if (params.replyToMessageId !== null) {
    const extId = `dc:${params.botUid}:${params.channelId}:${params.replyToMessageId}`;
    const [matchedMsg] = await tx
      .select({
        threadId: inboxMessages.threadId,
        conversationKey: inboxThreads.conversationKey,
      })
      .from(inboxMessages)
      .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
      .where(
        and(
          eq(inboxMessages.siteId, params.siteId),
          eq(inboxMessages.externalId, extId),
          eq(inboxThreads.channel, 'discord'),
        ),
      )
      .limit(1);
    if (matchedMsg) {
      targetThreadId = matchedMsg.threadId;
      targetConversationKey = matchedMsg.conversationKey;
    }

    if (targetThreadId === null) {
      const [matchedByMeta] = await tx
        .select({
          threadId: inboxMessages.threadId,
          conversationKey: inboxThreads.conversationKey,
        })
        .from(inboxMessages)
        .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
        .where(
          and(
            eq(inboxMessages.siteId, params.siteId),
            eq(inboxThreads.channel, 'discord'),
            sql`(${inboxMessages.channelMetaJson}->>'dc_message_id' = ${params.replyToMessageId} OR ${inboxMessages.channelMetaJson}->'dc_message_ids' @> ${JSON.stringify([params.replyToMessageId])}::jsonb)`,
          ),
        )
        .orderBy(desc(inboxMessages.id))
        .limit(1);
      if (matchedByMeta) {
        targetThreadId = matchedByMeta.threadId;
        targetConversationKey = matchedByMeta.conversationKey;
      }
    }

    if (targetThreadId === null) {
      const [matchedByCtx] = await tx
        .select({ id: inboxThreads.id, conversationKey: inboxThreads.conversationKey })
        .from(inboxThreads)
        .where(
          and(
            eq(inboxThreads.siteId, params.siteId),
            eq(inboxThreads.channel, 'discord'),
            sql`${inboxThreads.channelContextJson}->>'channel_id' = ${params.channelId}`,
            sql`${inboxThreads.channelContextJson}->>'last_inbound_message_id' = ${params.replyToMessageId}`,
          ),
        )
        .orderBy(desc(inboxThreads.id))
        .limit(1);
      if (matchedByCtx) {
        targetThreadId = matchedByCtx.id;
        targetConversationKey = matchedByCtx.conversationKey;
      }
    }
  }

  const activeBuffers = await tx
    .select({
      id: discordInboundBuffers.id,
      conversationKey: discordInboundBuffers.conversationKey,
      messageIdsJson: discordInboundBuffers.messageIdsJson,
    })
    .from(discordInboundBuffers)
    .where(
      and(
        eq(discordInboundBuffers.botId, params.botId),
        eq(discordInboundBuffers.channelId, params.channelId),
        eq(discordInboundBuffers.state, 'buffering'),
      ),
    )
    .for('update');

  let matchedExplicitBuffers: typeof activeBuffers = [];
  if (targetThreadId === null && params.replyToMessageId !== null) {
    const allChannelBuffers = await tx
      .select({
        id: discordInboundBuffers.id,
        conversationKey: discordInboundBuffers.conversationKey,
        messageIdsJson: discordInboundBuffers.messageIdsJson,
        flushedThreadId: discordInboundBuffers.flushedThreadId,
      })
      .from(discordInboundBuffers)
      .where(
        and(
          eq(discordInboundBuffers.botId, params.botId),
          eq(discordInboundBuffers.channelId, params.channelId),
        ),
      )
      .orderBy(desc(discordInboundBuffers.id));
    const hit = allChannelBuffers.find((buf) =>
      asStringArray(buf.messageIdsJson).includes(params.replyToMessageId!),
    );
    if (hit) {
      matchedExplicitBuffers = activeBuffers.filter(
        (buf) => buf.conversationKey === hit.conversationKey,
      );
      if (hit.flushedThreadId != null) {
        targetThreadId = hit.flushedThreadId;
        targetConversationKey = hit.conversationKey;
      } else {
        const [customerThread] = await tx
          .select({ id: inboxThreads.id, conversationKey: inboxThreads.conversationKey })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, params.siteId),
              eq(inboxThreads.channel, 'discord'),
              eq(inboxThreads.conversationKey, hit.conversationKey),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
          .limit(1);
        if (customerThread) {
          targetThreadId = customerThread.id;
          targetConversationKey = customerThread.conversationKey;
        }
      }
    }
  }

  // Unreplied public_flat staff message: only attach when uniquely 1 active thread
  // had activity in [eventDate - 5m, eventDate + 999ms].
  if (
    targetThreadId === null &&
    params.routeMode === 'public_flat' &&
    params.replyToMessageId === null
  ) {
    const recentCutoff = new Date(params.eventDate.getTime() - STAFF_TAKEOVER_UNREPLIED_WINDOW_MS);
    const eventUpperBound = new Date(params.eventDate.getTime() + 999);
    const recentThreads = await tx
      .select({ id: inboxThreads.id, conversationKey: inboxThreads.conversationKey })
      .from(inboxThreads)
      .where(
        and(
          eq(inboxThreads.siteId, params.siteId),
          eq(inboxThreads.channel, 'discord'),
          sql`${inboxThreads.channelContextJson}->>'channel_id' = ${params.channelId}`,
          sql`COALESCE(${inboxThreads.channelContextJson}->>'is_thread', 'false') <> 'true'`,
          inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
          gte(inboxThreads.lastMessageAt, recentCutoff),
          lte(inboxThreads.lastMessageAt, eventUpperBound),
        ),
      )
      .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      .limit(2);
    if (recentThreads.length === 1) {
      targetThreadId = recentThreads[0]!.id;
      targetConversationKey = recentThreads[0]!.conversationKey;
    }
  }

  // Never cancel buffers that are empty or contain messages newer than the staff message_id
  // (applies to BOTH explicit reply matches and non-explicit matches).
  const candidateBuffers =
    matchedExplicitBuffers.length > 0
      ? matchedExplicitBuffers
      : activeBuffers.filter(
          (buf) => Boolean(targetConversationKey) && buf.conversationKey === targetConversationKey,
        );
  const matchedBufferIds = candidateBuffers
    .filter((buf) => {
      const bufIds = asStringArray(buf.messageIdsJson);
      return (
        bufIds.length > 0 && bufIds.every((id) => compareSnowflakes(id, params.messageId) <= 0)
      );
    })
    .map((buf) => buf.id);

  if (matchedBufferIds.length > 0) {
    await tx
      .update(discordInboundBuffers)
      .set({ state: 'done', flushedThreadId: targetThreadId })
      .where(inArray(discordInboundBuffers.id, matchedBufferIds));
  }

  if (targetThreadId === null) {
    return matchedBufferIds.length > 0;
  }

  const trimmedText = params.text.trim();
  if (trimmedText) {
    const extId = `dc:${params.botUid}:${params.channelId}:${params.messageId}`;
    await tx
      .insert(inboxMessages)
      .values({
        threadId: targetThreadId,
        siteId: params.siteId,
        externalId: extId,
        direction: 'outbound',
        fromEmail: null,
        fromName: params.staffDisplayName,
        senderHandle: params.staffDisplayName,
        toEmailsJson: null,
        ccEmailsJson: [],
        subject: null,
        snippet: trimmedText.slice(0, 200),
        bodyText: trimmedText,
        bodyHtml: null,
        sentByEmail: `dc_staff:${params.staffUserId}`,
        channelMetaJson: {
          dc_guild_id: params.guildId,
          dc_channel_id: params.channelId,
          dc_parent_channel_id: params.parentChannelId,
          dc_thread_id: params.threadId,
          dc_message_id: params.messageId,
          reply_to_message_id: params.replyToMessageId,
          staff_takeover: true,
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

export async function ingestDiscordEvent(
  botId: number,
  msg: DiscordMessage,
  channel: DiscordChannel,
  opts: {
    db?: DiscordDbHandle;
    parentChannel?: DiscordChannel | null;
    now?: Date;
    staffTakeoverMs?: number;
    hooks?: DiscordIngestHooks;
    moderationPolicy?: DiscordModerationPolicy;
    decisionConfigured?: boolean;
    clientOpts?: DiscordClientOptions;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    piiRedactionFn?: (
      input: HandleDiscordPiiRedactionInput,
    ) => Promise<HandleDiscordPiiRedactionResult>;
    moderationFn?: (
      input: ModerateDiscordPublicInboundInput,
    ) => Promise<ModerateDiscordPublicOutcome>;
  } = {},
): Promise<IngestDiscordEventResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const takeoverMs = opts.staffTakeoverMs ?? DEFAULT_STAFF_TAKEOVER_MS;
  const decryptFn = opts.decryptTokenFn ?? decrypt;
  const piiRedactionFn = opts.piiRedactionFn ?? handleDiscordPiiRedaction;
  const moderationFn = opts.moderationFn ?? moderateDiscordPublicInbound;
  const memberRoleIds = asStringArray(msg.member?.roles);

  const [bot] = await db.select().from(discordBots).where(eq(discordBots.id, botId)).limit(1);
  if (!bot) {
    throw new Error(`discord_bot_not_found:${botId}`);
  }
  if (bot.status !== 'active') {
    return { botId: bot.id, kind: 'ignored', reason: 'bot_paused' };
  }

  const classified = classifyDiscordMessage(msg, channel, buildBotPolicy(bot), {
    parentChannel: opts.parentChannel,
    now,
  });

  // Read-only dedup pre-check so replays skip external hooks without committing seen
  // before the durable buffer/takeover write succeeds.
  const [alreadySeen] = await db
    .select({ messageId: discordMessagesSeen.messageId })
    .from(discordMessagesSeen)
    .where(
      and(
        eq(discordMessagesSeen.botId, bot.id),
        eq(discordMessagesSeen.messageId, classified.messageId),
      ),
    )
    .limit(1);

  if (alreadySeen) {
    return { botId: bot.id, kind: 'deduped' };
  }

  if (classified.kind === 'ignore') {
    await db
      .insert(discordMessagesSeen)
      .values({ botId: bot.id, messageId: classified.messageId, seenAt: now })
      .onConflictDoNothing();
    return { botId: bot.id, kind: 'ignored', reason: classified.reason };
  }

  if (classified.kind === 'guard_only') {
    if (!classified.isStaff) {
      if (opts.hooks) {
        let effectiveText = classified.effectiveText;
        if (opts.hooks.piiHook) {
          const pii = await opts.hooks.piiHook({ bot, msg, channel, classified, now });
          if (typeof pii?.redactedText === 'string') {
            effectiveText = pii.redactedText;
          }
        }
        if (opts.hooks.moderationHook) {
          await opts.hooks.moderationHook({ bot, msg, channel, classified, effectiveText, now });
        }
      } else {
        const [{ policy, loadFailed }, siteRows] = await Promise.all([
          opts.moderationPolicy
            ? Promise.resolve({ policy: opts.moderationPolicy, loadFailed: false })
            : loadDiscordModerationPolicySafe(db, bot.siteId),
          db
            .select({ domain: sites.domain, name: sites.name })
            .from(sites)
            .where(eq(sites.id, bot.siteId))
            .limit(1),
        ]);
        const siteDomain = siteRows[0]?.domain ?? null;
        const siteName = siteRows[0]?.name ?? null;
        const piiScan = scanPublicGroupPii(classified.effectiveText, { siteDomain });
        const scrubbedQuoted = classified.quotedContext?.excerpt
          ? scanPublicGroupPii(classified.quotedContext.excerpt, { siteDomain }).redactedText
          : null;
        const token =
          !loadFailed && (policy.piiAutoRedact || policy.mode !== 'off')
            ? decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId)
            : null;

        if (!loadFailed && policy.piiAutoRedact && piiScan.matched && token) {
          try {
            await piiRedactionFn({
              db,
              orgId: bot.orgId,
              siteId: bot.siteId,
              botId: bot.id,
              guildId: classified.guildId,
              channelId: classified.channelId,
              threadIdExternal: classified.threadId,
              messageId: classified.messageId,
              discordUserId: classified.authorId,
              discordUsername: classified.authorUsername,
              ticketPanelChannelId: bot.ticketPanelChannelId,
              text: classified.effectiveText,
              siteDomain,
              now,
              deleteMsg: (chId, msgId) => deleteChannelMessage(token, chId, msgId, opts.clientOpts),
              sendMsg: async (chId, content) => {
                const sent = await sendChannelMessage(token, chId, { content }, opts.clientOpts);
                return { id: sent[0]?.id ?? '' };
              },
            });
          } catch (err) {
            console.warn(
              `[discord/ingest] guard_only pii redaction failed bot=${bot.id} ch=${classified.channelId}: ${(err as Error).message}`,
            );
          }
        }

        if (!loadFailed && policy.mode !== 'off' && token) {
          try {
            await moderationFn({
              db,
              orgId: bot.orgId,
              siteId: bot.siteId,
              siteName,
              siteDomain,
              botId: bot.id,
              token,
              guildId: classified.guildId,
              channelId: classified.channelId,
              channelName: classified.channelName,
              threadIdExternal: classified.threadId,
              threadOwnerId: channel.owner_id ?? null,
              threadTitle: classified.threadTitle,
              routeMode: 'guard_only',
              discordUserId: classified.authorId,
              discordUsername: classified.authorUsername,
              memberRoleIds,
              adminDiscordUserIds: asStringArray(bot.adminDiscordUserIdsJson),
              staffRoleIds: asStringArray(bot.staffRoleIdsJson),
              trustedRoleIds: asStringArray(bot.trustedRoleIdsJson),
              currentMessageId: classified.messageId,
              currentText: piiScan.matched ? piiScan.redactedText : classified.effectiveText,
              quotedExcerpt: scrubbedQuoted,
              now,
              policy,
              clientOpts: opts.clientOpts,
              decisionConfigured: opts.decisionConfigured,
            });
          } catch (err) {
            console.warn(
              `[discord/ingest] guard_only moderation failed bot=${bot.id} ch=${classified.channelId}: ${(err as Error).message}`,
            );
          }
        }
      }
    }
    const [insertedSeen] = await db
      .insert(discordMessagesSeen)
      .values({ botId: bot.id, messageId: classified.messageId, seenAt: now })
      .onConflictDoNothing()
      .returning({ messageId: discordMessagesSeen.messageId });
    if (!insertedSeen) {
      return { botId: bot.id, kind: 'deduped' };
    }
    return { botId: bot.id, kind: 'guard_only' };
  }

  if (classified.kind === 'staff_takeover') {
    const applied = await db.transaction(async (tx) => {
      const [insertedSeen] = await tx
        .insert(discordMessagesSeen)
        .values({ botId: bot.id, messageId: classified.messageId, seenAt: now })
        .onConflictDoNothing()
        .returning({ messageId: discordMessagesSeen.messageId });
      if (!insertedSeen) return false;
      await applyStaffTakeover(tx, {
        siteId: bot.siteId,
        botId: bot.id,
        botUid: bot.botUid,
        guildId: classified.guildId,
        routeMode: classified.routeMode,
        conversationKey: classified.conversationKey,
        channelId: classified.channelId,
        parentChannelId: classified.parentChannelId,
        threadId: classified.threadId,
        messageId: classified.messageId,
        staffUserId: classified.staffUserId,
        staffDisplayName: classified.staffDisplayName,
        text: classified.text,
        replyToMessageId: classified.replyToMessageId,
        eventDate: classified.eventDate,
        now,
        takeoverUntil: new Date(now.getTime() + takeoverMs),
      });
      return true;
    });
    return { botId: bot.id, kind: applied ? 'staff_takeover' : 'deduped' };
  }

  // Run public-group PII & moderation fast-paths OUTSIDE the DB transaction.
  // Private ticket channels (`ticket_category_ids`) are NEVER redacted or moderated.
  let effectiveText = classified.effectiveText;
  let quotedExcerptForStore = classified.quotedContext?.excerpt ?? null;
  if (classified.visibility === 'public_group') {
    if (opts.hooks) {
      if (opts.hooks.piiHook) {
        const pii = await opts.hooks.piiHook({ bot, msg, channel, classified, now });
        if (typeof pii?.redactedText === 'string') {
          effectiveText = pii.redactedText;
        }
      }
      if (opts.hooks.moderationHook) {
        const mod = await opts.hooks.moderationHook({
          bot,
          msg,
          channel,
          classified,
          effectiveText,
          now,
        });
        if (mod?.handled) {
          await db
            .insert(discordMessagesSeen)
            .values({ botId: bot.id, messageId: classified.messageId, seenAt: now })
            .onConflictDoNothing();
          return { botId: bot.id, kind: 'moderated' };
        }
      }
    } else {
      const [{ policy, loadFailed }, siteRows] = await Promise.all([
        opts.moderationPolicy
          ? Promise.resolve({ policy: opts.moderationPolicy, loadFailed: false })
          : loadDiscordModerationPolicySafe(db, bot.siteId),
        db
          .select({ domain: sites.domain, name: sites.name })
          .from(sites)
          .where(eq(sites.id, bot.siteId))
          .limit(1),
      ]);
      const siteDomain = siteRows[0]?.domain ?? null;
      const siteName = siteRows[0]?.name ?? null;
      const shouldScrubLocalPii = loadFailed || policy.piiAutoRedact;
      const piiScan = shouldScrubLocalPii
        ? scanPublicGroupPii(classified.effectiveText, { siteDomain })
        : { matched: false, flags: [] as string[], redactedText: classified.effectiveText };
      effectiveText = piiScan.matched ? piiScan.redactedText : classified.effectiveText;
      if (shouldScrubLocalPii && quotedExcerptForStore) {
        quotedExcerptForStore = scanPublicGroupPii(quotedExcerptForStore, {
          siteDomain,
        }).redactedText;
      }

      const token =
        !loadFailed && ((policy.piiAutoRedact && piiScan.matched) || policy.mode !== 'off')
          ? decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId)
          : null;

      if (!loadFailed && policy.piiAutoRedact && piiScan.matched && token) {
        try {
          await piiRedactionFn({
            db,
            orgId: bot.orgId,
            siteId: bot.siteId,
            botId: bot.id,
            guildId: classified.guildId,
            channelId: classified.channelId,
            threadIdExternal: classified.threadId,
            messageId: classified.messageId,
            discordUserId: classified.discordUserId,
            discordUsername: classified.discordUsername,
            ticketPanelChannelId: bot.ticketPanelChannelId,
            text: classified.effectiveText,
            siteDomain,
            now,
            deleteMsg: (chId, msgId) => deleteChannelMessage(token, chId, msgId, opts.clientOpts),
            sendMsg: async (chId, content) => {
              const sent = await sendChannelMessage(token, chId, { content }, opts.clientOpts);
              return { id: sent[0]?.id ?? '' };
            },
          });
        } catch (err) {
          console.warn(
            `[discord/ingest] pii redaction failed bot=${bot.id} ch=${classified.channelId}: ${(err as Error).message}`,
          );
        }
      }

      if (!loadFailed && policy.mode !== 'off' && token) {
        try {
          const modRes = await moderationFn({
            db,
            orgId: bot.orgId,
            siteId: bot.siteId,
            siteName,
            siteDomain,
            botId: bot.id,
            token,
            guildId: classified.guildId,
            channelId: classified.channelId,
            channelName: classified.channelName,
            threadIdExternal: classified.threadId,
            threadOwnerId: channel.owner_id ?? null,
            threadTitle: classified.threadTitle,
            routeMode: classified.routeMode === 'thread' ? 'thread' : 'public_flat',
            conversationKey: classified.conversationKey,
            discordUserId: classified.discordUserId,
            discordUsername: classified.discordUsername,
            memberRoleIds,
            adminDiscordUserIds: asStringArray(bot.adminDiscordUserIdsJson),
            staffRoleIds: asStringArray(bot.staffRoleIdsJson),
            trustedRoleIds: asStringArray(bot.trustedRoleIdsJson),
            currentMessageId: classified.messageId,
            currentText: effectiveText,
            quotedExcerpt: quotedExcerptForStore,
            now,
            policy,
            clientOpts: opts.clientOpts,
            decisionConfigured: opts.decisionConfigured,
          });
          if (modRes.outcome === 'timed_out') {
            await db
              .insert(discordMessagesSeen)
              .values({ botId: bot.id, messageId: classified.messageId, seenAt: now })
              .onConflictDoNothing();
            return { botId: bot.id, kind: 'moderated' };
          }
        } catch (err) {
          console.warn(
            `[discord/ingest] moderation failed bot=${bot.id} ch=${classified.channelId}: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  const mappedAttachments = mapAttachments(classified.attachments);
  const rawMappedQuoted = mapQuotedContext(classified.quotedContext);
  const mappedQuoted =
    rawMappedQuoted && quotedExcerptForStore !== (classified.quotedContext?.excerpt ?? null)
      ? { ...rawMappedQuoted, text: quotedExcerptForStore || null }
      : rawMappedQuoted;

  // Atomically commit discord_messages_seen + buffer write so transient DB failures
  // roll back seen and never silently drop messages on replay.
  const buffered = await db.transaction(async (tx) => {
    const [insertedSeen] = await tx
      .insert(discordMessagesSeen)
      .values({ botId: bot.id, messageId: classified.messageId, seenAt: now })
      .onConflictDoNothing()
      .returning({ messageId: discordMessagesSeen.messageId });
    if (!insertedSeen) {
      return false;
    }

    const lockKey = `dc-buf:${bot.id}:${classified.conversationKey}:${classified.discordUserId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    const [existing] = await tx
      .select()
      .from(discordInboundBuffers)
      .where(
        and(
          eq(discordInboundBuffers.botId, bot.id),
          eq(discordInboundBuffers.conversationKey, classified.conversationKey),
          eq(discordInboundBuffers.discordUserId, classified.discordUserId),
          eq(discordInboundBuffers.state, 'buffering'),
        ),
      )
      .for('update')
      .limit(1);

    if (existing) {
      const existingIds = asStringArray(existing.messageIdsJson);
      const nextMessageIds = existingIds.includes(classified.messageId)
        ? existingIds
        : [...existingIds, classified.messageId];
      const existingAttachments = Array.isArray(existing.attachmentsJson)
        ? (existing.attachmentsJson as DiscordInboundAttachment[])
        : [];
      const nextAttachments = [...existingAttachments, ...mappedAttachments];
      const nextCombinedText = appendBufferedMessageText(existing.combinedText, effectiveText);

      const isPublicFlat = classified.routeMode === 'public_flat';
      const wasGreeting =
        isPublicFlat &&
        existingAttachments.length === 0 &&
        isLowSignalTgGreeting(existing.combinedText);
      const isNowGreeting =
        isPublicFlat && nextAttachments.length === 0 && isLowSignalTgGreeting(nextCombinedText);
      const candidateDebounceMs = now.getTime() + bot.debounceSecs * 1000;
      const nextMaxHoldUntil =
        wasGreeting && !isNowGreeting && existing.maxHoldUntil.getTime() < now.getTime()
          ? new Date(now.getTime() + bot.maxHoldSecs * 1000)
          : existing.maxHoldUntil;
      const nextDebounceUntil =
        wasGreeting && isNowGreeting
          ? existing.debounceUntil
          : new Date(Math.min(candidateDebounceMs, nextMaxHoldUntil.getTime()));

      const [updatedBuf] = await tx
        .update(discordInboundBuffers)
        .set({
          discordUsername: classified.discordUsername ?? existing.discordUsername,
          channelName: classified.channelName ?? existing.channelName,
          threadTitle: classified.threadTitle ?? existing.threadTitle,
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
            eq(discordInboundBuffers.id, existing.id),
            eq(discordInboundBuffers.state, 'buffering'),
          ),
        )
        .returning({ id: discordInboundBuffers.id });

      if (updatedBuf) {
        return true;
      }
    }

    const isGreetingCandidate =
      classified.routeMode === 'public_flat' &&
      mappedAttachments.length === 0 &&
      isLowSignalTgGreeting(effectiveText);
    let useGreetingObservationWindow = false;
    if (isGreetingCandidate) {
      const [activeThread] = await tx
        .select({ id: inboxThreads.id })
        .from(inboxThreads)
        .where(
          and(
            eq(inboxThreads.siteId, bot.siteId),
            eq(inboxThreads.channel, 'discord'),
            eq(inboxThreads.conversationKey, classified.conversationKey),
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

    await tx.insert(discordInboundBuffers).values({
      botId: bot.id,
      siteId: bot.siteId,
      guildId: classified.guildId,
      channelId: classified.channelId,
      parentChannelId: classified.parentChannelId,
      threadId: classified.threadId,
      conversationKey: classified.conversationKey,
      visibility: classified.visibility,
      discordUserId: classified.discordUserId,
      discordUsername: classified.discordUsername,
      channelName: classified.channelName,
      threadTitle: classified.threadTitle,
      replyToMessageId: classified.replyToMessageId,
      quotedContextJson: mappedQuoted,
      messageIdsJson: [classified.messageId],
      combinedText: effectiveText,
      attachmentsJson: mappedAttachments,
      state: 'buffering',
      firstSeenAt: now,
      debounceUntil,
      maxHoldUntil,
      flushedThreadId: null,
    });
    return true;
  });

  return { botId: bot.id, kind: buffered ? 'buffered' : 'deduped' };
}
