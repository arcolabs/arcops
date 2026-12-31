import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  agentJobs,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  siteAgentPolicies,
  telegramBots,
  telegramCustomerLinks,
  telegramInboundBuffers,
  telegramModerationActions,
  telegramModerationOverrides,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { decrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import { emitSiteEvent } from '@/lib/events/emit';
import {
  evaluateTelegramGroupModeration,
  isInboxDecisionConfigured,
  TG_MODERATION_PENALIZABLE_INTENTS,
  type TelegramGroupModerationInputContext,
  type TelegramGroupModerationResult,
} from '@/lib/inbox-decision';
import {
  deleteMessage,
  deleteMessages,
  restrictChatMember,
  TelegramApiError,
  type TelegramChatPermissions,
  type TelegramClientOptions,
} from '@/lib/telegram/client';

export type TelegramModerationMode = 'off' | 'dry_run' | 'semi_auto';

export interface TelegramModerationPolicy {
  mode: TelegramModerationMode;
  piiAutoRedact: boolean;
  autoRestrictThreshold: number;
  flagReviewThreshold: number;
}

export const DEFAULT_TELEGRAM_MODERATION_POLICY: TelegramModerationPolicy = {
  mode: 'semi_auto',
  piiAutoRedact: true,
  autoRestrictThreshold: 0.95,
  flagReviewThreshold: 0.75,
};

export const MUTE_24H_SECONDS = 24 * 60 * 60;
const RECENT_DELETE_WINDOW_MS = 15 * 60 * 1000;
const RECENT_CONTEXT_WINDOW_MS = 30 * 60 * 1000;
const MAX_RECENT_DELETE_MESSAGES = 10;
const MAX_RECENT_CONTEXT_MESSAGES = 5;
const MIN_REPUTATION_MESSAGE_COUNT = 3;
const MIN_REPUTATION_MESSAGE_LENGTH = 15;

export const MUTED_PERMISSIONS: TelegramChatPermissions = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_change_info: false,
  can_invite_users: false,
  can_pin_messages: false,
  can_manage_topics: false,
};

export const UNMUTED_PERMISSIONS: TelegramChatPermissions = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_change_info: false,
  can_invite_users: true,
  can_pin_messages: false,
  can_manage_topics: false,
};

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function asPositiveIntList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const item of raw) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Read per-site Telegram moderation policy from `site_agent_policies.rate_limits_json.telegramModeration`. */
export function readTelegramModerationPolicy(rateLimitsJson: unknown): TelegramModerationPolicy {
  const root = asPlainObject(rateLimitsJson);
  const raw = asPlainObject(root?.telegramModeration);
  if (!raw) return { ...DEFAULT_TELEGRAM_MODERATION_POLICY };

  const mode: TelegramModerationMode =
    raw.mode === 'off' || raw.mode === 'dry_run' || raw.mode === 'semi_auto'
      ? raw.mode
      : DEFAULT_TELEGRAM_MODERATION_POLICY.mode;

  const piiAutoRedact =
    typeof raw.piiAutoRedact === 'boolean'
      ? raw.piiAutoRedact
      : DEFAULT_TELEGRAM_MODERATION_POLICY.piiAutoRedact;

  const autoRestrictThreshold =
    typeof raw.autoRestrictThreshold === 'number'
      ? clampNumber(
          raw.autoRestrictThreshold,
          0.8,
          0.99,
          DEFAULT_TELEGRAM_MODERATION_POLICY.autoRestrictThreshold,
        )
      : DEFAULT_TELEGRAM_MODERATION_POLICY.autoRestrictThreshold;

  const rawFlag =
    typeof raw.flagReviewThreshold === 'number'
      ? clampNumber(
          raw.flagReviewThreshold,
          0.5,
          0.98,
          DEFAULT_TELEGRAM_MODERATION_POLICY.flagReviewThreshold,
        )
      : DEFAULT_TELEGRAM_MODERATION_POLICY.flagReviewThreshold;

  return {
    mode,
    piiAutoRedact,
    autoRestrictThreshold,
    flagReviewThreshold: Math.min(rawFlag, autoRestrictThreshold),
  };
}

