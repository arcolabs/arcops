import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  agentJobs,
  discordBots,
  discordCustomerLinks,
  discordInboundBuffers,
  discordModerationActions,
  discordModerationOverrides,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  siteAgentPolicies,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { decrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import {
  bulkDeleteChannelMessages,
  deleteChannelMessage,
  deleteChannelOrThread,
  DiscordApiError,
  timeoutGuildMember,
  type DiscordClientOptions,
} from '@/lib/discord/client';
import { compareSnowflakes } from '@/lib/discord/ingest-rules';
import { emitSiteEvent } from '@/lib/events/emit';
import {
  evaluateCommunityGroupModeration,
  isInboxDecisionConfigured,
  TG_MODERATION_PENALIZABLE_INTENTS,
  type CommunityGroupModerationInputContext,
  type TelegramGroupModerationResult,
} from '@/lib/inbox-decision';

export type DiscordModerationMode = 'off' | 'dry_run' | 'semi_auto';

export interface DiscordModerationPolicy {
  mode: DiscordModerationMode;
  piiAutoRedact: boolean;
  autoTimeoutThreshold: number;
  flagReviewThreshold: number;
}

export const DEFAULT_DISCORD_MODERATION_POLICY: DiscordModerationPolicy = {
  mode: 'semi_auto',
  piiAutoRedact: true,
  autoTimeoutThreshold: 0.95,
  flagReviewThreshold: 0.75,
};

export const TIMEOUT_24H_MS = 24 * 60 * 60 * 1000;
const RECENT_DELETE_WINDOW_MS = 15 * 60 * 1000;
const RECENT_CONTEXT_WINDOW_MS = 30 * 60 * 1000;
const MAX_RECENT_DELETE_MESSAGES = 10;
const MAX_RECENT_CONTEXT_MESSAGES = 5;
const MIN_REPUTATION_MESSAGE_COUNT = 3;
const MIN_REPUTATION_MESSAGE_LENGTH = 15;

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function asStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
    }
  }
  return out;
}

/** Read per-site Discord moderation policy from `site_agent_policies.rate_limits_json.discordModeration`. */
export function readDiscordModerationPolicy(rateLimitsJson: unknown): DiscordModerationPolicy {
  const root = asPlainObject(rateLimitsJson);
  const raw = asPlainObject(root?.discordModeration);
  if (!raw) return { ...DEFAULT_DISCORD_MODERATION_POLICY };

  const mode: DiscordModerationMode =
    raw.mode === 'off' || raw.mode === 'dry_run' || raw.mode === 'semi_auto'
      ? raw.mode
      : DEFAULT_DISCORD_MODERATION_POLICY.mode;

  const piiAutoRedact =
    typeof raw.piiAutoRedact === 'boolean'
      ? raw.piiAutoRedact
      : DEFAULT_DISCORD_MODERATION_POLICY.piiAutoRedact;

  const autoTimeoutThreshold =
    typeof raw.autoTimeoutThreshold === 'number'
      ? clampNumber(
          raw.autoTimeoutThreshold,
          0.8,
          0.99,
          DEFAULT_DISCORD_MODERATION_POLICY.autoTimeoutThreshold,
        )
      : DEFAULT_DISCORD_MODERATION_POLICY.autoTimeoutThreshold;

  const rawFlag =
    typeof raw.flagReviewThreshold === 'number'
      ? clampNumber(
          raw.flagReviewThreshold,
          0.5,
          0.98,
          DEFAULT_DISCORD_MODERATION_POLICY.flagReviewThreshold,
        )
      : DEFAULT_DISCORD_MODERATION_POLICY.flagReviewThreshold;

  return {
    mode,
    piiAutoRedact,
    autoTimeoutThreshold,
    flagReviewThreshold: Math.min(rawFlag, autoTimeoutThreshold),
  };
}

/**
 * Load policy distinguishing missing row (defaults to `semi_auto`) from transient
 * DB read error (fails safe to `mode: 'off', piiAutoRedact: false` so an `off` or
 * `dry_run` site is never escalated into destructive Discord actions).
 */
export async function loadDiscordModerationPolicySafe(
  db: DBOrTx,
  siteId: number,
): Promise<{ policy: DiscordModerationPolicy; loadFailed: boolean }> {
  try {
    const [row] = await db
      .select({ rateLimitsJson: siteAgentPolicies.rateLimitsJson })
      .from(siteAgentPolicies)
      .where(eq(siteAgentPolicies.siteId, siteId))
      .limit(1);
    return { policy: readDiscordModerationPolicy(row?.rateLimitsJson ?? null), loadFailed: false };
  } catch (err) {
    console.warn(
      `[discord/moderation] policy load failed site=${siteId}, failing safe to off: ${(err as Error).message}`,
    );
    return {
      policy: {
        mode: 'off',
        piiAutoRedact: false,
        autoTimeoutThreshold: DEFAULT_DISCORD_MODERATION_POLICY.autoTimeoutThreshold,
        flagReviewThreshold: DEFAULT_DISCORD_MODERATION_POLICY.flagReviewThreshold,
      },
      loadFailed: true,
    };
  }
}

