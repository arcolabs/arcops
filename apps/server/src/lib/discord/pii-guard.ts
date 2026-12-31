import { and, eq, gte, isNotNull } from 'drizzle-orm';
import { discordModerationActions } from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { systemDb } from '@/lib/db/tenant';
import { emitSiteEvent } from '@/lib/events/emit';
import {
  scanPublicGroupPii,
  type ScanPublicGroupPiiOptions,
  type ScanPublicGroupPiiResult,
} from '@/lib/telegram/pii-guard';

export { scanPublicGroupPii, type ScanPublicGroupPiiOptions, type ScanPublicGroupPiiResult };

export const DEFAULT_DISCORD_PII_NOTICE_COOLDOWN_MS = 2 * 60 * 1000;
export const DEFAULT_DISCORD_PII_NOTICE_TTL_MS = 60 * 1000;

const CJK_RE = /[\u4e00-\u9fff]/;
const SNOWFLAKE_RE = /^\d{5,25}$/;

/**
 * Build a language-matched (ZH/EN) polite PII redirect notice for Discord.
 * Always directs the user to a private ticket channel (`<#ticketPanelChannelId>`)
 * rather than Bot DM, because Discord DMs frequently fail with error 50007.
 */
export function buildDiscordPiiNotice(params: {
  text: string;
  ticketPanelChannelId?: string | null;
  noticeTtlSecs?: number;
}): string {
  const ttlSecs = Math.max(10, Math.round(params.noticeTtlSecs ?? 60));
  const rawChannelId = params.ticketPanelChannelId?.trim() ?? '';
  const hasValidChannel = SNOWFLAKE_RE.test(rawChannelId);
  const isZh = CJK_RE.test(params.text);

  if (isZh) {
    const target = hasValidChannel
      ? `前往 <#${rawChannelId}> 开启私密工单`
      : '开启私密工单联系支持团队';
    return `为了保护您的隐私，我们已移除包含敏感信息的消息。请${target}并发送您的邮箱或订单详情，我们会尽快为您处理（此提示 ${ttlSecs} 秒后自动删除）。`;
  }

  const target = hasValidChannel
    ? `open a private ticket in <#${rawChannelId}>`
    : 'open a private ticket with our support team';
  return `For your privacy, we removed your message containing sensitive information. Please ${target} with your email or order details so we can help safely (this notice will auto-delete in ${ttlSecs}s).`;
}

export interface HandleDiscordPiiRedactionInput {
  db?: DBOrTx;
  orgId: string;
  siteId: number;
  botId: number | null;
  guildId: string;
  channelId: string;
  threadIdExternal?: string | null;
  inboxThreadId?: number | null;
  messageId: string;
  discordUserId: string;
  discordUsername?: string | null;
  ticketPanelChannelId?: string | null;
  text: string;
  siteDomain?: string | null;
  allowedSupportEmails?: readonly string[];
  now?: Date;
  cooldownMs?: number;
  noticeTtlMs?: number;
  deleteMsg: (channelId: string, messageId: string) => Promise<void>;
  sendMsg: (channelId: string, content: string) => Promise<{ id: string }>;
  emitEventFn?: typeof emitSiteEvent;
}

export interface HandleDiscordPiiRedactionResult {
  matched: boolean;
  flags: string[];
  redactedText: string;
  deleted: boolean;
  noticeSent: boolean;
  noticeChannelId: string | null;
  noticeMessageId: string | null;
  cooldownSkipped: boolean;
  actionId: number | null;
}

/**
 * Fast-path Discord public-channel PII redaction:
 * 1. Scans deterministically with `scanPublicGroupPii` (excludes ordinary monetary amounts).
 * 2. Deletes the original Discord message via injected `deleteMsg` REST callback.
 * 3. Sends a language-matched (ZH/EN) ticket-panel redirect notice (1 per user per 2 min per channel).
 * 4. Persists `notice_delete_after = now + 60s` in `discord_moderation_actions` for DB-backed cleanup.
 */