export async function getSiteTelegramModerationPolicy(
  db: DBOrTx,
  siteId: number,
): Promise<TelegramModerationPolicy> {
  const [row] = await db
    .select({ rateLimitsJson: siteAgentPolicies.rateLimitsJson })
    .from(siteAgentPolicies)
    .where(eq(siteAgentPolicies.siteId, siteId))
    .limit(1);
  return readTelegramModerationPolicy(row?.rateLimitsJson ?? null);
}

export type TelegramWhitelistReason =
  | 'configured_admin'
  | 'verified_customer'
  | 'manual_trusted'
  | 'reputation_history';

export async function checkTelegramUserWhitelist(
  db: DBOrTx,
  params: {
    siteId: number;
    tgUserId: number;
    adminTgUserIds?: readonly number[];
    overrideRow?: { override: string } | null;
  },
): Promise<{ whitelisted: boolean; reason: TelegramWhitelistReason | null }> {
  if (params.adminTgUserIds?.includes(params.tgUserId)) {
    return { whitelisted: true, reason: 'configured_admin' };
  }

  if (params.overrideRow?.override === 'trusted') {
    return { whitelisted: true, reason: 'manual_trusted' };
  }

  const [verifiedLink] = await db
    .select({ id: telegramCustomerLinks.id })
    .from(telegramCustomerLinks)
    .where(
      and(
        eq(telegramCustomerLinks.siteId, params.siteId),
        eq(telegramCustomerLinks.tgUserId, params.tgUserId),
        eq(telegramCustomerLinks.verified, true),
      ),
    )
    .limit(1);
  if (verifiedLink) {
    return { whitelisted: true, reason: 'verified_customer' };
  }

  if (params.overrideRow === undefined) {
    const [override] = await db
      .select({ override: telegramModerationOverrides.override })
      .from(telegramModerationOverrides)
      .where(
        and(
          eq(telegramModerationOverrides.siteId, params.siteId),
          eq(telegramModerationOverrides.tgUserId, params.tgUserId),
        ),
      )
      .limit(1);
    if (override?.override === 'trusted') {
      return { whitelisted: true, reason: 'manual_trusted' };
    }
  }

  const [rep] = await db
    .select({ cnt: sql<number>`count(*)::int` })
    .from(inboxMessages)
    .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
    .where(
      and(
        eq(inboxMessages.siteId, params.siteId),
        eq(inboxThreads.siteId, params.siteId),
        eq(inboxThreads.channel, 'telegram'),
        eq(inboxThreads.tgUserId, params.tgUserId),
        eq(inboxMessages.direction, 'inbound'),
        or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
        sql`length(trim(coalesce(${inboxMessages.bodyText}, ''))) >= ${MIN_REPUTATION_MESSAGE_LENGTH}`,
      ),
    );
  if (Number(rep?.cnt ?? 0) >= MIN_REPUTATION_MESSAGE_COUNT) {
    return { whitelisted: true, reason: 'reputation_history' };
  }

  return { whitelisted: false, reason: null };
}

export async function collectRecentUserMessageIds(
  db: DBOrTx,
  params: {
    siteId: number;
    chatId: number;
    tgUserId: number;
    currentMessageId?: number | null;
    since: Date;
    limit?: number;
  },
): Promise<number[]> {
  const maxIds = params.limit ?? MAX_RECENT_DELETE_MESSAGES;
  const ids = new Set<number>();
  if (
    params.currentMessageId != null &&
    Number.isSafeInteger(params.currentMessageId) &&
    params.currentMessageId > 0
  ) {
    ids.add(params.currentMessageId);
  }

  const buffers = await db
    .select({ messageIdsJson: telegramInboundBuffers.messageIdsJson })
    .from(telegramInboundBuffers)
    .where(
      and(
        eq(telegramInboundBuffers.siteId, params.siteId),
        eq(telegramInboundBuffers.chatId, params.chatId),
        eq(telegramInboundBuffers.tgUserId, params.tgUserId),
        gte(telegramInboundBuffers.firstSeenAt, params.since),
      ),
    )
    .orderBy(desc(telegramInboundBuffers.id))
    .limit(10);

  for (const row of buffers) {
    for (const msgId of asPositiveIntList(row.messageIdsJson)) {
      ids.add(msgId);
    }
  }

  const messages = await db
    .select({ channelMetaJson: inboxMessages.channelMetaJson })
    .from(inboxMessages)
    .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
    .where(
      and(
        eq(inboxMessages.siteId, params.siteId),
        eq(inboxThreads.siteId, params.siteId),
        eq(inboxThreads.channel, 'telegram'),
        eq(inboxThreads.tgChatId, params.chatId),
        eq(inboxThreads.tgUserId, params.tgUserId),
        eq(inboxMessages.direction, 'inbound'),
        gte(inboxMessages.receivedAt, params.since),
      ),
    )
    .orderBy(desc(inboxMessages.receivedAt))
    .limit(10);

  for (const row of messages) {
    const meta = asPlainObject(row.channelMetaJson);
    for (const msgId of asPositiveIntList(meta?.tg_message_ids)) {
      ids.add(msgId);
    }
  }

  return [...ids].sort((a, b) => b - a).slice(0, maxIds);
}