export type DiscordWhitelistReason =
  | 'admin_user'
  | 'staff_role'
  | 'trusted_role'
  | 'verified_customer'
  | 'manual_trusted'
  | 'reputation_history';

export async function checkDiscordUserWhitelist(
  db: DBOrTx,
  params: {
    siteId: number;
    discordUserId: string;
    memberRoleIds?: readonly string[];
    adminDiscordUserIds?: readonly string[];
    staffRoleIds?: readonly string[];
    trustedRoleIds?: readonly string[];
    overrideRow?: { override: string } | null;
  },
): Promise<{ whitelisted: boolean; reason: DiscordWhitelistReason | null }> {
  if (params.adminDiscordUserIds?.includes(params.discordUserId)) {
    return { whitelisted: true, reason: 'admin_user' };
  }

  const roleIds = params.memberRoleIds ?? [];
  if (params.staffRoleIds?.length && roleIds.some((r) => params.staffRoleIds!.includes(r))) {
    return { whitelisted: true, reason: 'staff_role' };
  }
  if (params.trustedRoleIds?.length && roleIds.some((r) => params.trustedRoleIds!.includes(r))) {
    return { whitelisted: true, reason: 'trusted_role' };
  }

  if (params.overrideRow?.override === 'trusted') {
    return { whitelisted: true, reason: 'manual_trusted' };
  }

  const [verifiedLink] = await db
    .select({ id: discordCustomerLinks.id })
    .from(discordCustomerLinks)
    .where(
      and(
        eq(discordCustomerLinks.siteId, params.siteId),
        eq(discordCustomerLinks.discordUserId, params.discordUserId),
        eq(discordCustomerLinks.verified, true),
      ),
    )
    .limit(1);
  if (verifiedLink) {
    return { whitelisted: true, reason: 'verified_customer' };
  }

  if (params.overrideRow === undefined) {
    const [override] = await db
      .select({ override: discordModerationOverrides.override })
      .from(discordModerationOverrides)
      .where(
        and(
          eq(discordModerationOverrides.siteId, params.siteId),
          eq(discordModerationOverrides.discordUserId, params.discordUserId),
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
        eq(inboxThreads.channel, 'discord'),
        sql`${inboxMessages.channelMetaJson}->>'dc_user_id' = ${params.discordUserId}`,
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

export async function collectRecentDiscordUserMessageIds(
  db: DBOrTx,
  params: {
    siteId: number;
    channelId: string;
    discordUserId: string;
    currentMessageId?: string | null;
    since: Date;
    limit?: number;
  },
): Promise<string[]> {
  const maxIds = params.limit ?? MAX_RECENT_DELETE_MESSAGES;
  const ids = new Set<string>();
  if (params.currentMessageId?.trim()) {
    ids.add(params.currentMessageId.trim());
  }

  const buffers = await db
    .select({ messageIdsJson: discordInboundBuffers.messageIdsJson })
    .from(discordInboundBuffers)
    .where(
      and(
        eq(discordInboundBuffers.siteId, params.siteId),
        eq(discordInboundBuffers.channelId, params.channelId),
        eq(discordInboundBuffers.discordUserId, params.discordUserId),
        gte(discordInboundBuffers.firstSeenAt, params.since),
      ),
    )
    .orderBy(desc(discordInboundBuffers.id))
    .limit(10);

  for (const row of buffers) {
    for (const id of asStringIdList(row.messageIdsJson)) {
      ids.add(id);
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
        eq(inboxThreads.channel, 'discord'),
        sql`${inboxMessages.channelMetaJson}->>'dc_user_id' = ${params.discordUserId}`,
        sql`${inboxMessages.channelMetaJson}->>'dc_channel_id' = ${params.channelId}`,
        eq(inboxMessages.direction, 'inbound'),
        gte(inboxMessages.receivedAt, params.since),
      ),
    )
    .orderBy(desc(inboxMessages.receivedAt))
    .limit(10);

  for (const row of messages) {
    const meta = asPlainObject(row.channelMetaJson);
    for (const id of asStringIdList(meta?.dc_message_ids)) {
      ids.add(id);
    }
    if (typeof meta?.dc_message_id === 'string' && meta.dc_message_id.trim()) {
      ids.add(meta.dc_message_id.trim());
    }
  }

  return [...ids].sort((a, b) => compareSnowflakes(b, a)).slice(0, maxIds);
}

async function collectRecentDiscordUserMessageTexts(
  db: DBOrTx,
  params: {
    siteId: number;
    channelId: string;
    discordUserId: string;
    since: Date;
    limit?: number;
  },
): Promise<string[]> {
  const maxMsgs = params.limit ?? MAX_RECENT_CONTEXT_MESSAGES;
  const collected: Array<{ at: number; text: string }> = [];

  const buffers = await db
    .select({
      combinedText: discordInboundBuffers.combinedText,
      firstSeenAt: discordInboundBuffers.firstSeenAt,
    })
    .from(discordInboundBuffers)
    .where(
      and(
        eq(discordInboundBuffers.siteId, params.siteId),
        eq(discordInboundBuffers.channelId, params.channelId),
        eq(discordInboundBuffers.discordUserId, params.discordUserId),
        gte(discordInboundBuffers.firstSeenAt, params.since),
      ),
    )
    .orderBy(desc(discordInboundBuffers.firstSeenAt))
    .limit(maxMsgs);

  for (const row of buffers) {
    const text = row.combinedText?.trim();
    if (text) collected.push({ at: row.firstSeenAt.getTime(), text });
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
        eq(inboxThreads.channel, 'discord'),
        sql`${inboxMessages.channelMetaJson}->>'dc_user_id' = ${params.discordUserId}`,
        sql`${inboxMessages.channelMetaJson}->>'dc_channel_id' = ${params.channelId}`,
        eq(inboxMessages.direction, 'inbound'),
        gte(inboxMessages.receivedAt, params.since),
      ),
    )
    .orderBy(desc(inboxMessages.receivedAt))
    .limit(maxMsgs);

  for (const row of messages) {
    const text = row.bodyText?.trim();
    if (text) collected.push({ at: row.receivedAt.getTime(), text });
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

export interface ModerateDiscordPublicInboundInput {
  db?: DBOrTx;
  orgId: string;
  siteId: number;
  siteName?: string | null;
  siteDomain?: string | null;
  siteOneLiner?: string | null;
  botId: number | null;
  token: string;
  guildId: string;
  channelId: string;
  channelName?: string | null;
  threadIdExternal?: string | null;
  threadOwnerId?: string | null;
  threadTitle?: string | null;
  routeMode: 'guard_only' | 'public_flat' | 'thread';
  conversationKey?: string | null;
  discordUserId: string;
  discordUsername?: string | null;
  memberRoleIds?: readonly string[];
  adminDiscordUserIds?: readonly string[];
  staffRoleIds?: readonly string[];
  trustedRoleIds?: readonly string[];
  inboxThreadId?: number | null;
  currentMessageId: string;
  currentText: string;
  quotedExcerpt?: string | null;
  now?: Date;
  policy?: DiscordModerationPolicy;
  clientOpts?: DiscordClientOptions;
  decisionConfigured?: boolean;
  evaluateFn?: (
    ctx: CommunityGroupModerationInputContext,
  ) => Promise<TelegramGroupModerationResult>;
  bulkDeleteFn?: typeof bulkDeleteChannelMessages;
  deleteThreadFn?: typeof deleteChannelOrThread;
  timeoutMemberFn?: typeof timeoutGuildMember;
  emitEventFn?: typeof emitSiteEvent;
}

export type ModerateDiscordPublicOutcome =
  | { outcome: 'disabled' }
  | { outcome: 'whitelisted'; reason: DiscordWhitelistReason }
  | { outcome: 'skipped_unconfigured' }
  | { outcome: 'allowed'; evaluation: TelegramGroupModerationResult }
  | {
      outcome: 'dry_run_would_timeout';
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
      outcome: 'timed_out';
      source: 'blocked_override' | 'decision_model';
      action: 'delete_and_timeout_24h' | 'delete_thread_and_timeout_24h';
      status: 'applied' | 'failed';
      deletedMessageIds: string[];
      actionId: number | null;
      evaluation?: TelegramGroupModerationResult;
    };

async function applyTimeoutAndCleanup(params: {
  db: DBOrTx;
  orgId: string;
  siteId: number;
  botId: number | null;
  token: string;
  guildId: string;
  channelId: string;
  channelName?: string | null;
  threadIdExternal?: string | null;
  threadOwnerId?: string | null;
  threadTitle?: string | null;
  routeMode: 'guard_only' | 'public_flat' | 'thread';
  conversationKey?: string | null;
  discordUserId: string;
  discordUsername?: string | null;
  inboxThreadId?: number | null;
  currentMessageId: string;
  now: Date;
  source: 'blocked_override' | 'decision_model';
  kind: 'competitor_spam' | 'guard_only_thread';
  decisionIntent: string | null;
  decisionConfidence: number | null;
  reason: string;
  excerpt: string;
  clientOpts?: DiscordClientOptions;
  bulkDeleteFn: typeof bulkDeleteChannelMessages;
  deleteThreadFn: typeof deleteChannelOrThread;
  timeoutMemberFn: typeof timeoutGuildMember;
  emitEventFn: typeof emitSiteEvent;
}): Promise<{
  aborted?: boolean;
  action: 'delete_and_timeout_24h' | 'delete_thread_and_timeout_24h';
  status: 'applied' | 'failed';
  deletedMessageIds: string[];
  actionId: number | null;
}> {
  // Re-check bot status and guild binding right before destructive Discord calls
  // so a concurrent pause or guild rebind never executes stale moderation actions.
  if (params.botId != null) {
    const [liveBot] = await params.db
      .select({ status: discordBots.status, guildId: discordBots.guildId })
      .from(discordBots)
      .where(and(eq(discordBots.id, params.botId), eq(discordBots.siteId, params.siteId)))
      .limit(1);
    if (!liveBot || liveBot.status !== 'active' || liveBot.guildId !== params.guildId) {
      return {
        aborted: true,
        action: 'delete_and_timeout_24h',
        status: 'failed',
        deletedMessageIds: [],
        actionId: null,
      };
    }
  }

  // Only delete the entire thread when the offending user is the verified thread
  // owner AND the offending message is the starter message (thread snowflake).
  const isGuardOnlyStarterByOwner =
    params.routeMode === 'guard_only' &&
    Boolean(params.threadIdExternal) &&
    Boolean(params.threadOwnerId) &&
    params.threadOwnerId === params.discordUserId &&
    params.currentMessageId === params.threadIdExternal;
  const action: 'delete_and_timeout_24h' | 'delete_thread_and_timeout_24h' =
    isGuardOnlyStarterByOwner ? 'delete_thread_and_timeout_24h' : 'delete_and_timeout_24h';

  const deletedMessageIds: string[] = [];
  const errors: string[] = [];

  if (isGuardOnlyStarterByOwner && params.threadIdExternal) {
    try {
      await params.deleteThreadFn(
        params.token,
        params.threadIdExternal,
        params.reason.slice(0, 120),
        params.clientOpts,
      );
      deletedMessageIds.push(params.threadIdExternal);
    } catch (err) {
      errors.push(`delete_thread:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
    }
  } else {
    const since = new Date(params.now.getTime() - RECENT_DELETE_WINDOW_MS);
    const messageIds = await collectRecentDiscordUserMessageIds(params.db, {
      siteId: params.siteId,
      channelId: params.channelId,
      discordUserId: params.discordUserId,
      currentMessageId: params.currentMessageId,
      since,
      limit: MAX_RECENT_DELETE_MESSAGES,
    });
    if (messageIds.length > 0) {
      try {
        const res = await params.bulkDeleteFn(
          params.token,
          params.channelId,
          messageIds,
          params.clientOpts,
        );
        deletedMessageIds.push(...res.deletedIds);
        if (res.failedIds.length > 0) {
          errors.push(`delete_failed_ids:${res.failedIds.length}`);
        }
      } catch (err) {
        errors.push(`delete_batch:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
      }
    }
  }

  let timeoutOk = false;
  const timeoutUntil = new Date(params.now.getTime() + TIMEOUT_24H_MS);
  try {
    await params.timeoutMemberFn(
      params.token,
      params.guildId,
      params.discordUserId,
      timeoutUntil,
      params.reason.slice(0, 120),
      params.clientOpts,
    );
    timeoutOk = true;
  } catch (err) {
    errors.push(`timeout:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
  }

  // Cancel active buffering rows for this sender in this channel (non-guard-only).
  if (params.routeMode !== 'guard_only') {
    await params.db
      .update(discordInboundBuffers)
      .set({ state: 'done' })
      .where(
        and(
          eq(discordInboundBuffers.siteId, params.siteId),
          eq(discordInboundBuffers.channelId, params.channelId),
          eq(discordInboundBuffers.discordUserId, params.discordUserId),
          eq(discordInboundBuffers.state, 'buffering'),
        ),
      );

    const threadCond =
      params.inboxThreadId != null
        ? and(eq(inboxThreads.id, params.inboxThreadId), eq(inboxThreads.siteId, params.siteId))
        : params.conversationKey
          ? and(
              eq(inboxThreads.siteId, params.siteId),
              eq(inboxThreads.channel, 'discord'),
              eq(inboxThreads.conversationKey, params.conversationKey),
              eq(inboxThreads.externalSenderId, params.discordUserId),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
            )
          : and(
              eq(inboxThreads.siteId, params.siteId),
              eq(inboxThreads.channel, 'discord'),
              eq(inboxThreads.externalSenderId, params.discordUserId),
              sql`${inboxThreads.channelContextJson}->>'channel_id' = ${params.channelId}`,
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

    const threadIdsToClean = affectedThreads.map((t) => t.id);
    if (params.inboxThreadId != null && !threadIdsToClean.includes(params.inboxThreadId)) {
      threadIdsToClean.push(params.inboxThreadId);
    }
    if (threadIdsToClean.length > 0) {
      await params.db
        .update(inboxDrafts)
        .set({ approvalStatus: 'rejected' })
        .where(
          and(
            eq(inboxDrafts.siteId, params.siteId),
            inArray(inboxDrafts.threadId, threadIdsToClean),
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
            inArray(agentJobs.threadId, threadIdsToClean),
            inArray(agentJobs.status, ['queued', 'claimed', 'running']),
          ),
        );
    }
  }

  // Honest status: only mark applied when timeout succeeded. Never write a
  // permanent `blocked` override for a temporary 24h timeout!
  const status: 'applied' | 'failed' = timeoutOk ? 'applied' : 'failed';
  const fullReason = errors.length > 0 ? `${params.reason} (${errors.join('; ')})` : params.reason;

  const [actionRow] = await params.db
    .insert(discordModerationActions)
    .values({
      orgId: params.orgId,
      siteId: params.siteId,
      botId: params.botId,
      guildId: params.guildId,
      channelId: params.channelId,
      threadIdExternal: params.threadIdExternal ?? null,
      discordUserId: params.discordUserId,
      discordUsername: params.discordUsername ?? null,
      inboxThreadId: params.inboxThreadId ?? null,
      kind: params.kind,
      action,
      status,
      deletedMessageIdsJson: deletedMessageIds,
      decisionIntent: params.decisionIntent,
      decisionConfidence: params.decisionConfidence,
      reason: fullReason,
      createdAt: params.now,
    })
    .returning({ id: discordModerationActions.id });

  await params
    .emitEventFn(
      params.siteId,
      'inbox.discord.moderation',
      {
        actionId: actionRow?.id ?? null,
        kind: params.kind,
        action,
        status,
        source: params.source,
        guildId: params.guildId,
        channelId: params.channelId,
        channelName: params.channelName ?? null,
        threadIdExternal: params.threadIdExternal ?? null,
        threadTitle: params.threadTitle ?? null,
        threadId: params.inboxThreadId ?? null,
        discordUserId: params.discordUserId,
        discordUsername: params.discordUsername ?? null,
        deletedMessageIds,
        decisionIntent: params.decisionIntent,
        decisionConfidence: params.decisionConfidence,
        reason: fullReason,
        excerpt: params.excerpt.slice(0, 200),
      },
      params.db,
    )
    .catch(() => null);

  return { action, status, deletedMessageIds, actionId: actionRow?.id ?? null };
}

/**
 * Evaluate and enforce Layer 0 (manual blocked override) and Layer 1
 * (shared Decision 2 community moderation) on a Discord public-channel or
 * guard-only inbound message.
 */
export async function moderateDiscordPublicInbound(
  input: ModerateDiscordPublicInboundInput,
): Promise<ModerateDiscordPublicOutcome> {
  const db = input.db ?? systemDb;
  const now = input.now ?? new Date();
  const policy = input.policy ?? (await loadDiscordModerationPolicySafe(db, input.siteId)).policy;

  if (policy.mode === 'off') {
    return { outcome: 'disabled' };
  }

  // Never auto-penalize admins or staff roles (even if a stale override exists).
  if (input.adminDiscordUserIds?.includes(input.discordUserId)) {
    return { outcome: 'whitelisted', reason: 'admin_user' };
  }
  const roleIds = input.memberRoleIds ?? [];
  if (input.staffRoleIds?.length && roleIds.some((r) => input.staffRoleIds!.includes(r))) {
    return { outcome: 'whitelisted', reason: 'staff_role' };
  }

  const bulkDeleteFn = input.bulkDeleteFn ?? bulkDeleteChannelMessages;
  const deleteThreadFn = input.deleteThreadFn ?? deleteChannelOrThread;
  const timeoutMemberFn = input.timeoutMemberFn ?? timeoutGuildMember;
  const emitFn = input.emitEventFn ?? emitSiteEvent;

  const [overrideRow] = await db
    .select({ override: discordModerationOverrides.override })
    .from(discordModerationOverrides)
    .where(
      and(
        eq(discordModerationOverrides.siteId, input.siteId),
        eq(discordModerationOverrides.discordUserId, input.discordUserId),
      ),
    )
    .limit(1);

  const kind: 'competitor_spam' | 'guard_only_thread' =
    input.routeMode === 'guard_only' && Boolean(input.threadIdExternal)
      ? 'guard_only_thread'
      : 'competitor_spam';

  // Layer 0: explicit operator 'blocked' override.
  if (overrideRow?.override === 'blocked') {
    if (policy.mode === 'dry_run') {
      const [actionRow] = await db
        .insert(discordModerationActions)
        .values({
          orgId: input.orgId,
          siteId: input.siteId,
          botId: input.botId,
          guildId: input.guildId,
          channelId: input.channelId,
          threadIdExternal: input.threadIdExternal ?? null,
          discordUserId: input.discordUserId,
          discordUsername: input.discordUsername ?? null,
          inboxThreadId: input.inboxThreadId ?? null,
          kind,
          action: 'dry_run_would_timeout',
          status: 'applied',
          deletedMessageIdsJson: [],
          decisionIntent: 'manual_blocked_override',
          decisionConfidence: 1,
          reason: 'dry_run: user is manually blocked by override',
          createdAt: now,
        })
        .returning({ id: discordModerationActions.id });

      await emitFn(
        input.siteId,
        'inbox.discord.moderation',
        {
          actionId: actionRow?.id ?? null,
          kind,
          action: 'dry_run_would_timeout',
          status: 'applied',
          source: 'blocked_override',
          guildId: input.guildId,
          channelId: input.channelId,
          channelName: input.channelName ?? null,
          threadIdExternal: input.threadIdExternal ?? null,
          threadTitle: input.threadTitle ?? null,
          threadId: input.inboxThreadId ?? null,
          discordUserId: input.discordUserId,
          discordUsername: input.discordUsername ?? null,
          reason: 'dry_run: user is manually blocked by override',
          excerpt: input.currentText.slice(0, 200),
        },
        db,
      ).catch(() => null);

      return {
        outcome: 'dry_run_would_timeout',
        source: 'blocked_override',
        actionId: actionRow?.id ?? null,
      };
    }

    const res = await applyTimeoutAndCleanup({
      db,
      orgId: input.orgId,
      siteId: input.siteId,
      botId: input.botId,
      token: input.token,
      guildId: input.guildId,
      channelId: input.channelId,
      channelName: input.channelName,
      threadIdExternal: input.threadIdExternal,
      threadOwnerId: input.threadOwnerId,
      threadTitle: input.threadTitle,
      routeMode: input.routeMode,
      conversationKey: input.conversationKey,
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername,
      inboxThreadId: input.inboxThreadId,
      currentMessageId: input.currentMessageId,
      now,
      source: 'blocked_override',
      kind,
      decisionIntent: 'manual_blocked_override',
      decisionConfidence: 1,
      reason: 'manual_blocked_override',
      excerpt: input.currentText,
      clientOpts: input.clientOpts,
      bulkDeleteFn,
      deleteThreadFn,
      timeoutMemberFn,
      emitEventFn: emitFn,
    });
    if (res.aborted) return { outcome: 'disabled' };
    return { outcome: 'timed_out', source: 'blocked_override', ...res };
  }

  // 5-way whitelist check (ANY skips auto-penalty).
  const whitelist = await checkDiscordUserWhitelist(db, {
    siteId: input.siteId,
    discordUserId: input.discordUserId,
    memberRoleIds: input.memberRoleIds,
    adminDiscordUserIds: input.adminDiscordUserIds,
    staffRoleIds: input.staffRoleIds,
    trustedRoleIds: input.trustedRoleIds,
    overrideRow: overrideRow ?? null,
  });
  if (whitelist.whitelisted && whitelist.reason) {
    return { outcome: 'whitelisted', reason: whitelist.reason };
  }

  const canEvaluate =
    input.evaluateFn !== undefined || (input.decisionConfigured ?? isInboxDecisionConfigured());
  if (!canEvaluate) {
    return { outcome: 'skipped_unconfigured' };
  }

  const contextSince = new Date(now.getTime() - RECENT_CONTEXT_WINDOW_MS);
  const recentMessages = await collectRecentDiscordUserMessageTexts(db, {
    siteId: input.siteId,
    channelId: input.channelId,
    discordUserId: input.discordUserId,
    since: contextSince,
    limit: MAX_RECENT_CONTEXT_MESSAGES,
  });

  const evaluate = input.evaluateFn ?? evaluateCommunityGroupModeration;
  const evaluation = await evaluate({
    channel: 'discord_public_channel',
    siteName: input.siteName,
    siteDomain: input.siteDomain,
    siteOneLiner: input.siteOneLiner,
    channelName: input.channelName,
    threadTitle: input.threadTitle,
    senderHandle: input.discordUsername,
    recentMessages,
    quotedExcerpt: input.quotedExcerpt,
    currentMessage: input.currentText,
  });

  const isPenalizable = TG_MODERATION_PENALIZABLE_INTENTS.has(evaluation.intent);
  const p = evaluation.isCompetitorOrSpamPitch;

  if (!isPenalizable || p < policy.flagReviewThreshold) {
    return { outcome: 'allowed', evaluation };
  }

  if (p >= policy.autoTimeoutThreshold) {
    const reason = `decision_2:${evaluation.intent} (p=${p.toFixed(3)}, risk=${evaluation.moderationRisk.toFixed(2)})`;
    if (policy.mode === 'dry_run') {
      const [actionRow] = await db
        .insert(discordModerationActions)
        .values({
          orgId: input.orgId,
          siteId: input.siteId,
          botId: input.botId,
          guildId: input.guildId,
          channelId: input.channelId,
          threadIdExternal: input.threadIdExternal ?? null,
          discordUserId: input.discordUserId,
          discordUsername: input.discordUsername ?? null,
          inboxThreadId: input.inboxThreadId ?? null,
          kind,
          action: 'dry_run_would_timeout',
          status: 'applied',
          deletedMessageIdsJson: [],
          decisionIntent: evaluation.intent,
          decisionConfidence: p,
          reason: `dry_run: ${reason}`,
          createdAt: now,
        })
        .returning({ id: discordModerationActions.id });

      await emitFn(
        input.siteId,
        'inbox.discord.moderation',
        {
          actionId: actionRow?.id ?? null,
          kind,
          action: 'dry_run_would_timeout',
          status: 'applied',
          source: 'decision_model',
          guildId: input.guildId,
          channelId: input.channelId,
          channelName: input.channelName ?? null,
          threadIdExternal: input.threadIdExternal ?? null,
          threadTitle: input.threadTitle ?? null,
          threadId: input.inboxThreadId ?? null,
          discordUserId: input.discordUserId,
          discordUsername: input.discordUsername ?? null,
          decisionIntent: evaluation.intent,
          decisionConfidence: p,
          moderationRisk: evaluation.moderationRisk,
          reason: `dry_run: ${reason}`,
          excerpt: input.currentText.slice(0, 200),
        },
        db,
      ).catch(() => null);

      return {
        outcome: 'dry_run_would_timeout',
        source: 'decision_model',
        actionId: actionRow?.id ?? null,
        evaluation,
      };
    }

    const res = await applyTimeoutAndCleanup({
      db,
      orgId: input.orgId,
      siteId: input.siteId,
      botId: input.botId,
      token: input.token,
      guildId: input.guildId,
      channelId: input.channelId,
      channelName: input.channelName,
      threadIdExternal: input.threadIdExternal,
      threadOwnerId: input.threadOwnerId,
      threadTitle: input.threadTitle,
      routeMode: input.routeMode,
      conversationKey: input.conversationKey,
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername,
      inboxThreadId: input.inboxThreadId,
      currentMessageId: input.currentMessageId,
      now,
      source: 'decision_model',
      kind,
      decisionIntent: evaluation.intent,
      decisionConfidence: p,
      reason,
      excerpt: input.currentText,
      clientOpts: input.clientOpts,
      bulkDeleteFn,
      deleteThreadFn,
      timeoutMemberFn,
      emitEventFn: emitFn,
    });
    if (res.aborted) return { outcome: 'disabled' };
    return { outcome: 'timed_out', source: 'decision_model', evaluation, ...res };
  }

  // Flagged review band: flagReviewThreshold <= p < autoTimeoutThreshold.
  const flagReason = `flagged_review:${evaluation.intent} (p=${p.toFixed(3)}, risk=${evaluation.moderationRisk.toFixed(2)})`;
  const [flagRow] = await db
    .insert(discordModerationActions)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      botId: input.botId,
      guildId: input.guildId,
      channelId: input.channelId,
      threadIdExternal: input.threadIdExternal ?? null,
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername ?? null,
      inboxThreadId: input.inboxThreadId ?? null,
      kind,
      action: 'flagged_review',
      status: 'applied',
      deletedMessageIdsJson: [],
      decisionIntent: evaluation.intent,
      decisionConfidence: p,
      reason: flagReason,
      createdAt: now,
    })
    .returning({ id: discordModerationActions.id });

  await emitFn(
    input.siteId,
    'inbox.discord.moderation',
    {
      actionId: flagRow?.id ?? null,
      kind,
      action: 'flagged_review',
      status: 'applied',
      source: 'decision_model',
      guildId: input.guildId,
      channelId: input.channelId,
      channelName: input.channelName ?? null,
      threadIdExternal: input.threadIdExternal ?? null,
      threadTitle: input.threadTitle ?? null,
      threadId: input.inboxThreadId ?? null,
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername ?? null,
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

function isPermanentDiscordDeleteError(err: unknown): boolean {
  if (!(err instanceof DiscordApiError)) return false;
  if (err.httpStatus === 400 || err.httpStatus === 403 || err.httpStatus === 404) {
    return (
      err.errorCode === 10008 || // Unknown Message
      err.errorCode === 10003 || // Unknown Channel
      err.errorCode === 50013 || // Missing Permissions
      err.errorCode === 50001 || // Missing Access
      err.httpStatus === 404
    );
  }
  return false;
}

export interface DeleteDueDiscordModerationNoticesResult {
  checked: number;
  deleted: number;
  failed: number;
}

/**
 * DB-backed cron sweep deleting expired Discord PII redirect notices whose
 * `notice_delete_after <= now` and stamping `notice_deleted_at`.
 */
export async function deleteDueDiscordModerationNotices(
  db: DBOrTx = systemDb,
  now: Date = new Date(),
  opts: {
    limit?: number;
    deleteMsgFn?: typeof deleteChannelMessage;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    clientOpts?: DiscordClientOptions;
  } = {},
): Promise<DeleteDueDiscordModerationNoticesResult> {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const deleteFn = opts.deleteMsgFn ?? deleteChannelMessage;
  const decryptFn = opts.decryptTokenFn ?? decrypt;

  const dueRows = await db
    .select({
      id: discordModerationActions.id,
      botId: discordModerationActions.botId,
      noticeChannelId: discordModerationActions.noticeChannelId,
      noticeMessageId: discordModerationActions.noticeMessageId,
    })
    .from(discordModerationActions)
    .where(
      and(
        isNotNull(discordModerationActions.noticeChannelId),
        isNotNull(discordModerationActions.noticeMessageId),
        isNotNull(discordModerationActions.noticeDeleteAfter),
        lte(discordModerationActions.noticeDeleteAfter, now),
        isNull(discordModerationActions.noticeDeletedAt),
      ),
    )
    .orderBy(asc(discordModerationActions.noticeDeleteAfter))
    .limit(limit);

  if (dueRows.length === 0) {
    return { checked: 0, deleted: 0, failed: 0 };
  }

  const botIds = [...new Set(dueRows.map((r) => r.botId).filter((id): id is number => id != null))];
  const botTokens = new Map<number, string>();
  if (botIds.length > 0) {
    const bots = await db
      .select({
        id: discordBots.id,
        encryptedBotToken: discordBots.encryptedBotToken,
        ciphertextKeyId: discordBots.ciphertextKeyId,
      })
      .from(discordBots)
      .where(inArray(discordBots.id, botIds));

    for (const bot of bots) {
      const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (token) botTokens.set(bot.id, token);
    }
  }

  let deleted = 0;
  let failed = 0;

  for (const row of dueRows) {
    if (!row.noticeChannelId || !row.noticeMessageId) continue;
    const token = row.botId != null ? botTokens.get(row.botId) : undefined;
    if (!token) {
      await db
        .update(discordModerationActions)
        .set({ noticeDeletedAt: now })
        .where(eq(discordModerationActions.id, row.id));
      failed += 1;
      continue;
    }

    try {
      await deleteFn(token, row.noticeChannelId, row.noticeMessageId, opts.clientOpts);
      await db
        .update(discordModerationActions)
        .set({ noticeDeletedAt: now })
        .where(eq(discordModerationActions.id, row.id));
      deleted += 1;
    } catch (err) {
      if (isPermanentDiscordDeleteError(err)) {
        await db
          .update(discordModerationActions)
          .set({ noticeDeletedAt: now })
          .where(eq(discordModerationActions.id, row.id));
      }
      failed += 1;
    }
  }

  return { checked: dueRows.length, deleted, failed };
}