export async function handleDiscordPiiRedaction(
  input: HandleDiscordPiiRedactionInput,
): Promise<HandleDiscordPiiRedactionResult> {
  const scan = scanPublicGroupPii(input.text, {
    siteDomain: input.siteDomain,
    allowedSupportEmails: input.allowedSupportEmails,
  });

  if (!scan.matched) {
    return {
      matched: false,
      flags: [],
      redactedText: input.text,
      deleted: false,
      noticeSent: false,
      noticeChannelId: null,
      noticeMessageId: null,
      cooldownSkipped: false,
      actionId: null,
    };
  }

  const db = input.db ?? systemDb;
  const now = input.now ?? new Date();
  const cooldownMs = input.cooldownMs ?? DEFAULT_DISCORD_PII_NOTICE_COOLDOWN_MS;
  const noticeTtlMs = input.noticeTtlMs ?? DEFAULT_DISCORD_PII_NOTICE_TTL_MS;
  const emitFn = input.emitEventFn ?? emitSiteEvent;

  let deleted = false;
  let deleteError: string | null = null;
  try {
    await input.deleteMsg(input.channelId, input.messageId);
    deleted = true;
  } catch (err) {
    deleteError = err instanceof Error ? err.message.slice(0, 200) : 'delete_failed';
  }

  let cooldownSkipped = false;
  let noticeSent = false;
  let noticeChannelId: string | null = null;
  let noticeMessageId: string | null = null;
  let noticeDeleteAfter: Date | null = null;

  if (deleted) {
    const cooldownSince = new Date(now.getTime() - cooldownMs);
    const recentNotices = await db
      .select({ id: discordModerationActions.id })
      .from(discordModerationActions)
      .where(
        and(
          eq(discordModerationActions.siteId, input.siteId),
          eq(discordModerationActions.channelId, input.channelId),
          eq(discordModerationActions.discordUserId, input.discordUserId),
          eq(discordModerationActions.kind, 'pii_redaction'),
          isNotNull(discordModerationActions.noticeMessageId),
          gte(discordModerationActions.createdAt, cooldownSince),
        ),
      )
      .limit(1);

    if (recentNotices.length > 0) {
      cooldownSkipped = true;
    } else {
      const noticeText = buildDiscordPiiNotice({
        text: input.text,
        ticketPanelChannelId: input.ticketPanelChannelId,
        noticeTtlSecs: noticeTtlMs / 1000,
      });
      try {
        const sent = await input.sendMsg(input.channelId, noticeText);
        noticeSent = true;
        noticeChannelId = input.channelId;
        noticeMessageId = sent.id;
        noticeDeleteAfter = new Date(now.getTime() + noticeTtlMs);
      } catch {
        // Non-fatal: the original PII message is already deleted.
      }
    }
  }

  const reasonParts = [...scan.flags];
  if (deleteError) reasonParts.push(`delete_error:${deleteError}`);
  if (cooldownSkipped) reasonParts.push('notice_cooldown');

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
      kind: 'pii_redaction',
      action: 'delete_pii_notice',
      status: deleted ? 'applied' : 'failed',
      deletedMessageIdsJson: deleted ? [input.messageId] : [],
      noticeChannelId,
      noticeMessageId,
      noticeDeleteAfter,
      reason: reasonParts.join(', '),
      createdAt: now,
    })
    .returning({ id: discordModerationActions.id });

  await emitFn(
    input.siteId,
    'inbox.discord.moderation',
    {
      actionId: actionRow?.id ?? null,
      kind: 'pii_redaction',
      action: 'delete_pii_notice',
      status: deleted ? 'applied' : 'failed',
      guildId: input.guildId,
      channelId: input.channelId,
      threadIdExternal: input.threadIdExternal ?? null,
      threadId: input.inboxThreadId ?? null,
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername ?? null,
      flags: scan.flags,
      deletedMessageIds: deleted ? [input.messageId] : [],
      noticeChannelId,
      noticeMessageId,
      cooldownSkipped,
      reason: reasonParts.join(', '),
      excerpt: scan.redactedText.slice(0, 200),
    },
    db,
  ).catch(() => null);

  return {
    matched: true,
    flags: scan.flags,
    redactedText: scan.redactedText,
    deleted,
    noticeSent,
    noticeChannelId,
    noticeMessageId,
    cooldownSkipped,
    actionId: actionRow?.id ?? null,
  };
}