async function collectRecentUserMessageTexts(
  db: DBOrTx,
  params: {
    siteId: number;
    chatId: number;
    tgUserId: number;
    since: Date;
    limit?: number;
  },
): Promise<string[]> {
  const maxMsgs = params.limit ?? MAX_RECENT_CONTEXT_MESSAGES;
  const collected: Array<{ at: number; text: string }> = [];

  const buffers = await db
    .select({
      combinedText: telegramInboundBuffers.combinedText,
      firstSeenAt: telegramInboundBuffers.firstSeenAt,
    })
    .from(telegramInboundBuffers)
    .where(
      and(
        eq(telegramInboundBuffers.siteId, params.siteId),
        eq(telegramInboundBuffers.chatId, params.chatId),
        eq(telegramInboundBuffers.tgUserId, params.tgUserId),
        gte(telegramInboundBuffers.firstSeenAt, params.since),
      ),
    )
    .orderBy(desc(telegramInboundBuffers.firstSeenAt))
    .limit(maxMsgs);

  for (const row of buffers) {
    const text = row.combinedText?.trim();
    if (text) {
      collected.push({ at: row.firstSeenAt.getTime(), text });
    }
  }

  const messages = await db
    .select({
      bodyText: inboxMessages.bodyText,
      receivedAt: inboxMessages.receivedAt,
    })
    .from(inboxMessages)
    .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
    .where(
      and(
        eq(inboxMessages.siteId, params.siteId),
        eq(inboxThreads.siteId, params.siteId),
        eq(inboxThreads.channel, 'telegram'),
        eq(inboxThreads.tgChatId, params.chatId),
        eq(inboxThreads.tgUserId, params.tgUserId),
        eq(inboxMessages.direction, 'inbound'),
        gte(inboxMessages.receivedAt, params.since),
      ),
    )
    .orderBy(desc(inboxMessages.receivedAt))
    .limit(maxMsgs);

  for (const row of messages) {
    const text = row.bodyText?.trim();
    if (text) {
      collected.push({ at: row.receivedAt.getTime(), text });
    }
  }

  const seen = new Set<string>();
  return collected
    .sort((a, b) => a.at - b.at)
    .map((item) => item.text)
    .filter((text) => {
      if (seen.has(text)) return false;
      seen.add(text);
      return true;
    })
    .slice(-maxMsgs);
}

export interface ModeratePublicGroupInboundInput {
  db?: DBOrTx;
  orgId: string;
  siteId: number;
  siteName?: string | null;
  siteDomain?: string | null;
  siteOneLiner?: string | null;
  botId: number | null;
  token: string;
  chatId: number;
  topicId?: number | null;
  tgUserId: number;
  tgUsername?: string | null;
  adminTgUserIds?: readonly number[];
  threadId?: number | null;
  currentMessageId: number;
  currentText: string;
  quotedExcerpt?: string | null;
  now?: Date;
  policy?: TelegramModerationPolicy;
  clientOpts?: TelegramClientOptions;
  decisionConfigured?: boolean;
  evaluateFn?: (ctx: TelegramGroupModerationInputContext) => Promise<TelegramGroupModerationResult>;
  deleteMessageFn?: typeof deleteMessage;
  deleteMessagesFn?: typeof deleteMessages;
  restrictChatMemberFn?: typeof restrictChatMember;
  emitEventFn?: typeof emitSiteEvent;
}

