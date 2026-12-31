import { and, eq, gte, isNotNull } from 'drizzle-orm';
import { telegramModerationActions } from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { emitSiteEvent } from '@/lib/events/emit';
import { SECRET_PATTERNS } from '@/lib/inbox-safety';
import { deleteMessage, sendMessage, type TelegramClientOptions } from '@/lib/telegram/client';
import type { DBOrTx } from '@/db/types';

export const DEFAULT_PII_NOTICE_COOLDOWN_MS = 2 * 60 * 1000;
export const DEFAULT_PII_NOTICE_TTL_MS = 60 * 1000;

// Deterministic public-group inbound PII patterns.
// IMPORTANT: FINANCIAL_AMOUNT_PATTERNS are intentionally EXCLUDED so ordinary
// public pricing/credit questions ("$10", "100 credits") are never redacted.
const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

const ORDER_ID_PATTERNS: readonly RegExp[] = [
  /\b(?:order(?:\s*(?:id|no|number|#))?|invoice(?:\s*(?:id|no|number|#))?)[\s:#=-]*[A-Za-z0-9_-]{5,}\b/gi,
  /(?:订单号|交易单号|商户单号|流水号)[\s：:#=-]*[A-Za-z0-9_-]{5,}/g,
  /\b(?:ord|pi|ch|cs_live|cs_test|sub|re|py)_[A-Za-z0-9]{8,}\b/g,
];

const TX_HASH_PATTERNS: readonly RegExp[] = [
  /\b0x[0-9a-fA-F]{64}\b/g,
  /(?:tx|txid|hash|transaction|哈希|交易哈希)[\s：:#=-]*[0-9a-fA-F]{32,64}\b/gi,
  /\b[0-9a-f]{64}\b/gi,
];

const WALLET_ADDRESS_PATTERNS: readonly RegExp[] = [
  /\b0x[0-9a-fA-F]{40}\b/g,
  /\bT[1-9A-HJ-NP-Za-km-z]{33}\b/g,
  /\bbc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,}\b/gi,
];

// Matches international E.164 / US / CN phone formats without triggering on YYYY-MM-DD dates or semvers.
const PHONE_RE =
  /(^|[\s(,：:])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?(?:\d[\s.-]?){7,12}\d|\(\d{3}\)\s*\d{3}[\s.-]\d{4}|\b1[3-9]\d[\s.-]?\d{4}[\s.-]?\d{4}\b|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b)(?=$|[\s).,;!?'"\]])/g;

const CJK_RE = /[\u4e00-\u9fff]/;

function normalizeDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  return cleaned || null;
}

function toGlobalRegex(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

export interface ScanPublicGroupPiiOptions {
  siteDomain?: string | null;
  allowedSupportEmails?: readonly string[];
}

export interface ScanPublicGroupPiiResult {
  matched: boolean;
  flags: string[];
  redactedText: string;
}

/**
 * Scan an inbound public-group message for credentials or personal/payment PII.
 * Intentionally allows site-owned emails and ordinary monetary/credit mentions
 * (e.g. "$10", "100 credits").
 */
export function scanPublicGroupPii(
  text: string,
  opts: ScanPublicGroupPiiOptions = {},
): ScanPublicGroupPiiResult {
  if (!text) {
    return { matched: false, flags: [], redactedText: '' };
  }

  const flags: string[] = [];
  const addFlag = (code: string) => {
    if (!flags.includes(code)) flags.push(code);
  };

  let redacted = text;

  // 1. Secrets / API keys / tokens (shared with outbound safety guard).
  for (const pattern of SECRET_PATTERNS) {
    const re = toGlobalRegex(pattern);
    if (re.test(redacted)) {
      addFlag('secret_pattern');
      redacted = redacted.replace(toGlobalRegex(pattern), '[redacted-secret]');
    }
  }

  // 2. Transaction hashes (before wallet addresses so 0x+64 is not clipped as 0x+40).
  for (const pattern of TX_HASH_PATTERNS) {
    const re = toGlobalRegex(pattern);
    if (re.test(redacted)) {
      addFlag('tx_hash_in_public_group');
      redacted = redacted.replace(toGlobalRegex(pattern), '[redacted-tx-hash]');
    }
  }

  // 3. Crypto wallet addresses.
  for (const pattern of WALLET_ADDRESS_PATTERNS) {
    const re = toGlobalRegex(pattern);
    if (re.test(redacted)) {
      addFlag('wallet_address_in_public_group');
      redacted = redacted.replace(toGlobalRegex(pattern), '[redacted-wallet]');
    }
  }

  // 4. Explicit order / invoice / payment identifiers.
  for (const pattern of ORDER_ID_PATTERNS) {
    const re = toGlobalRegex(pattern);
    if (re.test(redacted)) {
      addFlag('order_id_in_public_group');
      redacted = redacted.replace(toGlobalRegex(pattern), '[redacted-order-id]');
    }
  }

  // 5. Non-site email addresses.
  const siteDomain = normalizeDomain(opts.siteDomain);
  const allowedEmails = new Set(
    (opts.allowedSupportEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  redacted = redacted.replace(toGlobalRegex(EMAIL_RE), (fullEmail, rawDomain: string) => {
    const lowerEmail = fullEmail.toLowerCase();
    const emailDomain = (rawDomain ?? '').toLowerCase().replace(/^www\./, '');
    const isSiteOwnEmail =
      allowedEmails.has(lowerEmail) || (siteDomain !== null && emailDomain === siteDomain);
    if (isSiteOwnEmail) return fullEmail;
    addFlag('email_address_in_public_group');
    return '[redacted-email]';
  });

  // 6. Phone numbers (preserving leading delimiter).
  redacted = redacted.replace(toGlobalRegex(PHONE_RE), (_match, prefix: string) => {
    addFlag('phone_number_in_public_group');
    return `${prefix}[redacted-phone]`;
  });

  return {
    matched: flags.length > 0,
    flags,
    redactedText: redacted,
  };
}

export function buildPiiRedirectNotice(params: {
  text: string;
  botUsername?: string | null;
  noticeTtlSecs?: number;
}): string {
  const cleanHandle = params.botUsername?.trim().replace(/^@+/, '') || '';
  const ttlSecs = Math.max(10, Math.round(params.noticeTtlSecs ?? 60));
  const isZh = CJK_RE.test(params.text);
  if (isZh) {
    const target = cleanHandle ? `私聊 @${cleanHandle}` : '私聊我们的客服机器人';
    return `为了保护您的隐私，我们已移除包含敏感信息的消息。请${target}发送您的邮箱或订单详情，我们会尽快为您处理（此提示 ${ttlSecs} 秒后自动删除）。`;
  }
  const target = cleanHandle ? `DM @${cleanHandle}` : 'DM our support bot';
  return `For your privacy, we removed your message containing sensitive information. Please ${target} with your email or order details so we can help safely (this notice will auto-delete in ${ttlSecs}s).`;
}

export interface HandlePublicGroupPiiRedactionInput {
  db?: DBOrTx;
  orgId: string;
  siteId: number;
  botId: number | null;
  botUsername?: string | null;
  token: string;
  chatId: number;
  topicId?: number | null;
  messageId: number;
  tgUserId: number;
  tgUsername?: string | null;
  threadId?: number | null;
  text: string;
  siteDomain?: string | null;
  allowedSupportEmails?: readonly string[];
  now?: Date;
  cooldownMs?: number;
  noticeTtlMs?: number;
  clientOpts?: TelegramClientOptions;
  deleteMessageFn?: typeof deleteMessage;
  sendMessageFn?: typeof sendMessage;
  emitEventFn?: typeof emitSiteEvent;
}

export interface HandlePublicGroupPiiRedactionResult {
  matched: boolean;
  flags: string[];
  redactedText: string;
  deleted: boolean;
  noticeSent: boolean;
  noticeMessageId: number | null;
  cooldownSkipped: boolean;
  actionId: number | null;
}

/**
 * Fast-path public-group PII redaction:
 * 1. Scans text deterministically (excluding ordinary monetary amounts).
 * 2. Deletes the original Telegram message.
 * 3. Sends a language-matched (ZH/EN) DM-redirect notice (1 per user per 2 min per chat).
 * 4. Persists `notice_delete_after = now + 60s` in `telegram_moderation_actions`
 *    so the DB-backed cron sweep deletes the notice reliably without setTimeout.
 */
export async function handlePublicGroupPiiRedaction(
  input: HandlePublicGroupPiiRedactionInput,
): Promise<HandlePublicGroupPiiRedactionResult> {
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
      noticeMessageId: null,
      cooldownSkipped: false,
      actionId: null,
    };
  }

  const db = input.db ?? systemDb;
  const now = input.now ?? new Date();
  const cooldownMs = input.cooldownMs ?? DEFAULT_PII_NOTICE_COOLDOWN_MS;
  const noticeTtlMs = input.noticeTtlMs ?? DEFAULT_PII_NOTICE_TTL_MS;
  const deleteFn = input.deleteMessageFn ?? deleteMessage;
  const sendFn = input.sendMessageFn ?? sendMessage;
  const emitFn = input.emitEventFn ?? emitSiteEvent;

  let deleted = false;
  let deleteError: string | null = null;
  try {
    await deleteFn(
      input.token,
      { chatId: input.chatId, messageId: input.messageId },
      input.clientOpts,
    );
    deleted = true;
  } catch (err) {
    deleteError = err instanceof Error ? err.message.slice(0, 200) : 'delete_failed';
  }

  // Cooldown: at most 1 redirect notice per user per chat within cooldownMs (default 2 min).
  let cooldownSkipped = false;
  let noticeSent = false;
  let noticeMessageId: number | null = null;
  let noticeDeleteAfter: Date | null = null;

  if (deleted) {
    const cooldownSince = new Date(now.getTime() - cooldownMs);
    const recentNotices = await db
      .select({ id: telegramModerationActions.id })
      .from(telegramModerationActions)
      .where(
        and(
          eq(telegramModerationActions.siteId, input.siteId),
          eq(telegramModerationActions.chatId, input.chatId),
          eq(telegramModerationActions.tgUserId, input.tgUserId),
          eq(telegramModerationActions.kind, 'pii_redaction'),
          isNotNull(telegramModerationActions.noticeMessageId),
          gte(telegramModerationActions.createdAt, cooldownSince),
        ),
      )
      .limit(1);

    if (recentNotices.length > 0) {
      cooldownSkipped = true;
    } else {
      const noticeText = buildPiiRedirectNotice({
        text: input.text,
        botUsername: input.botUsername,
        noticeTtlSecs: noticeTtlMs / 1000,
      });
      try {
        const sent = await sendFn(
          input.token,
          {
            chatId: input.chatId,
            text: noticeText,
            messageThreadId: input.topicId ?? undefined,
            disableWebPagePreview: true,
          },
          input.clientOpts,
        );
        noticeSent = true;
        noticeMessageId = sent.message_id;
        noticeDeleteAfter = new Date(now.getTime() + noticeTtlMs);
      } catch {
        // Non-fatal: the PII message is already deleted; audit row still captures the redaction.
      }
    }
  }

  const reasonParts = [...scan.flags];
  if (deleteError) reasonParts.push(`delete_error:${deleteError}`);
  if (cooldownSkipped) reasonParts.push('notice_cooldown');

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
      kind: 'pii_redaction',
      action: 'delete_pii_notice',
      status: deleted ? 'applied' : 'failed',
      deletedMessageIdsJson: deleted ? [input.messageId] : [],
      noticeMessageId,
      noticeDeleteAfter,
      reason: reasonParts.join(', '),
      createdAt: now,
    })
    .returning({ id: telegramModerationActions.id });

  await emitFn(
    input.siteId,
    'inbox.telegram.moderation',
    {
      actionId: actionRow?.id ?? null,
      kind: 'pii_redaction',
      action: 'delete_pii_notice',
      status: deleted ? 'applied' : 'failed',
      chatId: input.chatId,
      tgUserId: input.tgUserId,
      tgUsername: input.tgUsername ?? null,
      threadId: input.threadId ?? null,
      flags: scan.flags,
      deletedMessageIds: deleted ? [input.messageId] : [],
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
    noticeMessageId,
    cooldownSkipped,
    actionId: actionRow?.id ?? null,
  };
}