export type ModeratePublicGroupOutcome =
  | { outcome: 'disabled' }
  | { outcome: 'whitelisted'; reason: TelegramWhitelistReason }
  | { outcome: 'skipped_unconfigured' }
  | { outcome: 'allowed'; evaluation: TelegramGroupModerationResult }
  | {
      outcome: 'dry_run_would_restrict';
      source: 'blocked_override' | 'decision_model';
      actionId: number | null;
      evaluation?: TelegramGroupModerationResult;
    }
  | {
      outcome: 'flagged_review';
      actionId: number | null;
      evaluation: TelegramGroupModerationResult;
    }
  | {
      outcome: 'restricted';
      source: 'blocked_override' | 'decision_model';
      status: 'applied' | 'failed';
      deletedMessageIds: number[];
      actionId: number | null;
      evaluation?: TelegramGroupModerationResult;
    };

async function applyRestrictAndCleanup(params: {
  db: DBOrTx;
  orgId: string;
  siteId: number;
  botId: number | null;
  token: string;
  chatId: number;
  tgUserId: number;
  tgUsername?: string | null;
  threadId?: number | null;
  currentMessageId: number;
  now: Date;
  source: 'blocked_override' | 'decision_model';
  decisionIntent: string | null;
  decisionConfidence: number | null;
  reason: string;
  excerpt: string;
  clientOpts?: TelegramClientOptions;
  deleteMessageFn: typeof deleteMessage;
  deleteMessagesFn: typeof deleteMessages;
  restrictChatMemberFn: typeof restrictChatMember;
  emitEventFn: typeof emitSiteEvent;
}): Promise<{
  status: 'applied' | 'failed';
  deletedMessageIds: number[];
  actionId: number | null;
}> {
  const since = new Date(params.now.getTime() - RECENT_DELETE_WINDOW_MS);
  const messageIds = await collectRecentUserMessageIds(params.db, {
    siteId: params.siteId,
    chatId: params.chatId,
    tgUserId: params.tgUserId,
    currentMessageId: params.currentMessageId,
    since,
    limit: MAX_RECENT_DELETE_MESSAGES,
  });

  const deletedMessageIds: number[] = [];
  const errors: string[] = [];

  if (messageIds.length === 1) {
    try {
      await params.deleteMessageFn(
        params.token,
        { chatId: params.chatId, messageId: messageIds[0]! },
        params.clientOpts,
      );
      deletedMessageIds.push(messageIds[0]!);
    } catch (err) {
      errors.push(`delete:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
    }
  } else if (messageIds.length > 1) {
    try {
      await params.deleteMessagesFn(
        params.token,
        { chatId: params.chatId, messageIds },
        params.clientOpts,
      );
      deletedMessageIds.push(...messageIds);
    } catch (err) {
      errors.push(`delete_batch:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
    }
  }

  let restrictOk = false;
  const untilDate = Math.floor(params.now.getTime() / 1000) + MUTE_24H_SECONDS;
  try {
    await params.restrictChatMemberFn(
      params.token,
      {
        chatId: params.chatId,
        userId: params.tgUserId,
        permissions: MUTED_PERMISSIONS,
        untilDate,
      },
      params.clientOpts,
    );
    restrictOk = true;
  } catch (err) {
    errors.push(`restrict:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
  }

  // Cancel active buffering rows for this sender in this chat.
  await params.db
    .update(telegramInboundBuffers)
    .set({ state: 'done' })
    .where(
      and(
        eq(telegramInboundBuffers.siteId, params.siteId),
        eq(telegramInboundBuffers.chatId, params.chatId),
        eq(telegramInboundBuffers.tgUserId, params.tgUserId),
        eq(telegramInboundBuffers.state, 'buffering'),
      ),
    );

  // Mark active thread as spam, reject pending drafts, and cancel pending agent jobs.
  const threadCond =
    params.threadId != null
      ? and(eq(inboxThreads.id, params.threadId), eq(inboxThreads.siteId, params.siteId))
      : and(
          eq(inboxThreads.siteId, params.siteId),
          eq(inboxThreads.channel, 'telegram'),
          eq(inboxThreads.tgChatId, params.chatId),
          eq(inboxThreads.tgUserId, params.tgUserId),
          inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
        );

  const affectedThreads = await params.db
    .update(inboxThreads)
    .set({
      status: 'closed',
      snoozedUntil: null,
      classification: 'spam',
      classificationReason: params.reason.slice(0, 300),
      unreadForOps: false,
    })
    .where(threadCond)
    .returning({ id: inboxThreads.id });

  const threadIdsToReject = affectedThreads.map((t) => t.id);
  if (params.threadId != null && !threadIdsToReject.includes(params.threadId)) {
    threadIdsToReject.push(params.threadId);
  }
  if (threadIdsToReject.length > 0) {
    await params.db
      .update(inboxDrafts)
      .set({ approvalStatus: 'rejected' })
      .where(
        and(
          eq(inboxDrafts.siteId, params.siteId),
          inArray(inboxDrafts.threadId, threadIdsToReject),
          inArray(inboxDrafts.approvalStatus, ['draft', 'pending_approval']),
        ),
      );
    await params.db
      .update(agentJobs)
      .set({
        status: 'canceled',
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: params.now,
      })
      .where(
        and(
          eq(agentJobs.siteId, params.siteId),
          inArray(agentJobs.threadId, threadIdsToReject),
          inArray(agentJobs.status, ['queued', 'claimed', 'running']),
        ),
      );
  }

  // Only mark applied when the Telegram restrictChatMember call succeeded.
  // If delete succeeded but restrict failed, record status='failed' with exact
  // deletedMessageIdsJson so the partial action stays visible and accurate.
  const status: 'applied' | 'failed' = restrictOk ? 'applied' : 'failed';
  const fullReason = errors.length > 0 ? `${params.reason} (${errors.join('; ')})` : params.reason;

  const [actionRow] = await params.db
    .insert(telegramModerationActions)
    .values({
      orgId: params.orgId,
      siteId: params.siteId,
      botId: params.botId,
      chatId: params.chatId,
      tgUserId: params.tgUserId,
      tgUsername: params.tgUsername ?? null,
      threadId: params.threadId ?? affectedThreads[0]?.id ?? null,
      kind: 'competitor_spam',
      action: 'delete_and_restrict_24h',
      status,
      deletedMessageIdsJson: deletedMessageIds,
      decisionIntent: params.decisionIntent,
      decisionConfidence: params.decisionConfidence,
      reason: fullReason,
      createdAt: params.now,
    })
    .returning({ id: telegramModerationActions.id });

  await params
    .emitEventFn(
      params.siteId,
      'inbox.telegram.moderation',
      {
        actionId: actionRow?.id ?? null,
        kind: 'competitor_spam',
        action: 'delete_and_restrict_24h',
        status,
        source: params.source,
        chatId: params.chatId,
        tgUserId: params.tgUserId,
        tgUsername: params.tgUsername ?? null,
        threadId: params.threadId ?? affectedThreads[0]?.id ?? null,
        deletedMessageIds,
        decisionIntent: params.decisionIntent,
        decisionConfidence: params.decisionConfidence,
        reason: fullReason,
        excerpt: params.excerpt.slice(0, 200),
      },
      params.db,
    )
    .catch(() => null);

  return { status, deletedMessageIds, actionId: actionRow?.id ?? null };
}

/**
 * Evaluate and enforce Layer 0 (manual blocked override) and Layer 1
 * (Decision 2 competitor poaching / scam classification) on a Telegram
 * public-group inbound message.
 */
export async function moderatePublicGroupInbound(
  input: ModeratePublicGroupInboundInput,
): Promise<ModeratePublicGroupOutcome> {
  const db = input.db ?? systemDb;
  const now = input.now ?? new Date();
  const policy = input.policy ?? (await getSiteTelegramModerationPolicy(db, input.siteId));

  if (policy.mode === 'off') {
    return { outcome: 'disabled' };
  }

  // Never auto-penalize configured admins.
  if (input.adminTgUserIds?.includes(input.tgUserId)) {
    return { outcome: 'whitelisted', reason: 'configured_admin' };
  }

  const deleteFn = input.deleteMessageFn ?? deleteMessage;
  const deleteBatchFn = input.deleteMessagesFn ?? deleteMessages;
  const restrictFn = input.restrictChatMemberFn ?? restrictChatMember;
  const emitFn = input.emitEventFn ?? emitSiteEvent;

  // Check manual override row once (shared by Layer 0 blocked and whitelist trusted).
  const [overrideRow] = await db
    .select({ override: telegramModerationOverrides.override })
    .from(telegramModerationOverrides)
    .where(
      and(
        eq(telegramModerationOverrides.siteId, input.siteId),
        eq(telegramModerationOverrides.tgUserId, input.tgUserId),
      ),
    )
    .limit(1);

  // Layer 0: explicit operator 'blocked' override.
  if (overrideRow?.override === 'blocked') {
    if (policy.mode === 'dry_run') {
      const [actionRow] = await db
        .insert(telegramModerationActions)
        .values({
          orgId: input.orgId,
          siteId: input.siteId,
          botId: input.botId,
          chatId: input.chatId,
          tgUserId: input.tgUserId,
          tgUsername: input.tgUsername ?? null,
          threadId: input.threadId ?? null,
          kind: 'competitor_spam',
          action: 'dry_run_would_restrict',
          status: 'applied',
          deletedMessageIdsJson: [],
          decisionIntent: 'manual_blocked_override',
          decisionConfidence: 1,
          reason: 'dry_run: user is manually blocked by override',
          createdAt: now,
        })
        .returning({ id: telegramModerationActions.id });

      await emitFn(
        input.siteId,
        'inbox.telegram.moderation',
        {
          actionId: actionRow?.id ?? null,
          kind: 'competitor_spam',
          action: 'dry_run_would_restrict',
          status: 'applied',
          source: 'blocked_override',
          chatId: input.chatId,
          tgUserId: input.tgUserId,
          tgUsername: input.tgUsername ?? null,
          threadId: input.threadId ?? null,
          reason: 'dry_run: user is manually blocked by override',
          excerpt: input.currentText.slice(0, 200),
        },
        db,
      ).catch(() => null);

      return {
        outcome: 'dry_run_would_restrict',
        source: 'blocked_override',
        actionId: actionRow?.id ?? null,
      };
    }

    const res = await applyRestrictAndCleanup({
      db,
      orgId: input.orgId,
      siteId: input.siteId,
      botId: input.botId,
      token: input.token,
      chatId: input.chatId,
      tgUserId: input.tgUserId,
      tgUsername: input.tgUsername,
      threadId: input.threadId,
      currentMessageId: input.currentMessageId,
      now,
      source: 'blocked_override',
      decisionIntent: 'manual_blocked_override',
      decisionConfidence: 1,
      reason: 'manual_blocked_override',
      excerpt: input.currentText,
      clientOpts: input.clientOpts,
      deleteMessageFn: deleteFn,
      deleteMessagesFn: deleteBatchFn,
      restrictChatMemberFn: restrictFn,
      emitEventFn: emitFn,
    });
    return { outcome: 'restricted', source: 'blocked_override', ...res };
  }

  // Whitelist check (ANY skips auto-penalty).
  const whitelist = await checkTelegramUserWhitelist(db, {
    siteId: input.siteId,
    tgUserId: input.tgUserId,
    adminTgUserIds: input.adminTgUserIds,
    overrideRow: overrideRow ?? null,
  });
  if (whitelist.whitelisted && whitelist.reason) {
    return { outcome: 'whitelisted', reason: whitelist.reason };
  }

  // Layer 1: Decision 2 classification.
  const canEvaluate =
    input.evaluateFn !== undefined || (input.decisionConfigured ?? isInboxDecisionConfigured());
  if (!canEvaluate) {
    return { outcome: 'skipped_unconfigured' };
  }

  const contextSince = new Date(now.getTime() - RECENT_CONTEXT_WINDOW_MS);
  const recentMessages = await collectRecentUserMessageTexts(db, {
    siteId: input.siteId,
    chatId: input.chatId,
    tgUserId: input.tgUserId,
    since: contextSince,
    limit: MAX_RECENT_CONTEXT_MESSAGES,
  });

  const evaluate = input.evaluateFn ?? evaluateTelegramGroupModeration;
  const evaluation = await evaluate({
    siteName: input.siteName,
    siteDomain: input.siteDomain,
    siteOneLiner: input.siteOneLiner,
    tgUsername: input.tgUsername,
    recentMessages,
    quotedExcerpt: input.quotedExcerpt,
    currentMessage: input.currentText,
  });

  const isPenalizableIntent = TG_MODERATION_PENALIZABLE_INTENTS.has(evaluation.intent);
  const p = evaluation.isCompetitorOrSpamPitch;

  if (!isPenalizableIntent || p < policy.flagReviewThreshold) {
    return { outcome: 'allowed', evaluation };
  }

  if (p >= policy.autoRestrictThreshold) {
    const reason = `decision_2:${evaluation.intent} (p=${p.toFixed(3)}, risk=${evaluation.moderationRisk.toFixed(2)})`;
    if (policy.mode === 'dry_run') {
      const [actionRow] = await db
        .insert(telegramModerationActions)
        .values({
          orgId: input.orgId,
          siteId: input.siteId,
          botId: input.botId,
          chatId: input.chatId,
          tgUserId: input.tgUserId,
          tgUsername: input.tgUsername ?? null,
          threadId: input.threadId ?? null,
          kind: 'competitor_spam',
          action: 'dry_run_would_restrict',
          status: 'applied',
          deletedMessageIdsJson: [],
          decisionIntent: evaluation.intent,
          decisionConfidence: p,
          reason: `dry_run: ${reason}`,
          createdAt: now,
        })
        .returning({ id: telegramModerationActions.id });

      await emitFn(
        input.siteId,
        'inbox.telegram.moderation',
        {
          actionId: actionRow?.id ?? null,
          kind: 'competitor_spam',
          action: 'dry_run_would_restrict',
          status: 'applied',
          source: 'decision_model',
          chatId: input.chatId,
          tgUserId: input.tgUserId,
          tgUsername: input.tgUsername ?? null,
          threadId: input.threadId ?? null,
          decisionIntent: evaluation.intent,
          decisionConfidence: p,
          moderationRisk: evaluation.moderationRisk,
          reason: `dry_run: ${reason}`,
          excerpt: input.currentText.slice(0, 200),
        },
        db,
      ).catch(() => null);

      return {
        outcome: 'dry_run_would_restrict',
        source: 'decision_model',
        actionId: actionRow?.id ?? null,
        evaluation,
      };
    }

    const res = await applyRestrictAndCleanup({
      db,
      orgId: input.orgId,
      siteId: input.siteId,
      botId: input.botId,
      token: input.token,
      chatId: input.chatId,
      tgUserId: input.tgUserId,
      tgUsername: input.tgUsername,
      threadId: input.threadId,
      currentMessageId: input.currentMessageId,
      now,
      source: 'decision_model',
      decisionIntent: evaluation.intent,
      decisionConfidence: p,
      reason,
      excerpt: input.currentText,
      clientOpts: input.clientOpts,
      deleteMessageFn: deleteFn,
      deleteMessagesFn: deleteBatchFn,
      restrictChatMemberFn: restrictFn,
      emitEventFn: emitFn,
    });
    return { outcome: 'restricted', source: 'decision_model', evaluation, ...res };
  }

  // Flagged review band: flagReviewThreshold <= p < autoRestrictThreshold (do NOT delete/restrict).
  const flagReason = `flagged_review:${evaluation.intent} (p=${p.toFixed(3)}, risk=${evaluation.moderationRisk.toFixed(2)})`;
  const [flagRow] = await db
    .insert(telegramModerationActions)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      botId: input.botId,
      chatId: input.chatId,
      tgUserId: input.tgUserId,
      tgUsername: input.tgUsername ?? null,
      threadId: input.threadId ?? null,
      kind: 'competitor_spam',
      action: 'flagged_review',
      status: 'applied',
      deletedMessageIdsJson: [],
      decisionIntent: evaluation.intent,
      decisionConfidence: p,
      reason: flagReason,
      createdAt: now,
    })
    .returning({ id: telegramModerationActions.id });

  await emitFn(
    input.siteId,
    'inbox.telegram.moderation',
    {
      actionId: flagRow?.id ?? null,
      kind: 'competitor_spam',
      action: 'flagged_review',
      status: 'applied',
      source: 'decision_model',
      chatId: input.chatId,
      tgUserId: input.tgUserId,
      tgUsername: input.tgUsername ?? null,
      threadId: input.threadId ?? null,
      decisionIntent: evaluation.intent,
      decisionConfidence: p,
      moderationRisk: evaluation.moderationRisk,
      reason: flagReason,
      excerpt: input.currentText.slice(0, 200),
    },
    db,
  ).catch(() => null);

  return { outcome: 'flagged_review', actionId: flagRow?.id ?? null, evaluation };
}

function isPermanentDeleteError(err: unknown): boolean {
  if (!(err instanceof TelegramApiError)) return false;
  if (err.errorCode === 400 || err.errorCode === 403 || err.errorCode === 404) {
    const desc = err.description.toLowerCase();
    return (
      desc.includes('message to delete not found') ||
      desc.includes("message can't be deleted") ||
      desc.includes('chat not found') ||
      desc.includes('not enough rights')
    );
  }
  return false;
}

export interface DeleteDueModerationNoticesResult {
  checked: number;
  deleted: number;
  failed: number;
}

/**
 * DB-backed cron sweep deleting expired PII redirect notices whose
 * `notice_delete_after <= now` and stamping `notice_deleted_at`.
 */
export async function deleteDueTelegramModerationNotices(
  db: DBOrTx = systemDb,
  now: Date = new Date(),
  opts: {
    limit?: number;
    deleteMessageFn?: typeof deleteMessage;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    clientOpts?: TelegramClientOptions;
  } = {},
): Promise<DeleteDueModerationNoticesResult> {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const deleteFn = opts.deleteMessageFn ?? deleteMessage;
  const decryptFn = opts.decryptTokenFn ?? decrypt;

  const dueRows = await db
    .select({
      id: telegramModerationActions.id,
      siteId: telegramModerationActions.siteId,
      botId: telegramModerationActions.botId,
      chatId: telegramModerationActions.chatId,
      noticeMessageId: telegramModerationActions.noticeMessageId,
    })
    .from(telegramModerationActions)
    .where(
      and(
        isNotNull(telegramModerationActions.noticeMessageId),
        isNotNull(telegramModerationActions.noticeDeleteAfter),
        lte(telegramModerationActions.noticeDeleteAfter, now),
        isNull(telegramModerationActions.noticeDeletedAt),
      ),
    )
    .orderBy(asc(telegramModerationActions.noticeDeleteAfter))
    .limit(limit);

  if (dueRows.length === 0) {
    return { checked: 0, deleted: 0, failed: 0 };
  }

  const botIds = [...new Set(dueRows.map((r) => r.botId).filter((id): id is number => id != null))];
  const botTokens = new Map<number, string>();
  if (botIds.length > 0) {
    const bots = await db
      .select({
        id: telegramBots.id,
        encryptedBotToken: telegramBots.encryptedBotToken,
        ciphertextKeyId: telegramBots.ciphertextKeyId,
      })
      .from(telegramBots)
      .where(inArray(telegramBots.id, botIds));

    for (const bot of bots) {
      const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (token) botTokens.set(bot.id, token);
    }
  }

  let deleted = 0;
  let failed = 0;

  for (const row of dueRows) {
    if (row.noticeMessageId == null) continue;
    const token = row.botId != null ? botTokens.get(row.botId) : undefined;
    if (!token) {
      // Bot deleted or token unreadable — stamp noticeDeletedAt so this row stops retrying forever.
      await db
        .update(telegramModerationActions)
        .set({ noticeDeletedAt: now })
        .where(eq(telegramModerationActions.id, row.id));
      failed += 1;
      continue;
    }

    try {
      await deleteFn(
        token,
        { chatId: row.chatId, messageId: row.noticeMessageId },
        opts.clientOpts,
      );
      await db
        .update(telegramModerationActions)
        .set({ noticeDeletedAt: now })
        .where(eq(telegramModerationActions.id, row.id));
      deleted += 1;
    } catch (err) {
      if (isPermanentDeleteError(err)) {
        await db
          .update(telegramModerationActions)
          .set({ noticeDeletedAt: now })
          .where(eq(telegramModerationActions.id, row.id));
      }
      failed += 1;
    }
  }

  return { checked: dueRows.length, deleted, failed };
}
